/**
 * Dispatch tests for src/discord/router.ts.
 *
 * router.ts's entire value is correctly sorting every Action into the right
 * flow handler -- it holds no business logic of its own (that's what the
 * flow-level tests in tests/flows/ cover). A router bug is exactly the
 * copy-paste-prone kind: an action left out of every set (silently
 * dropped) or added to the wrong one (dispatched to the wrong handler).
 * Both are invisible from reading any single Set in isolation, so this file
 * mocks every flow module's handlers and dispatches EVERY Action value from
 * the real enum, one at a time, asserting exactly one mock fired -- rather
 * than spot-checking a handful and hoping the rest are consistent.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Action } from '../src/discord/ids.js';

const mocks = vi.hoisted(() => ({
  handleManageCommand: vi.fn(async () => undefined),
  handleManageEntry: vi.fn(async () => undefined),
  handleManageComponent: vi.fn(async () => undefined),
  handleObsoleteContinuation: vi.fn(async () => undefined),
  handleConfigAutocomplete: vi.fn(async () => undefined),
  handleConfigCommand: vi.fn(async () => undefined),
  handleConfigComponent: vi.fn(async () => undefined),
  handleCreateCommand: vi.fn(async () => undefined),
  handleCreateComponent: vi.fn(async () => undefined),
  handleCreateModal: vi.fn(async () => undefined),
  handleReviewComponent: vi.fn(async () => undefined),
  handleReplaceComponent: vi.fn(async () => undefined),
  handleReplaceModal: vi.fn(async () => undefined),
  handleCancelCommand: vi.fn(async () => undefined),
  handleCancelComponent: vi.fn(async () => undefined),
  handleFinishComponent: vi.fn(async () => undefined),
  handleSeatComponent: vi.fn(async () => undefined),
  handleAvailabilityComponent: vi.fn(async () => undefined),
  handleHelpCommand: vi.fn(async () => undefined),
  handleSpaceAutocomplete: vi.fn(async () => undefined),
  handleSpaceCommand: vi.fn(async () => undefined),
  handleSpaceComponent: vi.fn(async () => undefined),
  handleSpaceModal: vi.fn(async () => undefined),
  handleFillCommand: vi.fn(async () => undefined),
  handleFillAutocomplete: vi.fn(async () => undefined),
}));
vi.mock('../src/discord/flows/fill.js', () => ({
  handleFillCommand: mocks.handleFillCommand,
  handleFillAutocomplete: mocks.handleFillAutocomplete,
}));

vi.mock('../src/discord/flows/config.js', () => ({
  handleConfigAutocomplete: mocks.handleConfigAutocomplete,
  handleConfigCommand: mocks.handleConfigCommand,
  handleConfigComponent: mocks.handleConfigComponent,
}));
vi.mock('../src/discord/flows/spaces.js', () => ({
  handleSpaceAutocomplete: mocks.handleSpaceAutocomplete,
  handleSpaceCommand: mocks.handleSpaceCommand,
  handleSpaceComponent: mocks.handleSpaceComponent,
  handleSpaceModal: mocks.handleSpaceModal,
}));
vi.mock('../src/discord/flows/create.js', () => ({
  handleCreateCommand: mocks.handleCreateCommand,
  handleCreateComponent: mocks.handleCreateComponent,
  handleCreateModal: mocks.handleCreateModal,
}));
vi.mock('../src/discord/flows/review.js', () => ({
  handleReviewComponent: mocks.handleReviewComponent,
}));
vi.mock('../src/discord/flows/replace.js', () => ({
  handleReplaceComponent: mocks.handleReplaceComponent,
  handleReplaceModal: mocks.handleReplaceModal,
}));
vi.mock('../src/discord/flows/cancel.js', () => ({
  handleCancelCommand: mocks.handleCancelCommand,
  handleCancelComponent: mocks.handleCancelComponent,
}));
vi.mock('../src/discord/flows/finish.js', () => ({
  handleFinishComponent: mocks.handleFinishComponent,
}));
vi.mock('../src/discord/flows/seat.js', () => ({
  handleSeatComponent: mocks.handleSeatComponent,
}));
vi.mock('../src/discord/flows/availability.js', () => ({
  handleAvailabilityComponent: mocks.handleAvailabilityComponent,
}));
vi.mock('../src/discord/help.js', () => ({
  handleHelpCommand: mocks.handleHelpCommand,
}));

vi.mock('../src/discord/flows/manage.js', () => ({
  handleManageCommand: mocks.handleManageCommand,
  handleManageEntry: mocks.handleManageEntry,
  handleManageComponent: mocks.handleManageComponent,
  handleObsoleteContinuation: mocks.handleObsoleteContinuation,
}));

const { routeInteraction } = await import('../src/discord/router.js');

function allMocks() {
  return Object.values(mocks);
}

function calledMocks() {
  return Object.entries(mocks)
    .filter(([, fn]) => fn.mock.calls.length > 0)
    .map(([name]) => name);
}

interface FakeInteractionOptions {
  type: 'autocomplete' | 'chatInput' | 'modal' | 'component';
  commandName?: string;
  subcommand?: string;
  /** router.ts checks this first via getSubcommandGroup(false) to dispatch `/pickup space ...`. */
  subcommandGroup?: string;
  customId?: string;
  replied?: boolean;
  deferred?: boolean;
  repliable?: boolean;
  reply?: ReturnType<typeof vi.fn>;
}

