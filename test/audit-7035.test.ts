/**
 * What the 12-05 audit (OPL-7035) found the tools telling a model that the
 * platform no longer does: a schedule's thread, a thread delete's effect on a
 * schedule, exec's command limit and a background command's first hour.
 */

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AGENT_SCHEDULE, connect, installFakePlatform, THREAD_ID } from './harness.js';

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

async function tools() {
  const { client, close } = await connect();
  const list = (await client.listTools()).tools;
  await close();
  return (name: string) => {
    const tool = list.find((t) => t.name === name);
    if (!tool) throw new Error(`no tool ${name}`);
    return tool;
  };
}

const param = (tool: { inputSchema: unknown }, name: string): string =>
  ((tool.inputSchema as { properties: Record<string, { description?: string }> }).properties[name]
    ?.description ?? '') as string;

async function scheduleText(body: unknown): Promise<string> {
  const restore = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })) as typeof fetch;
  try {
    const { call, close } = await connect();
    const res = await call('get_agent_schedule', { schedule_id: AGENT_SCHEDULE.id });
    await close();
    expect(res.isError).toBeFalsy();
    return textOf(res);
  } finally {
    globalThis.fetch = restore;
  }
}

describe('agent schedule threads', () => {
  it('a schedule without a thread keeps none, rather than a new one each fire', async () => {
    const get = await tools();
    const create = get('create_agent_schedule');
    const update = get('update_agent_schedule');
    for (const text of [
      param(create, 'thread_id'),
      param(update, 'thread_id'),
      update.description ?? '',
    ]) {
      expect(text).not.toMatch(/new thread each time|start a new thread/);
      expect(text).toMatch(/afresh and keep(s)? no thread/);
    }
    const none = await scheduleText({ ...AGENT_SCHEDULE, thread_id: null });
    expect(none).toContain('starting afresh and keeping no thread');
    expect(none).not.toContain('in a new thread');
  });

  it('a full thread rolls the schedule over, so its thread_id is read back', async () => {
    const get = await tools();
    expect(param(get('create_agent_schedule'), 'thread_id')).toMatch(
      /Once it is full.*new thread that carries on from it.*read thread_id back/,
    );
    expect(param(get('update_agent_schedule'), 'thread_id')).toMatch(
      /once it is full.*new thread that carries on from it/,
    );
    const kept = await scheduleText({ ...AGENT_SCHEDULE, thread_id: THREAD_ID });
    expect(kept).toContain(`continuing thread ${THREAD_ID} (once it is full`);
  });

  it('deleting a thread a schedule continues is said to pause that schedule', async () => {
    const del = (await tools())('delete_agent_thread').description ?? '';
    expect(del).not.toContain('Nothing else changes — no run');
    expect(del).toMatch(/schedule that continues this thread is PAUSED/);
    expect(del).toContain('thread_deleted');
    expect(del).toContain('resume_agent_schedule');
    expect(del).toContain('list_agent_schedules first');
    expect(del).toContain('never one a schedule continues');
  });
});

describe('exec', () => {
  it('states the command limit, and the Windows one', async () => {
    const command = param((await tools())('exec'), 'command');
    expect(command).toContain('65536 bytes');
    expect(command).toContain('400');
    expect(command).toContain('8191 characters');
    expect(command).toContain('write_file');
  });

  it('says a background command keeps the computer awake for its first hour only', async () => {
    const background = param((await tools())('exec'), 'background');
    expect(background).toContain('FIRST HOUR only');
    expect(background).toContain('never-suspend slots');
    expect(background).toContain('update_computer idle_suspend_min: 0');
  });
});
