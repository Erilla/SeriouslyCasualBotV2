import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { __resetForTests, isBreakerOpen } from '../../src/services/apiHealth.js';
import { HttpError } from '../../src/services/httpClient.js';
import {
  createSlashWhoClient,
  dossierPageUrl,
  parseCreateResult,
  parseSummary,
  SlashWhoContractError,
  type SlashWhoTransport,
} from '../../src/services/slashwho.js';

/** SlashWho's own recorded contract (Erilla/SlashWho tests/fixtures/contracts, PR #917). */
const fixture = JSON.parse(
  readFileSync(new URL('../fixtures/slashwho/bot-client-v1.json', import.meta.url), 'utf8'),
) as Record<string, { response: unknown; request?: unknown }>;

const root = { region: 'eu', realm: 'silvermoon', name: 'ryii' };

function fakeTransport(response: unknown) {
  return vi.fn<SlashWhoTransport>(async () => response);
}

describe('SlashWho client', () => {
  it('creates one dossier from every character URL, with the bearer key', async () => {
    const transport = fakeTransport(fixture.create.response);
    const client = createSlashWhoClient({ baseUrl: 'https://sw.test', apiKey: 'k', transport });
    const urls = (fixture.create.request as { characters: string[] }).characters;

    const result = await client.ensureDossier(urls);

    expect(transport).toHaveBeenCalledTimes(1);
    const [url, init] = transport.mock.calls[0];
    expect(url).toBe('https://sw.test/api/v1/dossiers');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer k');
    expect(JSON.parse(init.body as string)).toEqual({ characters: urls });
    expect(result.root).toEqual(root);
    expect(result.outcomes.map((o) => o.outcome)).toEqual(['queued', 'existing']);
  });

  it('parses a create whose outcomes include a rejected character (createRejected)', async () => {
    const transport = fakeTransport(fixture.createRejected.response);
    const client = createSlashWhoClient({ baseUrl: 'https://sw.test', apiKey: 'k', transport });

    const result = await client.ensureDossier(
      (fixture.createRejected.request as { characters: string[] }).characters,
    );

    expect(result.outcomes).toEqual([
      { key: root, outcome: 'existing' },
      { key: { region: 'eu', realm: 'silvermoon', name: 'other' }, outcome: 'rejected' },
    ]);
    expect(result.state).toBe('ready');
  });

  it('still fails loudly on a create outcome outside the v1 list', () => {
    const body = structuredClone(fixture.createRejected.response) as {
      outcomes: { outcome: string }[];
    };
    body.outcomes[1].outcome = 'teleported';
    expect(() => parseCreateResult(body)).toThrow(SlashWhoContractError);
    expect(() => parseCreateResult(body)).toThrow(/outcomes\[1\]\.outcome/);
  });

  it('reads status, summary, add-character and refresh at their v1 paths', async () => {
    const transport = vi.fn<SlashWhoTransport>(async (url) => {
      if (url.endsWith('/status')) return fixture.status.response;
      if (url.endsWith('/characters')) return fixture.addCharacter.response;
      if (url.endsWith('/refresh')) return fixture.refresh.response;
      return fixture.summary.response;
    });
    const client = createSlashWhoClient({ baseUrl: 'https://sw.test', apiKey: 'k', transport });

    expect((await client.getStatus(root)).state).toBe('ready');
    const summary = await client.getDossier(root);
    expect(summary.characters[0].displayName).toBe('Ryii');
    expect(summary.characters[0].confidence).toBeNull();
    expect(await client.addDossierCharacter(root, 'https://raider.io/characters/eu/x/y')).toEqual(
      fixture.addCharacter.response,
    );
    expect((await client.refreshDossier(root)).mode).toBe('full');

    expect(transport.mock.calls.map(([url, init]) => `${init.method} ${url}`)).toEqual([
      'GET https://sw.test/api/v1/dossiers/eu/silvermoon/ryii/status',
      'GET https://sw.test/api/v1/dossiers/eu/silvermoon/ryii',
      'POST https://sw.test/api/v1/dossiers/eu/silvermoon/ryii/characters',
      'POST https://sw.test/api/v1/dossiers/eu/silvermoon/ryii/refresh',
    ]);
  });

  it('ignores fields SlashWho adds later', () => {
    const body = {
      ...(fixture.summary.response as object),
      somethingNew: { nested: true },
    };
    expect(() => parseSummary(body)).not.toThrow();
  });

  it('fails loudly, naming the path, when a field changes shape', () => {
    const body = structuredClone(fixture.summary.response) as {
      characters: { source: string }[];
    };
    body.characters[0].source = 'telepathy';
    expect(() => parseSummary(body)).toThrow(SlashWhoContractError);
    expect(() => parseSummary(body)).toThrow(/characters\[0\]\.source/);
  });

  it('builds the dossier page link, not the /characters path that 404s', () => {
    expect(
      dossierPageUrl('https://slashwho.com', {
        region: 'EU',
        realm: 'argent-dawn',
        name: 'Ragedoom',
      }),
    ).toBe('https://slashwho.com/dossiers/eu/argent-dawn/ragedoom');
  });
});

describe('SlashWho client over the real transport', () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
    __resetForTests();
  });

  it("surfaces add-character's 409 connection_rejected (addCharacterRejected) without opening the breaker", async () => {
    __resetForTests();
    globalThis.fetch = vi.fn(
      async () =>
        ({
          ok: false,
          status: 409,
          statusText: 'Conflict',
          headers: new Headers(),
          json: async () => fixture.addCharacterRejected.response,
        }) as unknown as Response,
    );
    const client = createSlashWhoClient({ baseUrl: 'https://sw.test', apiKey: 'k' });
    const url = (fixture.addCharacterRejected.request as { characterUrl: string }).characterUrl;

    for (let i = 0; i < 6; i++) {
      const error = await client.addDossierCharacter(root, url).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(HttpError);
      expect(error).toMatchObject({ status: 409, responseCode: 'connection_rejected' });
    }
    // A reviewer's answer is not an outage: six in a row leave the breaker closed.
    expect(isBreakerOpen('slashwho')).toBe(false);
    expect(globalThis.fetch).toHaveBeenCalledTimes(6);
  });
});
