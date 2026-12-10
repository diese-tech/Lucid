/**
 * Flow tests for the staff review card -- src/discord/flows/review.ts.
 *
 * The largest, most consequential flow file in Lucid: the one place with real
 * algorithmic content (roster matching), the version-claiming concurrency
 * guards that protect every mutation, and Publish -- the least reversible
 * action in the whole bot. Shuffle's outcome branches (infeasible / no
 * alternative / success) are driven by generateDifferentRoster, which shuffles
 * internally -- rather than fight that randomness with oversized signup pools,
 * those three tests spy on domain/roster.js directly, so the outcome is exact
 * and the test is about review.ts's own branching, not the matching algorithm
 * (already covered by tests/roster.test.ts).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type Database from 'better-sqlite3';

import { openDatabase, setDatabaseForTesting } from '../../src/db/index.js';
import { PickupEventRepository } from '../../src/db/repositories/pickup-events.js';
import { PickupNotificationRepository } from '../../src/db/repositories/pickup-notifications.js';
import { PickupProjectionRepository } from '../../src/db/repositories/pickup-projections.js';
import { PickupRepository } from '../../src/db/repositories/pickups.js';
import { RosterSlotRepository } from '../../src/db/repositories/roster-slots.js';
import { SignupRepository } from '../../src/db/repositories/signups.js';
import type { Pickup, PickupSpace } from '../../src/db/repositories/types.js';
import { UNAUTHORIZED_MESSAGE } from '../../src/discord/permissions.js';
import { renderReviewCard } from '../../src/discord/render.js';
import * as rosterModule from '../../src/domain/roster.js';
import {
  currentWorkingRoster,
  evaluateRosterReady,
  handleReviewComponent,
  refreshReviewCard,
  resyncRosterMessage,
} from '../../src/discord/flows/review.js';
import { reconciliationMarker } from '../../src/discord/render.js';
import { Collection, DiscordAPIError, RESTJSONErrorCodes } from 'discord.js';
import {
  fakeId,
  mockClient,
  mockComponentInteraction,
  mockGuild,
  mockMember,
  mockMessage,
  mockTextChannel,
} from '../helpers/discord-mocks.js';
import { seedSpace, spaceSnapshot } from '../helpers/fixtures.js';

let db: Database.Database;
let guildId: string;
let authorizedRoleId: string;
let staff: ReturnType<typeof mockMember>;
let space: PickupSpace;
let reviewChannelId: string;
let rosterChannelId: string;

function createOpenPickup(): Pickup {
  const pickup = new PickupRepository(db).create({
    guildId,
    createdBy: staff.id,
    format: 'pickup_vs_pickup',
    startAt: Math.floor(Date.now() / 1000) + 3600,
    roleLimit: 2,
    ...spaceSnapshot(space),
  });
  // issue #35: entry actions' canonical-message-ID check needs a real
  // reviewMessageId to compare against, even for tests that never render or
  // edit the card themselves. Tests that DO render a card call
  // setMessageIds again with clientFor()'s own reviewMessage, which simply
  // overwrites this one.
  new PickupRepository(db).setMessageIds(pickup.id, { reviewMessageId: fakeId() });
  return new PickupRepository(db).byId(pickup.id)!;
}

/** The staff card's mock message, matching whatever reviewMessageId the pickup currently has. */
function reviewMessageFor(pickup: Pickup) {
  return mockMessage({ id: pickup.reviewMessageId! });
}

/** Ten distinct signups -- two per role, one player each -- so generateRoster's
 * deterministic (non-shuffle) matching has exactly one way to fill every slot. */
function signUpEnoughForPickupVsPickup(pickupId: number): void {
  const signups = new SignupRepository(db);
  for (const role of ['solo', 'jungle', 'mid', 'support', 'carry'] as const) {
    signups.add(pickupId, `${role}-a-${fakeId()}`, role, 2);
    signups.add(pickupId, `${role}-b-${fakeId()}`, role, 2);
  }
}

function createRosterReadyPickup(): Pickup {
  const pickup = createOpenPickup();
  signUpEnoughForPickupVsPickup(pickup.id);
  new PickupRepository(db).transitionStatus(pickup.id, 'open', 'roster_ready');
  const slots = new RosterSlotRepository(db);
  const records = new SignupRepository(db).recordsForPickup(pickup.id);
  const result = rosterModule.generateRoster(records, 'pickup_vs_pickup');
  if (!result.feasible) throw new Error('test fixture is not actually feasible -- fix signUpEnoughForPickupVsPickup');
  slots.replaceAll(pickup.id, result.slots);
  return new PickupRepository(db).byId(pickup.id)!;
}

/** A roster_ready pickup, published directly via the repository (issue #37 fixtures). */
function createPublishedPickup(): Pickup {
  const pickup = createRosterReadyPickup();
  new PickupRepository(db).transitionStatus(pickup.id, 'roster_ready', 'published');
  return new PickupRepository(db).byId(pickup.id)!;
}

function clientFor(reviewMessage = mockMessage(), rosterChannel = mockTextChannel()) {
  const reviewChannel = mockTextChannel({ messages: { [reviewMessage.id]: reviewMessage } });
  return {
    client: mockClient({ channels: { [reviewChannelId]: reviewChannel, [rosterChannelId]: rosterChannel } }),
    reviewMessage,
    reviewChannel,
    rosterChannel,
  };
}

beforeEach(() => {
  db = openDatabase(':memory:');
  setDatabaseForTesting(db);
  guildId = fakeId();
  authorizedRoleId = fakeId();
  reviewChannelId = fakeId();
  rosterChannelId = fakeId();
  space = seedSpace(db, {
    guildId,
    authorizedRoleIds: [authorizedRoleId],
    reviewChannelId,
    rosterChannelId,
  });
  staff = mockMember({ roleIds: [authorizedRoleId] });
});

afterEach(() => {
  setDatabaseForTesting(null);
  db.close();
  vi.restoreAllMocks();
});

