import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { connect, GUEST_TOKEN_SETTING, installFakePlatform } from './harness.js';

// The guest-token switch: whether programs on a computer may fetch a guest
// identity token. Pinned: the call each tool makes, the sentence a model acts
// on (above all that turning it off revokes what the computer holds), and the
// refusals over an answer this server could not read.

const textOf = (res: CallToolResult) =>
  res.content
    .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
    .map((c) => c.text)
    .join('\n');

describe('the guest-token tools', () => {
  let platform: ReturnType<typeof installFakePlatform>;
  beforeEach(() => {
    platform = installFakePlatform();
  });
  afterEach(() => platform.restore());

  it('reads the setting of the computer named', async () => {
    const { call, close } = await connect();
    const res = await call('get_guest_token_setting', { computer_id: 'vm-7' });
    await close();
    expect(res.isError).toBeFalsy();
    expect(platform.calls.map((c) => `${c.method} ${c.path}`)).toContain(
      'GET /computers/vm-7/guest-token',
    );
    const text = textOf(res);
    expect(text).toContain('Guest tokens are ON for vm-7');
    expect(text).toContain(GUEST_TOKEN_SETTING.token_url);
    expect(text).toContain('2 unexpired guest tokens');
    expect(text).toContain('If this computer runs macOS, this setting has no effect');
  });

  it('turning it off sends enabled: false and says how many tokens were revoked', async () => {
    const { call, close } = await connect();
    const res = await call('set_guest_token_setting', { computer_id: 'vm-7', enabled: false });
    await close();
    expect(res.isError).toBeFalsy();
    const sent = platform.calls.filter(
      (c) => c.method === 'PUT' && c.path === '/computers/vm-7/guest-token',
    );
    expect(sent.map((c) => c.body)).toEqual([{ enabled: false }]);
    const text = textOf(res);
    expect(text).toContain('Guest tokens are OFF for vm-7');
    expect(text).toContain('2 tokens were revoked');
    expect(text).toContain('or times out on a macOS computer');
  });

  it('turning it on sends enabled: true', async () => {
    const { call, close } = await connect();
    const res = await call('set_guest_token_setting', { computer_id: 'vm-7', enabled: true });
    await close();
    expect(res.isError).toBeFalsy();
    const sent = platform.calls.filter((c) => c.method === 'PUT');
    expect(sent.map((c) => c.body)).toEqual([{ enabled: true }]);
    expect(textOf(res)).toContain('may fetch guest tokens again, unless it runs macOS');
    expect(textOf(res)).toContain('If this computer runs macOS, this setting has no effect');
  });

  it('the set tool says turning it off revokes every token, and is owners only', async () => {
    const { client, close } = await connect();
    const tools = (await client.listTools()).tools;
    await close();
    const set = tools.find((t) => t.name === 'set_guest_token_setting');
    const get = tools.find((t) => t.name === 'get_guest_token_setting');
    expect(set?.description).toContain('REVOKES EVERY ONE IT HOLDS');
    expect(set?.description).toContain('Owners only');
    expect(set?.annotations?.destructiveHint).toBe(true);
    expect(get?.annotations?.readOnlyHint).toBe(true);
    expect(get?.description).toContain('Never answers a token');
  });
});

describe('the guest-token tools over answers they cannot trust', () => {
  const over = async (body: unknown, tool: string, args: Record<string, unknown>) => {
    const restore = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;
    try {
      const { call, close } = await connect();
      const res = await call(tool, args);
      await close();
      return res;
    } finally {
      globalThis.fetch = restore;
    }
  };

  it('does not read a malformed setting as on or off', async () => {
    for (const body of [
      { error: 'gateway' },
      [],
      { ...GUEST_TOKEN_SETTING, enabled: 'yes' },
      { ...GUEST_TOKEN_SETTING, active_tokens: -1 },
      { enabled: true, active_tokens: 0 },
    ]) {
      const res = await over(body, 'get_guest_token_setting', { computer_id: 'vm-1' });
      expect(res.isError, JSON.stringify(body)).toBe(true);
      expect(textOf(res)).toContain('Whether guest tokens are on is unknown');
    }
  });

  it('a change answered without a revoked count may have been made', async () => {
    const res = await over({ ...GUEST_TOKEN_SETTING, enabled: false }, 'set_guest_token_setting', {
      computer_id: 'vm-1',
      enabled: false,
    });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain('THE CHANGE MAY HAVE BEEN MADE');
  });

  it('a change answered with the other state is not reported as made', async () => {
    const res = await over(
      { ...GUEST_TOKEN_SETTING, enabled: true, revoked: 0 },
      'set_guest_token_setting',
      { computer_id: 'vm-1', enabled: false },
    );
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain('call get_guest_token_setting');
  });
});
