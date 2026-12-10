import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type Database from 'better-sqlite3';
import { openDatabase, setDatabaseForTesting } from '../../src/db/index.js';
import { PickupRepository } from '../../src/db/repositories/pickups.js';
import { RosterSlotRepository } from '../../src/db/repositories/roster-slots.js';
import { SignupRepository } from '../../src/db/repositories/signups.js';
import { ROLES } from '../../src/domain/roles.js';
import { candidateChecks, handleManageCommand, handleManageComponent, resetManageSessions } from '../../src/discord/flows/manage.js';
import { handleFillAutocomplete, handleFillCommand } from '../../src/discord/flows/fill.js';
import { decodeId } from '../../src/discord/ids.js';
import { mockAutocompleteInteraction, mockChatInputInteraction, mockComponentInteraction, mockGuild, mockMember, mockClient, mockMessage } from '../helpers/discord-mocks.js';
import { seedSpace, spaceSnapshot } from '../helpers/fixtures.js';
import { validateDiscordPayload } from '../helpers/discord-payload.js';
import { commitRosterChange } from '../../src/discord/pickup-operations.js';

vi.mock('../../src/discord/pickup-operations.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/discord/pickup-operations.js')>();
  return { ...actual, commitRosterChange: vi.fn(actual.commitRosterChange) };
});

let db: Database.Database;
const guildId = 'guild';
const actorId = 'staff';
let staff: ReturnType<typeof mockMember>;
let guild: ReturnType<typeof mockGuild>;
let client: ReturnType<typeof mockClient>;
let privateMessage: ReturnType<typeof mockMessage>;

beforeEach(() => {
  db = openDatabase(':memory:'); setDatabaseForTesting(db); resetManageSessions();
  staff = mockMember({ id: actorId, roleIds: ['staff-role'] });
  guild = mockGuild({ id: guildId });
  const defaultFetch = guild.members.fetch.bind(guild.members);
  vi.spyOn(guild.members, 'fetch').mockImplementation(async (arg: any) => {
    if (arg?.user === actorId || arg === actorId) return staff;
    if (arg?.user === 'robot') return mockMember({ id: 'robot', bot: true });
    return defaultFetch(arg);
  });
  client = mockClient({ guilds: { [guildId]: guild } }); privateMessage = mockMessage({ id: 'private' });
  vi.mocked(commitRosterChange).mockClear();
});
afterEach(() => { resetManageSessions(); setDatabaseForTesting(null); db.close(); vi.restoreAllMocks(); });

function pickup(state: 'open' | 'roster_ready' | 'published' | 'finished' = 'roster_ready', authorizedRoleIds = ['staff-role']) {
  const space = seedSpace(db, { guildId, name: `Space ${Math.random()}`, authorizedRoleIds });
  const created = new PickupRepository().create({ guildId, createdBy: actorId, format: 'pickup_vs_premade', startAt: Math.floor(Date.now()/1000)+3600, roleLimit: 2, ...spaceSnapshot(space) });
  if (state === 'open') return created;
  const slots = ROLES.map(role => ({ team: 'pickup' as const, role, userId: `pickup-${role}` }));
  for (const s of slots) new SignupRepository().add(created.id, s.userId, s.role, 2);
  new RosterSlotRepository().replaceAll(created.id, slots);
  new PickupRepository().transitionStatus(created.id, 'open', 'roster_ready');
  if (state === 'published' || state === 'finished') new PickupRepository().transitionStatus(created.id, 'roster_ready', 'published');
  if (state === 'finished') new PickupRepository().transitionStatus(created.id, 'published', 'finished');
  return new PickupRepository().byId(created.id)!;
}
function payload(interaction: any) { return interaction.editReply.mock.calls.at(-1)?.[0]; }
function controls(output: any): any[] { return (output?.components ?? []).flatMap((r: any) => (r.toJSON?.() ?? r).components); }
async function fill(pickupId: number, seat: string, memberId: string, userId = actorId) {
  const interaction = mockChatInputInteraction({ guildId, guild, member: staff, userId, client, subcommand: 'fill',
    stringOptions: { pickup: String(pickupId), seat } });
  Object.assign((interaction as any).options, { getUser: () => ({ id: memberId, bot: memberId === 'robot' }) });
  vi.spyOn(interaction, 'fetchReply').mockResolvedValue(privateMessage);
  await handleFillCommand(interaction);
  return payload(interaction);
}
async function click(customId: string, values?: string[], kind: 'button' | 'string-select' | 'user-select' = values ? 'string-select' : 'button') {
  const interaction = mockComponentInteraction({ guildId, guild, member: staff, userId: actorId, client, message: privateMessage, customId, values, kind });
  await handleManageComponent(interaction, decodeId(customId)!);
  return payload(interaction);
}
async function autocomplete(focusedName: string, pickupId?: number, focusedValue = '') {
  const interaction = mockAutocompleteInteraction({ guildId, guild, userId: actorId, client, focusedName, focusedValue });
  Object.assign((interaction as any).options, { getString: () => pickupId === undefined ? null : String(pickupId) });
  await handleFillAutocomplete(interaction);
  return vi.mocked(interaction.respond).mock.calls[0]![0] as { name: string; value: string }[];
}

