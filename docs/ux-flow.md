# Lucid Discord UX Flow

This document defines how coordinators and players interact with Lucid inside Discord.

# 1. Create Pickup

A coordinator runs:

`/pickup create`

Lucid responds ephemerally.

## Step 1: Format

Coordinator chooses:

- Pickup vs Pickup
- Pickup vs Premade

If Pickup vs Premade is selected, Lucid also allows the coordinator to provide the premade team name.

## Step 2: Start Time

Coordinator enters a natural-language value.

Examples:

- `tonight at 8`
- `tomorrow 7pm`
- `Friday 9:30pm`
- `8/29 at 6`

Lucid interprets the input using `America/New_York`.

## Step 3: Signup Role Limit

Coordinator chooses:

- 1 role
- Up to 2 roles

## Step 4: Optional Note

Coordinator may provide additional context for the pickup.

# 2. Pickup Preview

Lucid shows an ephemeral preview before anything is posted publicly.

The preview should reflect the actual public message style rather than introducing a separate embed format.

Example:

**Pickup games at <t:TIMESTAMP:t> <t:TIMESTAMP:R>**

React with the role(s) you want to play.  
You may select **2 roles**.

Actions:

- Post Pickup
- Edit
- Cancel

Selecting Edit returns the coordinator to the setup flow.

Selecting Post Pickup creates the public signup message.

# 3. Public Signup Experience

Lucid posts a short plain-text message in the configured signup channel.

## Pickup vs Pickup

**Pickup games at <t:TIMESTAMP:t> <t:TIMESTAMP:R>**

React with the role(s) you want to play.  
You may select **{role_limit} role(s)**.

## Pickup vs Premade

**Pickup games vs [Premade Name] at <t:TIMESTAMP:t> <t:TIMESTAMP:R>**

React with the role(s) you want to play.  
You may select **{role_limit} role(s)**.

Immediately after posting the message, Lucid adds the five required server role reactions in this order, followed by optional Fill when configured:

1. `S2_Role_Solo`
2. `S2_Role_Jungle`
3. `S2_Role_Mid`
4. `S2_Role_Support`
5. `S2_Role_Carry`

Players use Lucid's existing reactions rather than adding role icons manually.

# 4. Player Signup

Players click the role reactions already added by Lucid.

Lucid records each player's selected roles for that pickup.

If the event allows one role, Lucid maintains one active role selection for that user.

If the event allows two roles, Lucid maintains up to two active role selections.

Removing a reaction removes that role from the player's signup.

Lucid tracks each role reaction using its configured Discord custom emoji ID.

# 5. Roster Ready

Lucid evaluates the signup pool whenever role selections change.

Once every required roster slot can be filled using unique eligible players, Lucid creates the initial roster draft.

Lucid then posts a roster-ready card in the configured staff review channel.

# 6. Staff Review Card

Example:

## Pickup Ready

**Start:** `<Discord timestamp>`

### Order

Solo: @Player  
Jungle: @Player  
Mid: @Player  
Support: @Player  
Carry: @Player

### Chaos

Solo: @Player  
Jungle: @Player  
Mid: @Player  
Support: @Player  
Carry: @Player

Actions:

- Shuffle
- Edit Roster
- Publish

# 7. Shuffle

Selecting Shuffle asks Lucid to generate another valid roster arrangement from the available signup pool.

The updated roster replaces the current staff review draft.

The coordinator remains on the review card afterward.

# 8. Edit Roster

Selecting Edit Roster allows staff to modify current roster assignments.

Supported actions include:

- Swap players
- Change a player's role assignment
- Replace a roster slot with another eligible signup
- Reorder team assignments

Lucid updates the staff review card after each confirmed change.

# 9. Publish Roster

Selecting Publish displays a final confirmation to the coordinator.

Example:

`Publish this roster to #pickup-rosters?`

Actions:

- Publish
- Back

After confirmation, Lucid posts the finalized roster publicly.

Before claiming publication, Lucid checks the pickup's snapshotted roster
channel for View Channel, Send Messages, Embed Links, and Read Message History.
It does not silently fall back to another Pickup Space's channel.

- A definite configuration or Discord rejection leaves the roster editable
  and changes the action to **Retry Publication** with the specific failure.
- An ambiguous send freezes roster changes and shows **Repair Delivery**.
  Repair searches for Lucid's hidden pickup marker first, adopts the existing
  post if found, and sends only when history conclusively proves it absent.
- The pickup becomes `published` only after Discord returns a message ID and
  Lucid stores that confirmation. Startup performs the same reconciliation
  for interrupted attempts.

