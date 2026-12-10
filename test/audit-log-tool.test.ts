/**
 * list_audit_log (OPL-7140): the account's audit log, a page at a time, with
 * its filters, paging and what it says when the platform knows entries are
 * missing.
 */
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
