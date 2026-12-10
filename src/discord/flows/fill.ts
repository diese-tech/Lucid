/**
 * `/pickup fill` — a typed shortcut into the manage panel's Seat Player / Replace step.
 * The panel stays the primary flow: every check, the preview, Confirm and the commit are the
 * panel's own (see handleFillShortcut / candidateChecks in manage.ts). This file only parses
 * options and offers autocomplete.
 */
import type { AutocompleteInteraction, ChatInputCommandInteraction } from 'discord.js';
import { PickupSpaceRepository } from '../../db/repositories/pickup-spaces.js';
import { RosterSlotRepository } from '../../db/repositories/roster-slots.js';
import { ROLES, ROLE_LABELS, TEAM_LABELS, teamsForFormat } from '../../domain/roles.js';
import { currentMember, handleFillShortcut, manageablePickups } from './manage.js';

export async function handleFillCommand(interaction: ChatInputCommandInteraction): Promise<void> {
  await handleFillShortcut(interaction, Number(interaction.options.getString('pickup', true)),
    interaction.options.getString('seat', true), interaction.options.getUser('member', true).id);
}

export async function handleFillAutocomplete(interaction: AutocompleteInteraction): Promise<void> {
  const focused = interaction.options.getFocused(true);
  const typed = String(focused.value).toLowerCase();
  const member = await currentMember(interaction);
  const pickups = member && interaction.guildId ? manageablePickups(member, interaction.guildId) : [];
  let choices: { name: string; value: string }[] = [];
  if (focused.name === 'pickup') {
    choices = pickups.map(p => ({ name: `#${p.id} · ${new PickupSpaceRepository().get(p.pickupSpaceId!)?.name ?? 'Pickup'} · ${p.status}`, value: String(p.id) }));
  } else if (focused.name === 'seat') {
    const pickup = pickups.find(p => p.id === Number(interaction.options.getString('pickup')));
    const slots = pickup ? new RosterSlotRepository().forPickup(pickup.id) : [];
    if (pickup?.status === 'open') {
      choices = teamsForFormat(pickup.format).flatMap(team => ROLES.map(role => ({ team, role })))
        .filter(l => !slots.some(s => s.team === l.team && s.role === l.role))
        .map(l => ({ name: `${TEAM_LABELS[l.team]} · ${ROLE_LABELS[l.role]} — OPEN`, value: `${l.team}:${l.role}` }));
    } else if (pickup) {
      choices = slots.map(s => ({ name: `${TEAM_LABELS[s.team]} · ${ROLE_LABELS[s.role]} — ${interaction.guild?.members.cache.get(s.userId)?.displayName ?? s.userId}`, value: String(s.id) }));
    }
  }
  await interaction.respond(choices.filter(c => c.name.toLowerCase().includes(typed)).slice(0, 25)
    .map(c => ({ name: c.name.slice(0, 100), value: c.value })));
}
