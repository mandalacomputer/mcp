/**
 * get_operation, list_operations and wait_for_operation (platform OPL-5055),
 * and the operation_id the lifecycle tools now say out loud.
 */

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { connect, installFakePlatform, OPERATION } from './harness.js';

const OP_ID = OPERATION.id;
const COMPUTER = { id: 'vm-1', name: 'demo', status: 'running', os: 'linux', cpu: 2, ram_mb: 4096 };
const RUNNING = { ...OPERATION, state: 'running', finished_at: null };
const FAILED = {
  ...OPERATION,
  kind: 'create',
  state: 'failed',
  error: { code: 'start_failed', message: 'The computer was created and would not start.' },
};

const connections: Awaited<ReturnType<typeof connect>>[] = [];
let platform: ReturnType<typeof installFakePlatform>;
beforeEach(() => {
  platform = installFakePlatform();
});
afterEach(async () => {
  for (const connection of connections.splice(0)) await connection.close();
  vi.useRealTimers();
  platform.restore();
  vi.restoreAllMocks();
});
async function open(cfg: Parameters<typeof connect>[0] = {}) {
  const connection = await connect(cfg);
  connections.push(connection);
  return connection;
}
const text = (result: CallToolResult) =>
  result.content.map((part) => (part.type === 'text' ? part.text : '')).join('\n');
const data = (result: CallToolResult) => JSON.parse(text(result).split('\n\n').at(-1) ?? '');

/**
 * Answers the requests `match` picks with the next body in turn (the last one
 * forever), and hands every other request to the fake platform. A function is
 * called for a fresh answer each time, since a Response can be read only once.
 */
function answer(match: (method: string, path: string) => boolean, ...bodies: unknown[]) {
  const record = globalThis.fetch;
  let served = 0;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input.toString());
    const path = url.pathname.replace(/^\/api\/v1/, '');
    const method = (init?.method ?? 'GET').toUpperCase();
    if (!match(method, path)) return record(input as never, init);
    await record(input as never, init);
    const body = bodies[Math.min(served++, bodies.length - 1)];
    if (typeof body === 'function') return (body as () => Response)();
    return body instanceof Response ? body : Response.json(body);
  }) as typeof fetch;
  return () => served;
}
const operationRead = (method: string, path: string) =>
  method === 'GET' && path.startsWith('/operations/');