function fakeInteraction(options: FakeInteractionOptions) {
  return {
    isAutocomplete: () => options.type === 'autocomplete',
    isChatInputCommand: () => options.type === 'chatInput',
    isModalSubmit: () => options.type === 'modal',
    isMessageComponent: () => options.type === 'component',
    isRepliable: () => options.repliable ?? true,
    commandName: options.commandName ?? 'pickup',
    customId: options.customId ?? '',
    options: {
      getSubcommand: () => options.subcommand ?? '',
      getSubcommandGroup: () => options.subcommandGroup ?? null,
    },
    replied: options.replied ?? false,
    deferred: options.deferred ?? false,
    reply: options.reply ?? vi.fn(async () => undefined),
    followUp: vi.fn(async () => undefined),
  };
}

beforeEach(() => {
  for (const mock of allMocks()) mock.mockClear();
});

afterEach(() => {
  // Restores the per-test console.error spies in the error-handling tests
  // below. Does NOT touch the vi.mock() module mocks above -- those are a
  // separate, persistent registry for the file, unaffected by this.
  vi.restoreAllMocks();
});

describe('autocomplete', () => {
  it('routes /pickup autocomplete to the config handler', async () => {
    await routeInteraction(fakeInteraction({ type: 'autocomplete' }) as never);
    expect(mocks.handleConfigAutocomplete).toHaveBeenCalledTimes(1);
  });

  it('routes /pickup space autocomplete to the space handler', async () => {
    await routeInteraction(fakeInteraction({ type: 'autocomplete', subcommandGroup: 'space' }) as never);
    expect(calledMocks()).toEqual(['handleSpaceAutocomplete']);
  });

  it('routes /pickup fill autocomplete to the fill handler', async () => {
    await routeInteraction(fakeInteraction({ type: 'autocomplete', subcommand: 'fill' }) as never);
    expect(calledMocks()).toEqual(['handleFillAutocomplete']);
  });

  it('ignores autocomplete for any other command', async () => {
    await routeInteraction(fakeInteraction({ type: 'autocomplete', commandName: 'notpickup' }) as never);
    expect(calledMocks()).toEqual([]);
  });
});

describe('chat input commands', () => {
  it('ignores a command that is not /pickup', async () => {
    await routeInteraction(fakeInteraction({ type: 'chatInput', commandName: 'notpickup', subcommand: 'create' }) as never);
    expect(calledMocks()).toEqual([]);
  });

  it.each([
    ['create', 'handleCreateCommand'],
    ['config', 'handleConfigCommand'],
    ['cancel', 'handleManageCommand'],
    ['manage', 'handleManageCommand'],
    ['fill', 'handleFillCommand'],
  ] as const)('routes /pickup %s to %s', async (subcommand, expected) => {
    await routeInteraction(fakeInteraction({ type: 'chatInput', subcommand }) as never);
    expect(calledMocks()).toEqual([expected]);
  });

  it('routes /pickup space ... to the space handler via the subcommand group, regardless of the subcommand', async () => {
    await routeInteraction(
      fakeInteraction({ type: 'chatInput', subcommandGroup: 'space', subcommand: 'create' }) as never,
    );
    expect(calledMocks()).toEqual(['handleSpaceCommand']);
  });

  it('routes /help to the quickstart handler', async () => {
    await routeInteraction(fakeInteraction({ type: 'chatInput', commandName: 'help' }) as never);
    expect(calledMocks()).toEqual(['handleHelpCommand']);
  });

  it('dispatches nothing for a subcommand it does not recognize', async () => {
    await routeInteraction(fakeInteraction({ type: 'chatInput', subcommand: 'not-a-real-subcommand' }) as never);
    expect(calledMocks()).toEqual([]);
  });
});

