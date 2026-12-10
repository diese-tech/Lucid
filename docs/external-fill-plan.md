# Staff external fill — implementation plan

Status: planned 2026-12-10. Planning: Claude Code. Implementation: Codex workers W1–W4 below.

## Problem

Staff often find a player outside the signup list when nobody eligible is left. Today Lucid accepts a non-signup **only** for a published roster's Replace Player (`manage.ts` `candidatePicker`: the `UserSelectMenuBuilder` "Or choose a current server member" row requires `pickup.status === 'published'`). Before publish, staff have to send the player to the signup post, wait for them to react, then seat them from the control panel.

Ratatoskr (read-only reference) lets staff pick any member from a type-to-search user picker on the **draft** too: `scoutReview.ts` `edituser:explicit` ("Or choose another player") next to the signup list, plus `scoutPublish.ts` `publisheduser`. It checks the member is in the guild, isn't a bot and holds the eligibility role, then writes a staff-assigned slot.

## Gap

| Stage | Lucid today | Ratatoskr | Target |
| --- | --- | --- | --- |
| `open` — Seat Player into an empty seat | signups only (`addFixedSlot` refuses `user_withdrawn` when there's no signup) | signups only | **signups + any member (typeahead)**. This is the case the user named: "no eligible players". |
| `roster_ready` — replace a draft slot | signups only | signups + any member | signups + any member |
| `published` — Replace Player | signups + any member | signups + any member | unchanged |

Three things break if a non-signup gets seated before publish without a marker. All three key off "has a signup":

1. `pruneStaleFixedSlots` (`roster-slots.ts`) deletes staff-assigned slots whose user isn't in the eligible-signup set, so the fill gets deleted on the next signup event while the pickup is `open`.
2. `withdrawnUserIds` (`review.ts`) treats a staff-assigned slot with no signup as withdrawn, which **blocks Publish**.
3. `addFixedSlot` refuses a user with no signup row.

## Design

- Add a new column, `roster_slots.external_fill INTEGER NOT NULL DEFAULT 0`, in a new migration appended to `src/db/schema.ts`. Never edit a migration that has already shipped. An external fill is always `staff_assigned = 1` too, so it stays pinned through regeneration (`readFixedSlots` / `generateWorkingRoster` already pin those).
- An external fill skips the signup checks (1–3 above) but **not** the eligibility checks. It must still be a current guild member, not a bot, and hold one of `pickup.eligibilityRoleIds` (`verifyCurrentCandidate`). Publish's `ineligible` check must cover it.
- Decide `external` at preview time: `external = !SignupRepository.hasAnySignup(pickupId, userId)`. A member who did sign up goes through the existing path unchanged, including the off-role warning.
- Every write still goes through `commitRosterChange` (version claim, fingerprint, projection, event, all in one transaction) and still needs the exact preview + Confirm. No new commit path.
- The event payload gets `external: true` (`player_seated` / replacement events) for the audit trail.
- Shuffle regenerates from signups and already says "including manual assignments", so it drops external fills. Keep that behaviour, but list the fills it will drop in the shuffle preview.
- `setOccupant` clears `external_fill` when a signup replaces an external fill.
- Out of scope: legacy `seat.ts` / `review.ts` `ers` pickers. The router already sends those entries (`MANAGEMENT_ENTRIES`) into the manage workspace. Don't add the feature to them.

### Contract shared by all workers (W1 owns it; W2 and W3 code against it)

```ts
// src/db/repositories/types.ts
interface RosterSlot { /* … */ externalFill: boolean }

// src/discord/pickup-operations.ts
type SeatChange = { kind: 'seat'; team: Team; role: Role; userId: string; external?: boolean };
type RosterChange = … | { kind: 'replace'; slotId: number; userId: string; external?: boolean } | …;

// src/db/repositories/roster-slots.ts
addFixedSlot(pickupId, team, role, userId, opts?: { external?: boolean }): AddFixedSlotOutcome;
setOccupant(slotId, userId, staffAssigned = false, external = false): void;
```

## Worker split

The workers run in parallel wherever their files don't overlap. W2 and W3 can start right away against the contract above, but **merge order is W1 → (W2, W3 in either order) → W4**. Each worker works on its own `codex/external-fill-wN` branch and opens its own PR. If a worker needs a file outside its list, it stops and flags it in its PR rather than editing that file.

### W1 — data + domain (foundation, merge first)

Files: `src/db/schema.ts`, `src/db/repositories/roster-slots.ts`, `src/db/repositories/types.ts`, `src/discord/pickup-operations.ts`, `src/discord/flows/review.ts` (`withdrawnUserIds` and the publish `ineligible` check **only**), tests under `tests/` for these.

- Migration plus the `externalFill` mapping in every slot read.
- `addFixedSlot`: when `external`, skip the `signups` existence check (keep the `status = 'open'` and location/duplicate-user checks), and write `staff_assigned = 1, external_fill = 1`.
- `pruneStaleFixedSlots`: never prune `external_fill` slots.
- `withdrawnUserIds`: `external_fill` slots are never "withdrawn".
- Publish `ineligible`: run the eligibility-role check on external fills too.
- `commitRosterChange`: thread `external` through to seat and replace. For an external replace, the target must not already be rostered.
- Tests: a seated external fill survives prune, doesn't block publish, still blocks publish when it loses the eligibility role, rejects a duplicate user, and is cleared by `setOccupant` with a signup. Also check the migration on an existing DB.

### W2 — manage workspace UI (needs the W1 contract)

Files: `src/discord/flows/manage.ts`, its tests.

- `candidatePicker`: always render the `UserSelectMenuBuilder` row ("Or type any server member's name") for `candidateKind` `seat` (status `open`) and `replace` (status `roster_ready` and `published`). With zero eligible signups, still render the picker and say so in the message instead of showing an empty list.
- `ManageSelect` handler: widen the `external` guard to those three cases. Refuse bots and already-rostered users. Run `verifyCurrentCandidate`. Compute `external = !hasAnySignup` and pass it in the change.
- Preview text for an external fill: `⚠️ <@id> has not signed up. Staff fill.` The shuffle preview lists external fills it will drop.
- Tests: the picker appears in all three states, external seat and replace previews reach `commitRosterChange` with `external: true`, a bot or ineligible member is refused, and a stale version is refused.

### W3 — presentation + docs (needs only `RosterSlot.externalFill`)

Files: `src/discord/render.ts`, `src/discord/help.ts`, `docs/pickup-command-reference.md`, `docs/ux-flow.md`, `README.md`, tests for render/help.

- Roster/review/control cards show a small "(staff fill)" marker on `externalFill` slots.
- `/help` and the docs describe "type any member's name" in Seat Player and Replace Player, and that the eligibility role still applies.

### W4 — optional typed shortcut `/pickup fill` (after W1+W2 merge)

Files: `src/discord/commands.ts`, `src/discord/router.ts`, new `src/discord/flows/fill.ts`, tests.

- `/pickup fill pickup:<autocomplete> seat:<autocomplete: open seat or occupied slot> member:<user>`.
- Same authorization as `/pickup manage`. It builds the same change and calls W2's preview, so it still needs Confirm and adds no new write path.
- Ship only if the in-workspace picker isn't enough for staff.

## Checks every PR runs

`npm run typecheck`, `npm test`, `npm run build` on Node 22. Live acceptance in a disposable Pickup Space (not run by workers): seat an external fill while open, wait for a signup event, and check it's still seated. Then reach roster_ready, publish, and check it isn't blocked. Then remove their eligibility role and check publish is blocked. Finally replace an external fill with a signup.
