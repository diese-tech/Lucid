# Cancel a published pickup — implementation plan

Status: planned 2026-12-10. Planning: Claude Code. Implementation: workers C1 and C2 below.

## Problem

After a roster is posted, staff sometimes no longer need the scrim. Lucid only offers **Cancel** while a pickup is `open` or `roster_ready`. The only way to close a posted roster is **Finish**, which records the scrim as played (pickup 191, 2026-12-10). Staff asked for a real cancel.

## Reference

Ratatoskr does **not** do this. `scoutCancel.ts` refuses a published setup with "That setup is already published and cannot be cancelled. Use **Replace player** on …" (`publishedDirection`). This is new behaviour for Lucid, not parity.

## Today in Lucid

| Piece | Current rule |
| --- | --- |
| `commitLifecycleChange` (`pickup-operations.ts`) | `transitionStatusFromAny(id, ['open', 'roster_ready'], 'cancelled')` |
| `PickupRepository.cancellable` | `status IN ('open', 'roster_ready')` |
| Manage panel (`manage.ts`) | Cancel button only for `open` / `roster_ready`; `/pickup cancel` picker lists those two statuses |
| `writeCancelledMessages` (`cancel.ts`) | Rewrites the **signup** post and the **staff** card. No public roster post exists before publish, so it never touches one. |
| Notifications (`notifications.ts`) | Roster reminders already skip when `status !== 'published'` |
| Auto-finish (`auto-finish.ts`) | Acts only on `published`, so a cancelled pickup is left alone |

## Design

- **Allowed:** `published`, as long as `publicationStatus` isn't `publishing`, `repairing` or `uncertain`. The existing projection-blocking check stays.
- **Not allowed:** `finished` and `cancelled` are terminal and stay that way. Pickup 191 is already finished, so its record stays as it is (see the open questions).
- **Confirmation:** the same private preview and Confirm as today, bound to the pickup version. For a published pickup the preview names the seated players and says they'll be notified.
- **Commit:** in one transaction:
  - move `published` to `cancelled`;
  - bump the version;
  - record `pickup_cancelled` with `{ fromStatus: 'published' }`;
  - start projections for the signup, review **and roster** surfaces;
  - queue a durable `cancelled_notice` notification.