describe('modal submissions', () => {
  it('ignores a customId decodeId cannot parse', async () => {
    await routeInteraction(fakeInteraction({ type: 'modal', customId: 'not-a-valid-id' }) as never);
    expect(calledMocks()).toEqual([]);
  });

  it('routes ReplaceSearchModal to the replace-modal handler', async () => {
    await routeInteraction(fakeInteraction({ type: 'modal', customId: `${Action.ReplaceSearchModal}:1:2` }) as never);
    expect(calledMocks()).toEqual(['handleObsoleteContinuation']);
  });

  it('routes SpaceRenameModal to the space-modal handler', async () => {
    await routeInteraction(fakeInteraction({ type: 'modal', customId: `${Action.SpaceRenameModal}:1` }) as never);
    expect(calledMocks()).toEqual(['handleSpaceModal']);
  });

  it('routes a create-wizard modal to the create-modal handler', async () => {
    await routeInteraction(fakeInteraction({ type: 'modal', customId: `${Action.CreateDetailsModal}:123456789` }) as never);
    expect(calledMocks()).toEqual(['handleCreateModal']);
  });

  it('dispatches nothing for an action that owns no modal', async () => {
    await routeInteraction(fakeInteraction({ type: 'modal', customId: `${Action.Shuffle}:1:0` }) as never);
    expect(calledMocks()).toEqual([]);
  });
});

describe('message components -- every Action dispatches to exactly the right flow, or to none', () => {
  it('ignores a customId decodeId cannot parse', async () => {
    await routeInteraction(fakeInteraction({ type: 'component', customId: 'not-a-valid-id' }) as never);
    expect(calledMocks()).toEqual([]);
  });

  const EXPECTED: Record<string, string> = {
    [Action.Manage]: 'handleManageEntry',
    [Action.ManagePick]: 'handleManageComponent',
    [Action.ManageAction]: 'handleManageComponent',
    [Action.ManageSelect]: 'handleManageComponent',
    [Action.ManagePage]: 'handleManageComponent',
    [Action.ManageConfirm]: 'handleManageComponent',
    // Create wizard
    [Action.CreateFormat]: 'handleCreateComponent',
    [Action.CreateRoleLimit]: 'handleCreateComponent',
    [Action.CreateEligibilityRole]: 'handleCreateComponent',
    [Action.CreateOpenDetails]: 'handleCreateComponent',
    [Action.CreatePost]: 'handleCreateComponent',
    [Action.CreatePostAnyway]: 'handleCreateComponent',
    [Action.CreateEdit]: 'handleCreateComponent',
    [Action.CreateCancel]: 'handleCreateComponent',
    // Guild config panel
    [Action.ConfigBindEmoji]: 'handleConfigComponent',
    [Action.ConfigSkipFill]: 'handleConfigComponent',
    // Pickup Space admin panel
    [Action.SpaceChannel]: 'handleSpaceComponent',
    [Action.SpaceRole]: 'handleSpaceComponent',
    [Action.SpaceMore]: 'handleSpaceComponent',
    [Action.SpaceBack]: 'handleSpaceComponent',
    [Action.SpaceRename]: 'handleSpaceComponent',
    [Action.SpaceDelete]: 'handleSpaceComponent',
    [Action.SpaceDeleteConfirm]: 'handleSpaceComponent',
    // Staff review card + Edit Roster + Publish
    [Action.Shuffle]: 'handleManageEntry',
    [Action.EditRoster]: 'handleManageEntry',
    [Action.Publish]: 'handleManageEntry',
    [Action.PublishConfirm]: 'handleObsoleteContinuation',
    [Action.PublishBack]: 'handleObsoleteContinuation',
    [Action.RepairPublication]: 'handleManageEntry',
    [Action.EditSwap]: 'handleObsoleteContinuation',
    [Action.EditChangeRole]: 'handleObsoleteContinuation',
    [Action.EditReplaceSlot]: 'handleObsoleteContinuation',
    [Action.EditPickSlot]: 'handleObsoleteContinuation',
    [Action.EditPickTarget]: 'handleObsoleteContinuation',
    [Action.EditBack]: 'handleObsoleteContinuation',
    [Action.PublishedSwap]: 'handleManageEntry',
    [Action.PublishedSwapPickFirst]: 'handleObsoleteContinuation',
    [Action.PublishedSwapConfirm]: 'handleObsoleteContinuation',
    // Cancel
    [Action.Cancel]: 'handleManageEntry',
    [Action.CancelPick]: 'handleObsoleteContinuation',
    [Action.CancelConfirm]: 'handleObsoleteContinuation',
    // Post-publish replacement
    [Action.Replace]: 'handleManageEntry',
    [Action.ReplacePickSlot]: 'handleObsoleteContinuation',
    [Action.ReplacePickBench]: 'handleObsoleteContinuation',
    [Action.ReplaceSearch]: 'handleObsoleteContinuation',
    [Action.ReplacePickCandidate]: 'handleObsoleteContinuation',
    [Action.ReplaceConfirm]: 'handleObsoleteContinuation',
    // Finish
    [Action.Finish]: 'handleManageEntry',
    [Action.FinishFromCard]: 'handleManageEntry',
    [Action.FinishConfirm]: 'handleObsoleteContinuation',
    // Manual seating
    [Action.SeatPlayer]: 'handleManageEntry',
    [Action.SeatPickSlot]: 'handleObsoleteContinuation',
    [Action.SeatPickPlayer]: 'handleObsoleteContinuation',
    [Action.SeatNextPlayerPage]: 'handleObsoleteContinuation',
    [Action.SeatConfirm]: 'handleObsoleteContinuation',
    // Player-facing availability
    [Action.Unavailable]: 'handleAvailabilityComponent',
    [Action.UnavailableConfirm]: 'handleAvailabilityComponent',
  };

  // CreateDetailsModal, ReplaceSearchModal and SpaceRenameModal are real
  // Action values but only ever arrive as a modal submission (covered above),
  // never a message component click -- excluded from this table on purpose,
  // not an oversight.
  const MODAL_ONLY_ACTIONS: string[] = [Action.CreateDetailsModal, Action.ReplaceSearchModal, Action.SpaceRenameModal];
  const untested = Object.values(Action).filter(
    (action) => !(action in EXPECTED) && !MODAL_ONLY_ACTIONS.includes(action),
  );
  it('accounts for every Action value (fails loudly if a new one is added here without updating this test)', () => {
    expect(untested).toEqual([]);
  });

  it.each(Object.entries(EXPECTED))('%s routes to %s', async (action, expected) => {
    await routeInteraction(fakeInteraction({ type: 'component', customId: `${action}:1:0` }) as never);
    expect(calledMocks()).toEqual([expected]);
  });
});

