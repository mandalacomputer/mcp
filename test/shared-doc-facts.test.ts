/**
 * Tool descriptions that state a platform fact the three SDKs share: who may
 * open a private public URL and the per-plan URL limits, what a guest token
 * may not do and when it ends, the gateway secret's trailing line break, and
 * secrets bound at create on macOS. A model reads these descriptions, so the
 * corrected wording is pinned.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { connect, installFakePlatform } from './harness.js';

let platform: ReturnType<typeof installFakePlatform>;
beforeEach(() => {
  platform = installFakePlatform();
});
afterEach(() => platform.restore());

async function describeTool(name: string) {
  const { client, close } = await connect();
  try {
    const tool = (await client.listTools()).tools.find((t) => t.name === name);
    return {
      description: tool?.description ?? '',
      schema: JSON.stringify(tool?.inputSchema ?? {}),
    };
  } finally {
    await close();
  }
}

describe('shared platform facts in tool descriptions', () => {
  it('create_public_url: only a key with no expiry opens a private URL, and every plan limit is listed', async () => {
    const { description, schema } = await describeTool('create_public_url');
    expect(description).toContain('an account API key with no expiry');
    expect(description).toContain('a key that expires, or a guest token, gets 401');
    expect(description).toContain('403 with no code when the API key in use expires');
    expect(description).toContain('pay as you go 2, Solo 2, Studio 5, Swarm 10');
    expect(description).not.toContain('workspace-scoped keys must match the computer');
    expect(schema).toContain('an account API key with no expiry');
  });

  it('update_public_url and list_public_urls carry the same rule', async () => {
    const update = await describeTool('update_public_url');
    expect(update.description).toContain('refused with 403 and no code');
    expect(update.schema).toContain('an account API key with no expiry');
    const list = await describeTool('list_public_urls');
    expect(list.description).toContain('an account API key with no expiry');
    expect(list.description).toContain('the computer runs macOS');
  });

  it('guest token tools list what a token may not do, when it ends, and the refresh header', async () => {
    const { description } = await describeTool('get_guest_token_setting');
    expect(description).toContain('every other account call answers 403');
    expect(description).toContain('may not delete, resize, clone, move or re-workspace');
    expect(description).toContain('when 16 newer tokens have been issued to the same computer');
    expect(description).toContain('Mandala-Metadata-Refresh: true');
  });

  it('create_credential_gateway_binding allows one trailing line break in the secret', async () => {
    const { description } = await describeTool('create_credential_gateway_binding');
    expect(description).toContain('except one line break at the very end');
    expect(description).not.toContain('a trailing newline counts');
  });

  it('create_computer says bound secrets work on macOS too', async () => {
    const { schema } = await describeTool('create_computer');
    expect(schema).toContain('Linux and macOS only (a Windows computer is refused)');
    expect(schema).toContain('/var/run/mandala-secrets/files/');
    expect(schema).not.toContain('Linux only, and only on a template');
    // A replaced value does not reach a running Mac; a removal does, at once.
    expect(schema).toContain('a binding removed while it runs is removed at once');
    expect(schema).toContain(
      'a value replaced later, or a binding added, waits for its next start',
    );
    expect(schema).toContain('On Linux a value replaced later reaches the running computer live');
  });
});