describe('get_operation', () => {
  it('reads GET operations/:id, says where it got to, and is a read', async () => {
    const connection = await open();
    const tool = (await connection.client.listTools()).tools.find(
      (t) => t.name === 'get_operation',
    );
    expect(tool?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    const result = await connection.call('get_operation', { operation_id: OP_ID });
    expect(result.isError).not.toBe(true);
    expect(text(result)).toMatch(new RegExp(`^${OP_ID}: clone of vm-2 — succeeded`));
    expect(data(result)).toEqual(OPERATION);
    expect(platform.calls.map((c) => [c.method, c.path])).toEqual([
      ['GET', `/operations/${OP_ID}`],
    ]);
  });

  it('keeps a kind and a state it does not know, and projects only the public fields', async () => {
    answer(operationRead, { ...OPERATION, kind: 'delete', state: 'queued', owner: 'acc-x' });
    const result = await (await open()).call('get_operation', { operation_id: OP_ID });
    expect(result.isError).not.toBe(true);
    expect(data(result)).toMatchObject({ kind: 'delete', state: 'queued' });
    expect(text(result)).not.toContain('acc-x');
  });

  it.each([
    ['no id', { ...OPERATION, id: '' }],
    ['no state', { ...OPERATION, state: 7 }],
    ['an error with no message', { ...FAILED, error: { code: 'start_failed' } }],
  ])('refuses an answer with %s', async (_name, body) => {
    answer(operationRead, body);
    const result = await (await open()).call('get_operation', { operation_id: OP_ID });
    expect(result.isError).toBe(true);
  });
});

describe('list_operations', () => {
  it('sends every parameter it was given and says where the next page is', async () => {
    answer((m, p) => m === 'GET' && p === '/operations', {
      operations: [OPERATION, RUNNING],
      next_cursor: 'op_00000000000000000000000a',
    });
    const result = await (await open()).call('list_operations', {
      computer_id: 'vm-2',
      limit: 2,
      cursor: 'op_00000000000000000000000b',
    });
    expect(result.isError).not.toBe(true);
    const sent = platform.calls.find((c) => c.path === '/operations');
    expect(Object.fromEntries(sent?.query ?? [])).toEqual({
      computer_id: 'vm-2',
      limit: '2',
      cursor: 'op_00000000000000000000000b',
    });
    expect(text(result)).toContain(`${OP_ID}: clone of vm-2 — running`);
    expect(text(result)).toContain('cursor=op_00000000000000000000000a');
  });

  // Since platform OPL-5467 the dashboard's lifecycle calls record operations
  // too, and all but a move are in this listing (OPL-5652).
  it('says the listing holds dashboard-started operations too, all but a move', async () => {
    const tool = (await (await open()).client.listTools()).tools.find(
      (t) => t.name === 'list_operations',
    );
    const said = tool?.description ?? '';
    expect(said).toContain('started on this account, from the API or the dashboard');
    expect(said).toContain('Calls made from the dashboard are listed too, except a move.');
    expect(said).not.toContain('record none');
    expect(said).not.toContain("this account's API calls started");
  });

  it('does not default computer_id to the selected computer', async () => {
    await (await open({ computerId: 'vm-1' })).call('list_operations');
    const sent = platform.calls.find((c) => c.path === '/operations');
    expect([...(sent?.query ?? [])]).toEqual([]);
  });
});

describe('wait_for_operation', () => {
  it('polls through live states and answers on succeeded, saying it is not a booted desktop', async () => {
    const served = answer(operationRead, { ...RUNNING, state: 'pending' }, RUNNING, OPERATION);
    vi.useFakeTimers();
    const pending = (await open()).call('wait_for_operation', {
      operation_id: OP_ID,
      timeout_s: 30,
    });
    await vi.advanceTimersByTimeAsync(10_000);
    const result = await pending;
    expect(result.isError).not.toBe(true);
    expect(served()).toBe(3);
    expect(text(result)).toContain('succeeded');
    expect(text(result)).toContain('not that the desktop has booted');
  });

  it('is an error carrying the code and the sentence on failed', async () => {
    answer(operationRead, FAILED);
    const result = await (await open()).call('wait_for_operation', { operation_id: OP_ID });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('start_failed: The computer was created and would not start.');
    expect(data(result)).toEqual(FAILED);
  });

  it('refuses a finished state it does not know rather than polling it to the deadline', async () => {
    const served = answer(operationRead, { ...OPERATION, state: 'cancelled' });
    const result = await (await open()).call('wait_for_operation', { operation_id: OP_ID });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('does not know');
    expect(served()).toBe(1);
  });

  it('rides out a transient failure', async () => {
    const served = answer(
      operationRead,
      Response.json({ error: 'down for a moment' }, { status: 503 }),
      OPERATION,
    );
    vi.useFakeTimers();
    const pending = (await open()).call('wait_for_operation', { operation_id: OP_ID });
    await vi.advanceTimersByTimeAsync(5_000);
    const result = await pending;
    expect(result.isError).not.toBe(true);
    expect(served()).toBe(2);
  });

  it('stops at once on an id it cannot see', async () => {
    const served = answer(
      operationRead,
      Response.json({ error: 'operation not found' }, { status: 404 }),
    );
    const result = await (await open()).call('wait_for_operation', { operation_id: OP_ID });
    expect(result.isError).toBe(true);
    expect(served()).toBe(1);
  });

  it('hands back at its deadline, saying the operation has not stopped', async () => {
    answer(operationRead, RUNNING);
    vi.useFakeTimers();
    const pending = (await open()).call('wait_for_operation', {
      operation_id: OP_ID,
      timeout_s: 3,
    });
    await vi.advanceTimersByTimeAsync(10_000);
    const result = await pending;
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('Still running after 3s');
    expect(text(result)).toContain('not stopped');
  });
});

describe('operation_id on the lifecycle tools', () => {
  it.each(['start', 'stop', 'suspend', 'restart'])(
    '%s_computer says the operation its acknowledgement carried',
    async (action) => {
      answer((m, p) => m === 'POST' && p === `/computers/vm-1/${action}`, {
        ok: true,
        operation_id: `op_${action.padEnd(24, '0')}`,
      });
      const result = await (await open()).call(`${action}_computer`, { computer_id: 'vm-1' });
      expect(result.isError).not.toBe(true);
      expect(text(result)).toContain(`(operation op_${action.padEnd(24, '0')})`);
      expect(data(result)).toMatchObject({ operation_id: `op_${action.padEnd(24, '0')}` });
    },
  );

  it('an acknowledgement without one says nothing about it', async () => {
    answer((m, p) => m === 'POST' && p === '/computers/vm-1/start', { ok: true });
    const result = await (await open()).call('start_computer', { computer_id: 'vm-1' });
    expect(text(result)).not.toContain('operation');
  });

  it('update_computer says the operation a resize carried', async () => {
    answer((m, p) => m === 'PATCH' && p === '/computers/vm-1', {
      ...COMPUTER,
      status: 'stopped',
      cpu: 4,
      operation_id: 'op_000000000000000000000006',
    });
    const result = await (await open()).call('update_computer', { computer_id: 'vm-1', cpu: 4 });
    expect(result.isError).not.toBe(true);
    expect(text(result).split('\n\n')[0]).toContain('(operation op_000000000000000000000006)');
    expect(data(result)).toMatchObject({ operation_id: 'op_000000000000000000000006' });
  });

  it('update_computer says nothing about an operation when a rename carried none', async () => {
    answer((m, p) => m === 'PATCH' && p === '/computers/vm-1', { ...COMPUTER, name: 'renamed' });
    const result = await (await open()).call('update_computer', {
      computer_id: 'vm-1',
      name: 'renamed',
    });
    expect(result.isError).not.toBe(true);
    expect(text(result)).not.toContain('operation');
  });

  it('create_computer keeps the operation off the envelope of a create that would not boot', async () => {
    answer((m, p) => m === 'POST' && p === '/computers', {
      computer: { ...COMPUTER, status: 'stopped' },
      start_error: 'no',
      operation_id: 'op_000000000000000000000002',
    });
    const result = await (await open({ computerId: undefined })).call('create_computer', {});
    expect(text(result)).toContain('(operation op_000000000000000000000002)');
    expect(data(result)).toMatchObject({ operation_id: 'op_000000000000000000000002' });
  });

  it('clone_computer names the wait for its disk copy', async () => {
    answer((m, p) => m === 'POST' && p === '/computers/vm-1/clone', {
      ...COMPUTER,
      id: 'vm-9',
      status: 'building',
      operation_id: 'op_000000000000000000000003',
    });
    const result = await (await open()).call('clone_computer', { computer_id: 'vm-1' });
    expect(text(result)).toContain(
      'wait_for_operation with op_000000000000000000000003 answers when its disk has been copied',
    );
  });

  it('restore_snapshot says the operation it recorded', async () => {
    answer((m, p) => m === 'POST' && p === '/snapshots/snap-1/restore', {
      ok: true,
      operation_id: 'op_000000000000000000000004',
    });
    const result = await (await open()).call('restore_snapshot', {
      snapshot_id: 'snap-1',
      confirm: true,
    });
    expect(text(result)).toContain('Restored snap-1 (operation op_000000000000000000000004).');
  });

  it('move_computer carries the operation onto the outcome it read from the listing', async () => {
    const started = { computer_id: 'vm-1', state: 'moving', live: true, ram_mb: 26000 };
    answer((m, p) => m === 'POST' && p === '/computers/vm-1/move', {
      ...started,
      operation_id: 'op_000000000000000000000005',
    });
    answer((m, p) => m === 'GET' && p === '/moves', {
      moves: [{ ...started, state: 'done', live: false }],
    });
    const result = await (await open()).call('move_computer', {
      computer_id: 'vm-1',
      ram_mb: 26000,
      timeout_s: 5,
    });
    expect(result.isError).not.toBe(true);
    expect(data(result)).toMatchObject({
      state: 'done',
      operation_id: 'op_000000000000000000000005',
    });
  });
});

// OPL-5323: delete records an operation (kind `delete`) like the others.
describe('delete_computer and its operation', () => {
  it('says the operation its answer carried, and keeps it in the structured answer', async () => {
    answer((m, p) => m === 'DELETE' && p === '/computers/vm-1', {
      ok: true,
      operation_id: 'op_delete000000000000000000',
    });
    const result = await (await open()).call('delete_computer', {
      computer_id: 'vm-1',
      confirm: true,
    });
    expect(result.isError).not.toBe(true);
    expect(text(result)).toMatch(/^Deleted vm-1 \(operation op_delete000000000000000000\)\./);
    expect(data(result)).toEqual({
      computer_id: 'vm-1',
      operation_id: 'op_delete000000000000000000',
    });
  });

  it('says nothing about an operation when the answer carried none', async () => {
    answer((m, p) => m === 'DELETE' && p === '/computers/vm-1', { ok: true });
    const result = await (await open()).call('delete_computer', {
      computer_id: 'vm-1',
      confirm: true,
    });
    expect(text(result)).toMatch(/^Deleted vm-1\. Its disk is gone/);
    expect(text(result)).not.toContain('operation');
  });
});

// OPL-5323: resume_only, which succeeds without booting a stopped computer
// with no saved session.
describe('start_computer with resume_only', () => {
  it('sends resume_only=true and says the answer does not mean it is running', async () => {
    const connection = await open();
    const result = await connection.call('start_computer', {
      computer_id: 'vm-1',
      resume_only: true,
    });
    expect(result.isError).not.toBe(true);
    const start = platform.calls.find((c) => c.path === '/computers/vm-1/start');
    expect(start?.query.get('resume_only')).toBe('true');
    expect(text(result)).toContain('without being booted');
  });

  it('omits it otherwise, and only start_computer takes it', async () => {
    const connection = await open();
    await connection.call('start_computer', { computer_id: 'vm-1', resume_only: false });
    await connection.call('start_computer', { computer_id: 'vm-1' });
    const starts = platform.calls.filter((c) => c.path === '/computers/vm-1/start');
    expect(starts.map((c) => c.query.has('resume_only'))).toEqual([false, false]);
    const tools = (await connection.client.listTools()).tools;
    const props = (name: string) =>
      Object.keys(
        (tools.find((t) => t.name === name)?.inputSchema.properties ?? {}) as Record<
          string,
          unknown
        >,
      );
    expect(props('start_computer')).toContain('resume_only');
    for (const other of ['suspend_computer', 'restart_computer', 'stop_computer']) {
      expect(props(other)).not.toContain('resume_only');
    }
  });
});

describe('restore_snapshot answered early (OPL-6761)', () => {
  const RESTORE_OP = 'op_000000000000000000000006';
  const restorePost = (m: string, p: string) => m === 'POST' && p === '/snapshots/snap-1/restore';
  const accepted = () =>
    new Response(JSON.stringify({ ok: true, operation_id: RESTORE_OP }), {
      status: 202,
      headers: { 'Content-Type': 'application/json', 'Preference-Applied': 'respond-async' },
    });
  const restoreOp = { ...OPERATION, id: RESTORE_OP, kind: 'restore', computer_id: 'vm-1' };

  it('asks for an early answer, then waits on the operation until it succeeds', async () => {
    answer(restorePost, accepted());
    const served = answer(
      operationRead,
      { ...restoreOp, state: 'running', finished_at: null },
      restoreOp,
    );
    vi.useFakeTimers();
    const pending = (await open()).call('restore_snapshot', {
      snapshot_id: 'snap-1',
      confirm: true,
    });
    await vi.advanceTimersByTimeAsync(10_000);
    const result = await pending;
    expect(result.isError).not.toBe(true);
    expect(text(result)).toContain(`Restored snap-1 (operation ${RESTORE_OP}).`);
    expect(data(result)).toEqual({ ok: true, operation_id: RESTORE_OP });
    expect(served()).toBe(2);
    const post = platform.calls.find((c) => c.method === 'POST' && c.path.endsWith('/restore'));
    expect(post?.headers.prefer).toBe('respond-async');
    expect(post?.headers['idempotency-key']).toBeTruthy();
    expect(platform.calls.filter((c) => c.method === 'GET').map((c) => c.path)).toEqual([
      `/operations/${RESTORE_OP}`,
      `/operations/${RESTORE_OP}`,
    ]);
  });

  it('is an error carrying the code and the sentence when the restore fails', async () => {
    answer(restorePost, accepted());
    const failedOp = {
      ...restoreOp,
      state: 'failed',
      error: {
        code: 'restore_failed',
        message: 'The restore did not finish; the computer is stopped.',
      },
    };
    answer(operationRead, failedOp);
    const result = await (await open()).call('restore_snapshot', {
      snapshot_id: 'snap-1',
      confirm: true,
    });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('FAILED');
    expect(text(result)).toContain(
      'restore_failed: The restore did not finish; the computer is stopped.',
    );
    expect(data(result)).toEqual(failedOp);
  });

  it('tells a lost restore to read the computer', async () => {
    answer(restorePost, accepted());
    answer(operationRead, {
      ...restoreOp,
      state: 'failed',
      error: { code: 'lost', message: 'The platform does not know how this ended.' },
    });
    const result = await (await open()).call('restore_snapshot', {
      snapshot_id: 'snap-1',
      confirm: true,
    });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('lost: The platform does not know how this ended.');
    expect(text(result)).toContain('get_computer');
  });

  it('returns at once on a 200, without reading the operation', async () => {
    answer(restorePost, { ok: true, operation_id: RESTORE_OP });
    const reads = answer(operationRead, restoreOp);
    const result = await (await open()).call('restore_snapshot', {
      snapshot_id: 'snap-1',
      confirm: true,
    });
    expect(result.isError).not.toBe(true);
    expect(text(result)).toContain(`Restored snap-1 (operation ${RESTORE_OP}).`);
    expect(reads()).toBe(0);
  });

  it('with wait: false hands back the operation and says the restore is still running', async () => {
    answer(restorePost, accepted());
    const reads = answer(operationRead, restoreOp);
    const result = await (await open()).call('restore_snapshot', {
      snapshot_id: 'snap-1',
      confirm: true,
      wait: false,
    });
    expect(result.isError).not.toBe(true);
    expect(text(result)).toContain('still carrying it out');
    expect(text(result)).toContain(`wait_for_operation with ${RESTORE_OP}`);
    expect(data(result)).toEqual({ ok: true, operation_id: RESTORE_OP });
    expect(reads()).toBe(0);
  });

  it('refuses to call an accepted restore with no operation_id done', async () => {
    answer(
      restorePost,
      new Response(JSON.stringify({ ok: true }), {
        status: 202,
        headers: { 'Content-Type': 'application/json', 'Preference-Applied': 'respond-async' },
      }),
    );
    const result = await (await open()).call('restore_snapshot', {
      snapshot_id: 'snap-1',
      confirm: true,
    });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('THE RESTORE IS RUNNING');
  });

  it('answers a restore that succeeded after a 202 exactly as one answered 200', async () => {
    answer(restorePost, { ok: true, operation_id: RESTORE_OP });
    const direct = await (await open()).call('restore_snapshot', {
      snapshot_id: 'snap-1',
      confirm: true,
    });
    platform.restore();
    platform = installFakePlatform();
    answer(restorePost, accepted());
    answer(operationRead, restoreOp);
    const waited = await (await open()).call('restore_snapshot', {
      snapshot_id: 'snap-1',
      confirm: true,
    });
    expect(waited.isError).not.toBe(true);
    expect(waited.content).toEqual(direct.content);
  });

  it('reports a failed read of the operation through the shared error wording', async () => {
    answer(restorePost, accepted());
    const raw = '{"unexpected":"shape","detail":"x"}';
    answer(
      operationRead,
      new Response(raw, {
        status: 422,
        headers: { 'Content-Type': 'application/json', 'X-Request-Id': 'req-6761' },
      }),
    );
    const result = await (await open()).call('restore_snapshot', {
      snapshot_id: 'snap-1',
      confirm: true,
    });
    expect(result.isError).toBe(true);
    const said = text(result);
    expect(said).not.toContain('"unexpected"');
    expect(said).toContain('HTTP 422');
    expect(said).toContain('req-6761');
    expect(said).toContain("THE RESTORE'S OUTCOME IS UNCONFIRMED");
    expect(said).toContain(RESTORE_OP);
  });

  it('hands back at its deadline, saying the restore is still running', async () => {
    answer(restorePost, accepted());
    answer(operationRead, { ...restoreOp, state: 'running', finished_at: null });
    vi.useFakeTimers();
    const pending = (await open()).call('restore_snapshot', {
      snapshot_id: 'snap-1',
      confirm: true,
      timeout_s: 5,
    });
    await vi.advanceTimersByTimeAsync(15_000);
    const result = await pending;
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('Still restoring snap-1 after 5s');
    expect(text(result)).toContain('THE RESTORE IS STILL RUNNING');
    // The deadline is an AbortSignal.timeout, which runs on real time.
  }, 15_000);
});

describe('a wait riding out a failed read of its operation (OPL-6761)', () => {
  const RAW = 'diagnostic-detail-from-the-body-6761';
  const broken = () =>
    new Response(JSON.stringify({ unexpected: { detail: RAW } }), {
      status: 500,
      headers: { 'Content-Type': 'application/json', 'X-Request-Id': 'req-poll-6761' },
    });

  /** Calls a tool with progress on, returning the answer, the progress lines and the log lines. */
  async function watched(name: string, args: Record<string, unknown>) {
    const connection = await open();
    const logs = vi.spyOn(connection.server.server, 'sendLoggingMessage');
    const beats: string[] = [];
    const result = (await connection.client.callTool({ name, arguments: args }, undefined, {
      onprogress: (p) => beats.push(String(p.message ?? '')),
      timeout: 60_000,
    })) as CallToolResult;
    const logged = logs.mock.calls.map(([m]) => String((m as { data: unknown }).data));
    return { result, beats, logged };
  }

  it('wait_for_operation keeps the raw body out of its progress and its deadline answer', async () => {
    answer(operationRead, broken);
    const { result, beats, logged } = await watched('wait_for_operation', {
      operation_id: OP_ID,
      timeout_s: 2,
    });
    expect(result.isError).toBe(true);
    expect(beats.length).toBeGreaterThan(0);
    for (const line of [...beats, ...logged, text(result)]) expect(line).not.toContain(RAW);
    expect(beats[0]).toContain('HTTP 500');
    expect(beats[0]).toContain('req-poll-6761');
    expect(text(result)).toContain('HTTP 500');
  }, 15_000);

  it('restore_snapshot keeps the raw body out of its progress and its deadline answer', async () => {
    answer(
      (m, p) => m === 'POST' && p === '/snapshots/snap-1/restore',
      new Response(JSON.stringify({ ok: true, operation_id: OP_ID }), {
        status: 202,
        headers: { 'Content-Type': 'application/json', 'Preference-Applied': 'respond-async' },
      }),
    );
    answer(operationRead, broken);
    const { result, beats, logged } = await watched('restore_snapshot', {
      snapshot_id: 'snap-1',
      confirm: true,
      timeout_s: 5,
    });
    expect(result.isError).toBe(true);
    expect(beats.some((b) => b.includes('HTTP 500'))).toBe(true);
    for (const line of [...beats, ...logged, text(result)]) expect(line).not.toContain(RAW);
    expect(text(result)).toContain('THE RESTORE IS STILL RUNNING');
    expect(text(result)).toContain('HTTP 500');
  }, 20_000);
});

describe('a failed read of the operation never repeats the body it carried (OPL-6761)', () => {
  const CANARY = 'canary-from-the-body-6761';
  const bodies = {
    'an HTML 500': () =>
      new Response(`<html><body><h1>Internal error</h1><p>${CANARY}</p></body></html>`, {
        status: 500,
        headers: { 'Content-Type': 'text/html', 'X-Request-Id': 'req-html-6761' },
      }),
    'a plain-text 422': () =>
      new Response(`unprocessable: ${CANARY}`, {
        status: 422,
        headers: { 'Content-Type': 'text/plain', 'X-Request-Id': 'req-text-6761' },
      }),
    'a 200 that is not JSON': () =>
      new Response(`not json at all ${CANARY}`, {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
  } as const;

  async function watched(name: string, args: Record<string, unknown>) {
    const connection = await open();
    const logs = vi.spyOn(connection.server.server, 'sendLoggingMessage');
    const beats: string[] = [];
    const result = (await connection.client.callTool({ name, arguments: args }, undefined, {
      onprogress: (p) => beats.push(String(p.message ?? '')),
      timeout: 60_000,
    })) as CallToolResult;
    const logged = logs.mock.calls.map(([m]) => String((m as { data: unknown }).data));
    return { result, out: [...beats, ...logged, text(result)] };
  }

  for (const [what, body] of Object.entries(bodies)) {
    it(`wait_for_operation, given ${what}`, async () => {
      answer(operationRead, body);
      const { result, out } = await watched('wait_for_operation', {
        operation_id: OP_ID,
        timeout_s: 2,
      });
      expect(result.isError).toBe(true);
      for (const line of out) expect(line).not.toContain(CANARY);
      if (what !== 'a 200 that is not JSON') expect(text(result)).toMatch(/HTTP (500|422)/);
      else expect(text(result)).toContain('not shown');
    }, 15_000);

    it(`restore_snapshot, given ${what}`, async () => {
      answer(
        (m, p) => m === 'POST' && p === '/snapshots/snap-1/restore',
        new Response(JSON.stringify({ ok: true, operation_id: OP_ID }), {
          status: 202,
          headers: { 'Content-Type': 'application/json', 'Preference-Applied': 'respond-async' },
        }),
      );
      answer(operationRead, body);
      const { result, out } = await watched('restore_snapshot', {
        snapshot_id: 'snap-1',
        confirm: true,
        timeout_s: 5,
      });
      expect(result.isError).toBe(true);
      for (const line of out) expect(line).not.toContain(CANARY);
      expect(text(result)).toMatch(/STILL RUNNING|UNCONFIRMED/);
      expect(text(result)).toContain(OP_ID);
    }, 20_000);
  }
});

describe('a failed read of the operation shows no record the body kept (OPL-6761)', () => {
  const kept = () =>
    Response.json(
      {
        error: 'The operation could not be read.',
        steps_taken: [{ detail: 'canary-steps-taken-6761' }],
        steps: [{ detail: 'canary-steps-6761' }],
        usage: { diagnostic: 'canary-usage-6761' },
      },
      { status: 422 },
    );
  const canaries = ['canary-steps-taken-6761', 'canary-steps-6761', 'canary-usage-6761'];

  it('wait_for_operation', async () => {
    answer(operationRead, kept);
    const result = await (await open()).call('wait_for_operation', { operation_id: OP_ID });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('The operation could not be read.');
    for (const c of canaries) expect(text(result)).not.toContain(c);
  });

  it('restore_snapshot', async () => {
    answer(
      (m, p) => m === 'POST' && p === '/snapshots/snap-1/restore',
      new Response(JSON.stringify({ ok: true, operation_id: OP_ID }), {
        status: 202,
        headers: { 'Content-Type': 'application/json', 'Preference-Applied': 'respond-async' },
      }),
    );
    answer(operationRead, kept);
    const result = await (await open()).call('restore_snapshot', {
      snapshot_id: 'snap-1',
      confirm: true,
    });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('The operation could not be read.');
    expect(text(result)).toContain('UNCONFIRMED');
    for (const c of canaries) expect(text(result)).not.toContain(c);
  });
});
