/**
 * What the 12-08 SDK audit (OPL-7121) found: a desktop link said to end only on
 * a restart or a workspace move, a clipboard write's busy 503 read as a change
 * of unknown outcome, and a suspend refusal that never said whether saving began.
 */

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  clipboardWriteBusy,
  errorForStatus,
  isTransient,
  outcomeUnknownOn503,
  suspendNotStarted,
} from '../src/errors.js';
import { connect, installFakePlatform } from './harness.js';

let platform: ReturnType<typeof installFakePlatform>;
beforeEach(() => {
  platform = installFakePlatform();
});
afterEach(() => platform.restore());

const textOf = (res: CallToolResult) =>
  res.content
    .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
    .map((c) => c.text)
    .join('\n');

/** Refuse one route with `status` and `body` while the rest of the fake platform answers as usual. */
function refusing(
  match: (method: string, path: string) => boolean,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
) {
  const fake = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input.toString());
    const method = (init?.method ?? 'GET').toUpperCase();
    if (match(method, url.pathname.replace(/^\/api\/v1/, '')))
      return new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json', ...headers },
      });
    return fake(input as never, init);
  }) as typeof fetch;
}

const BUSY = { error: 'the guest agent is busy', reason: 'contention' };
const unavailable = (method: string, path: string, body: unknown = BUSY) =>
  errorForStatus(503, 'busy', body, 1000, { method, path });

describe('get_desktop_url', () => {
  it('names every way a desktop link stops working, not only a restart or a move', async () => {
    const { client, call, close } = await connect();
    const description =
      (await client.listTools()).tools.find((t) => t.name === 'get_desktop_url')?.description ?? '';
    const control = textOf(await call('get_desktop_url', { control: true }));
    await close();
    for (const text of [description, control]) {
      expect(text).toContain('until the platform issues new desktop credentials');
      expect(text).toContain('removed or demoted');
      expect(text).toContain('during an MFA reset has their seat suspended (both links');
      expect(text).toContain(
        'required two-factor authentication is turned on for the account while anyone on it has not set it up',
      );
      expect(text).toContain(
        'turns theirs off or has it removed (both links, on every computer of the account)',
      );
      expect(text).toContain('rotates credentials it found leaked');
      expect(text).toContain('the account is suspended');
      expect(text).toContain('call get_desktop_url again');
    }
    expect(control).not.toContain('Two things end it');
  });
});

describe('write_clipboard answered 503 contention', () => {
  it('is transient on the clipboard write route only', () => {
    expect(clipboardWriteBusy(unavailable('PUT', 'computers/vm-1/clipboard'))).toBe(true);
    expect(isTransient(unavailable('PUT', 'computers/vm-1/clipboard'))).toBe(true);
    expect(isTransient(unavailable('PUT', '/computers/vm-1/clipboard'))).toBe(true);
    expect(outcomeUnknownOn503(unavailable('PUT', 'computers/vm-1/clipboard'))).toBe(false);
    // Another change answered the same way is still an unknown outcome.
    expect(isTransient(unavailable('POST', 'computers/vm-1/exec'))).toBe(false);
    expect(isTransient(unavailable('PUT', 'computers/vm-1/files'))).toBe(false);
    // No word, or a word nested in a run's failure, grants nothing.
    expect(isTransient(unavailable('PUT', 'computers/vm-1/clipboard', { error: 'x' }))).toBe(false);
    expect(
      isTransient(
        unavailable('PUT', 'computers/vm-1/clipboard', {
          error: { message: 'x', reason: 'contention' },
        }),
      ),
    ).toBe(false);
    // Without the route recorded, nothing says it was the clipboard.
    expect(isTransient(errorForStatus(503, 'busy', BUSY, 1000, { method: 'PUT' }))).toBe(false);
  });

  it('tells the model the same text is safe to send again after the Retry-After', async () => {
    refusing((m, p) => m === 'PUT' && p === '/computers/vm-1/clipboard', 503, BUSY, {
      'Retry-After': '1',
    });
    const { call, close } = await connect();
    const res = await call('write_clipboard', { text: 'hello' });
    await close();
    expect(res.isError).toBe(true);
    const text = textOf(res);
    expect(text).toContain('sending the SAME text again is safe');
    expect(text).toContain('after 1 second');
    expect(text).not.toContain('MAY OR MAY NOT HAVE HAPPENED');
  });

  it('is described on the tool', async () => {
    const { client, close } = await connect();
    const description =
      (await client.listTools()).tools.find((t) => t.name === 'write_clipboard')?.description ?? '';
    await close();
    expect(description).toContain('A 503 with reason contention');
    expect(description).toContain('sending the same text again after the Retry-After is safe');
  });
});

