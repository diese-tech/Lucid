/**
 * Cancelling a pickup.
 *
 * Cancelling is destructive in the only sense that matters here: it rewrites a
 * message players have already reacted to, and it closes signups for good. So
 * staff flow has exactly one confirmation step. The lifecycle worker can also
 * cancel overdue unpublished games under the automatic three-hour policy.
 */

import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  StringSelectMenuBuilder,
} from 'discord.js';
import type {
  ChatInputCommandInteraction,
  Client,
  GuildMember,
  MessageComponentInteraction,
} from 'discord.js';

import { getDatabase } from '../../db/index.js';
import { GuildConfigRepository } from '../../db/repositories/guild-config.js';
import { PickupEventRepository } from '../../db/repositories/pickup-events.js';
import { PickupSpaceRepository } from '../../db/repositories/pickup-spaces.js';
import { PickupRepository } from '../../db/repositories/pickups.js';
import { RosterSlotRepository } from '../../db/repositories/roster-slots.js';
import type { Pickup, PickupSpace } from '../../db/repositories/types.js';
import type { PickupFormat } from '../../domain/roles.js';
import { shortLabel } from '../../domain/time.js';
import { textChannel } from '../channels.js';
import { controlCardRows } from '../components.js';
import { Action, encodeId, type DecodedId } from '../ids.js';
import { UNAUTHORIZED_MESSAGE, isAuthorized, requireAuthorizedForPickup, requireCanonicalEntryMessage } from '../permissions.js';
import { PROJECTION_CONFLICT_MESSAGE, projectSurface } from '../projection.js';
import { renderCancelledCard, renderClosedRoster, renderSignupPost } from '../render.js';
import { resolveUnresolvedProjections } from './review.js';

export { textChannel };

const MAX_SELECT_OPTIONS = 25;

const FORMAT_LABELS: Record<PickupFormat, string> = {
  pickup_vs_pickup: 'Pickup vs Pickup',
  pickup_vs_premade: 'Pickup vs Premade',
};

/**
 * A refusal the coordinator should be shown verbatim.
 *
 * `cancelPickup` does the work and reports nothing on success, so the one thing
 * it does need to communicate — "you cannot cancel this one, and here is why" —
 * travels as a thrown error with a ready-to-display message.
 */
export class CancelRefusedError extends Error {}

/**
 * Guard wrapper.
 *
 * `requireAuthorizedForPickup` is typed against discord.js's `Interaction`
 * union, which lists the concrete button/select classes rather than the
 * shared `MessageComponentInteraction` base they all extend. Every component
 * interaction we receive is one of those classes at runtime, so this narrowing
 * cast is safe — it only exists to satisfy the union.
 */
function authorizeForPickup(
  interaction: MessageComponentInteraction,
  pickup: Pickup,
): Promise<PickupSpace | null> {
  return requireAuthorizedForPickup(
    interaction as unknown as Parameters<typeof requireAuthorizedForPickup>[0],
    pickup,
  );
}

/** This pickup's guild timezone, for display only — see product-spec on scope. */
function timezoneFor(guildId: string): string {
  return new GuildConfigRepository().get(guildId)?.timezone ?? 'America/New_York';
}

function pickupLabel(pickup: Pickup, timezone: string): string {
  return `${FORMAT_LABELS[pickup.format]} — ${shortLabel(pickup.startAt, timezone)}`;
}

function confirmRow(pickupId: number): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(encodeId(Action.CancelConfirm, pickupId, 'yes'))
      .setLabel('Cancel Pickup')
      .setStyle(ButtonStyle.Danger),
    new ButtonBuilder()
      .setCustomId(encodeId(Action.CancelConfirm, pickupId, 'no'))
      .setLabel('Keep It')
      .setStyle(ButtonStyle.Secondary),
  );
}

function confirmText(pickup: Pickup, timezone: string): string {
  return [
    `Cancel **${pickupLabel(pickup, timezone)}**?`,
    '',
    'The public signup post will be struck through and signups will close. This cannot be undone.',
  ].join('\n');
}

