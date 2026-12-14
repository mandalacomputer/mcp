/**
 * A response body that is not the platform's JSON error is never repeated
 * into a tool's answer, a progress line or a log line (OPL-7274). The status
 * and the request id are what make the failure traceable, and they stay.
 */

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APIError, NOT_PLATFORM_JSON_MESSAGE } from '../src/errors.js';
import { apiErrorMessage, errorLine } from '../src/format.js';
import { connect, installFakePlatform } from './harness.js';

const CANARY = 'canary-from-the-body-7274';

const connections: Awaited<ReturnType<typeof connect>>[] = [];
let platform: ReturnType<typeof installFakePlatform>;
beforeEach(() => {
  platform = installFakePlatform();
});
afterEach(async () => {
  for (const connection of connections.splice(0)) await connection.close();
  platform.restore();
  vi.restoreAllMocks();
});

const text = (result: CallToolResult) =>
  result.content.map((part) => (part.type === 'text' ? part.text : '')).join('\n');

/**
 * Answers the requests `match` picks with a fresh response each time, and
 * hands every other request to the fake platform.
 */
function answer(match: (method: string, path: string) => boolean, body: () => Response) {
  const record = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input.toString());
    const path = url.pathname.replace(/^\/api\/v1/, '');
    const method = (init?.method ?? 'GET').toUpperCase();
    if (!match(method, path)) return record(input as never, init);
    await record(input as never, init);
    return body();
  }) as typeof fetch;
}

async function watched(name: string, args: Record<string, unknown>) {
  const connection = await connect();
  connections.push(connection);
  const logs = vi.spyOn(connection.server.server, 'sendLoggingMessage');
  const beats: string[] = [];
  const result = (await connection.client.callTool({ name, arguments: args }, undefined, {
    onprogress: (p) => beats.push(String(p.message ?? '')),
    timeout: 60_000,
  })) as CallToolResult;
  const logged = logs.mock.calls.map(([m]) => String((m as { data: unknown }).data));
  return { result, beats, out: [...beats, ...logged, text(result)] };
}

const html = (status: number, requestId: string) => () =>
  new Response(`<html><body><h1>Error</h1><p>${CANARY}</p></body></html>`, {
    status,
    headers: { 'Content-Type': 'text/html', 'X-Request-Id': requestId },
  });
const plain = (status: number, requestId: string) => () =>
  new Response(`something went wrong: ${CANARY}`, {
    status,
    headers: { 'Content-Type': 'text/plain', 'X-Request-Id': requestId },
  });

const computerRead = (m: string, p: string) => m === 'GET' && p === '/computers/vm-1';

describe('an ordinary tool, given a body that is not the platform JSON error', () => {
  it.each([
    ['an HTML 500', html(500, 'req-html-500'), 500, 'req-html-500'],
    ['an HTML 502 from the edge', html(502, 'req-html-502'), 502, 'req-html-502'],
    ['a plain-text 403', plain(403, 'req-text-403'), 403, 'req-text-403'],
    ['a plain-text 404', plain(404, 'req-text-404'), 404, 'req-text-404'],
    ['a plain-text 422', plain(422, 'req-text-422'), 422, 'req-text-422'],
  ])('get_computer, given %s', async (_what, body, status, requestId) => {
    answer(computerRead, body);
    const { result, out } = await watched('get_computer', { computer_id: 'vm-1' });
    expect(result.isError).toBe(true);
    for (const line of out) {
      expect(line).not.toContain(CANARY);
      expect(line).not.toContain('<html');
    }
    expect(text(result)).toContain(`HTTP ${status}`);
    expect(text(result)).toContain(requestId);
  });

  it('get_computer, given a 200 that is not JSON', async () => {
    answer(
      computerRead,
      () =>
        new Response(`<!DOCTYPE html><p>${CANARY}</p>`, {
          status: 200,
          headers: { 'Content-Type': 'text/html' },
        }),
    );
    const { result, out } = await watched('get_computer', { computer_id: 'vm-1' });
    expect(result.isError).toBe(true);
    for (const line of out) expect(line).not.toContain(CANARY);
    expect(text(result)).toContain('not shown');
  });

  it("still says the platform's own sentence", async () => {
    answer(computerRead, () => Response.json({ error: 'named sentence' }, { status: 422 }));
    const { result } = await watched('get_computer', { computer_id: 'vm-1' });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('named sentence');
  });
});

