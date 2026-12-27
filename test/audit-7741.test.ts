/**
 * Tool text the 12-23 SDK audit (OPL-7741) found untrue or missing: a hosted
 * time limit that no longer exists, and what differs on macOS and Windows.
 */

import { readFileSync } from 'node:fs';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { codeAdvice, errorForStatus, unclassifiedConflict } from '../src/errors.js';
import { connect, installFakePlatform, WEBHOOK } from './harness.js';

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

/** Every request answers `body`. */
const over = async (body: unknown, status: number, tool: string, args: Record<string, unknown>) => {
  const fake = globalThis.fetch;
  globalThis.fetch = (async () => Response.json(body, { status })) as typeof fetch;
  try {
    const { call, close } = await connect();
    const res = await call(tool, args);
    await close();
    return res;
  } finally {
    globalThis.fetch = fake;
  }
};

const surface = async (options: Parameters<typeof connect>[0] = {}) => {
  const { client, close } = await connect(options);
  const list = (await client.listTools()).tools;
  await close();
  return new Map(list.map((t) => [t.name, t]));
};

/** A tool's own description, or that of the argument at `path`. */
const words = (tools: Awaited<ReturnType<typeof surface>>, tool: string, arg?: string): string => {
  const found = tools.get(tool);
  if (!arg) return found?.description ?? '';
  const props = (found?.inputSchema.properties ?? {}) as Record<string, { description?: string }>;
  return props[arg]?.description ?? '';
};

describe('what each tool says', () => {
  it.each<[tool: string, arg: string | undefined, says: string]>([
    ['exec', undefined, 'Your MCP client may stop waiting before timeout_s does.'],
    ['exec', 'timeout_s', 'Nothing is returned until the command ends'],
    ['exec', 'command', 'A Windows command must also be a single line'],
    ['restart_computer', undefined, 'on macOS always, running or stopped (reason unsupported'],
    ['create_computer', 'resolution', 'On a macOS template the screen size is fixed'],
    ['create_computer', 'disk_gb', 'a larger number is refused with a 422'],
    ['read_clipboard', undefined, 'install that package in the guest with exec'],
    ['write_clipboard', undefined, 'install that package in the guest with exec'],
    ['window_action', undefined, 'the application may ask whether to save'],
    ['check_template', undefined, "below the floor of one of the platform's families"],
    ['move_computer', undefined, 'Leave it stopped until the move ends'],
    ['click', 'screenshot', 'refuses the whole call with 409 and sends no input'],
    ['clone_computer', undefined, 'A macOS source must be stopped with no saved session'],
    ['restore_snapshot', undefined, 'the boot has started, not finished'],
    ['restore_snapshot', undefined, 'cannot be restored in place (409): use clone_snapshot'],
    ['restore_snapshot', undefined, 'On Linux and Windows it leaves the computer RUNNING'],
    ['restore_snapshot', 'wait', '(on macOS, once the boot has started)'],
    ['create_snapshot', undefined, 'refused with 409 code not_stopped'],
    ['create_snapshot', undefined, 'Stopping a suspended one discards its session'],
    ['create_snapshot', 'memory', 'Refused on a macOS computer (422)'],
    ['snapshot_schedule', undefined, 'An old one is not always a missed backup'],
    ['create_webhook', 'events', 'macOS computers send no webhook events of any type'],
    ['update_webhook', 'computers', 'Naming a macOS computer is accepted but delivers nothing'],
    ['create_webhook', undefined, '(window.*, clipboard.changed and computer.ready)'],
    ['create_webhook', undefined, 'has their seat suspended: it still reads enabled'],
    ['create_webhook', undefined, 'a trial, or an account with no plan, allows none (402)'],
    ['update_webhook', undefined, 'it does not hold events for later'],
    ['list_webhook_deliveries', undefined, 'the person the subscription answers for are active'],
    ['get_usage', undefined, 'macOS computers are never in these figures'],
    ['get_credits', undefined, "any Mac's daily charge allowed for"],
    ['delete_secret', undefined, 'loses its outbound network'],
    ['delete_secret', undefined, 'then restart it (on macOS, stop and start it)'],
    ['delete_secret', undefined, 'resume it and save the work before the delete'],
    ['list_webhook_deliveries', undefined, 'is not a stream position: do not pass it as since'],
    ['create_credential_gateway_binding', 'origin', 'makes every call answer 403'],
    ['create_credential_gateway_binding', undefined, 'a plan, a trial or pay as you go'],
    ['create_public_url', undefined, 'a visit never starts or resumes the computer'],
    ['get_operation', undefined, 'a macOS create until its boot ends'],
    ['wait_for_operation', undefined, 'a macOS create (running until its boot ends'],
    ['get_account', undefined, 'is at most remaining.configured_disk_gb'],
    ['get_account', undefined, 'a 402 can name more than this shows'],
    ['update_computer', undefined, 'Not available on a macOS computer'],
    ['press_key', 'hold_seconds', 'at most 30, and at most 10 on a macOS computer'],
    ['click', 'count', 'any other count above 1 is ignored there and clicks once'],
    ['click', 'x', 'On a macOS computer leaving them out is refused until something has moved'],
    ['scroll', undefined, 'on a macOS computer that is refused until something has moved'],
    ['set_computer_secrets', undefined, 'A macOS computer cannot be suspended while ANY secret'],
    ['set_computer_secrets', undefined, 'and cannot be suspended (suspend_computer is refused)'],
    ['create_computer', undefined, 'holds at most two, counting stopped, suspended and building'],
    ['create_computer', undefined, 'waiting, stopping or suspending does not help'],
    ['clone_computer', undefined, 'refused with 503 code host_full, which only deleting'],
    ['clone_snapshot', undefined, 'refused with 503 code host_full, which only deleting'],
    ['clone_computer', undefined, 'browser_proxy and egress_proxy are all unset on the copy'],
    ['clone_snapshot', undefined, 'browser_proxy and egress_proxy are all unset on it'],
  ])('%s %s: %s', async (tool, arg, says) => {
    expect(words(await surface(), tool, arg)).toContain(says);
  });

  it('names the reserved env names a secret binding may not use', async () => {
    const schema = JSON.stringify((await surface()).get('set_computer_secrets')?.inputSchema);
    expect(schema).toContain('anything starting BASH_ or __mandala_');
    expect(schema).toContain('anything starting ZSH_');
  });

  it('does not send a server without the lifecycle tools to clone_snapshot', async () => {
    const said = words(await surface({ lifecycle: false }), 'restore_snapshot');
    expect(said).toContain(
      'A macOS computer with secrets bound cannot be restored in place (409).',
    );
    expect(said).not.toContain('clone_snapshot');
  });

  it('sends no Mac with secrets bound to a restart in the README or the skill', () => {
    const [readme, skill] = ['../README.md', '../plugin/skills/mandala-computer/SKILL.md'].map(
      (f) => readFileSync(new URL(f, import.meta.url), 'utf8').replace(/\s+/g, ' '),
    );
    expect(readme).toContain('then restart it (on macOS, stop and start it)');
    expect(readme).toContain('resume the computer and save the work before the delete');
    expect(skill).toContain('a Mac with secrets bound refuses `restart_computer`');
    expect(skill).toContain('A running Mac gets either only at its next start');
    expect(skill).not.toContain('a running computer gets a file binding at once');
  });

  it('gives the skill the limits the snapshot, secret and delete tools state', () => {
    const skill = readFileSync(
      new URL('../plugin/skills/mandala-computer/SKILL.md', import.meta.url),
      'utf8',
    ).replace(/\s+/g, ' ');
    expect(skill).toContain('A macOS computer takes disk snapshots only, and only while');
    expect(skill).toContain('On macOS it answers when the boot has started, not finished');
    expect(skill).toContain('`secrets_pending` says whether it is still missing');
    expect(skill).toContain('`delete_snapshot` is also safe to send again with the same id');
  });

  it('claims no two-minute limit on the hosted platform anywhere', async () => {
    const tools = JSON.stringify([...(await surface({ modelKey: 'sk-test' })).values()]);
    const files = ['../README.md', '../plugin/skills/mandala-computer/SKILL.md'].map((f) =>
      readFileSync(new URL(f, import.meta.url), 'utf8'),
    );
    for (const text of [tools, ...files]) {
      expect(text).not.toMatch(/hosted (edge|proxy)|about 120 seconds|past about 120/i);
      expect(text).not.toMatch(/(capped at|past) about \**two minutes/i);
    }
  });
});

