import {
  EmbedBuilder,
  MessageFlags,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
} from 'discord.js';

export const helpCommand = new SlashCommandBuilder()
  .setName('help')
  .setDescription("Show a quick guide to Lucid's commands.")
  .setDMPermission(false);

function helpEmbed(): EmbedBuilder {
  return new EmbedBuilder()
    .setTitle('Lucid Quickstart')
    .setColor(0x5865f2)
    .setDescription('Lucid collects pickup signups, builds valid teams, and gives staff private roster controls.')
    .addFields(
      {
        name: 'Create a pickup',
        value: [
          '`/pickup create`',
          'Choose the game format, signup limit, optional eligibility roles, start time, and note. Review the private preview, then post it.',
          'If you already opened another pickup at the same time, Lucid asks you to confirm before creating a separate game.',
        ].join('\n'),
      },
      {
        name: 'Manage a pickup',
        value: [
          '`/pickup manage` — reopen an active pickup you are authorized to manage.',
          '**Manage** on the current staff card opens a private workspace with the full roster and valid actions.',
          '`/pickup cancel` — choose a pickup and confirm its cancellation, even after the roster is posted. Seated players get one ping.',
          'When enough eligible players react, use the staff review card to **Shuffle**, edit, and **Publish** the roster.',
          'After publication, use **Replace Player** on the public roster when someone drops.',
          "In **Seat Player** and **Replace Player**, staff can also type any server member's name, signed up or not. The pickup's eligibility role still applies. That staff fill stays pinned through signup changes and is marked (staff fill); **Shuffle** drops it.",
          "Rostered players can press **Can't Play** there themselves — that flags their seat for staff and alerts the organizer, without removing them from the roster. If nobody can fill it, use **Cancel pickup** in Manage.",
        ].join('\n'),
      },
      {
        name: 'Confirmations and recovery',
        value: [
          'Every staff roster change shows an exact preview before **Confirm**. Back or Close discards it.',
          'Private previews expire after ten minutes or restart. Reopen Manage; the saved pickup remains available.',
          '**Retry Publication** follows a confirmed failure. **Repair Delivery** reconciles an uncertain send before retrying.',
          'If Lucid says a change was saved but Discord refresh is pending, repair delivery instead of repeating the change.',
          'Pickup Space staff roles or server Administrator authorize management; access is rechecked on every action.',
          'Finished and cancelled rosters collapse to a short post with no buttons.',
        ].join('\n'),
      },
      {
        name: 'Configure Lucid',
        value: [
          '`/pickup space create|edit|list|delete`',
          'Admins set up one or more Pickup Spaces — each with its own signup, staff-review, and final-roster channels, ping role, and authorized staff roles. Each selection saves immediately.',
          '`/pickup config`',
          'Sets the guild-wide timezone and role emoji, shared by every space. Use `bind_emoji:true` to bind the five role icons and optional **Fill** icon. Fill may play any missing role.',
        ].join('\n'),
      },
    );
}

export async function handleHelpCommand(interaction: ChatInputCommandInteraction): Promise<void> {
  await interaction.reply({ embeds: [helpEmbed()], flags: MessageFlags.Ephemeral });
}