describe('evaluateRosterReady', () => {
  it('does nothing for a pickup that no longer exists', async () => {
    await expect(evaluateRosterReady(mockClient() as never, 999999)).resolves.toBeUndefined();
  });

  it('leaves a published pickup alone', async () => {
    const pickup = createRosterReadyPickup();
    new PickupRepository(db).transitionStatus(pickup.id, 'roster_ready', 'published');
    const { client, reviewMessage } = clientFor();
    new PickupRepository(db).setMessageIds(pickup.id, { reviewMessageId: reviewMessage.id });

    await evaluateRosterReady(client as never, pickup.id);
    expect(reviewMessage.edit).not.toHaveBeenCalled();
    // issue #35: nothing happened, so nothing should be recorded either.
    expect(new PickupEventRepository(db).forPickup(pickup.id)).toHaveLength(0);
  });

  it('redraws the review card for a roster_ready pickup without regenerating the draft', async () => {
    const pickup = createRosterReadyPickup();
    const before = new RosterSlotRepository(db).forPickup(pickup.id);
    const { client, reviewMessage } = clientFor();
    new PickupRepository(db).setMessageIds(pickup.id, { reviewMessageId: reviewMessage.id });

    await evaluateRosterReady(client as never, pickup.id);

    expect(reviewMessage.edit).toHaveBeenCalled();
    expect(new RosterSlotRepository(db).forPickup(pickup.id)).toEqual(before);
  });

  it('shows the actual partial roster, not a raw count, while the pool cannot yet fill every slot', async () => {
    const pickup = createOpenPickup();
    new SignupRepository(db).add(pickup.id, 'someone', 'solo', 2); // nowhere near enough
    const { client, reviewMessage } = clientFor();
    new PickupRepository(db).setMessageIds(pickup.id, { reviewMessageId: reviewMessage.id });

    await evaluateRosterReady(client as never, pickup.id);

    expect(new PickupRepository(db).byId(pickup.id)?.status).toBe('open');
    const [payload] = reviewMessage.edit.mock.calls[0]! as [{ embeds: { description: string }[] }];
    expect(payload.embeds[0]!.description).toContain('1/10 seated');
    expect(payload.embeds[0]!.description).toContain('needs Solo + Jungle + Mid + Support + Carry');
    expect(payload.embeds[0]!.description).toContain('Solo: <@someone>');
    expect(payload.embeds[0]!.description).toContain('OPEN');

    // issue #35: the automatic recompute this redraw persists also records a
    // durable audit event -- with no human actor, since a reaction triggered
    // this, not a staff click.
    const events = new PickupEventRepository(db).forPickup(pickup.id);
    expect(events.filter((e) => e.eventType === 'working_roster_generated')).toHaveLength(1);
    expect(events[0]).toMatchObject({ actorUserId: null, payload: { complete: false } });
  });

  it('does not record a second event when a re-evaluation finds nothing has actually changed', async () => {
    // codex review finding on PR #42: every step of Seat Player's picker
    // re-runs a full evaluateRosterReady as a pre-warm (see
    // currentWorkingRoster's own doc comment), which reaches this same
    // still-collecting redraw on every menu step even when no signup change
    // happened in between. Without a check for "did anything actually
    // change", simply opening the picker on an incomplete restricted pickup
    // would flood the audit trail with duplicate null-actor events
    // describing no real mutation at all.
    const pickup = createOpenPickup();
    new SignupRepository(db).add(pickup.id, 'someone', 'solo', 2); // nowhere near enough
    const { client, reviewMessage } = clientFor();
    new PickupRepository(db).setMessageIds(pickup.id, { reviewMessageId: reviewMessage.id });

    await evaluateRosterReady(client as never, pickup.id);
    await evaluateRosterReady(client as never, pickup.id);

    const events = new PickupEventRepository(db)
      .forPickup(pickup.id)
      .filter((e) => e.eventType === 'working_roster_generated');
    expect(events).toHaveLength(1);
  });

  it('resolves eligibility once and reuses it for both the feasibility check and the card, not twice independently', async () => {
    // codex review finding on PR #31 (thirteenth pass): evaluateRosterReady
    // used to resolve eligibility once for generateRoster and again,
    // independently, inside refreshControlCard for the rendered card. Two
    // separate lookups are two separate snapshots of Discord state -- a role
    // change landing between them could make the feasibility decision and
    // the rendered card disagree. There must be exactly one bulk member
    // lookup per evaluation now.
    const eligibilityRoleId = fakeId();
    const pickup = new PickupRepository(db).create({
      guildId,
      createdBy: staff.id,
      format: 'pickup_vs_pickup',
      startAt: Math.floor(Date.now() / 1000) + 3600,
      roleLimit: 2,
      eligibilityRoleIds: [eligibilityRoleId],
      ...spaceSnapshot(space),
    });
    new SignupRepository(db).add(pickup.id, 'someone', 'solo', 2); // nowhere near enough
    const reviewMessage = mockMessage();
    const reviewChannel = mockTextChannel({ messages: { [reviewMessage.id]: reviewMessage } });
    new PickupRepository(db).setMessageIds(pickup.id, { reviewMessageId: reviewMessage.id });

    const guild = mockGuild({ id: guildId, members: [mockMember({ id: 'someone', roleIds: [eligibilityRoleId] })] });
    const client = mockClient({ channels: { [reviewChannelId]: reviewChannel }, guilds: { [guildId]: guild } });

    await evaluateRosterReady(client as never, pickup.id);

    expect(new PickupRepository(db).byId(pickup.id)?.status).toBe('open');
    expect(guild.members.fetch).toHaveBeenCalledTimes(1);
    expect(reviewMessage.edit).toHaveBeenCalledTimes(1);
  });

  it('does not overwrite the staff card with a stale "open" reading if the pickup was cancelled while eligibility was resolving', async () => {
    // codex review finding on PR #31 (fourteenth pass): writeControlCard had
    // no status re-check of its own, so a cancellation landing during
    // eligibilityContext's guild/role/member fetches (or fetchStaffMessage's
    // own fetch) would still get overwritten with a "Pickup Open" card and a
    // live Cancel button, even though the database already says cancelled.
    const eligibilityRoleId = fakeId();
    const pickup = new PickupRepository(db).create({
      guildId,
      createdBy: staff.id,
      format: 'pickup_vs_pickup',
      startAt: Math.floor(Date.now() / 1000) + 3600,
      roleLimit: 2,
      eligibilityRoleIds: [eligibilityRoleId],
      ...spaceSnapshot(space),
    });
    new SignupRepository(db).add(pickup.id, 'someone', 'solo', 2);
    const reviewMessage = mockMessage();
    const reviewChannel = mockTextChannel({ messages: { [reviewMessage.id]: reviewMessage } });
    new PickupRepository(db).setMessageIds(pickup.id, { reviewMessageId: reviewMessage.id });

    const guild = mockGuild({ id: guildId, members: [mockMember({ id: 'someone', roleIds: [eligibilityRoleId] })] });
    guild.members.fetch = vi.fn(async () => {
      new PickupRepository(db).transitionStatusFromAny(pickup.id, ['open'], 'cancelled');
      return new Map([['someone', mockMember({ id: 'someone', roleIds: [eligibilityRoleId] })]]);
    }) as typeof guild.members.fetch;
    const client = mockClient({ channels: { [reviewChannelId]: reviewChannel }, guilds: { [guildId]: guild } });

    await evaluateRosterReady(client as never, pickup.id);

    expect(new PickupRepository(db).byId(pickup.id)?.status).toBe('cancelled');
    expect(reviewMessage.edit).not.toHaveBeenCalled();
  });

  it('lets a newer evaluation win even if its lookup finishes before an older one that started earlier', async () => {
    // codex review finding on PR #31 (fifteenth pass): two reactions on the
    // same restricted, still-infeasible pickup each start an evaluation with
    // its own eligibility lookup (a real network round-trip) -- those can
    // resolve in EITHER order. Without a ticket, whichever finishes LAST
    // wins even if it started FIRST and is now working from a smaller, older
    // signup snapshot than the newer evaluation already wrote.
    const eligibilityRoleId = fakeId();
    const pickup = new PickupRepository(db).create({
      guildId,
      createdBy: staff.id,
      format: 'pickup_vs_pickup',
      startAt: Math.floor(Date.now() / 1000) + 3600,
      roleLimit: 2,
      eligibilityRoleIds: [eligibilityRoleId],
      ...spaceSnapshot(space),
    });
    new SignupRepository(db).add(pickup.id, 'alice', 'solo', 2);
    const reviewMessage = mockMessage();
    const reviewChannel = mockTextChannel({ messages: { [reviewMessage.id]: reviewMessage } });
    new PickupRepository(db).setMessageIds(pickup.id, { reviewMessageId: reviewMessage.id });

    const guild = mockGuild({
      id: guildId,
      members: [
        mockMember({ id: 'alice', roleIds: [eligibilityRoleId] }),
        mockMember({ id: 'bob', roleIds: [eligibilityRoleId] }),
      ],
    });
    const client = mockClient({ channels: { [reviewChannelId]: reviewChannel }, guilds: { [guildId]: guild } }) as {
      guilds: { fetch: (id: string) => Promise<unknown> };
    };

    // Gate the very first await each evaluation hits (client.guilds.fetch)
    // so the test controls exactly when each one's lookup resolves, rather
    // than relying on incidental microtask ordering.
    const gates: Array<() => void> = [];
    const realGuildsFetch = client.guilds.fetch;
    client.guilds.fetch = vi.fn(async (id: string) => {
      const index = gates.length;
      await new Promise<void>((resolve) => {
        gates[index] = resolve;
      });
      return realGuildsFetch(id);
    });

    // Reaction 1 (alice already signed up above) starts an evaluation --
    // its lookup is now pending at gates[0].
    const firstEvaluation = evaluateRosterReady(client as never, pickup.id);
    // Reaction 2 (bob) lands next, synchronously adding his signup before
    // his own evaluation starts -- its lookup is pending at gates[1].
    new SignupRepository(db).add(pickup.id, 'bob', 'solo', 2);
    const secondEvaluation = evaluateRosterReady(client as never, pickup.id);

    // The NEWER evaluation (bob's) resolves and writes first...
    gates[1]!();
    await secondEvaluation;
    // ...then the OLDER, now-superseded evaluation (alice's) catches up.
    gates[0]!();
    await firstEvaluation;

    // The older evaluation must not have overwritten the newer one's write
    // with its smaller, stale snapshot.
    const [payload] = reviewMessage.edit.mock.calls.at(-1)! as [{ embeds: { description: string }[] }];
    expect(payload.embeds[0]!.description).toContain('2/10 seated');
  });

  it('does not freeze a roster_ready draft from a stale "feasible" snapshot once a newer evaluation has already seen the pool shrink', async () => {
    // codex review finding on PR #31 (sixteenth pass): the fifteenth pass's
    // ticket guard only protected writeControlCard's INFEASIBLE branch. The
    // FEASIBLE branch -- the one that calls transitionStatus and freezes a
    // roster_ready draft -- had no ticket check at all, so a stale evaluation
    // that saw a since-completed pool as feasible could still freeze it after
    // a newer evaluation already observed the completing player withdraw.
    const eligibilityRoleId = fakeId();
    const pickup = new PickupRepository(db).create({
      guildId,
      createdBy: staff.id,
      format: 'pickup_vs_pickup',
      startAt: Math.floor(Date.now() / 1000) + 3600,
      roleLimit: 2,
      eligibilityRoleIds: [eligibilityRoleId],
      ...spaceSnapshot(space),
    });
    const signups = new SignupRepository(db);
    const soloA = `solo-a-${fakeId()}`;
    const soloB = `solo-b-${fakeId()}`;
    const userIds = [soloA, soloB];
    signups.add(pickup.id, soloA, 'solo', 2); // solo is one short -- 9/10 overall
    for (const role of ['jungle', 'mid', 'support', 'carry'] as const) {
      const a = `${role}-a-${fakeId()}`;
      const b = `${role}-b-${fakeId()}`;
      userIds.push(a, b);
      signups.add(pickup.id, a, role, 2);
      signups.add(pickup.id, b, role, 2);
    }
    const reviewMessage = mockMessage();
    const reviewChannel = mockTextChannel({ messages: { [reviewMessage.id]: reviewMessage } });
    new PickupRepository(db).setMessageIds(pickup.id, { reviewMessageId: reviewMessage.id });

    const guild = mockGuild({
      id: guildId,
      members: userIds.map((id) => mockMember({ id, roleIds: [eligibilityRoleId] })),
    });
    const client = mockClient({ channels: { [reviewChannelId]: reviewChannel }, guilds: { [guildId]: guild } }) as {
      guilds: { fetch: (id: string) => Promise<unknown> };
    };

    const gates: Array<() => void> = [];
    const realGuildsFetch = client.guilds.fetch;
    client.guilds.fetch = vi.fn(async (id: string) => {
      const index = gates.length;
      await new Promise<void>((resolve) => {
        gates[index] = resolve;
      });
      return realGuildsFetch(id);
    });

    // soloB signs up, completing the pool -- starts the OLDER evaluation
    // (ticket 1) on a feasible 10/10 snapshot, its lookup pending at gates[0].
    signups.add(pickup.id, soloB, 'solo', 2);
    const staleEvaluation = evaluateRosterReady(client as never, pickup.id);

    // soloB immediately withdraws again, before ticket 1's lookup resolves --
    // starts the NEWER evaluation (ticket 2) on the now-9/10, infeasible pool,
    // its lookup pending at gates[1].
    signups.remove(pickup.id, soloB, 'solo');
    const freshEvaluation = evaluateRosterReady(client as never, pickup.id);

    // The newer, correct evaluation resolves first and correctly finds the
    // pool not yet feasible -- it must not transition anything.
    gates[1]!();
    await freshEvaluation;
    expect(new PickupRepository(db).byId(pickup.id)?.status).toBe('open');

    // The older, now-stale evaluation resolves after. Its "feasible"
    // conclusion was computed from a snapshot that still included soloB, who
    // isn't even signed up any more -- it must not be allowed to freeze a
    // roster_ready draft on top of the newer evaluation's correct read.
    gates[0]!();
    await staleEvaluation;

    expect(new PickupRepository(db).byId(pickup.id)?.status).toBe('open');
    // The newer, correct evaluation's own working-roster persist landed (9
    // automatic slots from the genuinely-9/10 pool) -- the stale evaluation's
    // ticket mismatch means it wrote nothing on top of that.
    expect(new RosterSlotRepository(db).forPickup(pickup.id)).toHaveLength(9);
  });

  it('does not let a slow refreshReviewCard overwrite a newer, already-committed roster with stale occupants', async () => {
    // codex review finding on PR #31 (posted the same round as the sixteenth
    // pass, on refreshReviewCard specifically): slots/withdrawn/version are
    // all read up front, then two real network awaits happen before the
    // edit -- another call to refreshReviewCard can fully complete in that
    // gap (e.g. staff committing an Edit Roster swap and its own, faster
    // refresh), and this call's delayed edit would then silently revert the
    // card to the occupants it read before either of them changed.
    const pickup = createRosterReadyPickup();
    const before = new RosterSlotRepository(db).forPickup(pickup.id);
    const [slotA, slotB] = before;
    const reviewMessage = mockMessage();
    const reviewChannel = mockTextChannel({ messages: { [reviewMessage.id]: reviewMessage } });
    new PickupRepository(db).setMessageIds(pickup.id, { reviewMessageId: reviewMessage.id });
    const client = mockClient({ channels: { [reviewChannelId]: reviewChannel } }) as {
      channels: { fetch: (id: string) => Promise<unknown> };
    };

    // Gate the first await refreshReviewCard hits once there's no eligibility
    // role to check (fetchStaffMessage's client.channels.fetch), same pattern
    // as the fifteenth/sixteenth-pass tests.
    const gates: Array<() => void> = [];
    const realChannelsFetch = client.channels.fetch;
    client.channels.fetch = vi.fn(async (id: string) => {
      const index = gates.length;
      await new Promise<void>((resolve) => {
        gates[index] = resolve;
      });
      return realChannelsFetch(id);
    });

    // An older refresh starts (some unrelated reaction event) -- its
    // channels.fetch is pending at gates[0]. One microtask tick is needed
    // before the gate exists: refreshReviewCard's own `await
    // ineligibleRosterUserIds(...)` (immediately resolved -- there's no
    // eligibility role here) suspends it once before it ever reaches
    // fetchStaffMessage's client.channels.fetch.
    const staleRefresh = refreshReviewCard(client as never, pickup.id);
    await Promise.resolve();

    // While it's stuck, staff commits an Edit Roster swap directly (what
    // handlePickTarget's swap branch does) and a newer refresh starts for
    // it -- its channels.fetch is pending at gates[1], same one-tick delay.
    new RosterSlotRepository(db).swapOccupants(slotA!.id, slotB!.id, true);
    const freshRefresh = refreshReviewCard(client as never, pickup.id);
    await Promise.resolve();

    // The newer, correct refresh resolves first and shows the swap.
    gates[1]!();
    await freshRefresh;

    // The older, now-stale refresh resolves after -- it must not overwrite
    // the card with the pre-swap occupants it originally read.
    gates[0]!();
    await staleRefresh;

    const after = new RosterSlotRepository(db).forPickup(pickup.id);
    const pickupAfter = new PickupRepository(db).byId(pickup.id)!;
    const [payload] = reviewMessage.edit.mock.calls.at(-1)! as [{ embeds: unknown[] }];
    expect(payload.embeds[0]).toEqual(
      renderReviewCard(pickupAfter, after, { withdrawnUserIds: new Set(), ineligibleUserIds: new Set() }),
    );
  });

  it('keeps the finished note when refreshReviewCard runs again after the pickup has finished', async () => {
    // codex review finding on PR #33 (P2): refreshReviewCard already disables
    // the buttons for a finished pickup, but it built renderReviewCard's
    // options without `finished: true` -- a refresh that started before
    // Finish completed (e.g. a reaction-triggered one still awaiting
    // Discord) would correctly redraw disabled controls but silently drop
    // the "this pickup is finished" note the same edit is supposed to add.
    const pickup = createRosterReadyPickup();
    new PickupRepository(db).transitionStatus(pickup.id, 'roster_ready', 'published');
    new PickupRepository(db).transitionStatus(pickup.id, 'published', 'finished');
    const { client, reviewMessage } = clientFor();
    new PickupRepository(db).setMessageIds(pickup.id, { reviewMessageId: reviewMessage.id });

    await refreshReviewCard(client as never, pickup.id);

    // 'Finished' (capitalized), not the lowercase 'finished' substring --
    // this pickup reached 'finished' via a raw transitionStatus call,
    // bypassing finishWithAttribution, so finishReason is null exactly like
    // a real pre-migration-013 legacy row. renderFinishedCard's null branch
    // says "attribution not recorded" (codex review finding on PR #51)
    // rather than the old always-'Automatically finished...' fallback this
    // test's lowercase check used to rely on.
    const [payload] = reviewMessage.edit.mock.calls.at(-1)! as [{ embeds: { title: string }[] }];
    expect(payload.embeds[0]!.title).toContain('Finished');
  });

  it('never overwrites an already-cancelled card, even mid-flight', async () => {
    // codex review finding on PR #39 (round 9): reordering evaluateRosterReady
    // (c4a78f0) only closed the gap up to its own two internal awaits --
    // refreshReviewCard's OWN eligibility/message-fetch awaits still leave a
    // window for a concurrent Cancel to land and write its own card first.
    // cancel.ts's writeCancelledMessages has no ticket coordination of its
    // own, and renderReviewCard has no cancelled-specific rendering at all,
    // so a refresh resuming afterward would silently replace the correct
    // "Cancelled" content with a stale "Pickup Ready" one.
    const pickup = createRosterReadyPickup();
    const { client, reviewMessage } = clientFor();
    new PickupRepository(db).setMessageIds(pickup.id, { reviewMessageId: reviewMessage.id });
    const typedClient = client as unknown as { channels: { fetch: (id: string) => Promise<unknown> } };
    const realChannelsFetch = typedClient.channels.fetch;
    let releaseGate: (() => void) | undefined;
    typedClient.channels.fetch = vi.fn(async (id: string) => {
      await new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      return realChannelsFetch(id);
    });

    // refreshReviewCard's own `await ineligibleRosterUserIds(...)` resolves
    // immediately (no eligibility role here) and suspends it once before it
    // ever reaches fetchStaffMessage's client.channels.fetch.
    const refresh = refreshReviewCard(client as never, pickup.id);
    await Promise.resolve();
    await vi.waitFor(() => expect(releaseGate).toBeDefined());

    new PickupRepository(db).transitionStatusFromAny(pickup.id, ['roster_ready'], 'cancelled');
    releaseGate!();
    await refresh;

    expect(reviewMessage.edit).not.toHaveBeenCalled();
  });

  it('retries the ready notification on a revisit of an already-roster_ready pickup, if the original attempt never ran', async () => {
    // codex review finding on PR #39 (round 9): a crash (or a rejected
    // refreshReviewCard) landing between the roster_ready transition and the
    // claim leaves ready_notified_at permanently null. This branch (an
    // evaluation reaching an already-roster_ready pickup, e.g. from a later
    // reaction) must retry the claim, not just refresh the card. The notice
    // itself is now a durable roster_ready notification scheduled through
    // the notification substrate (issue #36) -- see the Half-Shell PR #57
    // finding on the earlier ping-in-edit design, replaced above -- not a
    // ping folded into this edit, and not a DM.
    const pickup = createRosterReadyPickup();
    expect(new PickupRepository(db).byId(pickup.id)?.readyNotifiedAt).toBeNull();
    const { client, reviewMessage } = clientFor();
    new PickupRepository(db).setMessageIds(pickup.id, { reviewMessageId: reviewMessage.id });

    await evaluateRosterReady(client as never, pickup.id);

    expect(reviewMessage.edit).toHaveBeenCalled();
    const notification = new PickupNotificationRepository(db).byDedupeKey(`roster_ready:${pickup.id}`);
    expect(notification).not.toBeNull();
    expect(notification?.kind).toBe('roster_ready');
    expect(new PickupRepository(db).byId(pickup.id)?.readyNotifiedAt).not.toBeNull();
  });

  it('shows exactly one open seat, not a misleading shortage on every flex role, when raw counts look sufficient but matching still fails', async () => {
    const pickup = createOpenPickup();
    const signups = new SignupRepository(db);
    // Solo + Jungle need 4 seats between them but only 3 people qualify for
    // either; Mid/Support/Carry are filled cleanly. The matcher can only fill
    // 3 of those 4 flex seats -- the working roster shows the genuine single
    // open Jungle seat this leaves, not "both Solo and Jungle short" the way
    // raw per-role counts alone would suggest.
    for (const id of ['alice', 'bob', 'carol']) {
      signups.add(pickup.id, id, 'solo', 2);
      signups.add(pickup.id, id, 'jungle', 2);
    }
    for (const role of ['mid', 'support', 'carry'] as const) {
      signups.add(pickup.id, `${role}-a`, role, 2);
      signups.add(pickup.id, `${role}-b`, role, 2);
    }
    const { client, reviewMessage } = clientFor();
    new PickupRepository(db).setMessageIds(pickup.id, { reviewMessageId: reviewMessage.id });

    await evaluateRosterReady(client as never, pickup.id);

    expect(new PickupRepository(db).byId(pickup.id)?.status).toBe('open');
    const [payload] = reviewMessage.edit.mock.calls[0]! as [{ embeds: { description: string }[] }];
    expect(payload.embeds[0]!.description).toContain('9/10 seated');
    expect(payload.embeds[0]!.description).toContain('needs Jungle');
    expect(payload.embeds[0]!.description).not.toContain('needs Solo');
  });

  it("tells staff the eligibility role is broken, instead of showing readiness, when it no longer exists", async () => {
    const eligibilityRoleId = fakeId();
    const pickup = new PickupRepository(db).create({
      guildId,
      createdBy: staff.id,
      format: 'pickup_vs_pickup',
      startAt: Math.floor(Date.now() / 1000) + 3600,
      roleLimit: 2,
      eligibilityRoleIds: [eligibilityRoleId],
      ...spaceSnapshot(space),
    });
    new SignupRepository(db).add(pickup.id, 'someone', 'solo', 2);
    const reviewMessage = mockMessage();
    const reviewChannel = mockTextChannel({ messages: { [reviewMessage.id]: reviewMessage } });
    new PickupRepository(db).setMessageIds(pickup.id, { reviewMessageId: reviewMessage.id });

    const guildWithoutTheRole = mockGuild({ id: guildId, members: [], existingRoleIds: [] });
    const client = mockClient({
      channels: { [reviewChannelId]: reviewChannel },
      guilds: { [guildId]: guildWithoutTheRole },
    });

    await evaluateRosterReady(client as never, pickup.id);

    const [payload] = reviewMessage.edit.mock.calls[0]! as [{ embeds: { description: string }[] }];
    expect(payload.embeds[0]!.description).toContain('eligibility roles exist anymore');
    expect(payload.embeds[0]!.description).not.toContain('Readiness');
  });

  it("tells staff a lookup temporarily failed, not that nobody is eligible, when membership can't be checked", async () => {
    // codex review finding on PR #31 (eighth pass): resolveEligibleUserIds
    // swallows its own fetch failure into an empty Set, which previously
    // rendered identically to "genuinely 0 eligible players" -- staff must
    // see this is a transient error, not their signup pool actually being empty.
    const eligibilityRoleId = fakeId();
    const pickup = new PickupRepository(db).create({
      guildId,
      createdBy: staff.id,
      format: 'pickup_vs_pickup',
      startAt: Math.floor(Date.now() / 1000) + 3600,
      roleLimit: 2,
      eligibilityRoleIds: [eligibilityRoleId],
      ...spaceSnapshot(space),
    });
    new SignupRepository(db).add(pickup.id, 'someone', 'solo', 2);
    const reviewMessage = mockMessage();
    const reviewChannel = mockTextChannel({ messages: { [reviewMessage.id]: reviewMessage } });
    new PickupRepository(db).setMessageIds(pickup.id, { reviewMessageId: reviewMessage.id });

    // The role itself is readable (existingRoleIds includes it) -- only the
    // member lookup fails.
    const guild = mockGuild({ id: guildId, members: [], existingRoleIds: [eligibilityRoleId] });
    guild.members.fetch = vi.fn(async () => {
      throw new Error('simulated rate limit');
    }) as typeof guild.members.fetch;
    const client = mockClient({ channels: { [reviewChannelId]: reviewChannel }, guilds: { [guildId]: guild } });

    await evaluateRosterReady(client as never, pickup.id);

    const [payload] = reviewMessage.edit.mock.calls[0]! as [{ embeds: { description: string }[] }];
    expect(payload.embeds[0]!.description).toContain('temporary error');
    expect(payload.embeds[0]!.description).not.toContain('eligibility roles exist anymore');
    expect(payload.embeds[0]!.description).not.toContain('**Readiness**');
  });

  it('preserves a manually-placed seat when eligibility cannot be confirmed, rather than deleting it', async () => {
    // codex review finding on PR #39: eligibilityContext returns an
    // intentionally EMPTY eligibleRecords on a lookup failure (fail-closed
    // for new signups) -- pruning staff-assigned slots against that empty
    // set would wipe out every manual placement over a transient Discord
    // hiccup, with no way to bring them back once the row is gone.
    const eligibilityRoleId = fakeId();
    const pickup = new PickupRepository(db).create({
      guildId,
      createdBy: staff.id,
      format: 'pickup_vs_pickup',
      startAt: Math.floor(Date.now() / 1000) + 3600,
      roleLimit: 2,
      eligibilityRoleIds: [eligibilityRoleId],
      ...spaceSnapshot(space),
    });
    const signups = new SignupRepository(db);
    signups.add(pickup.id, 'manual-pick', 'jungle', 2);
    const slots = new RosterSlotRepository(db);
    slots.addFixedSlot(pickup.id, 'order', 'jungle', 'manual-pick');

    const reviewMessage = mockMessage();
    const reviewChannel = mockTextChannel({ messages: { [reviewMessage.id]: reviewMessage } });
    new PickupRepository(db).setMessageIds(pickup.id, { reviewMessageId: reviewMessage.id });

    const guild = mockGuild({ id: guildId, members: [], existingRoleIds: [eligibilityRoleId] });
    guild.members.fetch = vi.fn(async () => {
      throw new Error('simulated rate limit');
    }) as typeof guild.members.fetch;
    const client = mockClient({ channels: { [reviewChannelId]: reviewChannel }, guilds: { [guildId]: guild } });

    await evaluateRosterReady(client as never, pickup.id);

    const remaining = slots.forPickup(pickup.id);
    const manual = remaining.find((s) => s.userId === 'manual-pick');
    expect(manual).toBeDefined();
    expect(manual?.staffAssigned).toBe(true);
  });

  it('never prunes a staff-assigned seat once the pickup has left `open` -- the draft is frozen', async () => {
    // codex review finding on PR #39: currentFixedSlots' prune had no status
    // check at all. A slower evaluation resuming after a faster one already
    // froze the roster (or any other call reaching this pickup after
    // Publish) could delete a staff-assigned seat from an ALREADY-FROZEN
    // draft using a stale eligibility snapshot -- corrupting a review card
    // or published roster staff are already looking at.
    const pickup = createOpenPickup();
    const signups = new SignupRepository(db);
    signups.add(pickup.id, 'manual-pick', 'jungle', 2);
    const slots = new RosterSlotRepository(db);
    slots.addFixedSlot(pickup.id, 'order', 'jungle', 'manual-pick');

    // The pickup is roster_ready (frozen) and manual-pick has since
    // withdrawn -- they would fail an eligibility check performed now.
    new PickupRepository(db).transitionStatus(pickup.id, 'open', 'roster_ready');
    signups.remove(pickup.id, 'manual-pick', 'jungle');

    const { client } = clientFor();
    await currentWorkingRoster(client as never, new PickupRepository(db).byId(pickup.id)!);

    const remaining = slots.forPickup(pickup.id);
    expect(remaining.find((s) => s.userId === 'manual-pick')).toBeDefined();
  });

  it("tells staff a lookup temporarily failed, not that the role was deleted, when the role check itself fails", async () => {
    // codex review finding on PR #31 (tenth pass): eligibilityRoleExists's
    // own fetch failure was previously indistinguishable from a confirmed
    // deletion, sending staff to cancel and recreate a perfectly fine pickup.
    const eligibilityRoleId = fakeId();
    const pickup = new PickupRepository(db).create({
      guildId,
      createdBy: staff.id,
      format: 'pickup_vs_pickup',
      startAt: Math.floor(Date.now() / 1000) + 3600,
      roleLimit: 2,
      eligibilityRoleIds: [eligibilityRoleId],
      ...spaceSnapshot(space),
    });
    new SignupRepository(db).add(pickup.id, 'someone', 'solo', 2);
    const reviewMessage = mockMessage();
    const reviewChannel = mockTextChannel({ messages: { [reviewMessage.id]: reviewMessage } });
    new PickupRepository(db).setMessageIds(pickup.id, { reviewMessageId: reviewMessage.id });

    // The member lookup would succeed fine -- only the role check fails.
    const guild = mockGuild({ id: guildId, members: [], existingRoleIds: [eligibilityRoleId] });
    guild.roles.fetch = vi.fn(async () => {
      throw new Error('simulated rate limit');
    }) as typeof guild.roles.fetch;
    const client = mockClient({ channels: { [reviewChannelId]: reviewChannel }, guilds: { [guildId]: guild } });

    await evaluateRosterReady(client as never, pickup.id);

    const [payload] = reviewMessage.edit.mock.calls[0]! as [{ embeds: { description: string }[] }];
    expect(payload.embeds[0]!.description).toContain('temporary error');
    expect(payload.embeds[0]!.description).not.toContain('eligibility roles exist anymore');
    expect(payload.embeds[0]!.description).not.toContain('**Readiness**');
  });

  it('transitions to roster_ready, writes the draft, and posts the review card once the pool is feasible', async () => {
    const pickup = createOpenPickup();
    signUpEnoughForPickupVsPickup(pickup.id);
    const { client, reviewMessage } = clientFor();
    new PickupRepository(db).setMessageIds(pickup.id, { reviewMessageId: reviewMessage.id });

    await evaluateRosterReady(client as never, pickup.id);

    expect(new PickupRepository(db).byId(pickup.id)?.status).toBe('roster_ready');
    expect(new RosterSlotRepository(db).forPickup(pickup.id)).toHaveLength(10);
    expect(reviewMessage.edit).toHaveBeenCalled();

    // issue #35: freezing the roster records the same working_roster_generated
    // event as any other automatic recompute -- there is no separate "became
    // ready" event type in this first phase, see PickupEventType.
    const events = new PickupEventRepository(db)
      .forPickup(pickup.id)
      .filter((e) => e.eventType === 'working_roster_generated');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ actorUserId: null, payload: { complete: true } });

    // codex review finding on PR #42: the payload must carry the actual
    // generated assignments, not just a count -- replaceWorkingRoster deletes
    // and recreates the automatic rows on every call, so the CURRENT
    // roster_slots table alone can't answer "who was seated here at THIS
    // generation" once a later regeneration or Shuffle overwrites it.
    const payload = events[0]!.payload as { slots: { team: string; role: string; userId: string }[] };
    expect(payload.slots).toHaveLength(10);
    expect(payload.slots.map((s) => s.userId).sort()).toEqual(
      new RosterSlotRepository(db).forPickup(pickup.id).map((s) => s.userId).sort(),
    );
  });

  it('rolls back the readiness transition entirely if persisting the frozen roster fails', async () => {
    // codex review finding on PR #42: the open -> roster_ready transition
    // used to commit as its own separate statement, before the slot
    // replacement and audit event that describe it. A crash or a thrown
    // error landing in between used to leave the pickup stuck roster_ready
    // with the working roster never actually persisted and no event
    // describing what happened -- with no future evaluateRosterReady call
    // ever retrying it, since an already-roster_ready pickup takes the
    // branch that only redraws the card, never regenerates the roster.
    const pickup = createOpenPickup();
    signUpEnoughForPickupVsPickup(pickup.id);
    const { client } = clientFor();
    vi.spyOn(RosterSlotRepository.prototype, 'replaceWorkingRoster').mockImplementation(() => {
      throw new Error('simulated database failure');
    });

    await expect(evaluateRosterReady(client as never, pickup.id)).rejects.toThrow('simulated database failure');
    vi.restoreAllMocks();

    expect(new PickupRepository(db).byId(pickup.id)?.status).toBe('open');
    expect(new RosterSlotRepository(db).forPickup(pickup.id)).toHaveLength(0);
    expect(new PickupEventRepository(db).forPickup(pickup.id)).toHaveLength(0);
  });

  it('records every reaction but only rosters current members of the optional eligibility role', async () => {
    const eligibilityRoleId = fakeId();
    const pickup = new PickupRepository(db).create({
      guildId,
      createdBy: staff.id,
      format: 'pickup_vs_pickup',
      startAt: Math.floor(Date.now() / 1000) + 3600,
      roleLimit: 2,
      eligibilityRoleIds: [eligibilityRoleId],
      ...spaceSnapshot(space),
    });
    signUpEnoughForPickupVsPickup(pickup.id);
    const userIds = new SignupRepository(db).forPickup(pickup.id).map((signup) => signup.userId);
    const reviewMessage = mockMessage();
    const reviewChannel = mockTextChannel({ messages: { [reviewMessage.id]: reviewMessage } });
    new PickupRepository(db).setMessageIds(pickup.id, { reviewMessageId: reviewMessage.id });

    const oneIneligibleGuild = mockGuild({
      id: guildId,
      members: userIds.map((id, index) => mockMember({ id, roleIds: index === 0 ? [] : [eligibilityRoleId] })),
    });
    const firstClient = mockClient({
      channels: { [reviewChannelId]: reviewChannel },
      guilds: { [guildId]: oneIneligibleGuild },
    });
    await evaluateRosterReady(firstClient as never, pickup.id);
    expect(new PickupRepository(db).byId(pickup.id)?.status).toBe('open');

    const allEligibleGuild = mockGuild({
      id: guildId,
      members: userIds.map((id) => mockMember({ id, roleIds: [eligibilityRoleId] })),
    });
    const secondClient = mockClient({
      channels: { [reviewChannelId]: reviewChannel },
      guilds: { [guildId]: allEligibleGuild },
    });
    await evaluateRosterReady(secondClient as never, pickup.id);
    expect(new PickupRepository(db).byId(pickup.id)?.status).toBe('roster_ready');
  });

  it('only one of two concurrent evaluations posts the review card', async () => {
    const pickup = createOpenPickup();
    signUpEnoughForPickupVsPickup(pickup.id);
    const { client, reviewMessage } = clientFor();
    new PickupRepository(db).setMessageIds(pickup.id, { reviewMessageId: reviewMessage.id });

    await Promise.all([
      evaluateRosterReady(client as never, pickup.id),
      evaluateRosterReady(client as never, pickup.id),
    ]);

    expect(new PickupRepository(db).byId(pickup.id)?.status).toBe('roster_ready');
    expect(new RosterSlotRepository(db).forPickup(pickup.id)).toHaveLength(10);
  });

  it('prunes a manually-placed seat whose occupant withdrew, instead of freezing an invalid roster', async () => {
    // codex review finding on PR #39: a staff-assigned slot used to stay
    // pinned as "filled" forever once placed, even after its occupant
    // withdrew every signup -- generateWorkingRoster would keep counting the
    // pickup complete around them, and the stale row's own UNIQUE(pickup_id,
    // team, role) constraint would refuse the location to anyone else.
    const pickup = createOpenPickup();
    const signups = new SignupRepository(db);
    signups.add(pickup.id, 'manual-pick', 'jungle', 2);
    const slots = new RosterSlotRepository(db);
    slots.addFixedSlot(pickup.id, 'order', 'jungle', 'manual-pick');

    signups.remove(pickup.id, 'manual-pick', 'jungle');

    const { client, reviewMessage } = clientFor();
    new PickupRepository(db).setMessageIds(pickup.id, { reviewMessageId: reviewMessage.id });
    await evaluateRosterReady(client as never, pickup.id);

    const remaining = slots.forPickup(pickup.id);
    expect(remaining.find((s) => s.userId === 'manual-pick')).toBeUndefined();
    expect(new PickupRepository(db).byId(pickup.id)?.status).toBe('open');

    // codex review finding on PR #42: pruneAndReadFixedSlots already deleted
    // the stale fixed seat before the audit event was recorded -- the event's
    // payload must reflect that vacancy (by simply no longer listing it among
    // `slots`), not just the automatic portion of the roster, or the history
    // could never show that this location became empty because of a prune
    // rather than never having been filled at all.
    const events = new PickupEventRepository(db)
      .forPickup(pickup.id)
      .filter((e) => e.eventType === 'working_roster_generated');
    expect(events.length).toBeGreaterThan(0);
    const payload = events[events.length - 1]!.payload as { slots: { userId: string }[] };
    expect(payload.slots.find((s) => s.userId === 'manual-pick')).toBeUndefined();
  });

  it('records the prune as its own atomic event even when the later card write never happens', async () => {
    // codex review finding on PR #42, round 4: pruneAndReadFixedSlots' DELETE
    // used to run as its own already-committed statement, well before
    // whatever eventually called recordWorkingRosterGenerated (writeControlCard's
    // own fetchStaffMessage is a real Discord API call sitting in between). A
    // crash, or simply no staff message existing for this pickup, could leave
    // a seat permanently pruned from the database with no event ever
    // describing why. No reviewMessageId is set here on purpose, so
    // writeControlCard bails out at fetchStaffMessage before it ever reaches
    // its own recordWorkingRosterGenerated call -- the prune's own event must
    // still exist regardless.
    const pickup = createOpenPickup();
    const signups = new SignupRepository(db);
    signups.add(pickup.id, 'manual-pick', 'jungle', 2);
    const slots = new RosterSlotRepository(db);
    slots.addFixedSlot(pickup.id, 'order', 'jungle', 'manual-pick');
    signups.remove(pickup.id, 'manual-pick', 'jungle');

    const { client } = clientFor(); // no reviewMessageId set on the pickup
    await evaluateRosterReady(client as never, pickup.id);

    expect(slots.forPickup(pickup.id).find((s) => s.userId === 'manual-pick')).toBeUndefined();

    const events = new PickupEventRepository(db)
      .forPickup(pickup.id)
      .filter((e) => e.eventType === 'working_roster_generated');
    const prunedEvent = events.find((e) => (e.payload as { prunedStaleFixedSlots?: boolean }).prunedStaleFixedSlots);
    expect(prunedEvent).toBeDefined();
  });

  it('does not let a stale, superseded evaluation prune a currently-valid seat while the pickup stays open', async () => {
    // codex review finding on PR #39 (round 5): the round-4 fix only guarded
    // the prune with a status check, which protects a FROZEN pickup but not
    // this case -- the pickup remains `open` throughout. The ticket-freshness
    // check used to sit AFTER the prune (and only on the roster-complete
    // branch), so an older evaluation resuming with a stale eligibility
    // snapshot could still delete a seat that a newer, already-landed
    // evaluation correctly sees as valid, even on the roster-INCOMPLETE
    // branch that never used to reach a ticket check at all.
    const eligibilityRoleId = fakeId();
    const pickup = new PickupRepository(db).create({
      guildId,
      createdBy: staff.id,
      format: 'pickup_vs_pickup',
      startAt: Math.floor(Date.now() / 1000) + 3600,
      roleLimit: 2,
      eligibilityRoleIds: [eligibilityRoleId],
      ...spaceSnapshot(space),
    });
    // manual-pick signs up BEFORE the fixed slot is added, so addFixedSlot's
    // own withdrawn-signup check passes and the seat actually gets created.
    new SignupRepository(db).add(pickup.id, 'manual-pick', 'jungle', 2);
    const slots = new RosterSlotRepository(db);
    slots.addFixedSlot(pickup.id, 'order', 'jungle', 'manual-pick');
    const reviewMessage = mockMessage();
    const reviewChannel = mockTextChannel({ messages: { [reviewMessage.id]: reviewMessage } });
    new PickupRepository(db).setMessageIds(pickup.id, { reviewMessageId: reviewMessage.id });

    // Two DIFFERENT guild snapshots -- one per evaluation's client.guilds.fetch
    // call, selected by resolution order below, not invocation order. The
    // OLDER evaluation resolves against `staleGuild`, where manual-pick does
    // NOT hold the eligibility role (e.g. it was revoked and re-granted
    // between the two lookups); the NEWER evaluation resolves against
    // `freshGuild`, where they do.
    const staleGuild = mockGuild({ id: guildId, members: [mockMember({ id: 'manual-pick', roleIds: [] })] });
    const freshGuild = mockGuild({
      id: guildId,
      members: [mockMember({ id: 'manual-pick', roleIds: [eligibilityRoleId] })],
    });
    const guildsByGateIndex = [staleGuild, freshGuild];
    const client = mockClient({ channels: { [reviewChannelId]: reviewChannel } }) as {
      guilds: { fetch: (id: string) => Promise<unknown> };
    };

    const gates: Array<() => void> = [];
    client.guilds.fetch = vi.fn(async () => {
      const index = gates.length;
      await new Promise<void>((resolve) => {
        gates[index] = resolve;
      });
      return guildsByGateIndex[index];
    });

    // The OLDER evaluation (ticket 1) starts first -- its lookup is now
    // pending at gates[0], which will resolve against staleGuild.
    const staleEvaluation = evaluateRosterReady(client as never, pickup.id);

    // The NEWER evaluation (ticket 2) starts next -- its lookup is pending at
    // gates[1], which will resolve against freshGuild.
    const freshEvaluation = evaluateRosterReady(client as never, pickup.id);

    // The newer, correct evaluation resolves first and lands its (correct)
    // conclusion that manual-pick's seat is still valid.
    gates[1]!();
    await freshEvaluation;
    expect(slots.forPickup(pickup.id).find((s) => s.userId === 'manual-pick')).toBeDefined();

    // The older, now-superseded evaluation resolves after. Its stale snapshot
    // sees manual-pick as ineligible and would prune their seat if allowed to
    // run -- it must defer instead of acting on outdated data.
    gates[0]!();
    await staleEvaluation;

    const remaining = slots.forPickup(pickup.id);
    expect(remaining.find((s) => s.userId === 'manual-pick')).toBeDefined();
    expect(remaining.find((s) => s.userId === 'manual-pick')?.staffAssigned).toBe(true);
  });

  it('currentWorkingRoster prunes a stale fixed occupant so a waiting eligible player can reclaim the seat', async () => {
    // codex review finding on PR #39 (round 14, posted after merge): a
    // manually-seated player who lost eligibility (here, by withdrawing)
    // without any OTHER reaction ever changing leaves their stale row
    // sitting untouched in roster_slots forever -- nothing else
    // re-evaluates on that alone. Round 5's original fix made
    // currentWorkingRoster a pure, unconditional read specifically to avoid
    // a destructive-write race, but that meant the Seat Player picker built
    // from it kept advertising this location as permanently filled, with no
    // way for staff to ever reclaim it short of an unrelated signup event.
    // currentWorkingRoster now draws a ticket and prunes only while still
    // holding the latest one for this pickup -- see its own doc comment.
    const pickup = createOpenPickup();
    const signups = new SignupRepository(db);
    signups.add(pickup.id, 'manual-pick', 'jungle', 2);
    const slots = new RosterSlotRepository(db);
    slots.addFixedSlot(pickup.id, 'order', 'jungle', 'manual-pick');
    signups.remove(pickup.id, 'manual-pick', 'jungle');

    const { client } = clientFor();
    const result = await currentWorkingRoster(client as never, new PickupRepository(db).byId(pickup.id)!);

    expect(result.fixedSlots.find((s) => s.userId === 'manual-pick')).toBeUndefined();
    const remaining = slots.forPickup(pickup.id);
    expect(remaining.find((s) => s.userId === 'manual-pick')).toBeUndefined();
  });

  it('does not orphan an in-flight reaction-triggered evaluation when Seat Player supersedes its ticket', async () => {
    // codex review finding on PR #41 (round 15): the round-14 fix made
    // currentWorkingRoster draw its OWN ticket from the SAME controlCardTicket
    // pool evaluateRosterReady relies on to know whether it's still the most
    // recent evaluation. A reaction-triggered evaluateRosterReady mid-flight
    // could have its ticket silently superseded by a staff member merely
    // OPENING Seat Player -- the reaction's evaluation would correctly see
    // itself superseded and defer, trusting "the newer ticket holder will
    // finish the job," but the newer ticket holder was just a passive read
    // that never redrew the card or completed the roster. currentWorkingRoster
    // now delegates to evaluateRosterReady itself instead of drawing a
    // competing ticket, so whichever call ends up holding the latest ticket
    // is ALWAYS a full evaluation that completes its own responsibilities --
    // nothing can be silently dropped regardless of which one wins.
    const eligibilityRoleId = fakeId();
    const pickup = new PickupRepository(db).create({
      guildId,
      createdBy: staff.id,
      format: 'pickup_vs_pickup',
      startAt: Math.floor(Date.now() / 1000) + 3600,
      roleLimit: 2,
      eligibilityRoleIds: [eligibilityRoleId],
      ...spaceSnapshot(space),
    });
    signUpEnoughForPickupVsPickup(pickup.id);
    const userIds = new SignupRepository(db).forPickup(pickup.id).map((s) => s.userId);
    const reviewMessage = mockMessage();
    const reviewChannel = mockTextChannel({ messages: { [reviewMessage.id]: reviewMessage } });
    new PickupRepository(db).setMessageIds(pickup.id, { reviewMessageId: reviewMessage.id });

    const guild = mockGuild({
      id: guildId,
      members: userIds.map((id) => mockMember({ id, roleIds: [eligibilityRoleId] })),
    });
    const client = mockClient({
      channels: { [reviewChannelId]: reviewChannel },
      guilds: { [guildId]: guild },
    }) as { guilds: { fetch: (id: string) => Promise<unknown> } };
    // Only the first TWO guilds.fetch calls matter to this race (the
    // reaction's own evaluation, then Seat Player's superseding one) --
    // currentWorkingRoster makes further calls afterward (its internal
    // evaluateRosterReady's own refreshReviewCard, then its own extra read)
    // that this test doesn't need to control; let those resolve immediately
    // rather than creating more indefinitely-pending gates.
    const gates: Array<() => void> = [];
    let guildsFetchCalls = 0;
    const realGuildsFetch = client.guilds.fetch;
    client.guilds.fetch = vi.fn(async (id: string) => {
      const index = guildsFetchCalls++;
      if (index < 2) {
        await new Promise<void>((resolve) => {
          gates[index] = resolve;
        });
      }
      return realGuildsFetch(id);
    });

    // A reaction lands, starting an evaluation -- its lookup is pending at
    // gates[0].
    const reactionEvaluation = evaluateRosterReady(client as never, pickup.id);
    await vi.waitFor(() => expect(gates[0]).toBeDefined());

    // Before it resolves, staff opens Seat Player, which calls
    // currentWorkingRoster -- its own internal evaluateRosterReady draws a
    // NEWER ticket, superseding the reaction's. Its lookup is pending at
    // gates[1].
    const seatPlayerRead = currentWorkingRoster(client as never, new PickupRepository(db).byId(pickup.id)!);
    await vi.waitFor(() => expect(gates[1]).toBeDefined());

    // Seat Player's own evaluation resolves first and, holding the latest
    // ticket, completes the whole job itself: freezing the roster.
    gates[1]!();
    await seatPlayerRead;
    expect(new PickupRepository(db).byId(pickup.id)?.status).toBe('roster_ready');
    expect(new RosterSlotRepository(db).forPickup(pickup.id)).toHaveLength(10);
    expect(reviewMessage.edit).toHaveBeenCalled();

    // The original reaction's evaluation resolves after, sees itself
    // superseded, and defers -- it must not need to do anything further,
    // because the roster is ALREADY correctly frozen.
    gates[0]!();
    await reactionEvaluation;
    expect(new PickupRepository(db).byId(pickup.id)?.status).toBe('roster_ready');
  });

  it('schedules a durable roster_ready notification instead of pinging in the card edit', async () => {
    // Half-Shell review finding on PR #57 (blocking): Discord does not
    // generate a mention notification when a mention is introduced through a
    // message edit -- only a brand-new send genuinely notifies. So the
    // creator ping can no longer live in this same review-card edit (an
    // earlier version of this feature put it there, and it silently never
    // notified anyone). It's now scheduled through the durable notification
    // substrate (issue #36) as its own transient message instead, which is
    // also what supplies the link back to the card that the old DM lacked.
    const pickup = createOpenPickup();
    signUpEnoughForPickupVsPickup(pickup.id);
    const { client, reviewMessage } = clientFor();
    new PickupRepository(db).setMessageIds(pickup.id, { reviewMessageId: reviewMessage.id });

    await evaluateRosterReady(client as never, pickup.id);

    // The card edit itself carries no mention -- it's a plain redraw.
    expect(reviewMessage.edit).toHaveBeenCalled();
    const [payload] = reviewMessage.edit.mock.calls.at(-1)! as [
      { content: string; embeds: unknown[]; allowedMentions: { users?: string[] } },
    ];
    expect(payload.content).toBe('');
    expect(payload.embeds).toHaveLength(1);

    // A one-time roster_ready notification was scheduled for delivery as its
    // own message instead.
    const notification = new PickupNotificationRepository(db).byDedupeKey(`roster_ready:${pickup.id}`);
    expect(notification).not.toBeNull();
    expect(notification?.kind).toBe('roster_ready');
    expect(notification?.channelId).toBe(pickup.reviewChannelId);
    expect(new PickupRepository(db).byId(pickup.id)?.readyNotifiedAt).not.toBeNull();
  });

  it('does not ping the creator once the pickup has already moved past roster_ready', async () => {
    // codex review finding on PR #39: the notice must not tell the creator
    // their pickup is "ready for staff review" after it's already been
    // cancelled out from under them in the gap before this call gets around
    // to writing the card. Simulates that gap by gating the review card
    // refresh's own Discord channel fetch and cancelling the pickup while
    // it's pending. cancel.ts's writeCancelledMessages owns the message
    // from that point on -- refreshReviewCard's own fresh status re-read
    // (see its doc comment) makes it bail out with no edit at all, so
    // neither the stale "Ready" shape nor the ping ever lands.
    const pickup = createOpenPickup();
    signUpEnoughForPickupVsPickup(pickup.id);
    const { client, reviewMessage } = clientFor();
    new PickupRepository(db).setMessageIds(pickup.id, { reviewMessageId: reviewMessage.id });
    const typedClient = client as unknown as { channels: { fetch: (id: string) => Promise<unknown> } };

    let releaseGate: (() => void) | undefined;
    const realChannelsFetch = typedClient.channels.fetch;
    typedClient.channels.fetch = vi.fn(async (id: string) => {
      await new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      return realChannelsFetch(id);
    });

    const evaluation = evaluateRosterReady(client as never, pickup.id);
    await vi.waitFor(() => expect(releaseGate).toBeDefined());
    new PickupRepository(db).transitionStatusFromAny(pickup.id, ['roster_ready'], 'cancelled');
    releaseGate!();
    await evaluation;

    expect(reviewMessage.edit).not.toHaveBeenCalled();
    expect(new PickupRepository(db).byId(pickup.id)?.readyNotifiedAt).toBeNull();
  });

  it('does not freeze a fully staff-assigned roster when eligibility cannot be confirmed this round', async () => {
    // codex review finding on PR #39 (round 8): a working roster filled
    // ENTIRELY by staff-assigned seats reads as `working.complete` from
    // fixedSlots alone -- eligibleRecords contributes nothing to that either
    // way, since it's the intentionally empty fail-closed set
    // eligibilityContext returns on a lookup failure, and fixedSlots is
    // deliberately preserved as-is (not pruned) in that state. Freezing on
    // that would post a roster and DM the creator "ready for review" without
    // ever actually confirming anyone's eligibility this round.
    const eligibilityRoleId = fakeId();
    const pickup = new PickupRepository(db).create({
      guildId,
      createdBy: staff.id,
      format: 'pickup_vs_pickup',
      startAt: Math.floor(Date.now() / 1000) + 3600,
      roleLimit: 2,
      eligibilityRoleIds: [eligibilityRoleId],
      ...spaceSnapshot(space),
    });
    const signups = new SignupRepository(db);
    const slots = new RosterSlotRepository(db);
    for (const team of ['order', 'chaos'] as const) {
      for (const role of ['solo', 'jungle', 'mid', 'support', 'carry'] as const) {
        const userId = `${team}-${role}`;
        signups.add(pickup.id, userId, role, 2);
        slots.addFixedSlot(pickup.id, team, role, userId);
      }
    }
    const reviewMessage = mockMessage();
    const reviewChannel = mockTextChannel({ messages: { [reviewMessage.id]: reviewMessage } });
    new PickupRepository(db).setMessageIds(pickup.id, { reviewMessageId: reviewMessage.id });

    const guild = mockGuild({ id: guildId, members: [], existingRoleIds: [eligibilityRoleId] });
    guild.members.fetch = vi.fn(async () => {
      throw new Error('simulated rate limit');
    }) as typeof guild.members.fetch;
    const client = mockClient({ channels: { [reviewChannelId]: reviewChannel }, guilds: { [guildId]: guild } });

    await evaluateRosterReady(client as never, pickup.id);

    expect(new PickupRepository(db).byId(pickup.id)?.status).toBe('open');
    expect(slots.forPickup(pickup.id)).toHaveLength(10);
    const [payload] = reviewMessage.edit.mock.calls[0]! as [{ embeds: { description: string }[] }];
    expect(payload.embeds[0]!.description).toContain('temporary error');
  });
});

