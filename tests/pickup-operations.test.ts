import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type Database from 'better-sqlite3';
import { openDatabase, setDatabaseForTesting } from '../src/db/index.js';
import { PickupRepository } from '../src/db/repositories/pickups.js';
import { RosterSlotRepository } from '../src/db/repositories/roster-slots.js';
import { PickupEventRepository } from '../src/db/repositories/pickup-events.js';
import { PickupNotificationRepository } from '../src/db/repositories/pickup-notifications.js';
import { SignupRepository } from '../src/db/repositories/signups.js';
import { ROLES } from '../src/domain/roles.js';
import { PickupProjectionRepository } from '../src/db/repositories/pickup-projections.js';
import { seedSpace, spaceSnapshot } from './helpers/fixtures.js';
import { commitRosterChange, commitLifecycleChange } from '../src/discord/pickup-operations.js';

let db: Database.Database;
beforeEach(() => { db = openDatabase(':memory:'); setDatabaseForTesting(db); });
afterEach(() => { setDatabaseForTesting(null); db.close(); vi.restoreAllMocks(); });

function ready() {
  const space = seedSpace(db, { guildId: 'guild', authorizedRoleIds: ['staff'] });
  const pickup = new PickupRepository().create({ guildId: 'guild', createdBy: 'actor', format: 'pickup_vs_premade', startAt: 1000, roleLimit: 2, ...spaceSnapshot(space) });
  new PickupRepository().transitionStatus(pickup.id, 'open', 'roster_ready');
  const assignments = ROLES.map(role => ({ team: 'pickup' as const, role, userId: role }));
  for (const s of assignments) new SignupRepository().add(pickup.id, s.userId, s.role, 2);
  new RosterSlotRepository().replaceAll(pickup.id, assignments);
  return new PickupRepository().byId(pickup.id)!;
}

