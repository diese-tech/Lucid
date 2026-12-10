/**
 * One-off backfill -- run with `npm run compact-closed-rosters` (dry run) or
 * `npm run compact-closed-rosters -- --apply`. Edits every finished and
 * cancelled pickup's public roster post into the compact closed form
 * (renderClosedRoster, no buttons). Startup reconcile only revisits recent
 * pickups, so posts older than that never get compacted any other way.
 *
 * Never touches open, roster_ready or published pickups. Skips posts or
 * channels staff have deleted. Edits run one at a time, so Discord's rate
 * limits are never pushed.
 */

import { pathToFileURL } from 'node:url';
import { REST, RESTJSONErrorCodes, Routes, DiscordAPIError } from 'discord.js';
import { loadEnv } from '../config.js';
import { initDatabase } from '../db/index.js';
import { GuildConfigRepository } from '../db/repositories/guild-config.js';
import { PickupRepository } from '../db/repositories/pickups.js';
import { RosterSlotRepository } from '../db/repositories/roster-slots.js';
import type { Pickup } from '../db/repositories/types.js';
import { renderClosedRoster } from '../discord/render.js';

export type ClosedPickup = Pickup & { status: 'finished' | 'cancelled'; rosterMessageId: string };

/** Pickups whose roster post this backfill should compact: closed, and actually posted. */
export function selectClosedRosters(pickups: readonly Pickup[]): ClosedPickup[] {
  return pickups.filter(
    (p): p is ClosedPickup => (p.status === 'finished' || p.status === 'cancelled') && !!p.rosterMessageId,
  );
}

async function main(): Promise<void> {
  const apply = process.argv.includes('--apply');
  const env = loadEnv();
  initDatabase(env.databasePath);
  const rest = new REST().setToken(env.discordToken);
  const pickups = new PickupRepository();
  const slots = new RosterSlotRepository();
  const guildConfig = new GuildConfigRepository();

  const targets = selectClosedRosters(pickups.listByStatus(['finished', 'cancelled'], { limit: 1_000_000 }));
  console.log(`${targets.length} closed pickup(s) with a roster post.${apply ? '' : ' Dry run -- pass --apply to edit.'}`);

  const counts = { edited: 0, skipped: 0, failed: 0 };
  for (const pickup of targets) {
    // Pickups from before Pickup Spaces may have no snapshotted roster channel.
    const channelId = pickup.rosterChannelId ?? guildConfig.get(pickup.guildId)?.rosterChannelId ?? null;
    const label = `#${pickup.id} (${pickup.status})`;
    if (!channelId) {
      console.log(`skip ${label}: no roster channel recorded`);
      counts.skipped++;
      continue;
    }
    const content = renderClosedRoster(pickup, slots.forPickup(pickup.id), pickup.status);
    if (!apply) {
      console.log(`would edit ${label} in ${channelId}/${pickup.rosterMessageId}:\n${content}\n`);
      counts.edited++;
      continue;
    }
    try {
      await rest.patch(Routes.channelMessage(channelId, pickup.rosterMessageId), {
        body: { content, embeds: [], components: [], allowed_mentions: { parse: [] } },
      });
      console.log(`edited ${label}`);
      counts.edited++;
    } catch (error) {
      if (
        error instanceof DiscordAPIError &&
        (error.code === RESTJSONErrorCodes.UnknownMessage || error.code === RESTJSONErrorCodes.UnknownChannel)
      ) {
        console.log(`skip ${label}: post or channel deleted`);
        counts.skipped++;
      } else {
        console.error(`FAILED ${label}:`, error instanceof Error ? error.message : error);
        counts.failed++;
      }
    }
  }
  console.log(`${apply ? 'Edited' : 'Would edit'} ${counts.edited}, skipped ${counts.skipped}, failed ${counts.failed}.`);
  if (counts.failed > 0) process.exitCode = 1;
}

// Only runs when executed directly, so tests can import selectClosedRosters.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
