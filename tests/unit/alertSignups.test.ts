import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Client } from 'discord.js';
import { closeDatabase, getDatabase, initDatabase } from '../../src/database/db.js';

vi.mock('../../src/config.js', () => ({ config: { guildId: 'guild-123' } }));
vi.mock('../../src/services/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../../src/functions/channels.js', () => ({ getOrCreateChannel: vi.fn() }));
vi.mock('../../src/services/wowaudit.js', () => ({ getUpcomingRaids: vi.fn(), getRaid: vi.fn() }));
vi.mock('../../src/services/quipGenerator.js', () => ({ generateSignupQuip: vi.fn() }));
vi.mock('../../src/services/quipContext.js', () => ({ getProgressionContext: vi.fn() }));
vi.mock('../../src/functions/raids/overlords.js', () => ({ getOverlords: vi.fn() }));

import { alertSignups } from '../../src/functions/raids/alertSignups.js';
import { getOrCreateChannel } from '../../src/functions/channels.js';
import { getUpcomingRaids, getRaid } from '../../src/services/wowaudit.js';
import { generateSignupQuip } from '../../src/services/quipGenerator.js';
import { getProgressionContext } from '../../src/services/quipContext.js';
import { getOverlords } from '../../src/functions/raids/overlords.js';

const mockedGetOrCreateChannel = vi.mocked(getOrCreateChannel);
const mockedGetUpcomingRaids = vi.mocked(getUpcomingRaids);
const mockedGetRaid = vi.mocked(getRaid);
const mockedGenerateSignupQuip = vi.mocked(generateSignupQuip);
const mockedGetProgressionContext = vi.mocked(getProgressionContext);
const mockedGetOverlords = vi.mocked(getOverlords);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-08-29T12:00:00Z')); // Saturday: Sunday day-of reminder
  initDatabase(':memory:');
  getDatabase().prepare('UPDATE settings SET value = 1 WHERE key = ?').run('alertSignup_Sunday');
  vi.clearAllMocks();

  mockedGetUpcomingRaids.mockResolvedValue([
    { id: 1, date: '2026-08-30', difficulty: 'Mythic', status: 'Planned' },
  ] as never);
  mockedGetRaid.mockResolvedValue({
    signups: [{ status: 'Present', character: { name: 'Ready' } }],
  } as never);
  mockedGetProgressionContext.mockResolvedValue(null);
  mockedGetOverlords.mockReturnValue([]);
});

