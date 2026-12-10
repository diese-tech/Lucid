import { describe, expect, it } from 'vitest';
import type { Pickup, PickupStatus } from '../src/db/repositories/types.js';
import { selectClosedRosters } from '../src/scripts/compact-closed-rosters.js';

function pickup(id: number, status: PickupStatus, rosterMessageId: string | null): Pickup {
  return { id, status, rosterMessageId } as Pickup;
}

describe('selectClosedRosters', () => {
  it('picks only finished and cancelled pickups that have a roster post', () => {
    const all = [
      pickup(1, 'open', 'm1'),
      pickup(2, 'roster_ready', 'm2'),
      pickup(3, 'published', 'm3'),
      pickup(4, 'finished', 'm4'),
      pickup(5, 'cancelled', 'm5'),
      pickup(6, 'cancelled', null),
      pickup(7, 'finished', null),
    ];
    expect(selectClosedRosters(all).map((p) => p.id)).toEqual([4, 5]);
  });
});