describe('what the answers say', () => {
  it('says a close that answers with a window may be waiting on a save prompt', async () => {
    const args = { window_id: '0x2600003', action: 'close' };
    const open = textOf(
      await over({ window: { id: '0x2600003', title: 'a' } }, 200, 'window_action', args),
    );
    expect(open).toContain('The window was still open: it may be asking whether to save.');
    const gone = textOf(await over({ gone: true }, 200, 'window_action', args));
    expect(gone).not.toContain('still open');
  });

  it('says a restored macOS computer has only started to boot', async () => {
    const { call, close } = await connect();
    const res = await call('restore_snapshot', { snapshot_id: 'snap-1', confirm: true });
    await close();
    expect(res.isError).toBeFalsy();
    expect(textOf(res)).toContain('On a macOS computer its boot has only started');
  });

  it('gives a snapshot refused as not_stopped its own advice', async () => {
    const body = {
      error: 'an operation on this computer has not settled yet; try again in a moment',
      code: 'not_stopped',
    };
    const err = errorForStatus(409, body.error, body);
    expect(unclassifiedConflict(err)).toBe(false);
    expect(codeAdvice(err)).toContain('send the same call again in a moment');
    expect(codeAdvice(err)).toContain('Stopping a suspended one discards its session');
    const said = textOf(await over(body, 409, 'create_snapshot', {}));
    expect(said).toContain('taken only while it is stopped');
    expect(said).not.toContain('do not send it again unchanged');
  });

  it('names the computers that never send events when a listing is empty', async () => {
    const args = { webhook_id: WEBHOOK.id };
    const said = textOf(await over([], 200, 'list_webhook_deliveries', args));
    expect(said).toContain('macOS computers send none');
    expect(said).toContain('it is disabled, the person it answers for is suspended, or');
    expect(said).toContain('If it is enabled, test_webhook queues one');
  });
});