afterEach(() => {
  closeDatabase();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function sequenceRandom(...values: number[]): () => number {
  let index = 0;
  return () => {
    if (index >= values.length) {
      throw new Error(`sequenceRandom exhausted after ${values.length} value(s)`);
    }
    return values[index++];
  };
}

describe('alertSignups', () => {
  it('posts and remembers a generated celebration quip when every raider has signed up', async () => {
    const channel = { send: vi.fn().mockResolvedValue(undefined) };
    mockedGetOrCreateChannel.mockResolvedValue(channel as never);
    mockedGenerateSignupQuip.mockResolvedValue({
      quip: 'The roster is locked and loaded!',
      generated: true,
    });

    await alertSignups(
      { guilds: { fetch: vi.fn() } } as unknown as Client,
      sequenceRandom(0.99, 0.99),
    );

    expect(channel.send).toHaveBeenCalledWith('The roster is locked and loaded!');
    expect(
      getDatabase().prepare('SELECT quip FROM quip_history ORDER BY id DESC LIMIT 1').get(),
    ).toEqual({ quip: 'The roster is locked and loaded!' });
  });

  it('mixes optional flavour independently instead of all-in or all-out', async () => {
    const channel = { send: vi.fn().mockResolvedValue(undefined) };
    mockedGetOrCreateChannel.mockResolvedValue(channel as never);
    mockedGetRaid.mockResolvedValue({
      signups: [
        { status: 'Unknown', character: { name: 'Unsigned' } },
        { status: 'Present', character: { name: 'Ready' } },
      ],
    } as never);
    mockedGetOverlords.mockReturnValue([{ name: 'Bing' }] as never);
    const progression = {
      mode: 'progress' as const,
      raidName: 'Current Raid',
      bossName: 'The Twin Fangs',
      killed: 5,
      total: 8,
    };
    mockedGetProgressionContext.mockResolvedValue(progression);
    mockedGenerateSignupQuip.mockResolvedValue({ quip: 'Sign up!', generated: true });

    // Overlords yes, progression no, count yes.
    await alertSignups(
      { guilds: { fetch: vi.fn() } } as unknown as Client,
      sequenceRandom(0.1, 0.9, 0.1),
    );

    expect(mockedGenerateSignupQuip).toHaveBeenCalledWith(
      expect.objectContaining({
        unsignedCount: 1,
        overlordNames: ['Bing'],
        progression: null,
      }),
    );
    expect(mockedGetProgressionContext).not.toHaveBeenCalled();
  });

  it('omits the count and optional flavour when the rolls say no', async () => {
    const channel = { send: vi.fn().mockResolvedValue(undefined) };
    mockedGetOrCreateChannel.mockResolvedValue(channel as never);
    mockedGetRaid.mockResolvedValue({
      signups: [{ status: 'Unknown', character: { name: 'Unsigned' } }],
    } as never);
    mockedGetOverlords.mockReturnValue([{ name: 'Bing' }] as never);
    mockedGenerateSignupQuip.mockResolvedValue({ quip: 'Sign up!', generated: true });

    await alertSignups(
      { guilds: { fetch: vi.fn() } } as unknown as Client,
      sequenceRandom(0.99, 0.99, 0.99),
    );

    const options = mockedGenerateSignupQuip.mock.calls[0][0];
    expect(options).not.toHaveProperty('unsignedCount');
    expect(options.overlordNames).toEqual([]);
    expect(options.progression).toBeNull();
    expect(mockedGetProgressionContext).not.toHaveBeenCalled();
    expect(mockedGetOverlords).not.toHaveBeenCalled();
  });

  it('rolls optional flavour on the all-signed-up celebration branch', async () => {
    const channel = { send: vi.fn().mockResolvedValue(undefined) };
    mockedGetOrCreateChannel.mockResolvedValue(channel as never);
    mockedGetOverlords.mockReturnValue([{ name: 'Bing' }] as never);
    const progression = {
      mode: 'reclear' as const,
      raidName: 'Current Raid',
      bossName: 'The End Boss',
      killed: 8,
      total: 8,
    };
    mockedGetProgressionContext.mockResolvedValue(progression);
    mockedGenerateSignupQuip.mockResolvedValue({ quip: 'Full roster!', generated: true });

    // Overlords yes, progression yes; the celebration branch has no count roll.
    await alertSignups(
      { guilds: { fetch: vi.fn() } } as unknown as Client,
      sequenceRandom(0.1, 0.1),
    );

    const options = mockedGenerateSignupQuip.mock.calls[0][0];
    expect(options).not.toHaveProperty('unsignedCount');
    expect(options.overlordNames).toEqual(['Bing']);
    expect(options.progression).toEqual(progression);
    expect(options.allSignedUp).toBe(true);
  });

  it('can omit all optional flavour on the celebration branch', async () => {
    const channel = { send: vi.fn().mockResolvedValue(undefined) };
    mockedGetOrCreateChannel.mockResolvedValue(channel as never);
    mockedGetOverlords.mockReturnValue([{ name: 'Bing' }] as never);
    mockedGenerateSignupQuip.mockResolvedValue({ quip: 'Full roster!', generated: true });

    await alertSignups(
      { guilds: { fetch: vi.fn() } } as unknown as Client,
      sequenceRandom(0.99, 0.99),
    );

    const options = mockedGenerateSignupQuip.mock.calls[0][0];
    expect(options).not.toHaveProperty('unsignedCount');
    expect(options.overlordNames).toEqual([]);
    expect(options.progression).toBeNull();
    expect(mockedGetProgressionContext).not.toHaveBeenCalled();
    expect(mockedGetOverlords).not.toHaveBeenCalled();
  });

  describe('raid selection', () => {
    const client = { guilds: { fetch: vi.fn() } } as unknown as Client;

    beforeEach(() => {
      // Monday: 48-hour reminder for Wednesday 23 December.
      vi.setSystemTime(new Date('2026-12-21T19:00:00Z'));
      getDatabase()
        .prepare('UPDATE settings SET value = 1 WHERE key = ?')
        .run('alertSignup_Wednesday_48');
      mockedGetRaid.mockResolvedValue({
        signups: [{ status: 'Unknown', character: { name: 'Unsigned' } }],
      } as never);
      mockedGenerateSignupQuip.mockResolvedValue({ quip: 'Sign up!', generated: false });
    });

    it('stays silent when the reminded raid is cancelled, rather than alerting for a later one', async () => {
      mockedGetUpcomingRaids.mockResolvedValue([
        { id: 1, date: '2026-12-23', difficulty: 'Mythic', status: 'Cancelled' },
        { id: 2, date: '2027-01-03', difficulty: 'Mythic', status: 'Planned' },
      ] as never);

      await alertSignups(client);

      expect(mockedGetRaid).not.toHaveBeenCalled();
      expect(mockedGetOrCreateChannel).not.toHaveBeenCalled();
    });

    it('stays silent when the only raid is on the right weekday but a later week', async () => {
      mockedGetUpcomingRaids.mockResolvedValue([
        { id: 2, date: '2026-12-30', difficulty: 'Mythic', status: 'Planned' },
      ] as never);

      await alertSignups(client);

      expect(mockedGetRaid).not.toHaveBeenCalled();
      expect(mockedGetOrCreateChannel).not.toHaveBeenCalled();
    });

    it('alerts for the raid on the reminded date regardless of list order', async () => {
      const channel = { send: vi.fn().mockResolvedValue(undefined) };
      mockedGetOrCreateChannel.mockResolvedValue(channel as never);
      mockedGetUpcomingRaids.mockResolvedValue([
        { id: 2, date: '2026-12-30', difficulty: 'Mythic', status: 'Planned' },
        { id: 1, date: '2026-12-23', difficulty: 'Mythic', status: 'Planned' },
      ] as never);

      await alertSignups(client);

      expect(mockedGetRaid).toHaveBeenCalledWith(1);
      expect(channel.send).toHaveBeenCalledOnce();
    });
  });
});
