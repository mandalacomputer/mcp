/**
 * list_audit_log (OPL-7140): the account's audit log, a page at a time, with
 * its filters, paging and what it says when the platform knows entries are
 * missing.
 */
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { UNIMPLEMENTED } from './allowlist.js';
import { AUDIT_LOG_PAGE, connect, installFakePlatform } from './harness.js';

const textOf = (res: CallToolResult) =>
  res.content
    .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
    .map((c) => c.text)
    .join('\n');
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

let platform: ReturnType<typeof installFakePlatform>;
const originalFetch = globalThis.fetch;
const closers: (() => Promise<void>)[] = [];
beforeEach(() => {
  platform = installFakePlatform();
});
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  platform.restore();
  globalThis.fetch = originalFetch;
});
async function open() {
  const connection = await connect();
  closers.push(connection.close);
  return connection;
}

/** Answer the audit route with this, recording each request to it. */
function auditAnswers(answer: (url: URL) => Response) {
  const seen: URL[] = [];
  const fake = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/account/audit')) {
      seen.push(url);
      return answer(url);
    }
    return fake(input as never, init);
  }) as typeof fetch;
  return seen;
}

describe('list_audit_log', () => {
  it('reads one page with every filter in its wire spelling', async () => {
    const { call } = await open();
    const result = await call('list_audit_log', {
      from: '2026-12-01T00:00:00Z',
      to: '2026-12-09',
      actor: 'dev@example.com',
      action: 'computer.*',
      target: 'vm-1',
      cursor: 'c1',
      limit: 200,
    });
    expect(result.isError).toBeFalsy();
    const request = platform.calls.at(-1)!;
    expect(request.path).toBe('/account/audit');
    expect(Object.fromEntries(request.query)).toEqual({
      from: '2026-12-01T00:00:00Z',
      to: '2026-12-09',
      actor: 'dev@example.com',
      action: 'computer.*',
      target: 'vm-1',
      cursor: 'c1',
      limit: '200',
    });
    const said = textOf(result);
    expect(said.split('\n')[0]).toBe('1 entry, newest first.');
    expect(said).toContain('"action": "computer.start"');
    expect(said).toContain('"key_id": "key-8c2d4e6f0a1b"');
  });

  it('sends a bare GET with no arguments', async () => {
    const { call } = await open();
    await call('list_audit_log', {});
    expect(platform.calls.at(-1)?.query.toString()).toBe('');
  });

  it('says how to get the next page, with the same filters', async () => {
    auditAnswers(() => json({ ...AUDIT_LOG_PAGE, next_cursor: 'p2' }));
    const { call } = await open();
    expect(textOf(await call('list_audit_log', { action: 'computer.*' })).split('\n')[0]).toBe(
      '1 entry, newest first. More: pass cursor=p2 with the same filters for the next, older page.',
    );
  });

  it('leads with INCOMPLETE when the platform knows entries are missing', async () => {
    auditAnswers(() =>
      json({
        ...AUDIT_LOG_PAGE,
        entries: [],
        complete: false,
        gaps: [
          {
            from: '2026-12-08T10:00:00.000Z',
            to: '2026-12-08T10:05:00.000Z',
            lost: null,
            reason: 'store-unavailable',
          },
        ],
      }),
    );
    const { call } = await open();
    const said = textOf(await call('list_audit_log', {}));
    expect(said.split('\n')[0]).toBe(
      'INCOMPLETE: entries are known to be missing in this window (1 gap below); an absence here is not evidence that something did not happen. No entries match.',
    );
    expect(said).toContain('"reason": "store-unavailable"');
  });

  const gapsOf = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      from: `2026-12-08T${String(i).padStart(2, '0')}:00:00.000Z`,
      to: `2026-12-08T${String(i).padStart(2, '0')}:05:00.000Z`,
      lost: null,
      reason: 'row-limit',
    }));

  it('says other holes may exist when the platform lists as many gaps as it will', async () => {
    auditAnswers(() => json({ ...AUDIT_LOG_PAGE, entries: [], complete: false, gaps: gapsOf(20) }));
    const { call } = await open();
    expect(textOf(await call('list_audit_log', {})).split('\n')[0]).toBe(
      'INCOMPLETE: entries are known to be missing in this window (20 gaps below; at most 20 recorded gaps are listed, so other holes may exist outside them — narrow from/to to look); an absence here is not evidence that something did not happen. No entries match.',
    );
  });

  it('does not say so for a page with fewer gaps than the cap', async () => {
    auditAnswers(() => json({ ...AUDIT_LOG_PAGE, entries: [], complete: false, gaps: gapsOf(2) }));
    const { call } = await open();
    const first = textOf(await call('list_audit_log', {})).split('\n')[0];
    expect(first).toBe(
      'INCOMPLETE: entries are known to be missing in this window (2 gaps below); an absence here is not evidence that something did not happen. No entries match.',
    );
    expect(first).not.toContain('at most 20');
  });

  it('describes the gap cap and reasons in its description', async () => {
    const { client } = await open();
    const { tools } = await client.listTools();
    const description = tools.find((t) => t.name === 'list_audit_log')?.description ?? '';
    expect(description).toContain('at most the 20 that ended most recently');
    expect(description).toContain('narrower from/to');
    expect(description).toContain('row-limit-refused');
    expect(description).toContain('row-limit-sign-ins');
    expect(description).toContain('row-limit-switches');
    expect(description).not.toContain('gaps says when');
  });

  it('names what the platform did on its own, and says what target holds', async () => {
    const { client } = await open();
    const { tools } = await client.listTools();
    const description = tools.find((t) => t.name === 'list_audit_log')?.description ?? '';
    for (const says of [
      'two_factor.',
      'desktop_credentials.rotated',
      'computer.suspended_out_of_credit',
      'computer.stopped_no_plan',
      'member.seat_suspended',
      "the account's own id, acc-…",
    ])
      expect(description).toContain(says);
    expect(description).not.toContain('null when it is about the whole account');
  });

  it.each([
    ['complete missing', { ...AUDIT_LOG_PAGE, complete: undefined }],
    ['complete as a string', { ...AUDIT_LOG_PAGE, complete: 'true' }],
    ['a numeric cursor', { ...AUDIT_LOG_PAGE, next_cursor: 7 }],
    [
      'an entry without its time',
      { ...AUDIT_LOG_PAGE, entries: [{ ...AUDIT_LOG_PAGE.entries[0], time: undefined }] },
    ],
  ])('refuses a page with %s rather than relaying it', async (_, body) => {
    auditAnswers(() => json(body));
    const { call } = await open();
    const result = await call('list_audit_log', {});
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('Malformed');
  });

  it('keeps an action, result and via it does not know', async () => {
    const [entry] = AUDIT_LOG_PAGE.entries;
    auditAnswers(() =>
      json({
        ...AUDIT_LOG_PAGE,
        entries: [
          {
            ...entry,
            action: 'thing.new_verb',
            result: 'later',
            actor: { ...entry!.actor, via: 'carrier-pigeon' },
          },
        ],
      }),
    );
    const { call } = await open();
    const result = await call('list_audit_log', {});
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain('"via": "carrier-pigeon"');
  });

  it('relays the platform refusing a key that is not an owner’s', async () => {
    auditAnswers(() =>
      json(
        {
          error:
            'The audit log belongs to the whole account: a key confined to a workspace or to computers cannot read it.',
        },
        403,
      ),
    );
    const { call } = await open();
    const result = await call('list_audit_log', {});
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('belongs to the whole account');
  });

  it.each([
    ['a page size past the maximum', { limit: 201 }],
    ['a zero page size', { limit: 0 }],
    ['a zoneless time', { from: '2026-12-01T00:00:00' }],
    ['an empty actor', { actor: '' }],
    ['a long target', { target: 'x'.repeat(255) }],
    ['a control character', { action: 'computer.\nstart' }],
    ['an empty cursor', { cursor: '' }],
    ['an export format', { format: 'csv' }],
  ])('refuses %s before any request', async (_, args) => {
    const { call } = await open();
    const before = platform.calls.length;
    expect((await call('list_audit_log', args)).isError).toBe(true);
    expect(platform.calls).toHaveLength(before);
  });

  it('describes the entries the platform writes on its own, and names no person for them', async () => {
    const { client } = await open();
    const tool = (await client.listTools()).tools.find((t) => t.name === 'list_audit_log');
    const text = tool?.description ?? '';
    for (const action of [
      'result.evicted',
      'account.closure_requested',
      'account.closure_cancelled',
      'account.closure_started',
    ])
      expect(text).toContain(action);
    expect(text).toContain('account policy changes');
    expect(text).toContain(
      'system for the platform acting on its own, which names no person, so email is null',
    );
    // What it replaced said every entry names a person.
    expect(text).not.toMatch(/each entry names the person/i);
  });

  it('relays an entry the platform wrote on its own: a system actor, no person, no target', async () => {
    const evicted = {
      id: 'aud_2001',
      time: '2026-12-09T03:00:00.000Z',
      action: 'result.evicted',
      target: null,
      result: 'ok',
      actor: {
        type: 'system',
        id: 'result-store',
        email: null,
        role: null,
        via: 'system',
        key_id: null,
        operator: null,
        ip: null,
      },
      detail: 'objects=3 (artifacts=1, results=2), bytes=4096',
    };
    auditAnswers(() => json({ ...AUDIT_LOG_PAGE, entries: [evicted] }));
    const { call } = await open();
    const result = await call('list_audit_log', { action: 'result.evicted' });
    expect(result.isError).toBeFalsy();
    const said = textOf(result);
    expect(said.split('\n')[0]).toBe('1 entry, newest first.');
    expect(said).toContain('"action": "result.evicted"');
    expect(said).toContain('"type": "system"');
    expect(said).toContain('"email": null');
    expect(said).toContain('"target": null');
  });

  it('is the only way a model meets an account closure: no tool reads or cancels one', async () => {
    const { client } = await open();
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names.filter((name) => /clos/i.test(name))).toEqual([]);
    expect(UNIMPLEMENTED.has('GET account/closure')).toBe(true);
    expect(UNIMPLEMENTED.has('POST account/closure/cancel')).toBe(true);
  });

  it('is a read: read-only, idempotent and not destructive', async () => {
    const { client } = await open();
    const tool = (await client.listTools()).tools.find((t) => t.name === 'list_audit_log');
    expect(tool?.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
    });
  });
});