/* -------------------------------------------------------------------------- */
/* Slash command                                                              */
/* -------------------------------------------------------------------------- */

/** `/pickup cancel` — no arguments; Lucid works out what there is to cancel. */
export async function handleCancelCommand(
  interaction: ChatInputCommandInteraction,
): Promise<void> {
  if (!interaction.guildId) return;
  const guildId = interaction.guildId;

  const spaces = new PickupSpaceRepository().list(guildId);
  if (spaces.length === 0) {
    await interaction.reply({
      content: 'No Pickup Spaces are configured yet. An admin can create one with `/pickup space create`.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  // Cancel lists across every space at once, so authorization here can't defer
  // to a single space the way component handlers do — it has to be resolved
  // per space up front, and the list filtered down to what this actor may
  // touch. A role authorized in one space grants no authority in another.
  const member = interaction.member as GuildMember | null;
  const authorizedSpaceIds = new Set(
    spaces.filter((space) => isAuthorized(member, space)).map((space) => space.id),
  );
  if (authorizedSpaceIds.size === 0) {
    await interaction.reply({ content: UNAUTHORIZED_MESSAGE, flags: MessageFlags.Ephemeral });
    return;
  }

  const open = new PickupRepository()
    .cancellable(guildId)
    .filter((pickup) => pickup.pickupSpaceId !== null && authorizedSpaceIds.has(pickup.pickupSpaceId));
  const timezone = timezoneFor(guildId);

  if (open.length === 0) {
    await interaction.reply({
      content: 'There are no open pickups to cancel.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  if (open.length === 1) {
    // With only one candidate there is nothing to disambiguate, so the picker
    // would be a menu of one. Skip it and go straight to the confirmation —
    // which is never skipped.
    const pickup = open[0]!;
    await interaction.reply({
      content: confirmText(pickup, timezone),
      components: [confirmRow(pickup.id)],
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const menu = new StringSelectMenuBuilder()
    // Several pickups can run at once, so the picker is keyed on the pickup the
    // coordinator chooses here rather than on anything about this message.
    .setCustomId(encodeId(Action.CancelPick, 0))
    .setPlaceholder('Select the pickup to cancel')
    .addOptions(
      open.slice(0, MAX_SELECT_OPTIONS).map((pickup) => ({
        label: pickupLabel(pickup, timezone).slice(0, 100),
        value: String(pickup.id),
      })),
    );

  await interaction.reply({
    content: 'Which pickup do you want to cancel?',
    components: [new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu)],
    flags: MessageFlags.Ephemeral,
  });
}

/* -------------------------------------------------------------------------- */
/* Components                                                                 */
/* -------------------------------------------------------------------------- */

export async function handleCancelComponent(
  interaction: MessageComponentInteraction,
  decoded: DecodedId,
): Promise<void> {
  const pickups = new PickupRepository();

  switch (decoded.action) {
    case Action.Cancel: {
      // The Cancel button on the staff card. That card is a normal channel
      // message, so we answer ephemerally instead of editing it out from under
      // everyone reading it.
      const pickup = pickups.byId(decoded.pickupId);
      if (!pickup) {
        await interaction.reply({ content: 'That pickup no longer exists.', flags: MessageFlags.Ephemeral });
        return;
      }
      if (!(await authorizeForPickup(interaction, pickup))) return;
      // This button lives directly on the persistent staff card -- CancelPick
      // and CancelConfirm below are ephemeral continuations of their own and
      // must never be checked this way (issue #35's canonical-message-ID
      // binding; see requireCanonicalEntryMessage's own doc comment).
      if (!(await requireCanonicalEntryMessage(interaction, pickup.reviewMessageId))) return;
      await interaction.reply({
        content: confirmText(pickup, timezoneFor(pickup.guildId)),
        components: [confirmRow(pickup.id)],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    case Action.CancelPick: {
      const chosen = interaction.isStringSelectMenu() ? interaction.values[0] : undefined;
      const pickup = chosen ? pickups.byId(Number(chosen)) : null;
      if (!pickup) {
        await interaction.update({ content: 'That pickup no longer exists.', components: [] });
        return;
      }
      if (!(await authorizeForPickup(interaction, pickup))) return;
      await interaction.update({
        content: confirmText(pickup, timezoneFor(pickup.guildId)),
        components: [confirmRow(pickup.id)],
      });
      return;
    }

    case Action.CancelConfirm: {
      const pickup = pickups.byId(decoded.pickupId);
      if (!pickup) {
        await interaction.update({ content: 'That pickup no longer exists.', components: [] });
        return;
      }
      if (!(await authorizeForPickup(interaction, pickup))) return;

      if (decoded.args[0] !== 'yes') {
        await interaction.update({
          content: 'No changes made. The pickup is still open.',
          components: [],
        });
        return;
      }

      await interaction.deferUpdate();
      try {
        await cancelPickup(interaction.client, decoded.pickupId, interaction.user.id);
      } catch (error) {
        const message =
          error instanceof CancelRefusedError
            ? error.message
            : 'Something went wrong cancelling that pickup. Nothing was changed.';
        await interaction.editReply({ content: message, components: [] });
        return;
      }

      await interaction.editReply({
        content: 'Pickup cancelled. The signup post has been updated.',
        components: [],
      });
      return;
    }

    default:
      return;
  }
}

/* -------------------------------------------------------------------------- */
/* The work                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * Close a pickup and update both of its messages.
 *
 * Throws `CancelRefusedError` when the pickup is not in a cancellable state.
 *
 * `actorUserId` is optional (defaulting to no recorded actor) purely so
 * existing callers/tests that predate issue #35's audit trail keep working
 * unchanged; the one production call site (handleCancelComponent below)
 * always passes the confirming coordinator's ID.
 */
export async function cancelPickup(
  client: Client,
  pickupId: number,
  actorUserId: string | null = null,
  timeout?: { cutoffSeconds: number },
): Promise<void> {
  const pickups = new PickupRepository();
  const pickup = pickups.byId(pickupId);
  if (!pickup) throw new CancelRefusedError('That pickup no longer exists.');

  // Issue #35 requirement 7: never layer Cancel onto a delivery Lucid cannot
  // yet confirm landed -- try to resolve it live first.
  if (!(await resolveUnresolvedProjections(client, pickup))) {
    throw new CancelRefusedError(PROJECTION_CONFLICT_MESSAGE);
  }

  // Conditional write, so two coordinators confirming at the same instant
  // cannot both go on to rewrite the signup post. The audit event is written
  // in the same transaction as the transition, not after, so a crash between
  // the two can never leave one without the other.
  const moved = getDatabase().transaction(() => {
    const changed = timeout
      ? pickups.cancelUnpublishedPastDeadline(pickupId, timeout.cutoffSeconds)
      : pickups.transitionStatusFromAny(pickupId, ['open', 'roster_ready'], 'cancelled');
    if (changed) new PickupEventRepository().record(
      pickupId, timeout ? null : actorUserId, 'pickup_cancelled', timeout ? { reason: 'timeout' } : {},
    );
    return changed;
  })();
  if (!moved) {
    if (timeout) throw new CancelRefusedError('That pickup is no longer due for automatic cancellation.');
    const current = pickups.byId(pickupId);
    if (current?.status === 'published') {
      // A published roster is already public and people are organising around
      // it. Pulling it out from under them is not what "cancel" should do here.
      throw new CancelRefusedError(
        'That roster has already been published, so it can no longer be cancelled. Use **Replace Player** on the published roster to swap someone out.',
      );
    }
    if (current?.status === 'finished') {
      throw new CancelRefusedError('That pickup has already finished, so it can no longer be cancelled.');
    }
    throw new CancelRefusedError('That pickup has already been cancelled.');
  }

  await writeCancelledMessages(client, pickups.byId(pickupId)!);
}

/**
 * Write the cancelled form of both of a pickup's messages.
 *
 * Split out of cancelPickup so startup recovery (see reconcile.ts) can
 * re-apply the exact same edits for a pickup the database already committed
 * to `cancelled` but whose messages might not reflect that — either because
 * the edit below failed and was swallowed (see the comments in each branch)
 * or because the process didn't survive long enough to attempt it at all.
 * Both edits derive from the pickup and its durable cancellation event, so
 * recovery retains the automatic-timeout explanation.
 */
export async function writeCancelledMessages(client: Client, snapshot: Pickup): Promise<void> {
  // Callers may hold the pre-commit snapshot (still `published`); render from current state.
  const pickup = new PickupRepository().byId(snapshot.id) ?? snapshot;
  // The durable event keeps the explanation intact across restarts and retries.
  const timedOut = new PickupEventRepository().forPickup(pickup.id)
    .some((event) => event.eventType === 'pickup_cancelled' && event.payload.reason === 'timeout');
  // The public signup post becomes the cancelled form: struck-through title and
  // one plain line. Reaction handlers already ignore cancelled pickups, so
  // leftover reactions on it are harmless. Durably tracked (issue #35's
  // delivery recovery) -- this is the ONLY writer of the 'signup' surface
  // after creation, so an unresolved attempt here can never be raced by a
  // later mutation on this pickup (cancellation is terminal).
  const signupChannel = await textChannel(client, pickup.signupChannelId);
  if (signupChannel && pickup.signupMessageId) {
    const signupMessageId = pickup.signupMessageId;
    await projectSurface({
      pickupId: pickup.id,
      surface: 'signup',
      messageId: signupMessageId,
      edit: async () => {
        const message = await signupChannel.messages.fetch(signupMessageId);
        await message.edit({ content: renderSignupPost({ ...pickup, cancelled: true, timedOut }) });
      },
    });
  }

  // The staff card keeps its buttons, disabled, rather than losing them — a
  // greyed-out control reads as "already done", a vanished one reads as a bug.
  const reviewChannel = await textChannel(client, pickup.reviewChannelId);
  if (reviewChannel && pickup.reviewMessageId) {
    const reviewMessageId = pickup.reviewMessageId;
    await projectSurface({
      pickupId: pickup.id,
      surface: 'review',
      messageId: reviewMessageId,
      edit: async () => {
        const message = await reviewChannel.messages.fetch(reviewMessageId);
        await message.edit({
          content: '',
          embeds: [renderCancelledCard(pickup, timedOut)],
          components: controlCardRows(pickup.id, { disabled: true }),
        });
      },
    });
  }

  // A pickup cancelled after publication also has a public roster post.
  await writeClosedRoster(client, pickup, 'cancelled');
}

/**
 * Collapse a closed pickup's public roster post to the compact form, with no
 * buttons. Shared by cancel and finish (manual and automatic), and re-run by
 * startup recovery through those same writers. A pickup that never got a
 * roster post has nothing to collapse.
 */
export async function writeClosedRoster(client: Client, pickup: Pickup, outcome: 'finished' | 'cancelled'): Promise<void> {
  if (!pickup.rosterMessageId) return;
  const channel = await textChannel(client, pickup.rosterChannelId);
  if (!channel) return;
  const rosterMessageId = pickup.rosterMessageId;
  await projectSurface({
    pickupId: pickup.id,
    surface: 'roster',
    messageId: rosterMessageId,
    edit: async () => {
      const message = await channel.messages.fetch(rosterMessageId);
      await message.edit({
        content: renderClosedRoster(pickup, new RosterSlotRepository().forPickup(pickup.id), outcome),
        components: [],
        embeds: [],
        allowedMentions: { parse: [] },
      });
    },
  });
}
