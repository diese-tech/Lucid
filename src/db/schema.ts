/**
 * Schema and migrations.
 *
 * Migrations are plain SQL applied in order and recorded in `migrations`, so a
 * restart or redeploy re-applies only what's new. Keep them append-only: never
 * edit a migration that has already shipped, add another one instead.
 */

import type Database from 'better-sqlite3';

interface Migration {
  name: string;
  sql: string;
}

export const MIGRATIONS: Migration[] = [
  {
    name: '001_initial',
    sql: `
      CREATE TABLE IF NOT EXISTS guild_config (
        guild_id            TEXT PRIMARY KEY,
        signup_channel_id   TEXT,
        roster_channel_id   TEXT,
        review_channel_id   TEXT,
        ping_role_id        TEXT,
        -- JSON array of role IDs. SQLite has no array type and this list is
        -- only ever read whole, so a JSON blob beats a join table here.
        authorized_role_ids TEXT NOT NULL DEFAULT '[]',
        solo_emoji_id       TEXT,
        jungle_emoji_id     TEXT,
        mid_emoji_id        TEXT,
        support_emoji_id    TEXT,
        carry_emoji_id      TEXT,
        -- IANA zone used to interpret natural-language start times. Defaulted
        -- for Dream Walkers, overridable so other leagues can adopt Lucid.
        timezone            TEXT NOT NULL DEFAULT 'America/New_York',
        created_at          INTEGER NOT NULL,
        updated_at          INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pickups (
        id                INTEGER PRIMARY KEY AUTOINCREMENT,
        guild_id          TEXT NOT NULL,
        created_by        TEXT NOT NULL,
        format            TEXT NOT NULL,
        start_at          INTEGER NOT NULL,
        role_limit        INTEGER NOT NULL,
        note              TEXT,
        premade_name      TEXT,
        status            TEXT NOT NULL DEFAULT 'open',
        signup_message_id TEXT,
        review_message_id TEXT,
        roster_message_id TEXT,
        -- Bumped on every roster mutation. Staff interactions carry the version
        -- they were rendered from, so a stale click is rejected instead of
        -- silently clobbering someone else's edit.
        version           INTEGER NOT NULL DEFAULT 0,
        created_at        INTEGER NOT NULL,
        updated_at        INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_pickups_guild_status ON pickups (guild_id, status);
      CREATE INDEX IF NOT EXISTS idx_pickups_signup_message ON pickups (signup_message_id);

      CREATE TABLE IF NOT EXISTS signups (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        pickup_id  INTEGER NOT NULL REFERENCES pickups (id) ON DELETE CASCADE,
        user_id    TEXT NOT NULL,
        role       TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        -- Guards against a double-delivered reaction event duplicating a row.
        -- Note this does NOT enforce the per-pickup role limit; distinct roles
        -- are distinct rows. That limit is enforced transactionally in the
        -- signup repository.
        UNIQUE (pickup_id, user_id, role)
      );

      CREATE INDEX IF NOT EXISTS idx_signups_pickup ON signups (pickup_id);

      CREATE TABLE IF NOT EXISTS roster_slots (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        pickup_id  INTEGER NOT NULL REFERENCES pickups (id) ON DELETE CASCADE,
        team       TEXT NOT NULL,
        role       TEXT NOT NULL,
        user_id    TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE (pickup_id, team, role)
      );

      CREATE INDEX IF NOT EXISTS idx_roster_slots_pickup ON roster_slots (pickup_id);
    `,
  },
  {
    name: '002_roster_slot_staff_assigned',
    sql: `
      -- Marks a slot whose occupant was placed there by a staff override rather
      -- than by Lucid's own generation.
      --
      -- Without this flag, two intended behaviours cancel each other out: staff
      -- are allowed to assign a player to a role they never signed up for, but
      -- Lucid also blocks publishing whenever a rostered player has no signup
      -- for their slot's role. A deliberate override would therefore look
      -- identical to a player who quietly withdrew, and permanently grey out
      -- the Publish button.
      --
      -- Slots carrying this flag are exempt from the withdrawal check, because
      -- a human already decided the player belongs there.
      ALTER TABLE roster_slots ADD COLUMN staff_assigned INTEGER NOT NULL DEFAULT 0;
    `,
  },
  {
    name: '003_optional_fill_signup',
    sql: `
      ALTER TABLE guild_config ADD COLUMN fill_emoji_id TEXT;

      CREATE TABLE signups_new (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        pickup_id  INTEGER NOT NULL REFERENCES pickups (id) ON DELETE CASCADE,
        user_id    TEXT NOT NULL,
        role       TEXT NOT NULL CHECK (role IN ('solo', 'jungle', 'mid', 'support', 'carry', 'fill')),
        created_at INTEGER NOT NULL,
        UNIQUE (pickup_id, user_id, role)
      );
      INSERT INTO signups_new (id, pickup_id, user_id, role, created_at)
        SELECT id, pickup_id, user_id, role, created_at FROM signups;
      DROP TABLE signups;
      ALTER TABLE signups_new RENAME TO signups;
      CREATE INDEX idx_signups_pickup ON signups (pickup_id);
    `,
  },
  {
    name: '004_pickup_eligibility_role',
    sql: `
      ALTER TABLE pickups ADD COLUMN eligibility_role_id TEXT;
    `,
  },
  {
    name: '005_pickup_spaces',
    sql: `
      -- A guild can now run several independently configured Pickup Spaces
      -- (e.g. a public lane and a restricted lower-skill lane) instead of the
      -- one guild-wide config row. Channels/roles that used to live on
      -- guild_config move here; guild_config keeps only what genuinely stays
      -- guild-scoped (timezone, role emoji).
      CREATE TABLE IF NOT EXISTS pickup_spaces (
        id                          INTEGER PRIMARY KEY AUTOINCREMENT,
        guild_id                    TEXT NOT NULL,
        name                        TEXT NOT NULL,
        origin_channel_id           TEXT,
        signup_channel_id           TEXT,
        roster_channel_id           TEXT,
        review_channel_id           TEXT,
        signup_ping_role_id         TEXT,
        default_eligibility_role_id TEXT,
        authorized_role_ids         TEXT NOT NULL DEFAULT '[]',
        created_at                  INTEGER NOT NULL,
        updated_at                  INTEGER NOT NULL,
        UNIQUE (guild_id, name)
      );

      CREATE INDEX IF NOT EXISTS idx_pickup_spaces_guild ON pickup_spaces (guild_id);
      CREATE INDEX IF NOT EXISTS idx_pickup_spaces_origin ON pickup_spaces (guild_id, origin_channel_id);

      -- Each pickup snapshots the space's routing at creation time, so editing
      -- a space later never silently moves where an already-open pickup posts.
      ALTER TABLE pickups ADD COLUMN pickup_space_id INTEGER REFERENCES pickup_spaces (id);
      ALTER TABLE pickups ADD COLUMN origin_channel_id TEXT;
      ALTER TABLE pickups ADD COLUMN signup_channel_id TEXT;
      ALTER TABLE pickups ADD COLUMN roster_channel_id TEXT;
      ALTER TABLE pickups ADD COLUMN review_channel_id TEXT;
      ALTER TABLE pickups ADD COLUMN signup_ping_role_id TEXT;

      CREATE INDEX IF NOT EXISTS idx_pickups_space ON pickups (pickup_space_id);

      -- Migrate each guild's existing singleton config into exactly one
      -- default space, named "Public Pickups", carrying over its channels,
      -- ping role and authorized staff roles. A guild whose config was never
      -- completed (missing a required channel) has nothing usable to copy, so
      -- it gets no space -- an admin sets one up fresh with /pickup space create.
      INSERT INTO pickup_spaces (
        guild_id, name, origin_channel_id, signup_channel_id, roster_channel_id, review_channel_id,
        signup_ping_role_id, default_eligibility_role_id, authorized_role_ids,
        created_at, updated_at
      )
      SELECT
        guild_id, 'Public Pickups', review_channel_id, signup_channel_id, roster_channel_id, review_channel_id,
        ping_role_id, NULL, authorized_role_ids,
        created_at, updated_at
      FROM guild_config
      WHERE signup_channel_id IS NOT NULL AND roster_channel_id IS NOT NULL AND review_channel_id IS NOT NULL;

      -- Backfill existing pickups onto their guild's new default space and
      -- snapshot the same routing that was live when they were created --
      -- the closest available approximation, since no per-pickup routing was
      -- ever recorded before this migration.
      UPDATE pickups
      SET
        pickup_space_id = (SELECT id FROM pickup_spaces WHERE pickup_spaces.guild_id = pickups.guild_id),
        origin_channel_id = (SELECT origin_channel_id FROM pickup_spaces WHERE pickup_spaces.guild_id = pickups.guild_id),
        signup_channel_id = (SELECT signup_channel_id FROM pickup_spaces WHERE pickup_spaces.guild_id = pickups.guild_id),
        roster_channel_id = (SELECT roster_channel_id FROM pickup_spaces WHERE pickup_spaces.guild_id = pickups.guild_id),
        review_channel_id = (SELECT review_channel_id FROM pickup_spaces WHERE pickup_spaces.guild_id = pickups.guild_id),
        signup_ping_role_id = (SELECT signup_ping_role_id FROM pickup_spaces WHERE pickup_spaces.guild_id = pickups.guild_id)
      WHERE EXISTS (SELECT 1 FROM pickup_spaces WHERE pickup_spaces.guild_id = pickups.guild_id);
    `,
  },
  {
    name: '006_multi_role_eligibility',
    sql: `
      -- Eligibility moves from "at most one required role" to "eligible if
      -- you hold at least one of these roles" (OR semantics) -- a space
      -- running, say, "Verified" and "Trusted" as separate roles no longer
      -- has to pick one and lock the other out. The old singular columns are
      -- kept (migrations are append-only) but nothing reads or writes them
      -- after this point.
      ALTER TABLE pickups ADD COLUMN eligibility_role_ids TEXT NOT NULL DEFAULT '[]';
      UPDATE pickups SET eligibility_role_ids = '["' || eligibility_role_id || '"]'
        WHERE eligibility_role_id IS NOT NULL;

      ALTER TABLE pickup_spaces ADD COLUMN default_eligibility_role_ids TEXT NOT NULL DEFAULT '[]';
      UPDATE pickup_spaces SET default_eligibility_role_ids = '["' || default_eligibility_role_id || '"]'
        WHERE default_eligibility_role_id IS NOT NULL;
    `,
  },
  {
    name: '007_unique_space_origin_channel',
    sql: `
      -- byOriginChannel() (pickup-spaces.ts) does an unconstrained lookup by
      -- (guild_id, origin_channel_id) to resolve which space /pickup create
      -- belongs to -- if two spaces ever shared an origin channel, that
      -- resolution would be arbitrary and could apply the wrong space's
      -- authorization, eligibility and routing to a new pickup. The app
      -- layer already refuses to set a colliding origin channel, but only a
      -- real constraint closes the race between two admins editing two
      -- spaces at once -- the same protection (guild_id, name) already has.
      -- Partial: multiple spaces may all leave their origin channel unset.
      -- Supersedes migration 005's plain (non-unique) index on the same
      -- columns, which this drops rather than leaving redundant.
      DROP INDEX IF EXISTS idx_pickup_spaces_origin;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_pickup_spaces_guild_origin_channel_unique
        ON pickup_spaces (guild_id, origin_channel_id)
        WHERE origin_channel_id IS NOT NULL;
    `,
  },
  {
    name: '008_ready_notified_at',
    sql: `
      -- The first transition from an incomplete working roster to a complete
      -- one notifies the pickup creator exactly once (see roster.ts's
      -- generateWorkingRoster and review.ts's evaluateRosterReady). Reactions
      -- can flip a roster complete -> incomplete -> complete repeatedly
      -- (a withdrawal after the first completion, followed by a new signup
      -- refilling it), and this column is what stops that from re-notifying
      -- every time -- it is set once, the first time, and never cleared.
      ALTER TABLE pickups ADD COLUMN ready_notified_at INTEGER;

      -- Pickups that had already reached roster_ready (or moved past it) before
      -- this column existed effectively had their one-time "ready for review"
      -- DM moment happen under the old, unguarded code path. Backfilling
      -- ready_notified_at for them here -- using updated_at as the closest
      -- available timestamp, since the exact original moment isn't recorded --
      -- stops startup reconciliation or a future revisit from sending a second,
      -- retroactively-timed copy of that DM the moment this deploy first
      -- touches them (codex review finding on PR #39, round 10).
      UPDATE pickups SET ready_notified_at = updated_at WHERE status IN ('roster_ready', 'published', 'finished');
    `,
  },
  {
    name: '009_pickup_events',
    sql: `
      -- Append-only operational history for roster mutations (issue #35).
      -- This is NOT a public Discord audit command -- it exists so a human can
      -- later reconstruct what happened to a pickup's roster and who did it,
      -- independent of whatever the current Discord message happens to show.
      CREATE TABLE IF NOT EXISTS pickup_events (
        id             INTEGER PRIMARY KEY AUTOINCREMENT,
        pickup_id      INTEGER NOT NULL REFERENCES pickups (id) ON DELETE CASCADE,
        -- The pickup's own \`version\` column at the moment this event was
        -- recorded -- captured by reading it in the same INSERT statement
        -- (see PickupEventRepository.record), not passed in separately, so
        -- there is no gap between "the mutation landed" and "the version this
        -- event describes" for a concurrent bump to fall into.
        pickup_version INTEGER NOT NULL,
        -- NULL for events with no human actor (e.g. automatic working-roster
        -- regeneration triggered by a reaction, not a staff click).
        actor_user_id  TEXT,
        event_type     TEXT NOT NULL,
        payload_json   TEXT NOT NULL DEFAULT '{}',
        created_at     INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_pickup_events_pickup ON pickup_events (pickup_id, id);
    `,
  },
  {
    name: '010_pickup_projection_updates',
    sql: `
      -- Durable per-attempt record of projecting an already-committed roster
      -- mutation onto Discord (issue #35's delivery-recovery contract). Audit
      -- (pickup_events, above) and delivery are separate concerns: an event
      -- proves a mutation happened; this tracks whether Lucid has since
      -- confirmed some Discord message actually shows it, so a crash or a
      -- slow/ambiguous Discord response is recoverable without guessing,
      -- rolling the mutation back, or risking a duplicate post.
      CREATE TABLE IF NOT EXISTS pickup_projection_updates (
        id             INTEGER PRIMARY KEY AUTOINCREMENT,
        pickup_id      INTEGER NOT NULL REFERENCES pickups (id) ON DELETE CASCADE,
        -- The pickup's own \`version\` at the moment this attempt was recorded
        -- -- captured by reading it in the same INSERT (see
        -- PickupProjectionRepository.begin), matching pickup_events' own
        -- pickup_version idiom above, so a concurrent bump can never land in
        -- the gap between "the mutation landed" and "the version this
        -- attempt describes".
        pickup_version INTEGER NOT NULL,
        surface        TEXT NOT NULL CHECK (surface IN ('signup', 'review', 'roster')),
        -- Null only for a 'roster' attempt that is itself the very first
        -- publish send -- every other attempt always targets an
        -- already-known canonical message ID.
        message_id     TEXT,
        status         TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'applied', 'uncertain')),
        attempted_at   INTEGER,
        applied_at     INTEGER,
        error_context  TEXT,
        created_at     INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_pickup_projection_updates_pickup ON pickup_projection_updates (pickup_id, id);
      -- Serves "the latest attempt per (pickup, surface)" -- see
      -- PickupProjectionRepository.unresolvedForPickup/allUnresolved.
      CREATE INDEX IF NOT EXISTS idx_pickup_projection_updates_pickup_surface ON pickup_projection_updates (pickup_id, surface, id);
    `,
  },
  {
    name: '011_pickup_notifications',
    sql: `
      -- Durable substrate for scheduled/one-shot player-facing notifications
      -- (issue #36: T-15 roster reminders, availability alerts, replacement
      -- notices). Deliberately separate from pickup_events (which proves a
      -- mutation happened) and pickup_projection_updates (which tracks
      -- whether an already-committed mutation is reflected on an existing
      -- Discord message) -- this table tracks whether a one-shot, time- or
      -- event-triggered message has been sent at all.
      CREATE TABLE IF NOT EXISTS pickup_notifications (
        id             INTEGER PRIMARY KEY AUTOINCREMENT,
        pickup_id      INTEGER NOT NULL REFERENCES pickups (id) ON DELETE CASCADE,
        kind           TEXT NOT NULL CHECK (kind IN ('roster_reminder', 'availability_alert', 'replacement_notice')),
        -- Deterministic per-notification identity (e.g. 'roster_reminder:42',
        -- 'availability_alert:42:7' keyed on the roster_slots.id that needs a
        -- replacement) -- scheduling goes through INSERT ... ON CONFLICT
        -- (dedupe_key) DO NOTHING, so re-running the same scheduling call
        -- after a crash/restart (or a lifecycle transition re-evaluated more
        -- than once) can never produce a second row for the same thing.
        dedupe_key     TEXT NOT NULL UNIQUE,
        channel_id     TEXT NOT NULL,
        -- Epoch milliseconds, matching every other internal timestamp column
        -- in this schema (created_at/updated_at/attempted_at/...) rather than
        -- pickups.start_at's Discord-timestamp seconds.
        due_at         INTEGER NOT NULL,
        -- Recipients/content are resolved fresh from live pickup/roster state
        -- at delivery time, never cached from scheduling time -- see
        -- notifications.ts. This column freezes what was actually about to be
        -- sent at the moment of the atomic claim below, purely so a delivery
        -- left 'uncertain' has a durable record of its intended content for
        -- human review, not so it can be replayed automatically.
        payload_snapshot TEXT,
        -- 'pending'   -- not yet due, or due but not yet claimed by a worker tick.
        -- 'attempted' -- claimed; a send is in flight or just completed. Only
        --                ever set and cleared within the same delivery attempt
        --                (see NotificationRepository.claimDue/markSent/...) --
        --                a row should not observably sit here.
        -- 'sent'      -- confirmed delivered.
        -- 'skipped'   -- resolved at delivery time that sending is no longer
        --                appropriate (lifecycle moved on, already superseded).
        -- 'uncertain' -- terminal: the send's outcome is genuinely unknown
        --                (a timeout, a dropped connection). Never auto-retried
        --                -- retrying could duplicate a message that already
        --                went out -- surfaced for a human at startup instead,
        --                mirroring PickupProjectionRepository's own status
        --                vocabulary and the exact same reasoning.
        status         TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'attempted', 'sent', 'skipped', 'uncertain')),
        attempted_at   INTEGER,
        sent_at        INTEGER,
        message_id     TEXT,
        skipped_reason TEXT,
        -- Set alongside an 'uncertain' transition, same idiom as
        -- pickup_projection_updates.error_context -- what actually went wrong,
        -- for a human reading the startup report to act on.
        error_context  TEXT,
        created_at     INTEGER NOT NULL
      );

      -- Serves the worker's due-notification poll: WHERE status = 'pending'
      -- AND due_at <= ? ORDER BY due_at, id.
      CREATE INDEX IF NOT EXISTS idx_pickup_notifications_status_due ON pickup_notifications (status, due_at, id);
      CREATE INDEX IF NOT EXISTS idx_pickup_notifications_pickup ON pickup_notifications (pickup_id, id);
    `,
  },
  {
    name: '012_replacement_needed_and_organizer_role',
    sql: `
      -- A published player who says they can't play is deliberately NOT
      -- removed from the roster (issue #36): the seat is flagged instead, so
      -- staff keep full context for rebalancing and the public roster never
      -- silently loses a name before a replacement actually exists. Cleared
      -- again once the seat is resolved.
      ALTER TABLE roster_slots ADD COLUMN replacement_needed INTEGER NOT NULL DEFAULT 0;
      -- When the flag was raised, for operational ordering/reporting. Null
      -- whenever replacement_needed is 0.
      ALTER TABLE roster_slots ADD COLUMN replacement_requested_at INTEGER;

      CREATE INDEX IF NOT EXISTS idx_roster_slots_replacement_needed
        ON roster_slots (pickup_id, replacement_needed);

      -- Optional staff-facing role pinged alongside the pickup's creator when
      -- a seat needs a replacement. Distinct from signup_ping_role_id, which
      -- is player-facing and fires on the signup post. Snapshotted onto each
      -- pickup at creation exactly like the rest of the space's routing --
      -- see migration 005's own reasoning for why a pickup never resolves its
      -- space live.
      ALTER TABLE pickup_spaces ADD COLUMN organizer_ping_role_id TEXT;
      ALTER TABLE pickups ADD COLUMN organizer_ping_role_id TEXT;
    `,
  },
  {
    name: '013_finish_attribution',
    sql: `
      -- Durable completion metadata (issue #37): WHO finished a pickup, WHEN,
      -- and WHY -- a human clicking Finish, or Lucid closing it automatically
      -- three hours after scheduled start because nobody did. All three stay
      -- NULL until a pickup actually reaches 'finished'.
      ALTER TABLE pickups ADD COLUMN finished_at INTEGER;
      -- NULL for an automatic finish -- never a placeholder actor. See the
      -- CHECK below: a manual finish always has one, a timeout never does.
      ALTER TABLE pickups ADD COLUMN finished_by_user_id TEXT;
      ALTER TABLE pickups ADD COLUMN finish_reason TEXT
        CHECK (finish_reason IS NULL OR finish_reason IN ('manual', 'timeout'));

      -- Serves the automatic-finish sweep: published pickups whose scheduled
      -- start passed the T+3h deadline. 'published' pickups are a small,
      -- constantly-draining subset (every one eventually finishes, cancels
      -- can't happen from here, and nothing stays published indefinitely),
      -- so this index -- not a periodic full scan -- is what keeps that sweep
      -- cheap regardless of total pickup history.
      CREATE INDEX IF NOT EXISTS idx_pickups_published_start_at ON pickups (status, start_at);
    `,
  },
  {
    name: '014_pickup_notification_cleanup',
    sql: `
      -- Sweeps stale, already-delivered transient notification messages
      -- (roster reminders, availability alerts, replacement notices) off
      -- Discord once they're no longer relevant, so channels don't
      -- accumulate clutter from one-off pings -- see message-cleanup.ts.
      -- This is exclusively about pickup_notifications rows; the persistent
      -- staff card and public roster/signup posts are never touched by it.
      --
      -- SQLite cannot ALTER a CHECK constraint in place, so widening
      -- pickup_notifications.status to also allow 'cleaned' means the same
      -- create-copy-drop-rename dance migration 003 already used to widen
      -- signups.role's CHECK -- every existing row is preserved exactly.
      CREATE TABLE pickup_notifications_new (
        id             INTEGER PRIMARY KEY AUTOINCREMENT,
        pickup_id      INTEGER NOT NULL REFERENCES pickups (id) ON DELETE CASCADE,
        kind           TEXT NOT NULL CHECK (kind IN ('roster_reminder', 'availability_alert', 'replacement_notice')),
        dedupe_key     TEXT NOT NULL UNIQUE,
        channel_id     TEXT NOT NULL,
        due_at         INTEGER NOT NULL,
        payload_snapshot TEXT,
        -- 'cleaned' is new here: a formerly-'sent' row whose Discord message
        -- has since been deleted by the sweep below. Every other value and
        -- its meaning is unchanged from migration 011.
        status         TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'attempted', 'sent', 'skipped', 'uncertain', 'cleaned')),
        attempted_at   INTEGER,
        sent_at        INTEGER,
        message_id     TEXT,
        skipped_reason TEXT,
        error_context  TEXT,
        created_at     INTEGER NOT NULL
      );

      INSERT INTO pickup_notifications_new
        SELECT id, pickup_id, kind, dedupe_key, channel_id, due_at, payload_snapshot, status,
               attempted_at, sent_at, message_id, skipped_reason, error_context, created_at
        FROM pickup_notifications;

      DROP TABLE pickup_notifications;
      ALTER TABLE pickup_notifications_new RENAME TO pickup_notifications;

      -- Recreate migration 011's own indexes, dropped along with the old
      -- table above.
      CREATE INDEX IF NOT EXISTS idx_pickup_notifications_status_due ON pickup_notifications (status, due_at, id);
      CREATE INDEX IF NOT EXISTS idx_pickup_notifications_pickup ON pickup_notifications (pickup_id, id);

      -- Serves the cleanup sweep's own query: WHERE status = 'sent' AND
      -- sent_at <= ? ORDER BY sent_at, id -- mirroring
      -- idx_pickup_notifications_status_due's (status, <timestamp>, id) shape.
      CREATE INDEX IF NOT EXISTS idx_pickup_notifications_status_sent_at ON pickup_notifications (status, sent_at, id);
    `,
  },
  {
    name: '015_roster_ready_notification_kind',
    sql: `
      -- Adds 'roster_ready' to pickup_notifications.kind: the one-time
      -- "roster just became complete" notice to a pickup's creator (issue
      -- #53 follow-up), delivered through this same durable substrate as its
      -- own transient message instead of a DM with no link back, or a ping
      -- embedded in the persistent review card's edit (which Discord never
      -- turns into an actual notification -- edits don't notify, only a
      -- brand-new message does).
      --
      -- Same create-copy-drop-rename dance as migration 014, since SQLite
      -- cannot ALTER a CHECK constraint in place.
      CREATE TABLE pickup_notifications_new (
        id             INTEGER PRIMARY KEY AUTOINCREMENT,
        pickup_id      INTEGER NOT NULL REFERENCES pickups (id) ON DELETE CASCADE,
        kind           TEXT NOT NULL CHECK (kind IN ('roster_reminder', 'availability_alert', 'replacement_notice', 'roster_ready')),
        dedupe_key     TEXT NOT NULL UNIQUE,
        channel_id     TEXT NOT NULL,
        due_at         INTEGER NOT NULL,
        payload_snapshot TEXT,
        status         TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'attempted', 'sent', 'skipped', 'uncertain', 'cleaned')),
        attempted_at   INTEGER,
        sent_at        INTEGER,
        message_id     TEXT,
        skipped_reason TEXT,
        error_context  TEXT,
        created_at     INTEGER NOT NULL
      );

      INSERT INTO pickup_notifications_new
        SELECT id, pickup_id, kind, dedupe_key, channel_id, due_at, payload_snapshot, status,
               attempted_at, sent_at, message_id, skipped_reason, error_context, created_at
        FROM pickup_notifications;

      DROP TABLE pickup_notifications;
      ALTER TABLE pickup_notifications_new RENAME TO pickup_notifications;

      -- Recreate migration 014's own indexes, dropped along with the old table above.
      CREATE INDEX IF NOT EXISTS idx_pickup_notifications_status_due ON pickup_notifications (status, due_at, id);
      CREATE INDEX IF NOT EXISTS idx_pickup_notifications_pickup ON pickup_notifications (pickup_id, id);
      CREATE INDEX IF NOT EXISTS idx_pickup_notifications_status_sent_at ON pickup_notifications (status, sent_at, id);
    `,
  },
  {
    name: '016_publication_delivery_state',
    sql: `
      -- Publication is a two-system operation: Discord must accept the public
      -- roster AND Lucid must durably link the returned message ID before the
      -- pickup is truthfully "published".  The old flow moved status first,
      -- which stranded a roster behind the published-only UI when delivery was
      -- rejected.  Keep the delivery phase separate from the lifecycle status
      -- so roster_ready remains the honest semantic state until confirmation.
      ALTER TABLE pickups ADD COLUMN publication_status TEXT NOT NULL DEFAULT 'idle'
        CHECK (publication_status IN ('idle', 'publishing', 'repairing', 'uncertain', 'failed', 'confirmed'));
      ALTER TABLE pickups ADD COLUMN publication_error_category TEXT;
      ALTER TABLE pickups ADD COLUMN publication_attempted_at INTEGER;
      ALTER TABLE pickups ADD COLUMN publication_actor_user_id TEXT;

      -- Existing rows with a known public message are confirmed.  A historical
      -- published/finished row without one is deliberately conservative:
      -- delivery may have succeeded before the ID write was lost, so startup
      -- recovery must reconcile it before any resend.
      UPDATE pickups
      SET publication_status = CASE
        WHEN status IN ('published', 'finished') AND roster_message_id IS NOT NULL THEN 'confirmed'
        WHEN status IN ('published', 'finished') THEN 'uncertain'
        ELSE 'idle'
      END;
    `,
  },
  {
    name: '017_roster_slot_external_fill',
    sql: `
      -- Marks a staff-assigned slot whose occupant never signed up: staff typed
      -- in any eligible member to fill it (docs/external-fill-plan.md). Such a
      -- slot is exempt from every "still signed up" check but not from the
      -- eligibility-role check. Always set together with staff_assigned = 1.
      ALTER TABLE roster_slots ADD COLUMN external_fill INTEGER NOT NULL DEFAULT 0;
    `,
  },
  {
    name: '018_roster_slot_eligibility_override',
    sql: `
      -- Marks a staff-assigned slot whose occupant lacks the pickup's
      -- eligibility role: staff chose to seat them anyway after a warning.
      -- Such a slot is exempt from every eligibility-role check (prune,
      -- confirm-time recheck, publish), not from membership or bot checks.
      ALTER TABLE roster_slots ADD COLUMN eligibility_override INTEGER NOT NULL DEFAULT 0;
    `,
  },
  {
    name: '019_cancelled_notice_notification_kind',
    sql: `
      -- Adds 'cancelled_notice' to pickup_notifications.kind: the one-time
      -- message pinging a published roster's players when staff cancel it
      -- (docs/cancel-published-plan.md). Same create-copy-drop-rename dance
      -- as migration 015, since SQLite cannot ALTER a CHECK constraint.
      CREATE TABLE pickup_notifications_new (
        id             INTEGER PRIMARY KEY AUTOINCREMENT,
        pickup_id      INTEGER NOT NULL REFERENCES pickups (id) ON DELETE CASCADE,
        kind           TEXT NOT NULL CHECK (kind IN ('roster_reminder', 'availability_alert', 'replacement_notice', 'roster_ready', 'cancelled_notice')),
        dedupe_key     TEXT NOT NULL UNIQUE,
        channel_id     TEXT NOT NULL,
        due_at         INTEGER NOT NULL,
        payload_snapshot TEXT,
        status         TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'attempted', 'sent', 'skipped', 'uncertain', 'cleaned')),
        attempted_at   INTEGER,
        sent_at        INTEGER,
        message_id     TEXT,
        skipped_reason TEXT,
        error_context  TEXT,
        created_at     INTEGER NOT NULL
      );

      INSERT INTO pickup_notifications_new
        SELECT id, pickup_id, kind, dedupe_key, channel_id, due_at, payload_snapshot, status,
               attempted_at, sent_at, message_id, skipped_reason, error_context, created_at
        FROM pickup_notifications;

      DROP TABLE pickup_notifications;
      ALTER TABLE pickup_notifications_new RENAME TO pickup_notifications;

      CREATE INDEX IF NOT EXISTS idx_pickup_notifications_status_due ON pickup_notifications (status, due_at, id);
      CREATE INDEX IF NOT EXISTS idx_pickup_notifications_pickup ON pickup_notifications (pickup_id, id);
      CREATE INDEX IF NOT EXISTS idx_pickup_notifications_status_sent_at ON pickup_notifications (status, sent_at, id);
    `,
  },
];

export function migrate(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS migrations (
      name       TEXT PRIMARY KEY,
      applied_at INTEGER NOT NULL
    );
  `);

  const applied = new Set(
    db.prepare('SELECT name FROM migrations').all().map((row) => (row as { name: string }).name),
  );

  const record = db.prepare('INSERT INTO migrations (name, applied_at) VALUES (?, ?)');

  for (const migration of MIGRATIONS) {
    if (applied.has(migration.name)) continue;
    db.transaction(() => {
      db.exec(migration.sql);
      record.run(migration.name, Date.now());
    })();
  }
}