describe('refreshReviewCard -- published/finished card branching (issue #37)', () => {
  function buttonLabels(payload: { components: unknown[] }): string[] {
    return payload.components.flatMap((row) => {
      const json = (row as { toJSON: () => { components: { label?: string }[] } }).toJSON();
      return json.components.map((c) => c.label).filter((label): label is string => Boolean(label));
    });
  }

  it('shows the compact published card with only Finish once every seat is healthy', async () => {
    const pickup = createPublishedPickup();
    const { client, reviewMessage } = clientFor();
    new PickupRepository(db).setMessageIds(pickup.id, { reviewMessageId: reviewMessage.id });

    await refreshReviewCard(client as never, pickup.id);

    const [payload] = reviewMessage.edit.mock.calls.at(-1)! as [
      { embeds: { title: string }[]; components: unknown[] },
    ];
    expect(payload.embeds[0]!.title).toContain('Pickup Published');
    expect(payload.embeds[0]!.title).not.toContain('Replacement Needed');
    const labels = buttonLabels(payload);
    expect(labels).toContain('Finish');
    expect(labels).not.toContain('Swap');
  });

  it('shows the expanded card with Swap and Finish once a seat needs a replacement', async () => {
    const pickup = createPublishedPickup();
    const slot = new RosterSlotRepository(db).forPickup(pickup.id)[0]!;
    new RosterSlotRepository(db).markReplacementNeeded(slot.id, slot.userId);
    const { client, reviewMessage } = clientFor();
    new PickupRepository(db).setMessageIds(pickup.id, { reviewMessageId: reviewMessage.id });

    await refreshReviewCard(client as never, pickup.id);

    const [payload] = reviewMessage.edit.mock.calls.at(-1)! as [
      { embeds: { title: string }[]; components: unknown[] },
    ];
    expect(payload.embeds[0]!.title).toContain('Replacement Needed');
    const labels = buttonLabels(payload);
    expect(labels).toContain('Swap');
    expect(labels).toContain('Finish');
  });

  it('shows the finished card with no mutation controls once the pickup is finished', async () => {
    const pickup = createPublishedPickup();
    new PickupRepository(db).finishWithAttribution(pickup.id, 'staff-1', 'manual');
    const { client, reviewMessage } = clientFor();
    new PickupRepository(db).setMessageIds(pickup.id, { reviewMessageId: reviewMessage.id });

    await refreshReviewCard(client as never, pickup.id);

    const [payload] = reviewMessage.edit.mock.calls.at(-1)! as [
      { embeds: { title: string; description: string }[]; components: unknown[] },
    ];
    expect(payload.embeds[0]!.title).toContain('Pickup Finished');
    expect(payload.embeds[0]!.description).toContain('Finished by <@staff-1>');
    expect(buttonLabels(payload)).toEqual([]);
  });
});

