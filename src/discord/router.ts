/**
 * Interaction routing.
 *
 * Every button, select and modal in Lucid resolves through here by decoding its
 * custom ID. Nothing is looked up in memory, so a control clicked long after a
 * redeploy behaves exactly like one clicked a second after it was rendered.
 */

import { MessageFlags } from 'discord.js';
import type { Interaction } from 'discord.js';
import { Action, decodeId } from './ids.js';
import { logInteractionFailure } from './interaction-errors.js';
import { handleConfigAutocomplete, handleConfigCommand, handleConfigComponent } from './flows/config.js';
import { handleCreateCommand, handleCreateComponent, handleCreateModal } from './flows/create.js';
import { handleManageCommand, handleManageEntry, handleManageComponent, handleObsoleteContinuation } from './flows/manage.js';
import { handleAvailabilityComponent } from './flows/availability.js';
import { handleFillAutocomplete, handleFillCommand } from './flows/fill.js';
import {
  handleSpaceAutocomplete,
  handleSpaceCommand,
  handleSpaceComponent,
  handleSpaceModal,
} from './flows/spaces.js';
import { handleHelpCommand } from './help.js';

/** Which flow module owns each action prefix. */
const CREATE_ACTIONS = new Set<string>([
  Action.CreateFormat,
  Action.CreateRoleLimit,
  Action.CreateEligibilityRole,
  Action.CreateOpenDetails,
  Action.CreateDetailsModal,
  Action.CreatePost,
  Action.CreatePostAnyway,
  Action.CreateEdit,
  Action.CreateCancel,
]);

const CONFIG_ACTIONS = new Set<string>([Action.ConfigBindEmoji, Action.ConfigSkipFill]);

const SPACE_ACTIONS = new Set<string>([
  Action.SpaceChannel,
  Action.SpaceRole,
  Action.SpaceMore,
  Action.SpaceBack,
  Action.SpaceRename,
  Action.SpaceDelete,
  Action.SpaceDeleteConfirm,
]);

const REVIEW_ACTIONS = new Set<string>([
  Action.Shuffle,
  Action.EditRoster,
  Action.Publish,
  Action.PublishConfirm,
  Action.PublishBack,
  Action.RepairPublication,
  Action.EditSwap,
  Action.EditChangeRole,
  Action.EditReplaceSlot,
  Action.EditPickSlot,
  Action.EditPickTarget,
  Action.EditBack,
  Action.PublishedSwap,
  Action.PublishedSwapPickFirst,
  Action.PublishedSwapConfirm,
]);

const REPLACE_ACTIONS = new Set<string>([
  Action.Replace,
  Action.ReplacePickSlot,
  Action.ReplacePickBench,
  Action.ReplaceSearch,
  Action.ReplaceSearchModal,
  Action.ReplacePickCandidate,
  Action.ReplaceConfirm,
]);

const CANCEL_ACTIONS = new Set<string>([Action.Cancel, Action.CancelPick, Action.CancelConfirm]);

const FINISH_ACTIONS = new Set<string>([Action.Finish, Action.FinishFromCard, Action.FinishConfirm]);

const SEAT_ACTIONS = new Set<string>([
  Action.SeatPlayer,
  Action.SeatPickSlot,
  Action.SeatPickPlayer,
  Action.SeatNextPlayerPage,
  Action.SeatConfirm,
]);

const AVAILABILITY_ACTIONS = new Set<string>([Action.Unavailable, Action.UnavailableConfirm]);

const MANAGE_ACTIONS = new Set<string>([Action.ManagePick, Action.ManageAction, Action.ManageSelect, Action.ManagePage, Action.ManageConfirm]);
const MANAGEMENT_ENTRIES = new Set<string>([Action.Manage, Action.Shuffle, Action.EditRoster, Action.Publish,
  Action.RepairPublication, Action.PublishedSwap, Action.Cancel, Action.Replace, Action.Finish, Action.FinishFromCard, Action.SeatPlayer]);

export async function routeInteraction(interaction: Interaction): Promise<void> {
  try {
    if (interaction.isAutocomplete()) {
      if (interaction.commandName !== 'pickup') return;
      if (interaction.options.getSubcommandGroup(false) === 'space') {
        await handleSpaceAutocomplete(interaction);
      } else if (interaction.options.getSubcommand(false) === 'fill') {
        await handleFillAutocomplete(interaction);
      } else {
        await handleConfigAutocomplete(interaction);
      }
      return;
    }

    if (interaction.isChatInputCommand()) {
      if (interaction.commandName === 'help') {
        await handleHelpCommand(interaction);
        return;
      }
      if (interaction.commandName !== 'pickup') return;
      if (interaction.options.getSubcommandGroup(false) === 'space') {
        await handleSpaceCommand(interaction);
        return;
      }
      const sub = interaction.options.getSubcommand();
      if (sub === 'create') await handleCreateCommand(interaction);
      else if (sub === 'config') await handleConfigCommand(interaction);
      else if (sub === 'cancel') await handleManageCommand(interaction, 'cancel');
      else if (sub === 'manage') await handleManageCommand(interaction);
      else if (sub === 'fill') await handleFillCommand(interaction);
      return;
    }

    if (interaction.isModalSubmit()) {
      const decoded = decodeId(interaction.customId);
      if (!decoded) return;
      if (decoded.action === Action.ReplaceSearchModal) {
        await handleObsoleteContinuation(interaction);
      } else if (decoded.action === Action.SpaceRenameModal) {
        await handleSpaceModal(interaction, decoded);
      } else if (CREATE_ACTIONS.has(decoded.action)) {
        await handleCreateModal(interaction, decoded);
      }
      return;
    }

    if (interaction.isMessageComponent()) {
      const decoded = decodeId(interaction.customId);
      if (!decoded) return;

      if (MANAGE_ACTIONS.has(decoded.action)) await handleManageComponent(interaction, decoded);
      else if (MANAGEMENT_ENTRIES.has(decoded.action)) await handleManageEntry(interaction, decoded);
      else if (CREATE_ACTIONS.has(decoded.action)) await handleCreateComponent(interaction, decoded);
      else if (CONFIG_ACTIONS.has(decoded.action)) await handleConfigComponent(interaction, decoded);
      else if (SPACE_ACTIONS.has(decoded.action)) await handleSpaceComponent(interaction, decoded);
      else if (REVIEW_ACTIONS.has(decoded.action) || REPLACE_ACTIONS.has(decoded.action) || CANCEL_ACTIONS.has(decoded.action)
        || FINISH_ACTIONS.has(decoded.action) || SEAT_ACTIONS.has(decoded.action)) await handleObsoleteContinuation(interaction);
      else if (AVAILABILITY_ACTIONS.has(decoded.action)) await handleAvailabilityComponent(interaction, decoded);
      return;
    }
  } catch (error) {
    const decoded = 'customId' in interaction ? decodeId(interaction.customId) : null;
    logInteractionFailure(error, { stage: 'routing', action: decoded?.action, pickupId: decoded?.pickupId });
    // Never leave the user staring at "This interaction failed" with no
    // explanation if we can still get a message to them.
    if (interaction.isRepliable()) {
      if (interaction.replied || interaction.deferred) {
        await interaction.followUp({ content: 'Lucid could not finish displaying that action. Reopen management to inspect the saved state before retrying.', flags: MessageFlags.Ephemeral }).catch(() => undefined);
      } else {
        await interaction.reply({ content: 'Something went wrong handling that action.', flags: MessageFlags.Ephemeral }).catch(() => undefined);
      }
    }
  }
}