describe('error handling', () => {
  it('logs only sanitized metadata when a Discord error contains the interaction token', async () => {
    mocks.handleManageEntry.mockRejectedValueOnce({ code: 50035, status: 400,
      message: 'SECRET', url: 'https://discord.com/api/webhooks/SECRET', requestBody: { json: { content: 'SECRET' } } });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await routeInteraction(fakeInteraction({ type: 'component', customId: `${Action.PublishedSwap}:4:SECRET` }) as never);
    expect(errorSpy).toHaveBeenCalledWith('Interaction handler failed:', expect.objectContaining({
      action: Action.PublishedSwap, pickupId: 4, code: 50035, status: 400,
    }));
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain('SECRET');
  });
  it('logs and replies ephemerally when a handler throws and nothing has answered yet', async () => {
    mocks.handleManageCommand.mockRejectedValueOnce(new Error('boom'));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const reply = vi.fn(async () => undefined);

    await routeInteraction(fakeInteraction({ type: 'chatInput', subcommand: 'cancel', reply }) as never);

    expect(reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: 'Something went wrong handling that action.' }),
    );
    errorSpy.mockRestore();
  });

  it('does not try to reply again if the interaction was already answered', async () => {
    mocks.handleManageEntry.mockRejectedValueOnce(new Error('boom'));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const reply = vi.fn(async () => undefined);

    await routeInteraction(
      fakeInteraction({ type: 'component', customId: `${Action.Shuffle}:1:0`, deferred: true, reply }) as never,
    );

    expect(reply).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it('does not propagate if the fallback reply itself fails (expired token)', async () => {
    mocks.handleManageEntry.mockRejectedValueOnce(new Error('boom'));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const reply = vi.fn(async () => {
      throw new Error('Unknown interaction');
    });

    await expect(
      routeInteraction(fakeInteraction({ type: 'component', customId: `${Action.Cancel}:1:0`, reply }) as never),
    ).resolves.toBeUndefined();
    errorSpy.mockRestore();
  });

  it('skips the fallback reply entirely when the interaction is not repliable', async () => {
    mocks.handleManageEntry.mockRejectedValueOnce(new Error('boom'));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const reply = vi.fn(async () => undefined);

    await routeInteraction(
      fakeInteraction({ type: 'component', customId: `${Action.Cancel}:1:0`, repliable: false, reply }) as never,
    );

    expect(reply).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });
});