describe('handleReviewComponent', () => {
  it('refuses an unauthorized coordinator', async () => {
    const unauthorized = mockMember({ roleIds: [] });
    const pickup = createRosterReadyPickup();
    const interaction = mockComponentInteraction({ guildId, member: unauthorized, userId: unauthorized.id });
    await handleReviewComponent(interaction, { action: 'sh', pickupId: pickup.id, args: [String(pickup.version)] });

    expect(interaction.reply).toHaveBeenCalledWith(expect.objectContaining({ content: UNAUTHORIZED_MESSAGE }));
  });

  it('refuses a later Edit Roster commit even though an earlier step in this same flow was authorized -- access re-checked every step, not cached', async () => {
    // issue #35 scenario 5: "every state-changing entry and continuation
    // must re-read the space's current authorized roles." The router
    // re-runs authorize() before every single action, not just the first --
    // this proves a revocation between the entry click and the commit takes
    // effect immediately.
    const pickup = createRosterReadyPickup();
    const slots = new RosterSlotRepository(db).forPickup(pickup.id);
    const source = slots[0]!;
    const target = slots[1]!;
    const before = source.userId;
    const { reviewMessage } = clientFor();
    new PickupRepository(db).setMessageIds(pickup.id, { reviewMessageId: reviewMessage.id });

    const openInteraction = mockComponentInteraction({ guildId, member: staff, userId: staff.id, message: reviewMessage });
    await handleReviewComponent(openInteraction, { action: 'er', pickupId: pickup.id, args: [String(pickup.version)] });
    expect(openInteraction.reply).toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringContaining('Edit Roster') }));

    const revoked = mockMember({ id: staff.id, roleIds: [] });
    const commitInteraction = mockComponentInteraction({
      guildId, member: revoked, userId: revoked.id, kind: 'string-select', values: [String(target.id)],
    });
    await handleReviewComponent(commitInteraction, {
      action: 'ept', pickupId: pickup.id, args: [String(pickup.version), 'role', String(source.id)],
    });

    expect(commitInteraction.reply).toHaveBeenCalledWith(expect.objectContaining({ content: UNAUTHORIZED_MESSAGE }));
    expect(new RosterSlotRepository(db).byId(source.id)!.userId).toBe(before);
    expect(new PickupEventRepository(db).forPickup(pickup.id)).toHaveLength(0);
  });

  it('reports a missing pickup', async () => {
    const interaction = mockComponentInteraction({ guildId, member: staff, userId: staff.id });
    await handleReviewComponent(interaction, { action: 'sh', pickupId: 999999, args: ['0'] });

    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: 'That pickup no longer exists.' }),
    );
  });

  it('does nothing for an action it does not recognize', async () => {
    const pickup = createRosterReadyPickup();
    const interaction = mockComponentInteraction({ guildId, member: staff, userId: staff.id });
    await handleReviewComponent(interaction, { action: 'zz', pickupId: pickup.id, args: [] });

    expect(interaction.reply).not.toHaveBeenCalled();
    expect(interaction.update).not.toHaveBeenCalled();
  });

  it('reports a mutation failure without changing the roster, replying (not yet acknowledged)', async () => {
    const pickup = createRosterReadyPickup();
    const before = new RosterSlotRepository(db).forPickup(pickup.id);
    const slotId = before[0]!.id;
    // handlePickTarget reads the source slot BEFORE deferring -- unlike most of
    // this file's actions, which defer first -- so this is the one path that
    // can exercise the "not yet acknowledged" branch of the outer catch.
    vi.spyOn(RosterSlotRepository.prototype, 'byId').mockImplementation(() => {
      throw new Error('simulated database failure');
    });

    const interaction = mockComponentInteraction({
      guildId, member: staff, userId: staff.id, kind: 'string-select', values: ['999'],
    });
    await handleReviewComponent(interaction, {
      action: 'ept', pickupId: pickup.id, args: [String(pickup.version), 'role', String(slotId)],
    });

    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining('Something went wrong') }),
    );
    vi.restoreAllMocks();
    expect(new RosterSlotRepository(db).forPickup(pickup.id)).toEqual(before);
  });

  it('reports a mutation failure via followUp once the interaction is already deferred', async () => {
    const pickup = createRosterReadyPickup();
    vi.spyOn(RosterSlotRepository.prototype, 'forPickup').mockImplementation(() => {
      throw new Error('simulated database failure');
    });

    const interaction = mockComponentInteraction({ guildId, member: staff, userId: staff.id, deferred: true });
    await handleReviewComponent(interaction, { action: 'esw', pickupId: pickup.id, args: [String(pickup.version)] });

    expect(interaction.followUp).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining('Something went wrong') }),
    );
    expect(interaction.reply).not.toHaveBeenCalled();
  });

  describe('draft-state guard (requireEditableDraft)', () => {
    it('refuses Shuffle on a pickup with no draft yet', async () => {
      const pickup = createOpenPickup();
      const interaction = mockComponentInteraction({
        guildId, member: staff, userId: staff.id, message: reviewMessageFor(pickup),
      });
      await handleReviewComponent(interaction, { action: 'sh', pickupId: pickup.id, args: ['0'] });

      expect(interaction.reply).toHaveBeenCalledWith(
        expect.objectContaining({ content: expect.stringContaining('no roster draft') }),
      );
    });

    it('refuses Shuffle on an already-published pickup, pointing at Replace Player', async () => {
      const pickup = createRosterReadyPickup();
      new PickupRepository(db).transitionStatus(pickup.id, 'roster_ready', 'published');
      const interaction = mockComponentInteraction({
        guildId, member: staff, userId: staff.id, message: reviewMessageFor(pickup),
      });
      await handleReviewComponent(interaction, { action: 'sh', pickupId: pickup.id, args: [String(pickup.version)] });

      expect(interaction.reply).toHaveBeenCalledWith(
        expect.objectContaining({ content: expect.stringContaining('Replace Player') }),
      );
    });

    it('refuses Shuffle on a finished pickup with its own message', async () => {
      const pickup = createRosterReadyPickup();
      new PickupRepository(db).transitionStatus(pickup.id, 'roster_ready', 'published');
      new PickupRepository(db).transitionStatus(pickup.id, 'published', 'finished');
      const interaction = mockComponentInteraction({
        guildId, member: staff, userId: staff.id, message: reviewMessageFor(pickup),
      });
      await handleReviewComponent(interaction, { action: 'sh', pickupId: pickup.id, args: [String(pickup.version)] });

      expect(interaction.reply).toHaveBeenCalledWith(
        expect.objectContaining({ content: 'This pickup has already finished.' }),
      );
    });

    it('refuses a click from a message that is not the current staff card, without mutating anything', async () => {
      // issue #35: canonical-message-ID binding. Shuffle lives directly on
      // the persistent staff review card -- a click attributed to any OTHER
      // message must be refused before it can do anything.
      const pickup = createRosterReadyPickup();
      const before = new RosterSlotRepository(db).forPickup(pickup.id);
      const interaction = mockComponentInteraction({
        guildId, member: staff, userId: staff.id, message: mockMessage({ id: fakeId() }),
      });
      await handleReviewComponent(interaction, { action: 'sh', pickupId: pickup.id, args: [String(pickup.version)] });

      expect(interaction.reply).toHaveBeenCalledWith(
        expect.objectContaining({ content: expect.stringContaining('not on the current message') }),
      );
      expect(new RosterSlotRepository(db).forPickup(pickup.id)).toEqual(before);
    });
  });

  describe('staleness (isStale)', () => {
    it('refuses a click made against an outdated version and refreshes the card', async () => {
      const pickup = createRosterReadyPickup();
      const { client, reviewMessage } = clientFor();
      new PickupRepository(db).setMessageIds(pickup.id, { reviewMessageId: reviewMessage.id });
      // codex review finding on PR #47: bump the PERSISTED version so the
      // component (still carrying its original, now-outdated version) is
      // genuinely stale -- encoding pickup.version + 1 instead tests a
      // component from an impossible future, which would pass even against
      // a broken isStale that only rejects `expected > current`.
      new PickupRepository(db).bumpVersion(pickup.id, pickup.version);

      const interaction = mockComponentInteraction({
        guildId, member: staff, userId: staff.id, client, message: reviewMessage,
      });
      await handleReviewComponent(interaction, {
        action: 'sh', pickupId: pickup.id, args: [String(pickup.version)],
      });

      expect(interaction.reply).toHaveBeenCalledWith(
        expect.objectContaining({ content: expect.stringMatching(/changed.*since you opened it/) }),
      );
      expect(reviewMessage.edit).toHaveBeenCalled();
    });

    it('refuses a stale Edit Roster slot-picker continuation opened before a version change, without mutating anything', async () => {
      // issue #35 scenario 4: a private continuation carries the version it
      // was rendered from in its own customId -- Shuffle's entry button is
      // covered above, but Edit Roster's OWN ephemeral picker steps
      // (EditPickSlot/EditPickTarget) never had a dedicated test proving the
      // same staleness check actually refuses them too.
      const pickup = createRosterReadyPickup();
      const slot = new RosterSlotRepository(db).forPickup(pickup.id)[0]!;
      const { client, reviewMessage } = clientFor();
      new PickupRepository(db).setMessageIds(pickup.id, { reviewMessageId: reviewMessage.id });
      // codex review finding on PR #47: bump the PERSISTED version so the
      // continuation's own encoded version is genuinely from the past, not
      // an impossible future -- see the Shuffle staleness test's own comment.
      new PickupRepository(db).bumpVersion(pickup.id, pickup.version);

      const interaction = mockComponentInteraction({
        guildId, member: staff, userId: staff.id, client, kind: 'string-select', values: [String(slot.id)],
      });
      await handleReviewComponent(interaction, {
        action: 'eps', pickupId: pickup.id, args: [String(pickup.version), 'role'],
      });

      expect(interaction.reply).toHaveBeenCalledWith(
        expect.objectContaining({ content: expect.stringMatching(/changed.*since you opened it/) }),
      );
      expect(new RosterSlotRepository(db).byId(slot.id)!.userId).toBe(slot.userId);
    });

    it('refuses a stale Edit Roster target-picker continuation opened before a version change, without mutating anything', async () => {
      const pickup = createRosterReadyPickup();
      const slots = new RosterSlotRepository(db).forPickup(pickup.id);
      const source = slots[0]!;
      const target = slots[1]!;
      const { client, reviewMessage } = clientFor();
      new PickupRepository(db).setMessageIds(pickup.id, { reviewMessageId: reviewMessage.id });
      // codex review finding on PR #47: see the Shuffle staleness test's own comment.
      new PickupRepository(db).bumpVersion(pickup.id, pickup.version);

      const interaction = mockComponentInteraction({
        guildId, member: staff, userId: staff.id, client, kind: 'string-select', values: [String(target.id)],
      });
      await handleReviewComponent(interaction, {
        action: 'ept', pickupId: pickup.id, args: [String(pickup.version), 'role', String(source.id)],
      });

      expect(interaction.reply).toHaveBeenCalledWith(
        expect.objectContaining({ content: expect.stringMatching(/changed.*since you opened it/) }),
      );
      expect(new RosterSlotRepository(db).byId(source.id)!.userId).toBe(source.userId);
      expect(new RosterSlotRepository(db).byId(target.id)!.userId).toBe(target.userId);
    });
  });

  describe('Shuffle', () => {
    it('reports infeasibility without touching the roster', async () => {
      const pickup = createRosterReadyPickup();
      const before = new RosterSlotRepository(db).forPickup(pickup.id);
      vi.spyOn(rosterModule, 'generateDifferentRoster').mockReturnValue({
        result: { feasible: false, slots: [] },
        isDifferent: false,
      });

      const client = mockClient({ guilds: { [guildId]: mockGuild({ id: guildId }) } });
      const interaction = mockComponentInteraction({
        guildId, member: staff, userId: staff.id, client, message: reviewMessageFor(pickup),
      });
      await handleReviewComponent(interaction, { action: 'sh', pickupId: pickup.id, args: [String(pickup.version)] });

      expect(interaction.followUp).toHaveBeenCalledWith(
        expect.objectContaining({ content: expect.stringContaining('Not enough current signups') }),
      );
      expect(new RosterSlotRepository(db).forPickup(pickup.id)).toEqual(before);
    });

    it('reports no alternative when only one valid roster exists', async () => {
      const pickup = createRosterReadyPickup();
      const current = new RosterSlotRepository(db).forPickup(pickup.id);
      vi.spyOn(rosterModule, 'generateDifferentRoster').mockReturnValue({
        result: { feasible: true, slots: current },
        isDifferent: false,
      });

      const client = mockClient({ guilds: { [guildId]: mockGuild({ id: guildId }) } });
      const interaction = mockComponentInteraction({
        guildId, member: staff, userId: staff.id, client, message: reviewMessageFor(pickup),
      });
      await handleReviewComponent(interaction, { action: 'sh', pickupId: pickup.id, args: [String(pickup.version)] });

      expect(interaction.followUp).toHaveBeenCalledWith(
        expect.objectContaining({ content: expect.stringContaining('No alternative roster') }),
      );
    });

    it('writes the new roster and refreshes the card on a genuinely different result', async () => {
      const pickup = createRosterReadyPickup();
      const alternative = [
        { team: 'order' as const, role: 'solo' as const, userId: 'alt-solo-order' },
        { team: 'order' as const, role: 'jungle' as const, userId: 'alt-jungle-order' },
        { team: 'order' as const, role: 'mid' as const, userId: 'alt-mid-order' },
        { team: 'order' as const, role: 'support' as const, userId: 'alt-support-order' },
        { team: 'order' as const, role: 'carry' as const, userId: 'alt-carry-order' },
        { team: 'chaos' as const, role: 'solo' as const, userId: 'alt-solo-chaos' },
        { team: 'chaos' as const, role: 'jungle' as const, userId: 'alt-jungle-chaos' },
        { team: 'chaos' as const, role: 'mid' as const, userId: 'alt-mid-chaos' },
        { team: 'chaos' as const, role: 'support' as const, userId: 'alt-support-chaos' },
        { team: 'chaos' as const, role: 'carry' as const, userId: 'alt-carry-chaos' },
      ];
      for (const assignment of alternative) new SignupRepository(db).add(pickup.id, assignment.userId, assignment.role, 2);
      vi.spyOn(rosterModule, 'generateDifferentRoster').mockReturnValue({
        result: { feasible: true, slots: alternative },
        isDifferent: true,
      });
      const { client, reviewMessage } = clientFor();
      client.guilds = mockClient({ guilds: { [guildId]: mockGuild({ id: guildId }) } }).guilds;
      new PickupRepository(db).setMessageIds(pickup.id, { reviewMessageId: reviewMessage.id });

      const interaction = mockComponentInteraction({
        guildId, member: staff, userId: staff.id, client, message: reviewMessage,
      });
      await handleReviewComponent(interaction, { action: 'sh', pickupId: pickup.id, args: [String(pickup.version)] });

      expect(new RosterSlotRepository(db).forPickup(pickup.id).map((s) => s.userId).sort()).toEqual(
        alternative.map((s) => s.userId).sort(),
      );
      expect(reviewMessage.edit).toHaveBeenCalled();

      // issue #35: a successful Shuffle records exactly one durable audit
      // event, carrying the confirming staff member as its actor.
      const events = new PickupEventRepository(db).forPickup(pickup.id);
      expect(events.filter((e) => e.eventType === 'roster_shuffled')).toHaveLength(1);
      expect(events[events.length - 1]).toMatchObject({ actorUserId: staff.id, eventType: 'roster_shuffled' });

      // codex review finding on PR #42: the payload must carry the actual
      // shuffled assignments, not just a count -- replaceAll deletes and
      // recreates every slot, so the CURRENT roster_slots table alone can't
      // answer "who was assigned here by THIS shuffle" once a later shuffle
      // or regeneration overwrites it.
      const payload = events[events.length - 1]!.payload as { slots: { userId: string }[] };
      expect(payload.slots.map((s) => s.userId).sort()).toEqual(alternative.map((s) => s.userId).sort());
    });

    it('excludes a signer who has left the guild from a real (unmocked) Shuffle, even with no eligibility roles configured', async () => {
      // codex review finding on PR #44: Shuffle drew straight from the
      // stored signup pool with no current-membership check when a pickup
      // has no eligibility roles (the common case), so a departed signer
      // could still be reintroduced. signUpEnoughForPickupVsPickup signs up
      // EXACTLY two players per role -- one per side -- so once one of a
      // role's two signups is excluded as departed, that role can no longer
      // fill both sides at all, making the pool genuinely infeasible: a
      // directly observable difference driven purely by the fix, using the
      // real (unmocked) generation path rather than a forced return value.
      const pickup = createRosterReadyPickup();
      const before = new RosterSlotRepository(db).forPickup(pickup.id);
      const records = new SignupRepository(db).recordsForPickup(pickup.id);
      const departed = records.find((r) => r.role === 'solo')!.userId;
      const stillHere = records
        .filter((r) => r.userId !== departed)
        .map((r) => mockMember({ id: r.userId }));
      const guild = mockGuild({ id: guildId, members: stillHere });
      const client = mockClient({ guilds: { [guildId]: guild } });

      const interaction = mockComponentInteraction({
        guildId, member: staff, userId: staff.id, client, message: reviewMessageFor(pickup),
      });
      await handleReviewComponent(interaction, { action: 'sh', pickupId: pickup.id, args: [String(pickup.version)] });

      expect(interaction.followUp).toHaveBeenCalledWith(
        expect.objectContaining({ content: expect.stringContaining('Not enough current signups') }),
      );
      expect(new RosterSlotRepository(db).forPickup(pickup.id)).toEqual(before);
    });

    it('excludes a signup withdrawn while the membership lookup is in flight, even with no eligibility roles configured', async () => {
      // codex review finding on PR #44: eligibleSignupRecords's own
      // guild-membership lookup is a real network wait. Withdrawing a
      // signup doesn't touch guild membership at all, so a withdrawal
      // landing during that wait would leave the withdrawn player's stale
      // row untouched by that check -- generateDifferentRoster would still
      // receive it. signUpEnoughForPickupVsPickup signs up EXACTLY two
      // players per role, so once one withdraws mid-flight, that role can
      // no longer fill both sides: a directly observable difference.
      const pickup = createRosterReadyPickup();
      const before = new RosterSlotRepository(db).forPickup(pickup.id);
      const records = new SignupRepository(db).recordsForPickup(pickup.id);
      const withdrawing = records.find((r) => r.role === 'solo')!;

      const guild = mockGuild({ id: guildId }); // permissive
      const originalFetch = guild.members.fetch;
      guild.members.fetch = vi.fn(async (...args: Parameters<typeof originalFetch>) => {
        new SignupRepository(db).remove(pickup.id, withdrawing.userId, withdrawing.role);
        return originalFetch(...args);
      }) as typeof originalFetch;
      const client = mockClient({ guilds: { [guildId]: guild } });

      const interaction = mockComponentInteraction({
        guildId, member: staff, userId: staff.id, client, message: reviewMessageFor(pickup),
      });
      await handleReviewComponent(interaction, { action: 'sh', pickupId: pickup.id, args: [String(pickup.version)] });

      expect(interaction.followUp).toHaveBeenCalledWith(
        expect.objectContaining({ content: expect.stringContaining('Not enough current signups') }),
      );
      expect(new RosterSlotRepository(db).forPickup(pickup.id)).toEqual(before);
    });

    it('tells staff Lucid could not verify the signup pool -- not "not enough signups" -- when the lookup itself fails', async () => {
      // codex review finding on PR #44 (Half-Shell Review, HS-44-01): a
      // transient Discord failure during the now-unconditional membership
      // lookup was previously indistinguishable from a genuine shortage of
      // current signups, so staff were told a roster condition ("Not enough
      // current signups") that Lucid never actually confirmed.
      const pickup = createRosterReadyPickup();
      const before = new RosterSlotRepository(db).forPickup(pickup.id);
      const client = mockClient({}); // no guild registered -- client.guilds.fetch throws

      const interaction = mockComponentInteraction({
        guildId, member: staff, userId: staff.id, client, message: reviewMessageFor(pickup),
      });
      await handleReviewComponent(interaction, { action: 'sh', pickupId: pickup.id, args: [String(pickup.version)] });

      expect(interaction.followUp).toHaveBeenCalledWith(
        expect.objectContaining({ content: expect.stringContaining('could not verify') }),
      );
      expect(interaction.followUp).not.toHaveBeenCalledWith(
        expect.objectContaining({ content: expect.stringContaining('Not enough current signups') }),
      );
      expect(new RosterSlotRepository(db).forPickup(pickup.id)).toEqual(before);
    });

    it('refuses a stale version claim even after a feasible different roster was found', async () => {
      const pickup = createRosterReadyPickup();
      const before = new RosterSlotRepository(db).forPickup(pickup.id);
      vi.spyOn(rosterModule, 'generateDifferentRoster').mockReturnValue({
        result: { feasible: true, slots: before },
        isDifferent: true,
      });
      // isStale() only catches a mismatch on the version carried in the
      // button, BEFORE anything is generated -- it can't observe a write that
      // lands after it passes. claimVersionIfEditable is the actual last line
      // of defense (see its own module comment), so its own failure is what
      // this test exercises directly, forced via spy: nothing short of a
      // second real write racing the same synchronous window between
      // generation and the claim call would trigger it naturally, and that
      // window doesn't exist within one process (see the equivalent note on
      // replace.test.ts's version-conflict test).
      vi.spyOn(PickupRepository.prototype, 'claimVersionIfEditable').mockReturnValue(false);

      const { client, reviewMessage } = clientFor();
      client.guilds = mockClient({ guilds: { [guildId]: mockGuild({ id: guildId }) } }).guilds;
      new PickupRepository(db).setMessageIds(pickup.id, { reviewMessageId: reviewMessage.id });
      const interaction = mockComponentInteraction({
        guildId, member: staff, userId: staff.id, client, message: reviewMessage,
      });
      await handleReviewComponent(interaction, { action: 'sh', pickupId: pickup.id, args: [String(pickup.version)] });

      expect(interaction.followUp).toHaveBeenCalledWith(
        expect.objectContaining({ content: expect.stringMatching(/changed.*since you opened it/) }),
      );
      vi.restoreAllMocks();
      expect(new RosterSlotRepository(db).forPickup(pickup.id)).toEqual(before);
      // issue #35: a refused claim must never write an audit event -- there
      // was no successful mutation to describe.
      expect(new PickupEventRepository(db).forPickup(pickup.id)).toHaveLength(0);
    });
  });

  describe('Edit Roster (the entry button)', () => {
    it('opens the edit menu ephemerally when clicked on the current staff card', async () => {
      const pickup = createRosterReadyPickup();
      const interaction = mockComponentInteraction({
        guildId, member: staff, userId: staff.id, message: reviewMessageFor(pickup),
      });
      await handleReviewComponent(interaction, { action: 'er', pickupId: pickup.id, args: [String(pickup.version)] });

      expect(interaction.reply).toHaveBeenCalledWith(
        expect.objectContaining({ content: expect.stringContaining('Edit Roster') }),
      );
    });

    it('refuses a click from a message that is not the current staff card, without opening anything', async () => {
      // issue #35: canonical-message-ID binding. Edit Roster lives directly
      // on the persistent staff review card -- a click attributed to any
      // OTHER message must be refused before it can do anything.
      const pickup = createRosterReadyPickup();
      const interaction = mockComponentInteraction({
        guildId, member: staff, userId: staff.id, message: mockMessage({ id: fakeId() }),
      });
      await handleReviewComponent(interaction, { action: 'er', pickupId: pickup.id, args: [String(pickup.version)] });

      expect(interaction.reply).toHaveBeenCalledWith(
        expect.objectContaining({ content: expect.stringContaining('not on the current message') }),
      );
    });
  });

  describe('Edit Roster -- Swap Players', () => {
    it('refuses on a Pickup vs Premade pickup, which has only one team', async () => {
      const pickup = new PickupRepository(db).create({
        guildId, createdBy: staff.id, format: 'pickup_vs_premade',
        startAt: Math.floor(Date.now() / 1000) + 3600, roleLimit: 1,
        ...spaceSnapshot(space),
      });
      new SignupRepository(db).add(pickup.id, 'a', 'solo', 1);
      new PickupRepository(db).transitionStatus(pickup.id, 'open', 'roster_ready');
      new RosterSlotRepository(db).replaceAll(pickup.id, [{ team: 'pickup', role: 'solo', userId: 'a' }]);
      const fresh = new PickupRepository(db).byId(pickup.id)!;

      const interaction = mockComponentInteraction({ guildId, member: staff, userId: staff.id });
      await handleReviewComponent(interaction, { action: 'esw', pickupId: fresh.id, args: [String(fresh.version)] });

      expect(interaction.reply).toHaveBeenCalledWith(
        expect.objectContaining({ content: expect.stringContaining('single team') }),
      );
    });

    it('completes a full swap: menu -> pick role -> occupants exchanged', async () => {
      const pickup = createRosterReadyPickup();
      const guild = mockGuild({ members: [] });
      const client = mockClient({ guilds: { [guildId]: guild } });

      const menuInteraction = mockComponentInteraction({ guildId, member: staff, userId: staff.id, client });
      await handleReviewComponent(menuInteraction, { action: 'esw', pickupId: pickup.id, args: [String(pickup.version)] });
      expect(menuInteraction.deferUpdate).toHaveBeenCalled();
      expect(menuInteraction.editReply).toHaveBeenCalled();

      const slotsBefore = new RosterSlotRepository(db).forPickup(pickup.id);
      const orderSolo = slotsBefore.find((s) => s.role === 'solo' && s.team === 'order')!;
      const chaosSolo = slotsBefore.find((s) => s.role === 'solo' && s.team === 'chaos')!;

      const pickInteraction = mockComponentInteraction({
        guildId, member: staff, userId: staff.id, client, kind: 'string-select', values: ['solo'],
      });
      await handleReviewComponent(pickInteraction, {
        action: 'eps', pickupId: pickup.id, args: [String(pickup.version), 'swap'],
      });

      const after = new RosterSlotRepository(db).forPickup(pickup.id);
      expect(after.find((s) => s.id === orderSolo.id)!.userId).toBe(chaosSolo.userId);
      expect(after.find((s) => s.id === chaosSolo.id)!.userId).toBe(orderSolo.userId);
      expect(pickInteraction.editReply).toHaveBeenCalledWith(
        expect.objectContaining({ content: expect.stringContaining('Swapped') }),
      );

      // issue #35: the swap itself records exactly one durable audit event.
      const events = new PickupEventRepository(db).forPickup(pickup.id).filter((e) => e.eventType === 'players_swapped');
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ actorUserId: staff.id });
    });
  });

  describe('Edit Roster -- Change Role Assignment', () => {
    it('completes a full exchange: pick first slot -> pick second slot -> occupants exchanged, marked staff-assigned', async () => {
      const pickup = createRosterReadyPickup();
      const guild = mockGuild({ members: [] });
      const client = mockClient({ guilds: { [guildId]: guild } });

      const slots = new RosterSlotRepository(db).forPickup(pickup.id);
      const first = slots[0]!;
      const second = slots[1]!;

      const pickFirst = mockComponentInteraction({
        guildId, member: staff, userId: staff.id, client, kind: 'string-select', values: [String(first.id)],
      });
      await handleReviewComponent(pickFirst, {
        action: 'eps', pickupId: pickup.id, args: [String(pickup.version), 'role'],
      });
      expect(pickFirst.editReply).toHaveBeenCalled();

      const pickSecond = mockComponentInteraction({
        guildId, member: staff, userId: staff.id, client, kind: 'string-select', values: [String(second.id)],
      });
      await handleReviewComponent(pickSecond, {
        action: 'ept', pickupId: pickup.id, args: [String(pickup.version), 'role', String(first.id)],
      });

      const after = new RosterSlotRepository(db).forPickup(pickup.id);
      expect(after.find((s) => s.id === first.id)!.userId).toBe(second.userId);
      expect(after.find((s) => s.id === second.id)!.userId).toBe(first.userId);
      expect(after.find((s) => s.id === first.id)!.staffAssigned).toBe(true);

      // issue #35: the exchange records exactly one durable audit event.
      const events = new PickupEventRepository(db)
        .forPickup(pickup.id)
        .filter((e) => e.eventType === 'role_assignment_changed');
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ actorUserId: staff.id });
    });
  });

  describe('Edit Roster -- Replace a Roster Slot', () => {
    it('seats a benched signup in the chosen slot', async () => {
      const pickup = createRosterReadyPickup();
      const slot = new RosterSlotRepository(db).forPickup(pickup.id)[0]!;
      const benchPlayerId = `bench-${fakeId()}`;
      new SignupRepository(db).add(pickup.id, benchPlayerId, slot.role, 2);

      const client = mockClient({ guilds: { [guildId]: mockGuild({ members: [] }) } });
      const pickSlot = mockComponentInteraction({
        guildId, member: staff, userId: staff.id, client, kind: 'string-select', values: [String(slot.id)],
      });
      await handleReviewComponent(pickSlot, {
        action: 'eps', pickupId: pickup.id, args: [String(pickup.version), 'replace'],
      });

      // issue #35: commit-time target revalidation means the actual commit
      // below always re-verifies the chosen player's guild membership via
      // interaction.guild -- a permissive mock guild (no `members` passed)
      // synthesizes a valid member for benchPlayerId on demand.
      const pickReplacement = mockComponentInteraction({
        guildId, member: staff, userId: staff.id, client, guild: mockGuild({ id: guildId }),
        kind: 'string-select', values: [benchPlayerId],
      });
      await handleReviewComponent(pickReplacement, {
        action: 'ept', pickupId: pickup.id, args: [String(pickup.version), 'replace', String(slot.id)],
      });

      expect(new RosterSlotRepository(db).byId(slot.id)!.userId).toBe(benchPlayerId);

      // issue #35: the replacement records exactly one durable audit event.
      const events = new PickupEventRepository(db).forPickup(pickup.id).filter((e) => e.eventType === 'player_replaced');
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ actorUserId: staff.id, payload: { slotId: slot.id, newUserId: benchPlayerId } });
    });

    it('refuses a replacement who has left the guild since signing up, without mutating anything', async () => {
      // issue #35: commit-time target revalidation. Previously, guild
      // membership was only re-checked as a side effect of the eligibility
      // role lookup, so a pickup with no eligibility roles at all (the
      // default) never re-verified it -- a departed member could still be
      // seated into this slot on the strength of a stale bench signup.
      const pickup = createRosterReadyPickup();
      const slot = new RosterSlotRepository(db).forPickup(pickup.id)[0]!;
      const benchPlayerId = `bench-${fakeId()}`;
      new SignupRepository(db).add(pickup.id, benchPlayerId, slot.role, 2);

      const client = mockClient({ guilds: { [guildId]: mockGuild({ members: [] }) } });
      const pickSlot = mockComponentInteraction({
        guildId, member: staff, userId: staff.id, client, kind: 'string-select', values: [String(slot.id)],
      });
      await handleReviewComponent(pickSlot, {
        action: 'eps', pickupId: pickup.id, args: [String(pickup.version), 'replace'],
      });

      const pickReplacement = mockComponentInteraction({
        guildId, member: staff, userId: staff.id, client, guild: mockGuild({ id: guildId, members: [] }),
        kind: 'string-select', values: [benchPlayerId],
      });
      await handleReviewComponent(pickReplacement, {
        action: 'ept', pickupId: pickup.id, args: [String(pickup.version), 'replace', String(slot.id)],
      });

      expect(pickReplacement.editReply).toHaveBeenCalledWith(
        expect.objectContaining({ content: expect.stringContaining('no longer a member of this server') }),
      );
      expect(new RosterSlotRepository(db).byId(slot.id)!.userId).not.toBe(benchPlayerId);
      expect(new PickupEventRepository(db).forPickup(pickup.id)).toHaveLength(0);
    });

    it('refuses a replacement whose signup is withdrawn while the commit-time candidate check is in flight', async () => {
      // codex review finding on PR #44: verifyCurrentCandidate's own network
      // wait opened a window after the first hasSignedUpFor check where a
      // withdrawal could land unnoticed -- removing a signup never bumps the
      // pickup's version, so claimVersion's own claim can't see it either.
      // Nothing async may stand between the re-check and the write it guards.
      const pickup = createRosterReadyPickup();
      const slot = new RosterSlotRepository(db).forPickup(pickup.id)[0]!;
      const benchPlayerId = `bench-${fakeId()}`;
      new SignupRepository(db).add(pickup.id, benchPlayerId, slot.role, 2);

      const guild = mockGuild({ id: guildId, members: [mockMember({ id: benchPlayerId })] });
      const client = mockClient({ guilds: { [guildId]: guild } });

      const pickSlot = mockComponentInteraction({
        guildId, member: staff, userId: staff.id, client, kind: 'string-select', values: [String(slot.id)],
      });
      await handleReviewComponent(pickSlot, {
        action: 'eps', pickupId: pickup.id, args: [String(pickup.version), 'replace'],
      });

      // Attached only now, AFTER the bench-listing step above already ran its
      // own displayNames() lookup against this same guild -- the withdrawal
      // must land during the actual candidate verification below, not
      // prematurely during that unrelated earlier fetch.
      const originalFetch = guild.members.fetch;
      guild.members.fetch = vi.fn(async (...args: Parameters<typeof originalFetch>) => {
        new SignupRepository(db).remove(pickup.id, benchPlayerId, slot.role);
        return originalFetch(...args);
      }) as typeof originalFetch;

      const pickReplacement = mockComponentInteraction({
        guildId, member: staff, userId: staff.id, client, guild,
        kind: 'string-select', values: [benchPlayerId],
      });
      await handleReviewComponent(pickReplacement, {
        action: 'ept', pickupId: pickup.id, args: [String(pickup.version), 'replace', String(slot.id)],
      });

      expect(pickReplacement.editReply).toHaveBeenCalledWith(
        expect.objectContaining({ content: expect.stringContaining('no longer signed up') }),
      );
      expect(new RosterSlotRepository(db).byId(slot.id)!.userId).not.toBe(benchPlayerId);
      expect(new PickupEventRepository(db).forPickup(pickup.id)).toHaveLength(0);
    });

    it('refuses a replacement who was seated elsewhere between the two picks', async () => {
      const pickup = createRosterReadyPickup();
      const slots = new RosterSlotRepository(db).forPickup(pickup.id);
      const targetSlot = slots[0]!;
      const alreadyRostered = slots[1]!.userId; // holds a different slot already

      const client = mockClient({ guilds: { [guildId]: mockGuild({ members: [] }) } });
      const pickReplacement = mockComponentInteraction({
        guildId, member: staff, userId: staff.id, client, kind: 'string-select', values: [alreadyRostered],
      });
      await handleReviewComponent(pickReplacement, {
        action: 'ept', pickupId: pickup.id, args: [String(pickup.version), 'replace', String(targetSlot.id)],
      });

      expect(pickReplacement.editReply).toHaveBeenCalledWith(
        expect.objectContaining({ content: 'That player is already on this roster.', components: [] }),
      );
      expect(new RosterSlotRepository(db).byId(targetSlot.id)!.userId).not.toBe(alreadyRostered);
      // issue #35: a refused replacement must never write an audit event.
      expect(new PickupEventRepository(db).forPickup(pickup.id)).toHaveLength(0);
    });

    it('refuses a replacement who still belongs to the guild but has lost the eligibility role, at commit time', async () => {
      // issue #35 scenario 6: distinct from the "left the guild" test above
      // -- this candidate is a confirmed CURRENT guild member who simply no
      // longer holds the pickup's required role.
      const eligibilityRoleId = fakeId();
      const pickup = new PickupRepository(db).create({
        guildId, createdBy: staff.id, format: 'pickup_vs_pickup',
        startAt: Math.floor(Date.now() / 1000) + 3600, roleLimit: 2,
        eligibilityRoleIds: [eligibilityRoleId],
        ...spaceSnapshot(space),
      });
      new PickupRepository(db).setMessageIds(pickup.id, { reviewMessageId: fakeId() });
      new PickupRepository(db).transitionStatus(pickup.id, 'open', 'roster_ready');
      new RosterSlotRepository(db).replaceAll(pickup.id, [{ team: 'order', role: 'solo', userId: `outgoing-${fakeId()}` }]);
      const slot = new RosterSlotRepository(db).forPickup(pickup.id)[0]!;
      const benchPlayerId = `bench-${fakeId()}`;
      new SignupRepository(db).add(pickup.id, benchPlayerId, slot.role, 2);

      const guild = mockGuild({ id: guildId, members: [mockMember({ id: benchPlayerId, roleIds: [] })] });
      const client = mockClient({ guilds: { [guildId]: guild } });
      const pickReplacement = mockComponentInteraction({
        guildId, member: staff, userId: staff.id, client, guild,
        kind: 'string-select', values: [benchPlayerId],
      });
      await handleReviewComponent(pickReplacement, {
        action: 'ept', pickupId: pickup.id, args: [String(pickup.version), 'replace', String(slot.id)],
      });

      expect(pickReplacement.editReply).toHaveBeenCalledWith(
        expect.objectContaining({ content: expect.stringContaining('does not hold any of this pickup') }),
      );
      expect(new RosterSlotRepository(db).byId(slot.id)!.userId).not.toBe(benchPlayerId);
      expect(new PickupEventRepository(db).forPickup(pickup.id)).toHaveLength(0);
    });

    it('refuses a replacement seated into a DIFFERENT slot during the commit-time candidate check itself', async () => {
      // issue #35 scenario 8's in-flight variant: the existing "seated
      // elsewhere between the two picks" test above only covers a conflict
      // that already existed before the async candidate check started. This
      // proves the race landing DURING that check is caught too.
      const pickup = createRosterReadyPickup();
      const slots = new RosterSlotRepository(db).forPickup(pickup.id);
      const targetSlot = slots[0]!;
      const otherSlot = slots[1]!;
      const benchPlayerId = `bench-${fakeId()}`;
      new SignupRepository(db).add(pickup.id, benchPlayerId, targetSlot.role, 2);

      const guild = mockGuild({ id: guildId, members: [mockMember({ id: benchPlayerId })] });
      const client = mockClient({ guilds: { [guildId]: guild } });
      const originalFetch = guild.members.fetch;
      guild.members.fetch = vi.fn(async (...args: Parameters<typeof originalFetch>) => {
        new RosterSlotRepository(db).setOccupant(otherSlot.id, benchPlayerId);
        return originalFetch(...args);
      }) as typeof originalFetch;

      const pickReplacement = mockComponentInteraction({
        guildId, member: staff, userId: staff.id, client, guild,
        kind: 'string-select', values: [benchPlayerId],
      });
      await handleReviewComponent(pickReplacement, {
        action: 'ept', pickupId: pickup.id, args: [String(pickup.version), 'replace', String(targetSlot.id)],
      });

      expect(pickReplacement.editReply).toHaveBeenCalledWith(
        expect.objectContaining({ content: 'That player is already on this roster.', components: [] }),
      );
      expect(new RosterSlotRepository(db).byId(targetSlot.id)!.userId).not.toBe(benchPlayerId);
      expect(new PickupEventRepository(db).forPickup(pickup.id)).toHaveLength(0);
    });

    it('lets exactly one of two genuinely concurrent replacements of the same pre-publish slot win', async () => {
      // issue #35 requirement: "two staff replacing the same slot
      // concurrently" for the pre-publish Edit Roster path, via a real
      // Promise.all race decided by claimVersionIfEditable's own atomic
      // claim -- not a pre-seeded sequential conflict.
      const pickup = createRosterReadyPickup();
      const targetSlot = new RosterSlotRepository(db).forPickup(pickup.id)[0]!;
      const benchA = `bench-a-${fakeId()}`;
      const benchB = `bench-b-${fakeId()}`;
      new SignupRepository(db).add(pickup.id, benchA, targetSlot.role, 2);
      new SignupRepository(db).add(pickup.id, benchB, targetSlot.role, 2);

      const guild = mockGuild({ id: guildId });
      const client = mockClient({ guilds: { [guildId]: guild } });
      const a = mockComponentInteraction({ guildId, member: staff, userId: staff.id, client, guild, kind: 'string-select', values: [benchA] });
      const b = mockComponentInteraction({ guildId, member: staff, userId: staff.id, client, guild, kind: 'string-select', values: [benchB] });

      await Promise.all([
        handleReviewComponent(a, { action: 'ept', pickupId: pickup.id, args: [String(pickup.version), 'replace', String(targetSlot.id)] }),
        handleReviewComponent(b, { action: 'ept', pickupId: pickup.id, args: [String(pickup.version), 'replace', String(targetSlot.id)] }),
      ]);

      const slot = new RosterSlotRepository(db).byId(targetSlot.id)!;
      expect([benchA, benchB]).toContain(slot.userId);
      expect(new PickupRepository(db).byId(pickup.id)?.version).toBe(pickup.version + 1);
      expect(
        new PickupEventRepository(db).forPickup(pickup.id).filter((e) => e.eventType === 'player_replaced'),
      ).toHaveLength(1);

      // codex review finding on PR #47: DB state alone doesn't prove the
      // LOSING interaction was actually told it lost -- a regression where it
      // hangs or times out silently would still pass the assertions above.
      // Both staff members must receive a definitive, distinct response.
      const [winner, loser] = slot.userId === benchA ? [a, b] : [b, a];
      expect(winner.editReply).toHaveBeenCalledWith(
        expect.objectContaining({ content: expect.stringContaining('now holds') }),
      );
      expect(loser.editReply).toHaveBeenCalledWith(
        expect.objectContaining({ content: expect.stringMatching(/changed.*since you opened it/) }),
      );
    });
  });

  describe('Publish', () => {
    it('blocks Publish when someone on the draft has withdrawn', async () => {
      const pickup = createRosterReadyPickup();
      const slot = new RosterSlotRepository(db).forPickup(pickup.id)[0]!;
      new SignupRepository(db).remove(pickup.id, slot.userId, slot.role); // withdrew

      const interaction = mockComponentInteraction({
        guildId, member: staff, userId: staff.id, message: reviewMessageFor(pickup),
      });
      await handleReviewComponent(interaction, { action: 'pub', pickupId: pickup.id, args: [String(pickup.version)] });

      expect(interaction.reply).toHaveBeenCalledWith(
        expect.objectContaining({ content: expect.stringContaining("Can't publish yet") }),
      );
      expect(new PickupRepository(db).byId(pickup.id)?.status).toBe('roster_ready');
    });

    it('refuses without a configured roster channel', async () => {
      // The pickup's roster channel is snapshotted from its Pickup Space at
      // creation time; simulate it being cleared afterward (e.g. the channel
      // was deleted from the space's configuration) rather than a
      // guild_config field, which no longer has any bearing on this path.
      const pickup = createRosterReadyPickup();
      db.prepare('UPDATE pickups SET roster_channel_id = NULL WHERE id = ?').run(pickup.id);
      const interaction = mockComponentInteraction({
        guildId, member: staff, userId: staff.id, message: reviewMessageFor(pickup),
      });
      await handleReviewComponent(interaction, { action: 'pub', pickupId: pickup.id, args: [String(pickup.version)] });

      expect(interaction.reply).toHaveBeenCalledWith(
        expect.objectContaining({ content: expect.stringContaining('No public roster channel') }),
      );
    });

    it('shows a confirmation naming the target channel', async () => {
      const pickup = createRosterReadyPickup();
      const interaction = mockComponentInteraction({
        guildId, member: staff, userId: staff.id, message: reviewMessageFor(pickup),
      });
      await handleReviewComponent(interaction, { action: 'pub', pickupId: pickup.id, args: [String(pickup.version)] });

      expect(interaction.reply).toHaveBeenCalledWith(
        expect.objectContaining({ content: expect.stringContaining(`<#${rosterChannelId}>`) }),
      );
    });

    it('refuses a click from a message that is not the current staff card, without mutating anything', async () => {
      // issue #35: canonical-message-ID binding. Publish lives directly on
      // the persistent staff review card -- a click attributed to any OTHER
      // message must be refused before it can do anything.
      const pickup = createRosterReadyPickup();
      const interaction = mockComponentInteraction({
        guildId, member: staff, userId: staff.id, message: mockMessage({ id: fakeId() }),
      });
      await handleReviewComponent(interaction, { action: 'pub', pickupId: pickup.id, args: [String(pickup.version)] });

      expect(interaction.reply).toHaveBeenCalledWith(
        expect.objectContaining({ content: expect.stringContaining('not on the current message') }),
      );
      expect(new PickupRepository(db).byId(pickup.id)?.status).toBe('roster_ready');
    });
  });

  describe('PublishConfirm', () => {
    it('re-checks withdrawals at the moment of publishing, not just when confirm was shown', async () => {
      const pickup = createRosterReadyPickup();
      const slot = new RosterSlotRepository(db).forPickup(pickup.id)[0]!;
      new SignupRepository(db).remove(pickup.id, slot.userId, slot.role);

      const interaction = mockComponentInteraction({ guildId, member: staff, userId: staff.id });
      await handleReviewComponent(interaction, { action: 'pubc', pickupId: pickup.id, args: [String(pickup.version)] });

      expect(interaction.reply).toHaveBeenCalledWith(
        expect.objectContaining({ content: expect.stringContaining("Can't publish") }),
      );
      expect(new PickupRepository(db).byId(pickup.id)?.status).toBe('roster_ready');
    });

    describe('with an external fill (staff seated a member who never signed up)', () => {
      const eligibilityRoleId = 'eligible-role';
      function setup(externalHasRole: boolean) {
        const pickup = createRosterReadyPickup();
        db.prepare('UPDATE pickups SET eligibility_role_ids = ? WHERE id = ?').run(JSON.stringify([eligibilityRoleId]), pickup.id);
        const slots = new RosterSlotRepository(db);
        const slot = slots.forPickup(pickup.id)[0]!;
        slots.setOccupant(slot.id, 'external', true, true);
        const userIds = slots.forPickup(pickup.id).map((s) => s.userId);
        const guild = mockGuild({
          id: guildId,
          members: userIds.map((id) => mockMember({ id, roleIds: id === 'external' && !externalHasRole ? [] : [eligibilityRoleId] })),
        });
        const reviewMessage = mockMessage();
        const reviewChannel = mockTextChannel({ messages: { [reviewMessage.id]: reviewMessage } });
        const rosterChannel = mockTextChannel();
        new PickupRepository(db).setMessageIds(pickup.id, { reviewMessageId: reviewMessage.id });
        const client = mockClient({
          channels: { [reviewChannelId]: reviewChannel, [rosterChannelId]: rosterChannel },
          guilds: { [guildId]: guild },
        });
        return { pickup: new PickupRepository(db).byId(pickup.id)!, client };
      }

      it('does not count as withdrawn, so it does not block Publish', async () => {
        const { pickup, client } = setup(true);
        const interaction = mockComponentInteraction({ guildId, member: staff, userId: staff.id, client });
        await handleReviewComponent(interaction, { action: 'pubc', pickupId: pickup.id, args: [String(pickup.version)] });
        expect(new PickupRepository(db).byId(pickup.id)?.status).toBe('published');
      });

      it('still blocks Publish once it no longer holds the eligibility role', async () => {
        const { pickup, client } = setup(false);
        const interaction = mockComponentInteraction({ guildId, member: staff, userId: staff.id, client });
        await handleReviewComponent(interaction, { action: 'pubc', pickupId: pickup.id, args: [String(pickup.version)] });
        expect(interaction.reply).toHaveBeenCalledWith(
          expect.objectContaining({ content: expect.stringContaining('no longer hold an eligibility role') }),
        );
        expect(new PickupRepository(db).byId(pickup.id)?.status).toBe('roster_ready');
      });
    });

    it('publishes: posts the public roster, stores its message ID, and disables the staff card', async () => {
      const pickup = createRosterReadyPickup();
      const { client, reviewMessage, rosterChannel } = clientFor();
      new PickupRepository(db).setMessageIds(pickup.id, { reviewMessageId: reviewMessage.id });

      const interaction = mockComponentInteraction({ guildId, member: staff, userId: staff.id, client });
      await handleReviewComponent(interaction, { action: 'pubc', pickupId: pickup.id, args: [String(pickup.version)] });

      expect(new PickupRepository(db).byId(pickup.id)?.status).toBe('published');
      expect(rosterChannel.send).toHaveBeenCalledWith(
        expect.objectContaining({ allowedMentions: { parse: ['users'] } }),
      );
      expect(new PickupRepository(db).byId(pickup.id)?.rosterMessageId).toBeTruthy();
      expect(reviewMessage.edit).toHaveBeenCalled();
      expect(interaction.editReply).toHaveBeenCalledWith(
        expect.objectContaining({ content: expect.stringContaining('published') }),
      );

      // issue #35: publishing records exactly one durable audit event.
      const events = new PickupEventRepository(db).forPickup(pickup.id).filter((e) => e.eventType === 'roster_published');
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ actorUserId: staff.id });
    });

    it('only one of two simultaneous publish confirmations actually posts', async () => {
      const pickup = createRosterReadyPickup();
      const { client, rosterChannel } = clientFor();

      const a = mockComponentInteraction({ guildId, member: staff, userId: staff.id, client });
      const b = mockComponentInteraction({ guildId, member: staff, userId: staff.id, client });
      await Promise.all([
        handleReviewComponent(a, { action: 'pubc', pickupId: pickup.id, args: [String(pickup.version)] }),
        handleReviewComponent(b, { action: 'pubc', pickupId: pickup.id, args: [String(pickup.version)] }),
      ]);

      expect(rosterChannel.send).toHaveBeenCalledTimes(1);
      expect(new PickupRepository(db).byId(pickup.id)?.status).toBe('published');
      // issue #35: a double-confirm race produces exactly one mutation and
      // exactly one audit event, whichever interaction actually won the claim.
      expect(
        new PickupEventRepository(db).forPickup(pickup.id).filter((e) => e.eventType === 'roster_published'),
      ).toHaveLength(1);
    });

    it('fails visibly before claiming publication when Send Messages is missing', async () => {
      const pickup = createRosterReadyPickup();
      const reviewMessage = reviewMessageFor(pickup);
      const rosterChannel = mockTextChannel({
        guildId,
        permissions: ['ViewChannel', 'EmbedLinks', 'ReadMessageHistory'],
      });
      const { client } = clientFor(reviewMessage, rosterChannel);
      const interaction = mockComponentInteraction({ guildId, member: staff, userId: staff.id, client });

      await handleReviewComponent(interaction, {
        action: 'pubc', pickupId: pickup.id, args: [String(pickup.version)],
      });

      const current = new PickupRepository(db).byId(pickup.id)!;
      expect(current).toMatchObject({ status: 'roster_ready', publicationStatus: 'failed', rosterMessageId: null });
      expect(current.publicationErrorCategory).toBe('missing-send-messages');
      expect(rosterChannel.send).not.toHaveBeenCalled();
      expect(interaction.editReply).toHaveBeenCalledWith(
        expect.objectContaining({ content: expect.stringContaining('missing Send Messages') }),
      );
      expect(new PickupEventRepository(db).forPickup(pickup.id)).toContainEqual(
        expect.objectContaining({ eventType: 'publication_failed' }),
      );
    });

    it('handles permission revocation after preflight as a definite failure and returns to Retry Publication', async () => {
      const pickup = createRosterReadyPickup();
      const reviewMessage = reviewMessageFor(pickup);
      const rosterChannel = mockTextChannel({ guildId });
      rosterChannel.send = vi.fn(async () => {
        throw new DiscordAPIError(
          { message: 'Missing Permissions', code: 50013 },
          50013,
          403,
          'POST',
          `/channels/${rosterChannelId}/messages`,
          {},
        );
      });
      const { client } = clientFor(reviewMessage, rosterChannel);
      const interaction = mockComponentInteraction({ guildId, member: staff, userId: staff.id, client });

      await handleReviewComponent(interaction, {
        action: 'pubc', pickupId: pickup.id, args: [String(pickup.version)],
      });

      expect(new PickupRepository(db).byId(pickup.id)).toMatchObject({
        status: 'roster_ready',
        publicationStatus: 'failed',
        publicationErrorCategory: 'discord-error-50013',
      });
      expect(interaction.editReply).toHaveBeenCalledWith(
        expect.objectContaining({ content: expect.stringContaining('Retry Publication') }),
      );
    });

    it('keeps an ambiguous send out of published state and requires reconciliation before resend', async () => {
      const pickup = createRosterReadyPickup();
      const { reviewMessage } = clientFor();
      new PickupRepository(db).setMessageIds(pickup.id, { reviewMessageId: reviewMessage.id });
      const failingRosterChannel = mockTextChannel();
      failingRosterChannel.send = vi.fn(async () => {
        throw new Error('simulated Discord outage');
      });
      const reviewChannel = mockTextChannel({ messages: { [reviewMessage.id]: reviewMessage } });
      const client = mockClient({
        channels: { [reviewChannelId]: reviewChannel, [rosterChannelId]: failingRosterChannel },
      });
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

      const interaction = mockComponentInteraction({ guildId, member: staff, userId: staff.id, client });
      await handleReviewComponent(interaction, { action: 'pubc', pickupId: pickup.id, args: [String(pickup.version)] });

      // The roster remains semantically unpublished until Discord delivery is
      // confirmed, while the durable uncertainty freezes edits/retries.
      const current = new PickupRepository(db).byId(pickup.id)!;
      expect(current.status).toBe('roster_ready');
      expect(current.publicationStatus).toBe('uncertain');
      expect(current.rosterMessageId).toBeNull();
      expect(
        new PickupEventRepository(db).forPickup(pickup.id).filter((e) => e.eventType === 'roster_published'),
      ).toHaveLength(0);

      expect(interaction.editReply).toHaveBeenCalledWith(
        expect.objectContaining({ content: expect.stringContaining('Repair Delivery') }),
      );
      errorSpy.mockRestore();

      expect(
        new PickupEventRepository(db).forPickup(pickup.id).filter((e) => e.eventType === 'publication_uncertain'),
      ).toHaveLength(1);
    });

    it('repairs an uncertain delivery by adopting the existing marked message without resending', async () => {
      const pickup = createRosterReadyPickup();
      new PickupRepository(db).beginPublication(pickup.id, pickup.version, staff.id);
      new PickupRepository(db).markPublicationUncertain(pickup.id, 'transport-uncertain: timeout');
      const uncertain = new PickupRepository(db).byId(pickup.id)!;
      const reviewMessage = reviewMessageFor(uncertain);
      const existing = mockMessage({ content: reconciliationMarker('roster', uncertain.id) });
      const rosterChannel = mockTextChannel({ guildId, messages: { [existing.id]: existing } });
      const { client } = clientFor(reviewMessage, rosterChannel);
      const interaction = mockComponentInteraction({
        guildId, member: staff, userId: staff.id, client, message: reviewMessage,
      });

      await handleReviewComponent(interaction, { action: 'pubr', pickupId: uncertain.id, args: [] });

      expect(rosterChannel.send).not.toHaveBeenCalled();
      expect(new PickupRepository(db).byId(uncertain.id)).toMatchObject({
        status: 'published', publicationStatus: 'confirmed', rosterMessageId: existing.id,
      });
      expect(interaction.editReply).toHaveBeenCalledWith(
        expect.objectContaining({ content: expect.stringContaining('delivery confirmed') }),
      );
    });

    it('serializes simultaneous repairs and sends exactly once after a conclusive empty search', async () => {
      const pickup = createRosterReadyPickup();
      const pickups = new PickupRepository(db);
      pickups.beginPublication(pickup.id, pickup.version, staff.id);
      pickups.markPublicationUncertain(pickup.id, 'transport-uncertain: timeout');
      const uncertain = pickups.byId(pickup.id)!;
      const reviewMessage = reviewMessageFor(uncertain);
      const posted = mockMessage({ content: reconciliationMarker('roster', uncertain.id) });
      const rosterChannel = mockTextChannel({ guildId });
      let sent = false;
      rosterChannel.send = vi.fn(async () => {
        sent = true;
        return posted;
      });
      rosterChannel.messages.fetch = vi.fn(async (arg?: string | { limit?: number }) => {
        if (typeof arg === 'string') {
          if (sent && arg === posted.id) return posted;
          throw new Error(`Mock channel has no message ${arg}`);
        }
        return new Collection();
      }) as never;
      const { client } = clientFor(reviewMessage, rosterChannel);
      const a = mockComponentInteraction({
        guildId, member: staff, userId: staff.id, client, message: reviewMessage,
      });
      const b = mockComponentInteraction({
        guildId, member: staff, userId: staff.id, client, message: reviewMessage,
      });

      await Promise.all([
        handleReviewComponent(a, { action: 'pubr', pickupId: uncertain.id, args: [] }),
        handleReviewComponent(b, { action: 'pubr', pickupId: uncertain.id, args: [] }),
      ]);

      expect(rosterChannel.send).toHaveBeenCalledTimes(1);
      expect(pickups.byId(uncertain.id)).toMatchObject({
        status: 'published', publicationStatus: 'confirmed', rosterMessageId: posted.id,
      });
      expect(
        new PickupEventRepository(db).forPickup(uncertain.id).filter((event) => event.eventType === 'roster_published'),
      ).toHaveLength(1);
    });

    it('leaves delivery uncertain when Discord sends but the confirmation transaction fails', async () => {
      const pickup = createRosterReadyPickup();
      const { client, reviewMessage, rosterChannel } = clientFor();
      new PickupRepository(db).setMessageIds(pickup.id, { reviewMessageId: reviewMessage.id });
      vi.spyOn(PickupRepository.prototype, 'confirmPublication').mockImplementationOnce(() => {
        throw new Error('simulated database failure after Discord send');
      });
      const interaction = mockComponentInteraction({ guildId, member: staff, userId: staff.id, client });

      await handleReviewComponent(interaction, {
        action: 'pubc', pickupId: pickup.id, args: [String(pickup.version)],
      });

      expect(rosterChannel.send).toHaveBeenCalledTimes(1);
      expect(new PickupRepository(db).byId(pickup.id)).toMatchObject({
        status: 'roster_ready', publicationStatus: 'uncertain', rosterMessageId: null,
      });
      expect(
        new PickupEventRepository(db).forPickup(pickup.id).filter((event) => event.eventType === 'roster_published'),
      ).toHaveLength(0);
    });
  });

  describe('PublishBack', () => {
    it('leaves the review card as-is and reports the cancellation', async () => {
      const pickup = createRosterReadyPickup();
      const before = new PickupRepository(db).byId(pickup.id);
      const { client, reviewMessage } = clientFor();
      new PickupRepository(db).setMessageIds(pickup.id, { reviewMessageId: reviewMessage.id });

      const interaction = mockComponentInteraction({ guildId, member: staff, userId: staff.id, client });
      await handleReviewComponent(interaction, { action: 'pubb', pickupId: pickup.id, args: [String(pickup.version)] });

      expect(new PickupRepository(db).byId(pickup.id)?.status).toBe(before?.status);
      expect(interaction.editReply).toHaveBeenCalledWith(
        expect.objectContaining({ content: expect.stringContaining('cancelled') }),
      );
      expect(reviewMessage.edit).toHaveBeenCalled();
    });
  });
});