describe('suspend_computer refusals', () => {
  it('reads suspend_outcome', () => {
    const refusal = (status: number, body: unknown) =>
      errorForStatus(status, 'no', body, undefined, {
        method: 'POST',
        path: 'computers/vm-1/suspend',
      });
    for (const status of [400, 409, 503])
      expect(
        suspendNotStarted(refusal(status, { error: 'x', suspend_outcome: 'not_started' })),
      ).toBe(true);
    expect(suspendNotStarted(refusal(503, { error: 'x' }))).toBe(false);
    expect(suspendNotStarted(refusal(503, { error: 'x', suspend_outcome: 'started' }))).toBe(false);
    expect(suspendNotStarted(refusal(500, { error: 'x', suspend_outcome: 'not_started' }))).toBe(
      false,
    );
    // Whether to resend is the caller's decision: the retry answer is unchanged.
    expect(isTransient(refusal(503, { error: 'x', suspend_outcome: 'not_started' }))).toBe(false);
  });

  it('says this attempt never began when the platform says so', async () => {
    refusing((m, p) => m === 'POST' && p === '/computers/vm-1/suspend', 503, {
      error: "this host does not have room to write this computer's memory to disk right now",
      suspend_outcome: 'not_started',
    });
    const { call, close } = await connect();
    const text = textOf(await call('suspend_computer', {}));
    await close();
    expect(text).toContain('suspend_outcome: not_started');
    expect(text).toContain('refused before it began pausing or saving');
    expect(text).toContain('same idempotency_key');
    expect(text).toContain('Call get_computer for its state');
    expect(text).not.toContain('keeps running');
    expect(text).not.toContain('may already have saved the session');
  });

  // not_started describes this attempt only. The platform also sends it when
  // the computer is stopped, and when an earlier failed suspend left it paused
  // and held for disk-space recovery; neither may be told it keeps running.
  for (const [what, status, body] of [
    ['a stopped computer (409 not running)', 409, { error: 'computer is not running' }],
    [
      'a computer held paused for disk-space recovery (503)',
      503,
      {
        error:
          'this computer is waiting for disk-space recovery; try again after recovery, or Stop to discard its paused session',
      },
    ],
  ] as const) {
    it(`does not claim ${what} is running`, async () => {
      refusing((m, p) => m === 'POST' && p === '/computers/vm-1/suspend', status, {
        ...body,
        suspend_outcome: 'not_started',
      });
      const { call, close } = await connect();
      const text = textOf(await call('suspend_computer', {}));
      await close();
      expect(text).toContain('suspend_outcome: not_started');
      expect(text).not.toContain('keeps running');
      expect(text).not.toContain('still running');
      expect(text).toContain('get_computer');
      expect(text).toContain('still paused from an earlier suspend attempt');
      expect(text).toContain('stop_computer discards the paused session');
    });
  }

  it('says to read the computer before a stop when the refusal does not say so', async () => {
    refusing((m, p) => m === 'POST' && p === '/computers/vm-1/suspend', 409, {
      error: 'secrets state unknown',
    });
    const { call, close } = await connect();
    const text = textOf(await call('suspend_computer', {}));
    await close();
    expect(text).toContain('may already have saved the session');
    expect(text).toContain('call get_computer before any other lifecycle action');
    expect(text).toContain('stop_computer discards a saved session');
  });

  it('does not add the note to a restart', async () => {
    refusing((m, p) => m === 'POST' && p === '/computers/vm-1/restart', 409, { error: 'x' });
    const { call, close } = await connect();
    const text = textOf(await call('restart_computer', {}));
    await close();
    expect(text).not.toContain('suspend_outcome');
    expect(text).not.toContain('may already have saved the session');
  });

  it('says which 409s clear, the disk-space 503, and what suspend_outcome means', async () => {
    const { client, close } = await connect();
    const description =
      (await client.listTools()).tools.find((t) => t.name === 'suspend_computer')?.description ??
      '';
    await close();
    expect(description).toContain('Only a 409 with reason contention clears by waiting');
    expect(description).toContain(
      'On Linux, reason unsupported clears only with a stop and a start',
    );
    expect(description).toContain(
      'A macOS computer with any secret bound cannot be suspended at all: 409 with code secrets_bound',
    );
    expect(description).toContain('does not change that while a secret is bound');
    expect(description).toContain('503 with code suspend_failed and suspend_outcome: not_started');
    expect(description).toContain('a 409 with no reason is unclassified');
    expect(description).not.toContain('refused with 409 for the states that clear');
    expect(description).toContain('lacks the disk space');
    expect(description).toContain('suspend_outcome: not_started');
    expect(description).not.toContain('keeps running');
    expect(description).toContain("says nothing about the computer's current state");
    expect(description).toContain('call get_computer before any other lifecycle action');
  });
});
