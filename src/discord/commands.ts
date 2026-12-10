/**
 * Slash command definitions.
 *
 * Registered per-guild, not globally — see discord/register.ts, which
 * index.ts calls for every guild Lucid is already in on boot and again when
 * it joins a new one. Guild-scoped registration applies in seconds; a global
 * registration can take up to an hour to propagate, a poor fit for a command
 * set that's still actively changing. Lucid stays guild-agnostic in the
 * sense that matters: nothing here assumes which guild, only that there is
 * one — any league can still add the bot and configure it for their own
 * channels, roles, emoji and timezone.
 */

import {
  ChannelType,
  PermissionFlagsBits,
  SlashCommandBuilder,
} from 'discord.js';
import { helpCommand } from './help.js';

export const pickupCommand = new SlashCommandBuilder()
  .setName('pickup')
  .setDescription('Create, manage, configure, or cancel pickup games.')
  .setDMPermission(false)
  .addSubcommand((sub) =>
    sub.setName('create').setDescription('Set up a pickup, preview it, then post it for signups.'),
  )
  .addSubcommand((sub) =>
    sub.setName('cancel').setDescription('Cancel an open pickup after confirmation.'),
  )
  .addSubcommand((sub) =>
    sub.setName('manage').setDescription('Reopen an active pickup and privately manage its roster.'),
  )
  .addSubcommand((sub) =>
    sub
      .setName('fill')
      .setDescription('Shortcut: seat or replace a player without opening the manage panel.')
      .addStringOption((option) =>
        option.setName('pickup').setDescription('The pickup to change.').setRequired(true).setAutocomplete(true),
      )
      .addStringOption((option) =>
        option.setName('seat').setDescription('An open seat, or the player to replace.').setRequired(true).setAutocomplete(true),
      )
      .addUserOption((option) =>
        option.setName('member').setDescription('Any server member; eligibility is still checked.').setRequired(true),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName('config')
      .setDescription('Set the timezone and signup emojis for this server.')
      // Guarded again in the handler; this only hides it in the client UI.
      .addStringOption((option) =>
        option
          .setName('timezone')
          .setDescription('Timezone used to read pickup times, such as America/New_York.')
          .setAutocomplete(true)
          .setRequired(false),
      )
      .addBooleanOption((option) =>
        option
          .setName('bind_emoji')
          .setDescription('Bind five role emojis and optional Fill.')
          .setRequired(false),
      ),
  )
  .addSubcommandGroup((group) =>
    group
      .setName('space')
      .setDescription('Manage Pickup Spaces — independently configured channels, roles, and staff.')
      .addSubcommand((sub) =>
        sub
          .setName('create')
          .setDescription('Create a new Pickup Space.')
          .addStringOption((option) =>
            option
              .setName('name')
              .setDescription('A short name for this space, such as "Public Pickups".')
              .setRequired(true),
          ),
      )
      .addSubcommand((sub) =>
        sub
          .setName('edit')
          .setDescription('Edit an existing Pickup Space.')
          .addStringOption((option) =>
            option
              .setName('space')
              .setDescription('The Pickup Space to edit.')
              .setRequired(true)
              .setAutocomplete(true),
          ),
      )
      .addSubcommand((sub) => sub.setName('list').setDescription("List this server's Pickup Spaces."))
      .addSubcommand((sub) =>
        sub
          .setName('delete')
          .setDescription('Delete a Pickup Space that has never had a pickup created in it.')
          .addStringOption((option) =>
            option
              .setName('space')
              .setDescription('The Pickup Space to delete.')
              .setRequired(true)
              .setAutocomplete(true),
          ),
      ),
  )
  // Config and space management are admin-only. The other subcommands check
  // the configured staff roles at runtime, which this coarse gate cannot
  // express.
  .setDefaultMemberPermissions(undefined);

export const commands = [pickupCommand, helpCommand];

export const commandJSON = commands.map((command) => command.toJSON());

/** Permissions Lucid needs in the guild, for building the invite URL. */
export const REQUIRED_PERMISSIONS = [
  PermissionFlagsBits.ViewChannel,
  PermissionFlagsBits.SendMessages,
  PermissionFlagsBits.AddReactions,
  PermissionFlagsBits.ReadMessageHistory,
  // Needed to strip a reaction that would put a player over their role limit,
  // so Discord's visible state always matches Lucid's records.
  PermissionFlagsBits.ManageMessages,
  // The ping role (product-spec §12) is exactly the kind of role a server
  // would deliberately leave "not mentionable by anyone" — so only staff/bots
  // with explicit permission can trigger it. Discord calls this permission
  // "Mention @everyone, @here, and All Roles" in its own UI, which also
  // covers a non-mentionable role, not just @everyone/@here as the name here
  // implies. Included defensively — flagging that this specific behavior
  // isn't verified against a live server yet, worth confirming pings actually
  // land once Lucid pings its first pickup.
  PermissionFlagsBits.MentionEveryone,
  // Required for every staff card (control/review/published/finished/
  // cancelled, see render.ts's CardEmbed) to send at all -- Discord rejects
  // a message with an `embeds` field outright if the bot lacks Embed Links
  // in that channel, distinct from Send Messages (codex review finding on
  // PR #55). Without this, postControlCard's send fails right after the
  // public pickup is already persisted, leaving staff with no review card
  // and no Cancel button, and every later edit/reconciliation attempt on
  // that surface fails the same way.
  PermissionFlagsBits.EmbedLinks,
];

export const TEXT_CHANNEL_TYPES = [ChannelType.GuildText];