describe('PublishedSwap flow (issue #37)', () => {
  function twoSlots(pickup: Pickup): [ReturnType<RosterSlotRepository['forPickup']>[number], ReturnType<RosterSlotRepository['forPickup']>[number]] {
    const slots = new RosterSlotRepository(db).forPickup(pickup.id);
    return [slots[0]!, slots[1]!];
  }

  it('walks entry -> pick first -> confirm, swapping two published occupants and redrawing both surfaces', async () => {
    const pickup = createPublishedPickup();
    const [a, b] = twoSlots(pickup);
    const beforeAUser = a.userId;
    const beforeBUser = b.userId;
    const rosterMessage = mockMessage();
    new PickupRepository(db).setMessageIds(pickup.id, { rosterMessageId: rosterMessage.id });
    const { client, reviewMessage } = clientFor(reviewMessageFor(pickup), mockTextChannel({ messages: { [rosterMessage.id]: rosterMessage } }));

    const entryInteraction = mockComponentInteraction({
      guildId, member: staff, userId: staff.id, client, message: reviewMessage,
    });
    await handleReviewComponent(entryInteraction, { action: 'pswp', pickupId: pickup.id, args: [] });
    expect(entryInteraction.followUp).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining('Swap') }),
    );

    const pickFirstInteraction = mockComponentInteraction({
      guildId, member: staff, userId: staff.id, client, kind: 'string-select', values: [String(a.id)],
    });
    await handleReviewComponent(pickFirstInteraction, {
      action: 'pswpf', pickupId: pickup.id, args: [String(pickup.version)],
    });
    expect(pickFirstInteraction.editReply).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining('Exchanging') }),
    );

    const confirmInteraction = mockComponentInteraction({
      guildId, member: staff, userId: staff.id, client, kind: 'string-select', values: [String(b.id)],
    });
    await handleReviewComponent(confirmInteraction, {
      action: 'pswpc', pickupId: pickup.id, args: [String(pickup.version), String(a.id)],
    });

    expect(confirmInteraction.editReply).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining('Done') }),
    );
    const slotRepo = new RosterSlotRepository(db);
    expect(slotRepo.byId(a.id)!.userId).toBe(beforeBUser);
    expect(slotRepo.byId(b.id)!.userId).toBe(beforeAUser);
    expect(new PickupRepository(db).byId(pickup.id)!.version).toBe(pickup.version + 1);
    expect(reviewMessage.edit).toHaveBeenCalled();
    expect(rosterMessage.edit).toHaveBeenCalled();
    const events = new PickupEventRepository(db).forPickup(pickup.id);
    expect(events.some((e) => e.eventType === 'role_assignment_changed')).toBe(true);
  });

  it('refuses on a roster that has not been published yet', async () => {
    const pickup = createRosterReadyPickup();
    const interaction = mockComponentInteraction({ guildId, member: staff, userId: staff.id, message: reviewMessageFor(pickup) });
    await handleReviewComponent(interaction, { action: 'pswp', pickupId: pickup.id, args: [] });

    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining('not been published') }),
    );
  });

  it('refuses a stale version claim at confirm time, changing nothing', async () => {
    const pickup = createPublishedPickup();
    const [a, b] = twoSlots(pickup);
    const beforeAUser = a.userId;
    // Someone else's mutation lands between the picker steps and this confirm,
    // bumping the version the confirm's encoded ID no longer matches.
    new PickupRepository(db).claimVersionIfPublished(pickup.id, pickup.version);

    const confirmInteraction = mockComponentInteraction({
      guildId, member: staff, userId: staff.id, kind: 'string-select', values: [String(b.id)],
    });
    await handleReviewComponent(confirmInteraction, {
      action: 'pswpc', pickupId: pickup.id, args: [String(pickup.version), String(a.id)],
    });

    expect(confirmInteraction.editReply).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining('Someone else changed this roster') }),
    );
    expect(new RosterSlotRepository(db).byId(a.id)!.userId).toBe(beforeAUser);
  });
});