# 10. Public Roster

Example:

## Pickup Roster

**Start:** `<Discord timestamp>`

### Order

**Solo:** @Player  
**Jungle:** @Player  
**Mid:** @Player  
**Support:** @Player  
**Carry:** @Player

### Chaos

**Solo:** @Player  
**Jungle:** @Player  
**Mid:** @Player  
**Support:** @Player  
**Carry:** @Player

Selected players are mentioned in the published roster.

The roster includes:

`Replace Player`

# 11. Cancel Pickup

A coordinator runs `/pickup cancel` (no arguments), presses **Cancel** on the
staff review card, or presses **Cancel** in the Manage workspace. Any
`open`, `roster_ready` or `published` pickup can be cancelled; `finished` and
`cancelled` are terminal. While publication or a message projection is still
unsettled, Lucid asks for **Repair Delivery** first.

## Step 1: Pick a Pickup

`/pickup cancel` opens a private picker of the cancellable pickups the
coordinator may manage. The staff card and Manage buttons skip it.

## Step 2: Confirm

A private preview, bound to the pickup version:

`Cancel this pickup? This permanently closes signups and roster editing.`

For a published pickup it adds that the posted roster collapses to a cancelled
notice and names the seated players who will be notified. Confirm applies it;
Back or Close discards it.

## Step 3: Result

1. The public signup post gets a struck-through title.
2. The staff card's buttons are redrawn disabled.
3. If a roster was posted, it collapses to the compact closed form (below).
4. Each seated player is pinged once, in the roster channel, that the pickup
   was cancelled.

When a seated player presses **Can't Play** and nobody can replace them, the
Manage workspace labels the button **Cancel pickup** next to Replace, and the
staff alert points there.

## Compact closed rosters

When a pickup is finished (by staff or automatically) or cancelled, its
public roster post is edited down to a couple of lines with no buttons, so
the roster channel doesn't fill up with full-size finished rosters:

```
✓ Pickup finished · #163 · Wed 20:00 · Pickup vs Ark
Pickup: Solo @Flash · Jungle @NinjaXK · Mid @DJL4 · Support @TheVamp · Carry @iKill
```

Pickup vs Pickup has an `Order:` and a `Chaos:` line. A cancelled pickup
starts with `✕ Pickup cancelled`; an empty seat shows `Role —`. The edit pings
nobody.

# 12. Replace Player

An authorized coordinator selects:

`Replace Player`

Lucid responds ephemerally.

## Step 1: Select Slot

Lucid displays the current roster slots.

Coordinator selects the player who is being replaced.

Example:

`Chaos Support - @OldPlayer`

## Step 2: Enter Replacement

Lucid opens a modal.

Field:

`Replacement player`

Coordinator types a Discord username or display name.

Example:

`Dreamer123`

## Step 3: Member Resolution

Lucid searches server members for the entered name.

If one clear match exists, Lucid continues.

If multiple plausible matches exist, Lucid displays a short candidate list for the coordinator to choose from.

## Step 4: Confirmation

Lucid displays:

`Replace @OldPlayer with @NewPlayer at Chaos Support?`

Actions:

- Confirm
- Cancel

## Step 5: Update

After confirmation:

1. Lucid updates the roster data.
2. Lucid edits the original public roster message.
3. Lucid posts a short public update.

Example:

`Roster updated: @NewPlayer replaces @OldPlayer at Support.`

The replacement automatically inherits the outgoing player's team and role slot.

# 13. Staff Fill (Non-Signup Player)

When nobody eligible is left on the signup list, staff can seat a member who
never signed up. It works in **Seat Player** (collecting signups) and
**Replace Player** (roster ready and published) in the Manage workspace.

## Step 1: Type the Member

Next to the signup list, the coordinator types any server member's name in the
member selector. The selector still appears when the signup list is empty.

## Step 2: Checks

Lucid refuses a bot, someone already on the roster, or a member without the
pickup's eligibility role. The eligibility role always applies, even to a
staff fill.

## Step 3: Confirmation

The preview warns:

`⚠️ @Player has not signed up — staff fill.`

Actions:

- Confirm
- Back

## Step 4: Result

- The seat is pinned like any manual assignment and survives signup changes.
- It does not block Publish; Publish is still blocked if the member loses the
  eligibility role.
- Roster, review and control cards show **(staff fill)** after the player.
- **Shuffle** regenerates from signups and drops staff fills. Its preview
  lists the fills it will drop.
- Replacing a staff fill with a signed-up player clears the marker.