describe('/pickup fill', () => {
  it('autocompletes only active pickups the invoker can manage', async () => {
    const open = pickup('open'); const ready = pickup('roster_ready'); const published = pickup('published');
    pickup('finished'); pickup('roster_ready', ['other-role']);
    expect((await autocomplete('pickup')).map(c => c.value).sort()).toEqual([open.id, ready.id, published.id].map(String).sort());
  });

  it('autocompletes open seats while open and occupied slots once drafted', async () => {
    const open = pickup('open');
    new SignupRepository().add(open.id, 'mid-player', 'mid', 2);
    new RosterSlotRepository().replaceAll(open.id, [{ team: 'pickup', role: 'mid', userId: 'mid-player' }]);
    expect((await autocomplete('seat', open.id)).map(c => c.value)).toEqual(ROLES.filter(r => r !== 'mid').map(r => `pickup:${r}`));
    const ready = pickup('roster_ready');
    expect((await autocomplete('seat', ready.id)).map(c => c.value)).toEqual(new RosterSlotRepository().forPickup(ready.id).map(s => String(s.id)));
    expect(await autocomplete('seat', pickup('roster_ready', ['other-role']).id)).toEqual([]);
  });

  it('seats an external member through the panel preview and Confirm', async () => {
    const p = pickup('open');
    const output = await fill(p.id, 'pickup:solo', 'outsider');
    validateDiscordPayload(output);
    expect(output.content).toContain('⚠️ <@outsider> has not signed up — staff fill.');
    vi.mocked(commitRosterChange).mockImplementationOnce(() => undefined as never);
    await click(controls(output).find(c => c.label === 'Confirm').custom_id);
    expect(commitRosterChange).toHaveBeenCalledWith(expect.objectContaining({ pickupId: p.id, actorId,
      change: expect.objectContaining({ kind: 'seat', team: 'pickup', role: 'solo', userId: 'outsider', external: true }) }));
  });

  it('replaces an occupied slot on a published roster', async () => {
    const p = pickup('published'); const slot = new RosterSlotRepository().forPickup(p.id)[0]!;
    const output = await fill(p.id, String(slot.id), 'outsider');
    expect(output.content).toContain(`Replace <@${slot.userId}> with <@outsider>`);
  });

  it.each([
    ['unauthorized user', /not currently authorized/],
    ['bot', /bot account/],
    ['stale seat', /no longer available/],
    ['missing slot', /no longer available/],
  ] as const)('refuses a %s without a Confirm', async (reason, message) => {
    const p = pickup(reason === 'stale seat' ? 'open' : 'roster_ready', reason === 'unauthorized user' ? ['other-role'] : undefined);
    if (reason === 'stale seat') {
      new SignupRepository().add(p.id, 'solo-player', 'solo', 2);
      new RosterSlotRepository().replaceAll(p.id, [{ team: 'pickup', role: 'solo', userId: 'solo-player' }]);
    }
    const seat = reason === 'stale seat' ? 'pickup:solo' : reason === 'missing slot' ? '999999' : String(new RosterSlotRepository().forPickup(p.id)[0]!.id);
    const output = await fill(p.id, seat, reason === 'bot' ? 'robot' : 'outsider');
    expect(output.content).toMatch(message);
    expect(controls(output).some(c => c.label === 'Confirm')).toBe(false);
    expect(commitRosterChange).not.toHaveBeenCalled();
  });

  it('rechecks authorization on Confirm', async () => {
    const p = pickup('open');
    const output = await fill(p.id, 'pickup:solo', 'outsider');
    staff.roles.cache.delete('staff-role');
    const result = await click(controls(output).find(c => c.label === 'Confirm').custom_id);
    expect(result.content).toMatch(/no longer authorized|permission to manage/);
    expect(commitRosterChange).not.toHaveBeenCalled();
  });

  it('runs the same candidate check function as the manage panel', async () => {
    const spy = vi.spyOn(candidateChecks, 'previewCandidate');
    const p = pickup('open');
    await fill(p.id, 'pickup:solo', 'outsider');
    expect(spy).toHaveBeenCalledTimes(1);

    const entry = mockChatInputInteraction({ guildId, guild, member: staff, userId: actorId, client });
    vi.spyOn(entry, 'fetchReply').mockResolvedValue(privateMessage);
    await handleManageCommand(entry);
    const home = await click(controls(payload(entry)).find(c => c.type === 3).custom_id, [String(p.id)]);
    const seats = await click(controls(home).find(c => c.label === 'Seat Player').custom_id);
    const candidates = await click(controls(seats).find(c => c.type === 3).custom_id, ['pickup:solo']);
    const panel = await click(controls(candidates).find(c => c.type === 5).custom_id, ['outsider'], 'user-select');
    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy.mock.calls[1]![3]).toBe('outsider');
    expect(panel.content).toContain('staff fill');
  });
});