describe('pickup operation transaction', () => {
  it.each(['review', 'signup', 'old-roster'] as const)('allows replacement after a non-blocking %s delivery failure', (surface) => {
    const pickup = ready();
    const pickups = new PickupRepository();
    pickups.transitionStatus(pickup.id, 'roster_ready', 'published');
    const projections = new PickupProjectionRepository();
    const id = projections.begin(pickup.id, surface === 'old-roster' ? 'roster' : surface, 'message');
    projections.markUncertain(id, 'timeout');
    if (surface === 'old-roster') pickups.bumpVersion(pickup.id, pickup.version);
    const current = pickups.byId(pickup.id)!;
    const slot = new RosterSlotRepository().forPickup(pickup.id)[0]!;
    commitRosterChange({ actorId: 'actor', guildId: 'guild', pickupId: pickup.id, expectedVersion: current.version,
      change: { kind: 'replace', slotId: slot.id, userId: 'substitute' } });
    expect(new RosterSlotRepository().byId(slot.id)?.userId).toBe('substitute');
    expect(new PickupNotificationRepository().forPickup(pickup.id)).toHaveLength(1);
  });
  it('refuses roster and lifecycle mutations while the current public roster delivery is unresolved', () => {
    const pickup = ready();
    new PickupRepository().transitionStatus(pickup.id, 'roster_ready', 'published');
    new PickupProjectionRepository().begin(pickup.id, 'roster', 'public-roster');
    const slot = new RosterSlotRepository().forPickup(pickup.id)[0]!;
    expect(() => commitRosterChange({ actorId: 'actor', guildId: 'guild', pickupId: pickup.id, expectedVersion: pickup.version,
      change: { kind: 'replace', slotId: slot.id, userId: 'substitute' } })).toThrow('pending');
    expect(() => commitLifecycleChange({ actorId: 'actor', guildId: 'guild', pickupId: pickup.id,
      expectedVersion: pickup.version, kind: 'finish' })).toThrow('pending');
    expect(new PickupRepository().byId(pickup.id)).toMatchObject({ version: pickup.version, status: 'published' });
    expect(new RosterSlotRepository().byId(slot.id)?.userId).toBe(slot.userId);
    expect(new PickupEventRepository().forPickup(pickup.id)).toEqual([]);
  });
  it('refuses a finish confirmation for a version the staff member never previewed', () => {
    const pickup = ready();
    new PickupRepository().transitionStatus(pickup.id, 'roster_ready', 'published');
    new PickupRepository().bumpVersion(pickup.id, pickup.version);
    expect(() => commitLifecycleChange({ actorId: 'actor', guildId: 'guild', pickupId: pickup.id,
      expectedVersion: pickup.version, kind: 'finish' })).toThrow('changed');
    expect(new PickupRepository().byId(pickup.id)?.status).toBe('published');
    expect(new PickupEventRepository().forPickup(pickup.id)).toEqual([]);
  });
  it('seats an eligible signup exactly once and claims the previewed open-roster version', () => {
    const space = seedSpace(db, { guildId: 'guild' });
    const pickup = new PickupRepository().create({ guildId: 'guild', createdBy: 'actor', format: 'pickup_vs_premade', startAt: 1000, roleLimit: 2, ...spaceSnapshot(space) });
    new SignupRepository().add(pickup.id, 'candidate', 'solo', 2);
    const request = { actorId: 'actor', guildId: 'guild', pickupId: pickup.id, expectedVersion: pickup.version,
      change: { kind: 'seat' as const, team: 'pickup' as const, role: 'solo' as const, userId: 'candidate' } };
    commitRosterChange(request);
    expect(new RosterSlotRepository().forPickup(pickup.id)).toEqual([expect.objectContaining({ userId: 'candidate', staffAssigned: true })]);
    expect(new PickupRepository().byId(pickup.id)?.version).toBe(pickup.version + 1);
    expect(() => commitRosterChange(request)).toThrow('changed');
  });
  it('persists a staff eligibility override and records it in the event', () => {
    const space = seedSpace(db, { guildId: 'guild' });
    const pickup = new PickupRepository().create({ guildId: 'guild', createdBy: 'actor', format: 'pickup_vs_premade', startAt: 1000, roleLimit: 2, ...spaceSnapshot(space) });
    new SignupRepository().add(pickup.id, 'norole', 'solo', 2);
    commitRosterChange({ actorId: 'actor', guildId: 'guild', pickupId: pickup.id, expectedVersion: pickup.version,
      change: { kind: 'seat', team: 'pickup', role: 'solo', userId: 'norole', overrideEligibility: true } });
    expect(new RosterSlotRepository().forPickup(pickup.id)).toEqual([expect.objectContaining({ userId: 'norole', eligibilityOverride: true })]);
    expect(new PickupEventRepository().forPickup(pickup.id).at(-1)?.payload).toMatchObject({ eligibilityOverride: true });
  });
  it('seats an external fill with no signup and records it in the event', () => {
    const space = seedSpace(db, { guildId: 'guild' });
    const pickup = new PickupRepository().create({ guildId: 'guild', createdBy: 'actor', format: 'pickup_vs_premade', startAt: 1000, roleLimit: 2, ...spaceSnapshot(space) });
    const change = { kind: 'seat' as const, team: 'pickup' as const, role: 'solo' as const, userId: 'outsider' };
    expect(() => commitRosterChange({ actorId: 'actor', guildId: 'guild', pickupId: pickup.id, expectedVersion: pickup.version, change }))
      .toThrow('changed');
    commitRosterChange({ actorId: 'actor', guildId: 'guild', pickupId: pickup.id, expectedVersion: pickup.version,
      change: { ...change, external: true } });
    expect(new RosterSlotRepository().forPickup(pickup.id)).toEqual([expect.objectContaining({ userId: 'outsider', staffAssigned: true, externalFill: true })]);
    expect(new PickupEventRepository().forPickup(pickup.id)[0]?.payload).toMatchObject({ userId: 'outsider', external: true });
  });
  it('replaces a draft slot with an external fill, but refuses one already rostered', () => {
    const pickup = ready();
    const [slot, other] = new RosterSlotRepository().forPickup(pickup.id);
    expect(() => commitRosterChange({ actorId: 'actor', guildId: 'guild', pickupId: pickup.id, expectedVersion: pickup.version,
      change: { kind: 'replace', slotId: slot!.id, userId: 'outsider' } })).toThrow('no longer signed up');
    expect(() => commitRosterChange({ actorId: 'actor', guildId: 'guild', pickupId: pickup.id, expectedVersion: pickup.version,
      change: { kind: 'replace', slotId: slot!.id, userId: other!.userId, external: true } })).toThrow('already on this roster');
    commitRosterChange({ actorId: 'actor', guildId: 'guild', pickupId: pickup.id, expectedVersion: pickup.version,
      change: { kind: 'replace', slotId: slot!.id, userId: 'outsider', external: true } });
    expect(new RosterSlotRepository().byId(slot!.id)).toMatchObject({ userId: 'outsider', staffAssigned: true, externalFill: true });
    expect(new PickupEventRepository().forPickup(pickup.id)[0]?.payload).toMatchObject({ newUserId: 'outsider', external: true });
  });
  it('refuses a mutation while publication is uncertain without advancing its version', () => {
    const pickup = ready();
    const slots = new RosterSlotRepository().forPickup(pickup.id);
    new PickupRepository().beginPublication(pickup.id, pickup.version, 'actor');
    new PickupRepository().markPublicationUncertain(pickup.id, 'timeout');
    const current = new PickupRepository().byId(pickup.id)!;
    expect(() => commitRosterChange({ actorId: 'actor', guildId: 'guild', pickupId: pickup.id, expectedVersion: current.version,
      change: { kind: 'swap', sourceSlotId: slots[0]!.id, targetSlotId: slots[1]!.id, staffAssigned: true } })).toThrow('changed');
    expect(new PickupRepository().byId(pickup.id)?.version).toBe(current.version);
    expect(new RosterSlotRepository().forPickup(pickup.id)).toEqual(slots);
  });
  it('rejects slots from another pickup and a request from another guild', () => {
    const pickup = ready(); const other = ready();
    const first = new RosterSlotRepository().forPickup(pickup.id)[0]!;
    const second = new RosterSlotRepository().forPickup(other.id)[0]!;
    const request = { actorId: 'actor', guildId: 'guild', pickupId: pickup.id, expectedVersion: pickup.version,
      change: { kind: 'swap' as const, sourceSlotId: first.id, targetSlotId: second.id, staffAssigned: true } };
    expect(() => commitRosterChange(request)).toThrow('slots');
    expect(() => commitRosterChange({ ...request, guildId: 'other-guild' })).toThrow('server');
    expect(new PickupRepository().byId(pickup.id)?.version).toBe(pickup.version);
  });
  it('records pending projection work in the same successful swap transaction', () => {
    const pickup = ready();
    new PickupRepository().setMessageIds(pickup.id, { reviewMessageId: 'staff-card' });
    const slots = new RosterSlotRepository().forPickup(pickup.id);
    commitRosterChange({ actorId: 'actor', guildId: 'guild', pickupId: pickup.id, expectedVersion: pickup.version,
      change: { kind: 'swap', sourceSlotId: slots[0]!.id, targetSlotId: slots[1]!.id, staffAssigned: true } });
    expect(new PickupProjectionRepository().unresolvedForPickup(pickup.id)).toEqual([
      expect.objectContaining({ surface: 'review', pickupVersion: pickup.version + 1, messageId: 'staff-card', status: 'pending' }),
    ]);
  });
  it('commits the exact shuffled assignments and rejects replay without changing them again', () => {
    const pickup = ready();
    const slots = new RosterSlotRepository().forPickup(pickup.id);
    const proposed = slots.map(s => ({ team: s.team, role: s.role, userId: s.userId }));
    const request = { actorId: 'actor', guildId: 'guild', pickupId: pickup.id, expectedVersion: pickup.version,
      change: { kind: 'shuffle' as const, slots: proposed } };
    commitRosterChange(request);
    expect(new RosterSlotRepository().forPickup(pickup.id).map(s => ({ team: s.team, role: s.role, userId: s.userId }))).toEqual(proposed);
    expect(() => commitRosterChange(request)).toThrow('changed');
    expect(new PickupEventRepository().forPickup(pickup.id)).toHaveLength(1);
  });
  function published() {
    const pickup = ready();
    new PickupRepository().transitionStatus(pickup.id, 'roster_ready', 'published');
    db.prepare(`UPDATE pickups SET roster_message_id = 'roster-msg' WHERE id = ?`).run(pickup.id);
    return new PickupRepository().byId(pickup.id)!;
  }
  const cancel = (pickupId: number, expectedVersion: number) =>
    commitLifecycleChange({ actorId: 'actor', guildId: 'guild', pickupId, expectedVersion, kind: 'cancel' });
  it('cancels a published pickup with fromStatus, one notice and a roster projection', () => {
    const pickup = published();
    cancel(pickup.id, pickup.version);
    expect(new PickupRepository().byId(pickup.id)).toMatchObject({ status: 'cancelled', version: pickup.version + 1 });
    expect(new PickupEventRepository().forPickup(pickup.id)).toMatchObject([{ eventType: 'pickup_cancelled', payload: { fromStatus: 'published' } }]);
    expect(new PickupNotificationRepository().forPickup(pickup.id)).toMatchObject([{
      kind: 'cancelled_notice', dedupeKey: `cancelled_notice:${pickup.id}`, channelId: pickup.rosterChannelId,
    }]);
    expect(new PickupProjectionRepository().blockingForPickup(pickup.id, pickup.version + 1)).not.toEqual([]);
    expect(new PickupRepository().cancellable('guild').map(p => p.id)).not.toContain(pickup.id);
  });
  it('lists a published pickup as cancellable', () => {
    const pickup = published();
    expect(new PickupRepository().cancellable('guild').map(p => p.id)).toEqual([pickup.id]);
  });
  it('records fromStatus and queues no notice when cancelling before publish', () => {
    const pickup = ready();
    cancel(pickup.id, pickup.version);
    expect(new PickupEventRepository().forPickup(pickup.id)).toMatchObject([{ payload: { fromStatus: 'roster_ready' } }]);
    expect(new PickupNotificationRepository().forPickup(pickup.id)).toEqual([]);
  });
  it.each(['publishing', 'repairing', 'uncertain'])('refuses to cancel a published pickup while publication is %s', (state) => {
    const pickup = published();
    db.prepare('UPDATE pickups SET publication_status = ? WHERE id = ?').run(state, pickup.id);
    expect(() => cancel(pickup.id, pickup.version)).toThrow('no longer available');
    expect(new PickupRepository().byId(pickup.id)).toMatchObject({ status: 'published', version: pickup.version });
    expect(new PickupEventRepository().forPickup(pickup.id)).toEqual([]);
    expect(new PickupNotificationRepository().forPickup(pickup.id)).toEqual([]);
  });
  it('refuses to cancel a finished pickup', () => {
    const pickup = published();
    commitLifecycleChange({ actorId: 'actor', guildId: 'guild', pickupId: pickup.id, expectedVersion: pickup.version, kind: 'finish' });
    const finished = new PickupRepository().byId(pickup.id)!;
    for (const projection of new PickupProjectionRepository().blockingForPickup(pickup.id, finished.version)) {
      new PickupProjectionRepository().markApplied(projection.id);
    }
    expect(() => cancel(pickup.id, finished.version)).toThrow('no longer available');
    expect(new PickupRepository().byId(pickup.id)?.status).toBe('finished');
    expect(new PickupNotificationRepository().forPickup(pickup.id)).toEqual([]);
  });
  it('refuses a stale cancel of a published pickup', () => {
    const pickup = published();
    new PickupRepository().bumpVersion(pickup.id, pickup.version);
    expect(() => cancel(pickup.id, pickup.version)).toThrow('changed');
    expect(new PickupRepository().byId(pickup.id)?.status).toBe('published');
    expect(new PickupNotificationRepository().forPickup(pickup.id)).toEqual([]);
  });
  it('does not queue a second notice when cancelled twice', () => {
    const pickup = published();
    cancel(pickup.id, pickup.version);
    expect(() => cancel(pickup.id, pickup.version + 1)).toThrow();
    expect(new PickupNotificationRepository().forPickup(pickup.id)).toHaveLength(1);
    expect(new PickupEventRepository().forPickup(pickup.id)).toHaveLength(1);
  });
  it('rolls back replacement, version, and event if its durable notice cannot be scheduled', () => {
    const pickup = ready();
    new PickupRepository().transitionStatus(pickup.id, 'roster_ready', 'published');
    const slots = new RosterSlotRepository().forPickup(pickup.id);
    vi.spyOn(PickupNotificationRepository.prototype, 'schedule').mockImplementation(() => { throw new Error('outbox unavailable'); });
    expect(() => commitRosterChange({ actorId: 'actor', guildId: 'guild', pickupId: pickup.id, expectedVersion: pickup.version,
      change: { kind: 'replace', slotId: slots[0]!.id, userId: 'substitute' } })).toThrow('outbox unavailable');
    expect(new PickupRepository().byId(pickup.id)?.version).toBe(pickup.version);
    expect(new RosterSlotRepository().forPickup(pickup.id)).toEqual(slots);
    expect(new PickupEventRepository().forPickup(pickup.id)).toEqual([]);
  });
  it('rolls back the version and swap when the event cannot be recorded', () => {
    const pickup = ready();
    const slots = new RosterSlotRepository().forPickup(pickup.id);
    vi.spyOn(PickupEventRepository.prototype, 'record').mockImplementation(() => { throw new Error('event unavailable'); });
    expect(() => commitRosterChange({ actorId: 'actor', guildId: 'guild', pickupId: pickup.id, expectedVersion: pickup.version,
      change: { kind: 'swap', sourceSlotId: slots[0]!.id, targetSlotId: slots[1]!.id, staffAssigned: true } })).toThrow('event unavailable');
    expect(new PickupRepository().byId(pickup.id)?.version).toBe(pickup.version);
    expect(new RosterSlotRepository().forPickup(pickup.id)).toEqual(slots);
    expect(new PickupEventRepository().forPickup(pickup.id)).toEqual([]);
  });
});
