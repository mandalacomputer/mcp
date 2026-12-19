import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { describe, expect, it } from 'vitest';
import {
  type APIError,
  codeAdvice,
  errorForStatus,
  isTransient,
  outcomeUnknownOn503,
} from '../src/errors.js';
import { failed } from '../src/format.js';
import { metadataCall } from '../src/tools/directory.js';
import { BASE, connect } from './harness.js';

// Refusals whose meaning lives in the route or the body rather than the status:
// a window action the host was too busy to send, a 429 the edge answered with
// nothing but the status, and the encrypted-storage refusal on a build (503)
// beside the one on a create or clone (409).

const textOf = (res: CallToolResult) =>
  res.content
    .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
    .map((c) => c.text)
    .join('\n');

const BUSY = {
  error: 'the host is holding as much guest agent output as it has room for; try again',
  reason: 'contention',
};

describe('a busy 503 on a window action', () => {
  const windowRefusal = (body: unknown, path = 'computers/vm-1/windows/0x3000003') =>
    errorForStatus(503, 'busy', body, 1000, { method: 'POST', path }) as APIError;

  it('is reported as not sent and safe to resend after the Retry-After', () => {
    const err = windowRefusal(BUSY);
    expect(outcomeUnknownOn503(err)).toBe(false);
    expect(isTransient(err)).toBe(true);
    const text = textOf(failed(err));
    expect(text).toContain('NOT sent');
    expect(text).toContain('after 1 second');
    expect(text).not.toContain('MAY OR MAY NOT HAVE HAPPENED');
  });

  it.each([
    ['no reason', { error: 'unreachable' }],
    ['another reason', { error: 'busy', reason: 'draining-ish' }],
    ['a nested reason', { error: { message: 'busy', reason: 'contention' } }],
    ['a non-string error', { error: null, reason: 'contention' }],
  ])('keeps the outcome-unknown answer with %s', (_, body) => {
    const err = windowRefusal(body);
    expect(isTransient(err)).toBe(false);
    expect(textOf(failed(err))).toContain('MAY OR MAY NOT HAVE HAPPENED');
  });

  it.each([
    ['another POST route', 'computers/vm-1/exec'],
    ['the window events route', 'computers/vm-1/windows/events'],
  ])('keeps the outcome-unknown answer on %s', (_, path) => {
    const err = windowRefusal(BUSY, path);
    expect(isTransient(err)).toBe(false);
    expect(textOf(failed(err))).toContain('MAY OR MAY NOT HAVE HAPPENED');
  });
});

describe('a 429 with nothing but its status', () => {
  it.each([
    ['an empty body', undefined],
    ['an HTML body', '<html><body>429 Too Many Requests</body></html>'],
  ])('tells the model to back off, doubling the wait, for %s', (_, body) => {
    const err = errorForStatus(429, 'HTTP 429', body, undefined, { method: 'POST' }) as APIError;
    const text = textOf(failed(err));
    expect(text).toContain('HTTP 429');
    expect(text).toContain('nothing was done');
    expect(text).toContain('double the wait');
    expect(text).toContain('do not retry at once');
  });

  it('names the Retry-After when one was sent', () => {
    const err = errorForStatus(429, 'slow down', { error: 'slow down' }, 3000) as APIError;
    expect(textOf(failed(err))).toContain('Send the same call again after 3 seconds');
  });

  it('says nothing about resending a 429 whose body records a run that acted', () => {
    const err = errorForStatus(
      429,
      'model API: 429 rate_limit_error',
      { error: 'model API: 429 rate_limit_error', steps: [{ n: 1 }], usage: {} },
      3000,
      { method: 'POST' },
    ) as APIError;
    const text = textOf(failed(err));
    expect(text).not.toContain('Send the same call again');
    expect(text).not.toContain('same call is safe');
  });

  it('reaches the model from a tool call', async () => {
    const real = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      if (url.host !== new URL(BASE).host) return real(input as never);
      return new Response('', { status: 429 });
    }) as typeof fetch;
    try {
      const { call, close } = await connect();
      const res = await call('list_computers', {});
      expect(res.isError).toBe(true);
      expect(textOf(res)).toContain('HTTP 429');
      expect(textOf(res)).toContain('double the wait');
      await close();
    } finally {
      globalThis.fetch = real;
    }
  });
});

describe('a 429 with nothing but its status, through a helper that rebuilds the error', () => {
  it('keeps the back-off sentence in metadataCall', async () => {
    const err = errorForStatus(429, 'HTTP 429', undefined, undefined, {
      method: 'GET',
    }) as APIError;
    const text = textOf(
      await metadataCall(async () => {
        throw err;
      }),
    );
    expect(text).toContain('HTTP 429');
    expect(text).toContain('double the wait');
  });

  it('keeps the ordinary rate-limit sentence for a 429 with a JSON body', async () => {
    const err = errorForStatus(429, 'Slow down', { error: 'Slow down' }, undefined, {
      method: 'GET',
    }) as APIError;
    const text = textOf(
      await metadataCall(async () => {
        throw err;
      }),
    );
    expect(text).toContain('a rate limit, which clears with time');
    expect(text).not.toContain('same call is safe');
  });

  it.each(['whoami', 'get_account'])('reaches the model from %s', async (tool) => {
    const real = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      if (url.host !== new URL(BASE).host) return real(input as never);
      return new Response('', { status: 429 });
    }) as typeof fetch;
    try {
      const { call, close } = await connect();
      const res = await call(tool, {});
      expect(res.isError).toBe(true);
      expect(textOf(res)).toContain('HTTP 429');
      expect(textOf(res)).toContain('double the wait');
      await close();
    } finally {
      globalThis.fetch = real;
    }
  });
});

describe('store_not_encrypted', () => {
  it('on a build (503) says nothing was sent, and is a known outcome but not an immediate resend', () => {
    const err = errorForStatus(
      503,
      'No hypervisor verified as encrypting its storage is taking builds. Nothing was sent; try again later.',
      {
        error:
          'No hypervisor verified as encrypting its storage is taking builds. Nothing was sent; try again later.',
        code: 'store_not_encrypted',
      },
      undefined,
      { method: 'POST', path: 'builds' },
    ) as APIError;
    expect(codeAdvice(err)).toMatch(/Nothing was sent/);
    expect(outcomeUnknownOn503(err)).toBe(false);
    expect(isTransient(err)).toBe(false);
    const text = textOf(failed(err));
    expect(text).not.toContain('MAY OR MAY NOT HAVE HAPPENED');
    expect(text).toMatch(/Nothing was sent/);
  });

  it('on a create (409) says the same create may be sent again', () => {
    const err = errorForStatus(409, 'refused', {
      error: 'The host this computer was placed on could not verify its storage is encrypted.',
      code: 'store_not_encrypted',
    }) as APIError;
    const advice = codeAdvice(err) ?? '';
    expect(advice).toMatch(/After create_computer.*sending the same create again/);
    expect(advice).toMatch(/once or twice, not in a loop/);
    expect(isTransient(err)).toBe(false);
  });
});