describe('resyncRosterMessage', () => {
  function createPublishedPickup(): Pickup {
    const pickup = createRosterReadyPickup();
    new PickupRepository(db).transitionStatus(pickup.id, 'roster_ready', 'published');
    return new PickupRepository(db).byId(pickup.id)!;
  }

  function unknownMessageError(): DiscordAPIError {
    return new DiscordAPIError(
      { message: 'Unknown Message', code: RESTJSONErrorCodes.UnknownMessage },
      RESTJSONErrorCodes.UnknownMessage,
      404,
      'GET',
      '/channels/1/messages/1',
      {},
    );
  }

  it.each(['finished', 'cancelled'] as const)('draws the compact closed roster, not the full one, once the pickup is %s', async (status) => {
    // A Replace/Swap redraw that started before the close must not restore
    // the full roster and buttons on a closed pickup.
    const pickup = createPublishedPickup();
    const existing = mockMessage({ content: '## Pickup Roster' });
    const rosterChannel = mockTextChannel({ messages: { [existing.id]: existing } });
    const client = mockClient({ channels: { [rosterChannelId]: rosterChannel } });
    db.prepare('UPDATE pickups SET status = ?, roster_message_id = ? WHERE id = ?').run(status, existing.id, pickup.id);

    await resyncRosterMessage(client as never, new PickupRepository(db).byId(pickup.id)!);

    expect(rosterChannel.send).not.toHaveBeenCalled();

    const head = status === 'finished' ? '✓ Pickup finished' : '✕ Pickup cancelled';
    expect(existing.edit).toHaveBeenCalledWith({ content: expect.stringContaining(head), components: [] });
  });

  it('recovers a confirmed-deleted canonical roster message by finding the already-reposted one, without duplicating it', async () => {
    // codex review finding on PR #46 (P1): a stale-but-non-null rosterMessageId
    // used to fail the same fetch forever, leaving the delivery permanently
    // unresolved and every future Replace Player/Finish permanently refused.
    const pickup = createPublishedPickup();
    const staleId = pickup.rosterMessageId!;
    const existing = mockMessage({ content: `## Pickup Roster\n\n${reconciliationMarker('roster', pickup.id)}` });
    const rosterChannel = mockTextChannel({ messages: { [existing.id]: existing } });
    const originalFetch = rosterChannel.messages.fetch;
    rosterChannel.messages.fetch = vi.fn(async (arg?: string | { limit?: number; before?: string }) => {
      if (arg === staleId) throw unknownMessageError();
      return (originalFetch as (a?: unknown) => Promise<unknown>)(arg);
    }) as typeof rosterChannel.messages.fetch;
    const client = mockClient({ channels: { [rosterChannelId]: rosterChannel } });

    await resyncRosterMessage(client as never, pickup);

    expect(rosterChannel.send).not.toHaveBeenCalled();
    expect(existing.edit).toHaveBeenCalled();
    expect(new PickupRepository(db).byId(pickup.id)?.rosterMessageId).toBe(existing.id);
    expect(new PickupProjectionRepository(db).unresolvedForPickup(pickup.id)).toHaveLength(0);
  });

  it('reposts a confirmed-deleted canonical roster message when no existing repost is found', async () => {
    const pickup = createPublishedPickup();
    const staleId = pickup.rosterMessageId!;
    const rosterChannel = mockTextChannel(); // empty history -- nothing else was ever sent
    const originalFetch = rosterChannel.messages.fetch;
    rosterChannel.messages.fetch = vi.fn(async (arg?: string | { limit?: number; before?: string }) => {
      if (arg === staleId) throw unknownMessageError();
      return (originalFetch as (a?: unknown) => Promise<unknown>)(arg);
    }) as typeof rosterChannel.messages.fetch;
    const client = mockClient({ channels: { [rosterChannelId]: rosterChannel } });

    await resyncRosterMessage(client as never, pickup);

    expect(rosterChannel.send).toHaveBeenCalledTimes(1);
    const recovered = new PickupRepository(db).byId(pickup.id)?.rosterMessageId;
    expect(recovered).toBeTruthy();
    expect(recovered).not.toBe(staleId);
    expect(new PickupProjectionRepository(db).unresolvedForPickup(pickup.id)).toHaveLength(0);
  });

  it('recovers a roster message that was never recorded at all (a failed or uncertain first publish)', async () => {
    // codex review finding on PR #46 (P1): a null rosterMessageId used to be
    // treated as "nothing to do" by resyncRosterMessage, meaning the guard's
    // live retry never actually made progress -- every subsequent Replace
    // Player/Finish stayed refused until a bot restart.
    const pickup = createPublishedPickup();
    db.prepare('UPDATE pickups SET roster_message_id = NULL WHERE id = ?').run(pickup.id);
    const current = new PickupRepository(db).byId(pickup.id)!;
    new PickupProjectionRepository(db).begin(pickup.id, 'roster', null);

    const rosterChannel = mockTextChannel(); // empty history -- nothing was ever sent
    const client = mockClient({ channels: { [rosterChannelId]: rosterChannel } });

    await resyncRosterMessage(client as never, current);

    expect(rosterChannel.send).toHaveBeenCalledTimes(1);
    expect(new PickupRepository(db).byId(pickup.id)?.rosterMessageId).toBeTruthy();
    expect(new PickupProjectionRepository(db).unresolvedForPickup(pickup.id)).toHaveLength(0);
  });

  it('does not search or repost on a genuinely uncertain fetch failure -- only a confirmed deletion', async () => {
    const pickup = createPublishedPickup();
    const staleId = pickup.rosterMessageId!;
    const rosterChannel = mockTextChannel();
    rosterChannel.messages.fetch = vi.fn(async (arg?: string | { limit?: number; before?: string }) => {
      if (arg === staleId) throw new Error('simulated timeout');
      throw new Error('should not search history on an uncertain failure');
    }) as typeof rosterChannel.messages.fetch;
    const client = mockClient({ channels: { [rosterChannelId]: rosterChannel } });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await resyncRosterMessage(client as never, pickup);
    errorSpy.mockRestore();

    expect(rosterChannel.send).not.toHaveBeenCalled();
    expect(new PickupRepository(db).byId(pickup.id)?.rosterMessageId).toBe(staleId);
    expect(new PickupProjectionRepository(db).unresolvedForPickup(pickup.id)).toContainEqual(
      expect.objectContaining({ surface: 'roster', status: 'uncertain' }),
    );
  });
});
