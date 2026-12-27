import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  type APIError,
  agentRunAdvice,
  codeAdvice,
  errorForStatus,
  isTransient,
  unclassifiedConflict,
} from '../src/errors.js';
import { failed } from '../src/format.js';
import { stopReason } from '../src/tools/agent.js';
import { connect, installFakePlatform } from './harness.js';

// What the platform changed between 0.31.0 and now, as a model reads it: the
// refusal codes it gained (a macOS computer off its plan, the encrypted-host
// rule, two-factor authentication an account requires, and the account
// policy's two switches), the secret cap that a deleted secret nothing uses no
// longer counts toward, what a guest token may not do and when it ends, and
// how long finished webhook deliveries are kept.

const textOf = (res: CallToolResult) =>
  res.content
    .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
    .map((c) => c.text)
    .join('\n');

const refusal = (status: number, body: Record<string, unknown>) =>
  errorForStatus(status, String(body.error), body) as APIError;

describe('the refusal codes the platform added', () => {
  it('reads MACOS_PLAN_REQUIRED as final until the plan changes', () => {
    const err = refusal(403, {
      error: 'This computer runs macOS, which runs only on pay as you go or the Internal plan.',
      code: 'MACOS_PLAN_REQUIRED',
    });
    expect(codeAdvice(err)).toMatch(/pay as you go.*Nothing was done.*until the plan changes/);
    expect(textOf(failed(err))).toContain('until the plan changes');
    expect(isTransient(err)).toBe(false);
  });

  it('reads store_not_encrypted on a create as worth sending again once or twice', () => {
    const err = refusal(409, {
      error: 'The host this computer was placed on could not verify that its storage is encrypted.',
      code: 'store_not_encrypted',
    });
    const advice = codeAdvice(err) ?? '';
    expect(advice).toMatch(/Nothing was done/);
    expect(advice).toMatch(/After create_computer.*sending the same create again.*may work/);
    expect(isTransient(err)).toBe(false);
  });

  it('reads store_not_encrypted as nothing done, source unchanged, a later try may work', () => {
    const err = refusal(409, {
      error: 'New computers are made only on hosts verified as encrypting their storage.',
      code: 'store_not_encrypted',
    });
    const advice = codeAdvice(err);
    expect(advice).toMatch(/Nothing was done/);
    expect(advice).toMatch(/source is unchanged/);
    expect(advice).toMatch(/a later try may work/);
    // Classified: not the "did not say whether this clears" 409, and not
    // something to send again at once.
    expect(unclassifiedConflict(err)).toBe(false);
    expect(isTransient(err)).toBe(false);
    expect(textOf(failed(err))).toContain('a later try may work');
  });

  it('reads MFA_REQUIRED as two-factor authentication, over its revoked word', () => {
    const err = refusal(403, {
      error: 'This account requires two-factor authentication, and you have not set it up.',
      reason: 'revoked',
      code: 'MFA_REQUIRED',
    });
    const text = textOf(failed(err));
    expect(text).toContain('Settings, Security');
    expect(text).not.toContain('a role that changed,');
    expect(isTransient(err)).toBe(false);
  });

  it.each([
    ['AGENT_DISABLED_BY_POLICY', /built-in agent off/],
    ['SNAPSHOT_SCHEDULES_DISABLED_BY_POLICY', /snapshot schedules off.*create_snapshot/],
  ])('reads %s as the account policy, over its unsupported word', (code, said) => {
    const err = refusal(403, { error: 'Turned off by policy.', reason: 'unsupported', code });
    const text = textOf(failed(err));
    expect(text).toMatch(said);
    expect(text).toContain('Settings under Policies');
    // Not the generic word's "another step first".
    expect(text).not.toContain('it needs another step first');
    expect(isTransient(err)).toBe(false);
  });

  it('still lets a word that clears speak over a policy code', () => {
    const err = refusal(403, { error: 'x', reason: 'contention', code: 'MFA_REQUIRED' });
    expect(codeAdvice(err)).toBeUndefined();
  });

  it('names two-factor authentication on a revoked 403 that carries no code', () => {
    const err = refusal(403, {
      error: 'This account requires two-factor authentication.',
      reason: 'revoked',
    });
    expect(textOf(failed(err))).toContain('two-factor authentication the account now requires');
  });
});

describe('an agent run the account policy stops', () => {
  it('is the policy, not the model provider', () => {
    const advice = agentRunAdvice(403, 'unsupported', 'run_agent');
    expect(advice).toContain('Settings under Policies');
    expect(advice).not.toContain('permission_error');
    const said = stopReason(
      {
        status: 403,
        reason: 'unsupported',
        error: 'The built-in agent is turned off for this account by its policy.',
      },
      undefined,
      false,
      'run_agent',
    );
    expect(said).toContain('not the model provider');
  });

  it('keeps a wordless 403 as the model provider', () => {
    expect(agentRunAdvice(403, undefined, 'run_agent')).toContain('permission_error');
  });
});

describe('tool texts', () => {
  let platform: ReturnType<typeof installFakePlatform>;
  beforeEach(() => {
    platform = installFakePlatform();
  });
  afterEach(() => platform.restore());

  const describeOf = async (name: string) => {
    const { client, close } = await connect();
    const tools = (await client.listTools()).tools;
    await close();
    return tools.find((t) => t.name === name)?.description ?? '';
  };

  it('no secret text calls the 1000 cap a lifetime limit', async () => {
    const { client, call, close } = await connect();
    const tools = (await client.listTools()).tools;
    const listed = textOf(await call('list_secrets', {}));
    await close();
    for (const name of ['create_secret', 'delete_secret', 'list_secrets']) {
      expect(tools.find((t) => t.name === name)?.description ?? '').not.toMatch(/lifetime/);
    }
    expect(listed).not.toMatch(/lifetime/);
    expect(listed).toContain('1000 counting deleted ones still kept');
    expect(listed).toContain('frees its place at once');
    const create = tools.find((t) => t.name === 'create_secret')?.description ?? '';
    expect(create).toContain('frees its place at once');
    const del = tools.find((t) => t.name === 'delete_secret')?.description ?? '';
    expect(del).toContain('only when nothing uses the secret');
  });

  it('the guest-token tools say what a token may not do and when it ends early', async () => {
    for (const name of ['get_guest_token_setting', 'set_guest_token_setting']) {
      const text = await describeOf(name);
      expect(text).toMatch(/run a command \(exec\), send input, write or upload a file/);
      expect(text).toMatch(/connected app that could reach the computer is revoked/);
      expect(text).toContain('ten minutes');
      expect(text).toContain('when an SSH key that could log in to the computer is removed');
      expect(text).toContain('Not on a macOS computer');
    }
  });

  it('the deliveries listing names the 200-per-state cap and the counted drop row', async () => {
    const text = await describeOf('list_webhook_deliveries');
    expect(text).toContain('at most the newest 200 in each finished state');
    expect(text).toContain('queue full: N events dropped');
    expect(text).not.toContain('nothing is dropped without a record');
  });
});
