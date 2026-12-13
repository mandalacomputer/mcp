/**
 * What the 12-13 docs + SDK audit (OPL-7311) found: get_desktop_url said an MFA
 * owner transfer reissues only the control link, the server instructions,
 * README and skill promised idle suspend after 30 minutes on every host, a
 * computer stopped out of memory read as a plain `stopped`, and the resumable
 * upload did not say a 503 is worth waiting out.
 */

import { readFileSync } from 'node:fs';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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

/** Answer one route with `body` while the rest of the fake platform answers as usual. */
function answering(match: (method: string, path: string) => boolean, body: unknown) {
  const fake = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input.toString());
    const method = (init?.method ?? 'GET').toUpperCase();
    if (match(method, url.pathname.replace(/^\/api\/v1/, '')))
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    return fake(input as never, init);
  }) as typeof fetch;
}

const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
const skill = readFileSync(
  new URL('../plugin/skills/mandala-computer/SKILL.md', import.meta.url),
  'utf8',
);

describe('get_desktop_url', () => {
  it('says an MFA owner transfer that suspends a seat reissues both links, and a viewer seat only the view link', async () => {
    const { client, call, close } = await connect();
    const description =
      (await client.listTools()).tools.find((t) => t.name === 'get_desktop_url')?.description ?? '';
    const control = textOf(await call('get_desktop_url', { control: true }));
    await close();
    for (const text of [description, control]) {
      expect(text).not.toContain('control link only');
      expect(text).toContain(
        'when an account owner transferred during an MFA reset has their seat suspended (both links, on every computer of the account)',
      );
      expect(text).toContain('only the watch-only view and embed link when only viewers do');
    }
    expect(readme).not.toContain('(the control\nlink only)');
    expect(readme).toContain('only the watch-only view and embed link when only viewers');
  });
});

describe('idle suspend', () => {
  it('is never promised after 30 minutes, in the instructions, the README or the skill', async () => {
    const { client, close } = await connect();
    const instructions = client.getInstructions() ?? '';
    await close();
    expect(instructions).not.toContain('30 minutes by default');
    expect(instructions).toContain(
      'that window is set per host and can be off, so never count on it',
    );
    expect(instructions).toContain('Screenshots deliberately do not');
    expect(readme).not.toContain('After 30 minutes untouched');
    expect(readme).not.toContain('only after 30 minutes untouched');
    expect(readme).toContain('**Computers may be suspended when idle.**');
    expect(skill).not.toContain('after 30 minutes');
    expect(skill).toContain('can be off, so never count on it');
  });
});

describe('a computer stopped out of memory', () => {
  it('get_computer says so, with when and why, and keeps the field in its data', async () => {
    answering((method, path) => method === 'GET' && path === '/computers/vm-1', {
      id: 'vm-1',
      name: 'dev',
      status: 'stopped',
      out_of_memory: { reason: 'memory_limit', at: '2026-12-12T10:00:00Z' },
    });
    const { call, close } = await connect();
    const res = await call('get_computer', { computer_id: 'vm-1' });
    await close();
    expect(textOf(res)).toContain(
      'STOPPED OUT OF MEMORY at 2026-12-12T10:00:00Z (it used more memory than it is allowed)',
    );
    expect(textOf(res)).toContain('"out_of_memory": {');
  });

  it('names a host that ran out on list_computers', async () => {
    answering(
      (method, path) => method === 'GET' && path === '/computers',
      [
        {
          id: 'vm-1',
          name: 'dev',
          status: 'stopped',
          out_of_memory: { reason: 'host_memory', at: '2026-12-12T10:00:00Z' },
        },
      ],
    );
    const { call, close } = await connect();
    const text = textOf(await call('list_computers', {}));
    await close();
    expect(text).toContain(
      'STOPPED OUT OF MEMORY at 2026-12-12T10:00:00Z (its host ran out of memory)',
    );
  });

  it('says nothing about it when the field is absent', async () => {
    const { call, close } = await connect();
    const text = textOf(await call('get_computer', { computer_id: 'vm-1' }));
    await close();
    expect(text).not.toContain('OUT OF MEMORY');
  });
});

describe('write_file_chunk', () => {
  it('says a 503 is waited out, then status read and the upload continued', async () => {
    const { client, close } = await connect();
    const description =
      (await client.listTools()).tools.find((t) => t.name === 'write_file_chunk')?.description ??
      '';
    await close();
    expect(description).toContain(
      'A 503 often means the host\u2019s upload buffers or the computer\u2019s guest agent were busy just then',
    );
    expect(description).toContain('then read get_file_upload and continue from its offset');
  });
});