describe('wait_for_computer, given a status read that is not the platform JSON error', () => {
  it.each([
    ['a plain-text 503', plain(503, 'req-wait-text')],
    ['an HTML 503', html(503, 'req-wait-html')],
  ])(
    '%s stays out of the beats and the deadline answer',
    async (_what, body) => {
      answer(computerRead, body);
      const { result, beats, out } = await watched('wait_for_computer', {
        computer_id: 'vm-1',
        until: 'running',
        timeout_s: 5,
      });
      expect(result.isError).toBe(true);
      for (const line of out) expect(line).not.toContain(CANARY);
      expect(beats.some((b) => b.includes('HTTP 503'))).toBe(true);
      expect(text(result)).toContain('HTTP 503');
    },
    20_000,
  );
});

describe('move_computer, given a poll that is not the platform JSON error', () => {
  const started = { computer_id: 'vm-1', state: 'moving', live: true, ram_mb: 26000 };
  const accept = () =>
    answer(
      (m, p) => m === 'POST' && p === '/computers/vm-1/move',
      () => Response.json(started, { status: 202 }),
    );

  it('a plain-text 503 rides out without its body in a beat or the deadline answer', async () => {
    accept();
    answer((m, p) => m === 'GET' && p === '/moves', plain(503, 'req-move-text'));
    const { result, beats, out } = await watched('move_computer', {
      computer_id: 'vm-1',
      ram_mb: 26000,
      timeout_s: 5,
    });
    expect(result.isError).toBe(true);
    for (const line of out) expect(line).not.toContain(CANARY);
    expect(beats.some((b) => b.includes('HTTP 503'))).toBe(true);
    expect(text(result)).toContain('HTTP 503');
    expect(text(result)).toContain('THE MOVE IS STILL RUNNING');
  }, 20_000);

  it('an HTML 403 ends the wait without its body, and the move is still running', async () => {
    accept();
    answer((m, p) => m === 'GET' && p === '/moves', html(403, 'req-move-html'));
    const { result, out } = await watched('move_computer', {
      computer_id: 'vm-1',
      ram_mb: 26000,
      timeout_s: 5,
    });
    expect(result.isError).toBe(true);
    for (const line of out) {
      expect(line).not.toContain(CANARY);
      expect(line).not.toContain('<html');
    }
    expect(text(result)).toContain('HTTP 403');
    expect(text(result)).toContain('req-move-html');
    expect(text(result)).toContain('THE MOVE IS STILL RUNNING');
  }, 20_000);
});

describe('apiErrorMessage', () => {
  it('never shows a message that is a copy of a text body', () => {
    const page = `<html>${CANARY}</html>`;
    expect(apiErrorMessage(new APIError(page, 500, page))).toBe(NOT_PLATFORM_JSON_MESSAGE);
    expect(apiErrorMessage(new APIError(page.slice(0, 10), 500, page))).toBe(
      NOT_PLATFORM_JSON_MESSAGE,
    );
  });

  it("keeps the platform's sentence and this server's own wording", () => {
    expect(apiErrorMessage(new APIError('named', 422, { error: 'named' }))).toBe('named');
    expect(apiErrorMessage(new APIError('HTTP 500', 500, undefined))).toBe('HTTP 500');
  });
});

describe('errorLine', () => {
  const line = (requestId: string) =>
    errorLine(new APIError('busy', 503, { error: 'busy', request_id: requestId }));

  it('keeps a short request id', () => {
    expect(line('req-1')).toBe('busy (HTTP 503), request req-1');
  });

  it('redacts a credential in the request id', () => {
    expect(line('com_abc123')).toBe('busy (HTTP 503), request [redacted]');
  });

  it('drops a request id that is too long or spans lines', () => {
    expect(line('r'.repeat(300))).toBe('busy (HTTP 503)');
    expect(line(`req-1\n${CANARY}`)).toBe('busy (HTTP 503)');
    expect(line(`req-1\r${CANARY}`)).toBe('busy (HTTP 503)');
  });
});