- **Public roster post:** collapsed in place to the compact closed form below (✕ cancelled), with no buttons. Use the existing projection and recovery machinery so a failed edit gets retried rather than lost.
- **Player notice:** one message in the roster channel that mentions each seated player, sent through the notification outbox (new kind). It's skipped if the pickup is no longer cancelled.
- **Entry points:** the Cancel button in the manage panel for a published pickup, and the `/pickup cancel` picker.
- **When nobody can replace a player:** once a seat is flagged "replacement needed" (Can't Play), the staff notification and the manage panel offer **Cancel pickup** next to Replace Player. A posted roster is otherwise only editable through Replace, so this is the main reason staff need Cancel. The public roster card gets no new button; cancelling stays staff-only.
- **Out of scope:** un-cancelling, cancelling a finished pickup, and changing the automatic three-hour finish.

### Shared contract (C1 owns it; C2 codes against it)

```ts
// pickup-operations.ts: commitLifecycleChange accepts kind 'cancel' from 'published' too
// db/repositories/pickups.ts
cancellable(guildId): Pickup[]          // status IN ('open','roster_ready','published')
// db/repositories/types.ts: PickupNotificationKind gains 'cancelled_notice'
```

## Compact closed roster posts (requested 2026-12-10)

`#pickup-scrim-rosters` fills up because a finished roster post keeps its full layout and three greyed-out buttons forever. Signup posts already collapse to `✓ Pickup finished · View Final Roster` (`renderFinishedSignupPost`), so roster posts should match. No archive channel.

- When a pickup is finished (manually or by the automatic three-hour finish) or cancelled, the public roster post is edited down to a few lines with **no components**:
  ```
  ✓ Pickup finished · #163 · Wed 20:00 · Pickup vs Ark request
  Pickup: Solo @Flash · Jungle @NinjaXK · Mid @DJL4 · Support @TheVamp · Carry @iKill
  ```
  That's **Pickup vs Premade** (one rostered team; the opponent is `premade_name`). **Pickup vs Pickup** (Order vs Chaos, e.g. pickup #3) gets one line per team:
  ```
  ✓ Pickup finished · #3 · Mon 18:00 · Order vs Chaos
  Order: Solo @imsocheeky · Jungle @Juuvy · Mid @Eriis · Support @Duklas · Carry @DW | Lil Puddle
  Chaos: Solo @manny · Jungle @Alidoro · Mid @Bops · Support @Meisner · Carry @Rich
  ```
  Teams come from `teamsForFormat(format)` and labels from `TEAM_LABELS`, in `ROLES` order, so both formats share one renderer. Edge cases:
  - an empty seat shows `Role —` (a pickup cancelled before it filled);
  - a missing `premade_name` shows `Premade`;
  - a cancelled pickup that never got a roster post has nothing to collapse.

  Cancelled pickups use `✕ Pickup cancelled` on the first line. An edit pings nobody. The signup post's "View Final Roster" link still lands on it.
- The "replacement needed" warnings and the `lucid:roster:<id>` marker line drop from the compact form. Keep the marker only if `message-recovery.ts` still needs it for a terminal pickup; it doesn't, because the terminal paths never call `findOrRepost` for a recorded ID.
- **Deleted posts are tolerated:** `projectSurface` treats Discord "Unknown Message" (10008) or "Unknown Channel" (10003) on a **finished or cancelled** pickup as resolved (`applied`, note `message-deleted`). Today it leaves the row `pending`, so startup recovery retries a manually deleted post forever. On live pickups the behaviour is unchanged.
- **Backfill:** a one-off script (`scripts/compact-closed-rosters.ts`) edits existing finished and cancelled roster posts into the compact form, skipping deleted ones. Reconcile only revisits the last 7 days, so older posts need this.

## Workers

**Order:** this work starts after the open external-fill items land, because both touch `manage.ts`, `pickup-operations.ts` and `schema.ts`. Those items are W4 (`/pickup fill`) and the staff eligibility override. After that, C1, C2 and C3 run in parallel, C2 stacked on C1's contract commit. C3 shares no files with them. Merge C1 first; C3 any time.

### C1 — lifecycle + data

Files: `src/discord/pickup-operations.ts`, `src/db/repositories/pickups.ts`, `src/db/repositories/pickup-notifications.ts`, `src/db/repositories/types.ts`, `src/db/schema.ts` (new migration widening the notification `kind` CHECK; copy-table rebuild like migration 015), tests.

- Allow cancel from `published` under the publication-status guard.
- Make the event payload carry `fromStatus`.
- Enqueue a `cancelled_notice` row (deduped per pickup) in the same transaction.
- Tests: published→cancelled succeeds; refused while publishing, repairing or uncertain; refused when finished; version-stale refused; the notice is queued exactly once; the migration preserves existing notification rows.

### C2 — Discord surfaces

Files: `src/discord/flows/cancel.ts`, `src/discord/flows/finish.ts`, `src/discord/render.ts`, `src/discord/flows/manage.ts`, `src/discord/notifications.ts`, `src/discord/help.ts`, `docs/pickup-command-reference.md`, `docs/ux-flow.md`, tests.

- New `renderClosedRoster(pickup, slots, 'finished' | 'cancelled')` in `render.ts` producing the compact form above. `writeCancelledMessages` projects it to the roster surface when `rosterMessageId` is set, and `writeFinishedMessages` (`flows/finish.ts`, added to C2's files) switches to it with `components: []`.
- The replacement-needed staff notification and the panel's published view show a **Cancel pickup** button next to Replace Player. It routes to the same Cancel preview.
- `notifications.ts` delivers `cancelled_notice`: it mentions the seated players, and skips if the pickup isn't `cancelled` or the roster is empty.
- `manage.ts`:
  - add a Cancel button to the published action row (danger style);
  - add `published` to the cancel picker's status list;
  - make the published preview text list the players who'll be notified.
- Help and docs: say staff can cancel after posting, and that players get notified.
- Tests: finished and cancelled roster posts render compact with no components, for **both formats** (Order + Chaos lines; Pickup line + premade name), plus an empty seat and a missing premade name; the notice is sent once and skipped when not cancelled; the panel shows Cancel on a published pickup; the `/pickup cancel` picker lists published pickups.

### C3 — deleted-post tolerance + backfill

Files: `src/discord/projection.ts`, new `scripts/compact-closed-rosters.ts`, tests.

- In `projectSurface`, resolve 10008 or 10003 as `applied` (note `message-deleted`) when the pickup is `finished` or `cancelled`; otherwise keep the current behaviour.
- The backfill script imports C2's `renderClosedRoster`, so run it after C2 merges. Make it a dry run by default, with `--apply` to edit, and report counts of edited, skipped (deleted) and failed. It must handle the oldest posts (e.g. pickup #3, Aug 2026, Pickup vs Pickup) where newer columns may be null, and it never touches open or published pickups.
- Tests: a deleted post on a finished pickup resolves and reconcile stops retrying it; a deleted post on a published pickup still ends `pending`.

## Open questions (defaults used unless told otherwise)

1. **Notify players on cancel?** Default yes: one channel message mentioning the seated roster.
2. **Allow cancelling an already-finished pickup?** No (confirmed 2026-12-10). Existing finished and cancelled pickups stay as they are, 191 and 192 included.

## Checks

Every PR runs `npm run typecheck`, `npx vitest run` and `npm run build`. Live check in a test Pickup Space (no worker runs this): publish, cancel from the panel, and confirm the roster post flips to cancelled with buttons disabled, the notice pings the roster once, the reminder doesn't fire, and auto-finish leaves it alone.
