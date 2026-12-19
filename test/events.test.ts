import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Api } from '../src/api.js';
import { EventHub, MAX_BUFFERED, RUNNING_REFUSALS_TO_SETTLE } from '../src/events.js';
import { Session } from '../src/session.js';
import { registerEvents } from '../src/tools/events.js';
import { BASE, connect, FakeSocket, fakeEvents, HELLO, installFakePlatform } from './harness.js';

/**
 * What a long-lived subscription means to a model (OPL-3926).
 *
 * The decision these tests hold in place is that the SOCKET lives on this side
 * and the model holds nothing but a cursor. Everything below is a consequence
 * of that and would be a different answer under the alternative — a `gap` the
 * model has to interpret, a wait that hangs on an event that already happened,
 * or an event that arrived between two turns and was never handed to anybody.
 */

const textOf = (res: CallToolResult) =>
  res.content
    .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
    .map((c) => c.text)
    .join('\n');

/** The JSON half of a `said` result. */
function dataOf(res: CallToolResult): Record<string, unknown> {
  const at = textOf(res).indexOf('\n\n');
  if (at < 0) throw new Error(`no data in result: ${textOf(res)}`);
  return JSON.parse(textOf(res).slice(at + 2));
}

const eventsOf = (res: CallToolResult) => (dataOf(res).events ?? []) as Record<string, unknown>[];

/** One event, as the platform writes them. */
const frame = (
  type: string,
  data: Record<string, unknown>,
  cursor: string,
  source = 'guest',
): Record<string, unknown> => ({
  type,
  at: '2026-08-31T22:00:00.000Z',
  computer: 'vm-1',
  seq: Number(cursor.replace(/\D/g, '')) || 1,
  cursor,
  source,
  data,
});

/** Spin the event loop until a condition holds, or fail saying it never did. */
async function until(what: string, cond: () => boolean, ms = 2_000): Promise<void> {
  const stop = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > stop) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** A server whose event socket this test drives, attached and ready to be fed. */
async function attach(hello: Record<string, unknown> = {}) {
  const ev = fakeEvents(hello);
  const session = await connect({ webSocket: ev.factory });
  // The first call is what opens the socket. Everything after it is about a
  // stream that is already there, which is the state this file is about.
  const first = await session.call('poll_events');
  return { ...session, ev, first };
}

describe('the event stream, held open between turns', () => {
  let platform: ReturnType<typeof installFakePlatform>;
  beforeEach(() => {
    platform = installFakePlatform();
  });
  afterEach(() => platform.restore());

  it('hands over what happened while the model was doing something else', async () => {
    const { call, close, ev } = await attach({ ready: false });
    // Between two tool calls there is nobody in a loop and no socket in the
    // model's hands. This is the whole claim: the events still arrive.
    ev.last().send(frame('window.opened', { id: '0x1', class: 'Firefox' }, 'cur-1'));
    ev.last().send(frame('window.focused', { id: '0x1', class: 'Firefox' }, 'cur-2'));

    const res = await call('poll_events');
    expect(res.isError).toBeFalsy();
    expect(eventsOf(res).map((e) => e.type)).toEqual(['window.opened', 'window.focused']);
    expect(dataOf(res).cursor).toBe('cur-2');
    await close();
  });

  it('hands each event over once', async () => {
    const { call, close, ev } = await attach({ ready: false });
    ev.last().send(frame('window.opened', { id: '0x1' }, 'cur-1'));
    expect(eventsOf(await call('poll_events'))).toHaveLength(1);
    // A second read is not a second delivery. Without a position kept on this
    // side, every poll would re-report the whole buffer and a model counting
    // windows would count each one once per turn.
    const again = await call('poll_events');
    expect(eventsOf(again)).toHaveLength(0);
    expect(textOf(again)).toContain('Nothing new');
    await close();
  });

  it('says nothing new rather than nothing is listening', async () => {
    // The distinction the whole design turns on: an empty answer here is a
    // statement about the computer, not about this server having stopped
    // watching. A model that reads it as the latter goes back to screenshots.
    const { call, close } = await attach({ ready: false });
    const res = await call('poll_events');
    expect(res.isError).toBeFalsy();
    expect(textOf(res)).toContain('The stream is open and buffering');
    await close();
  });

  it('resumes a read from a cursor the model kept', async () => {
    const { call, close, ev } = await attach({ ready: false });
    ev.last().send(frame('window.opened', { id: '0x1' }, 'cur-1'));
    ev.last().send(frame('window.closed', { id: '0x1' }, 'cur-2'));
    await call('poll_events');
    const res = await call('poll_events', { since: 'cur-1' });
    expect(eventsOf(res).map((e) => e.cursor)).toEqual(['cur-2']);
    await close();
  });

  it('returns the oldest limit and keeps the rest for the next call', async () => {
    const { call, close, ev } = await attach({ ready: false });
    for (let i = 1; i <= 5; i++)
      ev.last().send(frame('window.opened', { id: `0x${i}` }, `cur-${i}`));

    const first = await call('poll_events', { limit: 2 });
    expect(eventsOf(first).map((e) => e.cursor)).toEqual(['cur-1', 'cur-2']);
    expect(dataOf(first).more_waiting).toBe(3);
    // Nothing is dropped by a limit: the position advances only over what was
    // actually returned, which is what makes the default a safe one.
    const rest = await call('poll_events');
    expect(eventsOf(rest).map((e) => e.cursor)).toEqual(['cur-3', 'cur-4', 'cur-5']);
    await close();
  });
});

describe('waiting for one event', () => {
  let platform: ReturnType<typeof installFakePlatform>;
  beforeEach(() => {
    platform = installFakePlatform();
  });
  afterEach(() => platform.restore());

  it('ends on an event that arrives during the wait', async () => {
    const { call, close, ev } = await attach({ ready: false });
    const waiting = call('wait_for_event', { types: ['process.exited'], timeout_s: 5 });
    await until('the wait to be parked', () => true);
    ev.last().send(frame('process.exited', { pid: 4242, exit_code: 0 }, 'cur-1', 'daemon'));

    const res = await waiting;
    expect(res.isError).toBeFalsy();
    expect(textOf(res)).toContain('process.exited (pid 4242 exited 0)');
    expect(eventsOf(res)).toHaveLength(1);
    await close();
  });

  it('ends on an event that already happened', async () => {
    // The failure this prevents: a model that runs a command, takes a
    // screenshot, and only then waits. The exit arrived two turns ago, and a
    // wait that only ever looked forward would hang until its timeout on
    // something that had already happened.
    const { call, close, ev } = await attach({ ready: false });
    ev.last().send(frame('process.exited', { pid: 4242, exit_code: 3 }, 'cur-1', 'daemon'));
    const res = await call('wait_for_event', { types: ['process.exited'], timeout_s: 5 });
    expect(eventsOf(res)).toHaveLength(1);
    await close();
  });

  it('returns what came before the match, in order', async () => {
    const { call, close, ev } = await attach({ ready: false });
    ev.last().send(frame('window.opened', { id: '0x1' }, 'cur-1'));
    ev.last().send(frame('clipboard.changed', { selection: 'clipboard' }, 'cur-2'));
    ev.last().send(frame('process.exited', { pid: 7, exit_code: 0 }, 'cur-3', 'daemon'));

    const res = await call('wait_for_event', { types: ['process.exited'], timeout_s: 5 });
    expect(eventsOf(res).map((e) => e.type)).toEqual([
      'window.opened',
      'clipboard.changed',
      'process.exited',
    ]);
    expect(textOf(res)).toContain('and 2 before it');
    await close();
  });

  it('waits for the pid it was given rather than the first exit it sees', async () => {
    const { call, close, ev } = await attach({ ready: false });
    const waiting = call('wait_for_event', { types: ['process.exited'], pid: 99, timeout_s: 5 });
    ev.last().send(frame('process.exited', { pid: 4242, exit_code: 0 }, 'cur-1', 'daemon'));
    ev.last().send(frame('process.exited', { pid: 99, exit_code: 7 }, 'cur-2', 'daemon'));

    const res = await waiting;
    const matched = eventsOf(res)[eventsOf(res).length - 1];
    expect((matched.data as { pid: number }).pid).toBe(99);
    // The other one is not lost — it is in the same answer, ahead of the match.
    expect(eventsOf(res)).toHaveLength(2);
    await close();
  });

  it('leaves a pid filter out of the types it is not about', async () => {
    // One argument must not silently disable another: a wait for a window OR a
    // process exit, with a pid, still ends on the window.
    const { call, close, ev } = await attach({ ready: false });
    const waiting = call('wait_for_event', {
      types: ['window.opened', 'process.exited'],
      pid: 99,
      timeout_s: 5,
    });
    ev.last().send(frame('window.opened', { id: '0x1', class: 'Firefox' }, 'cur-1'));
    expect(textOf(await waiting)).toContain('window.opened');
    await close();
  });

  it('answers a timeout without calling it a failure', async () => {
    const { call, close } = await attach({ ready: false });
    const res = await call('wait_for_event', { types: ['process.exited'], timeout_s: 1 });
    // NOT an error. A timeout here means nothing happened in the last second,
    // which is an answer — and one that arrives with the cursor that makes
    // asking again free. Reported as a failure it would teach a model to stop
    // asking, which is the screenshot loop this tool exists to end.
    expect(res.isError).toBeFalsy();
    expect(textOf(res)).toContain('nothing was missed');
    expect(dataOf(res).cursor).toBe('cur-0');
    await close();
  });

  it('names the events it handed over when the wait itself timed out', async () => {
    // The failure mode this prevents: the read on the timeout path is a full
    // drain, so unmatched events are delivered — and the sentence said "nothing
    // happened" over a payload holding three of them. A model reads the prose
    // before the JSON, and this server's whole promise is that it was listening.
    const { call, close, ev } = await attach({ ready: false });
    const waiting = call('wait_for_event', { types: ['process.exited'], timeout_s: 1 });
    ev.last().send(frame('window.opened', { id: '0x1' }, 'cur-1'));
    ev.last().send(frame('clipboard.changed', { selection: 'clipboard' }, 'cur-2'));

    const res = await waiting;
    expect(res.isError).toBeFalsy();
    expect(eventsOf(res)).toHaveLength(2);
    expect(textOf(res)).toContain('2 other events did happen');
    await close();
  });

  it('takes a pid on its own as meaning that command’s exit', async () => {
    // The argument's own description reads as "wait for this exec", and without
    // an implied type the filter says "anything that is not a process.exited
    // passes" — so the wait ended on the next clipboard change instead.
    const { call, close, ev } = await attach({ ready: false });
    const waiting = call('wait_for_event', { pid: 99, timeout_s: 5 });
    ev.last().send(frame('clipboard.changed', { selection: 'clipboard' }, 'cur-1'));
    ev.last().send(frame('process.exited', { pid: 4242, exit_code: 0 }, 'cur-2', 'daemon'));
    ev.last().send(frame('process.exited', { pid: 99, exit_code: 5 }, 'cur-3', 'daemon'));

    const res = await waiting;
    const last = eventsOf(res)[eventsOf(res).length - 1];
    expect((last.data as { pid: number }).pid).toBe(99);
    await close();
  });

  it('refuses at once for something this computer cannot emit', async () => {
    const { call, close } = await attach({ ready: false, events: ['computer.started'] });
    const started = Date.now();
    const res = await call('wait_for_event', { types: ['window.opened'], timeout_s: 30 });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain('cannot emit window.opened');
    expect(textOf(res)).toContain('computer.started');
    // The point of the refusal is that it does not cost the timeout.
    expect(Date.now() - started).toBeLessThan(5_000);
    await close();
  });

  it('waits for a type the opening frame does advertise', async () => {
    const { call, close } = await attach({ ready: false, events: ['window.opened'] });
    const res = await call('wait_for_event', { types: ['window.opened'], timeout_s: 1 });
    expect(res.isError).toBeFalsy();
    await close();
  });

  it('returns a cursor that can recover survivors when the matched event is evicted', async () => {
    const { call, close, ev } = await attach({ ready: false });
    try {
      const waiting = call('wait_for_event', { types: ['process.exited'], timeout_s: 5 });
      await new Promise((resolve) => setTimeout(resolve, 20));
      ev.last().send(frame('process.exited', { pid: 7, exit_code: 0 }, 'cur-match'));
      queueMicrotask(() => {
        for (let i = 0; i < MAX_BUFFERED + 1; i++) {
          ev.last().send(frame('window.opened', { id: `0x${i}` }, `cur-later-${i}`));
        }
      });

      const result = await waiting;
      expect(eventsOf(result)).toEqual([]);
      expect(dataOf(result).more_waiting).toBe(MAX_BUFFERED);
      expect(dataOf(result).lost).toMatchObject({ events: 2 });

      const recovered = await call('poll_events', { since: dataOf(result).cursor, limit: 500 });
      expect(eventsOf(recovered)[0]).toMatchObject({ cursor: 'cur-later-1' });
      expect(dataOf(recovered).more_waiting).toBe(MAX_BUFFERED - 500);
    } finally {
      await close();
    }
  });
});

describe('a desktop that came up before anybody was listening', () => {
  let platform: ReturnType<typeof installFakePlatform>;
  beforeEach(() => {
    platform = installFakePlatform();
  });
  afterEach(() => platform.restore());

  it('answers a wait for computer.ready that could never arrive', async () => {
    // `computer.ready` is announced once per desktop SESSION. Attach to a
    // machine that has been up for an hour and the event has happened and will
    // not happen again — so a wait over the raw socket waits forever. The
    // opening frame says which it is, and that answer arrives in the shape the
    // model is already reading.
    // No poll first: the wait itself is what opens the socket, which is the
    // shape of the call a model actually makes after create_computer.
    const ev = fakeEvents({ ready: true });
    const { call, close } = await connect({ webSocket: ev.factory });
    const res = await call('wait_for_event', { types: ['computer.ready'], timeout_s: 2 });
    expect(res.isError).toBeFalsy();
    const ready = eventsOf(res).find((e) => e.type === 'computer.ready');
    expect(ready?.synthesized).toBe(true);
    expect(textOf(res)).toContain('synthesized');
    await close();
  });

  it('does not synthesize a second one for an ordinary reconnect', async () => {
    const { call, close, ev } = await attach({ ready: true });
    await call('poll_events');
    ev.last().send(frame('window.opened', { id: '0x1' }, 'cur-1'));
    await call('poll_events');

    ev.last().close();
    await until('a reconnect', () => ev.sockets.length === 2);
    // It resumed, so the platform either already sent the readiness or is about
    // to out of the backlog. Inventing one here would be a desktop session
    // counted twice.
    expect(ev.last().since).toBe('cur-1');
    const res = await call('poll_events');
    expect(eventsOf(res)).toHaveLength(0);
    await close();
  });

  it('does synthesize one again when the resume gapped', async () => {
    // The backlog the readiness would have been in is what the gap says is
    // gone, and a display manager restarted inside a running computer makes a
    // NEW desktop session — so suppressing this is how a wait ends up hanging
    // on a desktop nobody was told about (the TypeScript SDK's OPL-4206).
    const { call, close, ev } = await attach({ ready: true });
    await call('poll_events');
    ev.last().send(frame('window.opened', { id: '0x1' }, 'cur-1'));
    await call('poll_events');

    ev.last().close();
    await until('a reconnect', () => ev.sockets.length === 2);
    ev.last().send({ type: 'gap', cursor: 'cur-9', detail: 'too far back', data: {} });

    const res = await call('poll_events');
    expect(eventsOf(res).map((e) => e.type)).toEqual(['computer.ready']);
    // Stamped with the GAP's position, not the opening frame's. A resumed
    // connection's hello carries the cursor it attached at, which here is older
    // than the window.opened already handed over — and a synthesized event
    // carrying it would walk the delivered position backwards, so the next
    // `since` re-delivered what had already been read, with no gap to say so.
    expect(eventsOf(res)[0].cursor).toBe('cur-9');
    expect(dataOf(res).cursor).toBe('cur-9');
    await close();
  });
});

describe('a hole in the history', () => {
  let platform: ReturnType<typeof installFakePlatform>;
  beforeEach(() => {
    platform = installFakePlatform();
  });
  afterEach(() => platform.restore());

  it('never hands the model a gap frame to interpret', async () => {
    const { call, close, ev } = await attach({ ready: false });
    ev.last().send({
      type: 'gap',
      cursor: 'cur-9',
      detail: 'the oldest event this host still holds is newer than that cursor',
      data: { oldest_cursor: 'cur-5' },
    });
    ev.last().send(frame('window.opened', { id: '0x1' }, 'cur-10'));

    const res = await call('poll_events');
    // The frame is a statement about the STREAM, and the model has no
    // documented procedure for one — the reference tells a client to reconcile
    // with a listing, and nothing can tell a model that mid-stream. Handed the
    // frame it would invent a recovery procedure.
    expect(eventsOf(res).map((e) => e.type)).toEqual(['window.opened']);
    const lost = dataOf(res).lost as { events: null; reason: string };
    expect(lost.events).toBeNull();
    expect(lost.reason).toContain('could not replay');
    await close();
  });

  it('does not deny the gap when nothing survived it', async () => {
    // The one case where "this is an answer rather than a gap" is exactly
    // wrong: a hole with no surviving events leaves an empty batch beside a
    // real loss, and the sentence has to agree with the JSON beside it.
    const { call, close, ev } = await attach({ ready: false });
    ev.last().send({ type: 'gap', cursor: 'cur-9', detail: 'too far back', data: {} });
    const res = await call('poll_events');
    expect(eventsOf(res)).toHaveLength(0);
    expect(textOf(res)).toContain('hole in the history');
    expect(textOf(res)).not.toContain('rather than a gap');
    await close();
  });

  it('answers the gap with the state it would have sent the model to fetch', async () => {
    const { call, close, ev } = await attach({ ready: false });
    ev.last().send({ type: 'gap', cursor: 'cur-9', detail: 'too far back', data: {} });
    const res = await call('poll_events');

    // Self-healed, not delegated. What the missing events would have reported
    // is what is on the desktop and what state the machine is in, so both come
    // back with the answer rather than as two more calls the model has to
    // work out for itself.
    expect(dataOf(res).windows_now).toBeTruthy();
    expect(dataOf(res).computer_now).toBeTruthy();
    const routes = platform.calls.map((c) => `${c.method} ${c.path}`);
    expect(routes).toContain('GET /computers/vm-1/windows');
    await close();
  });

  it('reports a hole this server made, and counts it exactly', async () => {
    const { call, close, ev } = await attach({ ready: false });
    // Past the ring, without a read in between. The platform did not lose
    // these; this server did, and saying so is the same duty.
    for (let i = 1; i <= 1100; i++) {
      ev.last().send(frame('window.opened', { id: `0x${i}` }, `cur-${i}`));
    }
    const res = await call('poll_events', { limit: 500 });
    const lost = dataOf(res).lost as { events: number; reason: string };
    expect(lost.events).toBe(76);
    expect(lost.reason).toContain('went unread');
    await close();
  });

  it.each([false, true])(
    'discloses opening-cursor eviction after prior delivery: %s',
    async (reconnect) => {
      const { call, close, ev, first } = await attach({ ready: false });
      try {
        const opening = dataOf(first).cursor;
        expect(opening).toBe('cur-0');
        for (let i = 1; i <= 1100; i++) {
          ev.last().send(frame('window.opened', { id: `0x${i}` }, `cur-${i}`));
          if (i % 100 === 0) expect(dataOf(await call('poll_events')).lost).toBeUndefined();
        }
        if (reconnect) {
          ev.last().close();
          await until('a reconnect greeting', () => ev.sockets.length === 2 && ev.last().greeted);
        }
        const rewind = await call('poll_events', { since: opening, limit: 500 });
        expect(eventsOf(rewind)[0].cursor).toBe('cur-77');
        expect(dataOf(rewind).lost).toMatchObject({ events: 76 });
        expect(dataOf(rewind).windows_now).toBeTruthy();
        expect(dataOf(rewind).computer_now).toBeTruthy();
        const next = await call('poll_events');
        expect(eventsOf(next)).toHaveLength(0);
        expect(dataOf(next).cursor).toBe('cur-1100');
        expect(dataOf(next).lost).toBeUndefined();
      } finally {
        await close();
      }
    },
  );

  it('does not count unread opening-cursor eviction twice', async () => {
    const { call, close, ev, first } = await attach({ ready: false });
    try {
      for (let i = 1; i <= 1100; i++) {
        ev.last().send(frame('window.opened', { id: `0x${i}` }, `cur-${i}`));
      }
      const res = await call('poll_events', { since: dataOf(first).cursor, limit: 500 });
      expect(eventsOf(res)[0].cursor).toBe('cur-77');
      expect(dataOf(res).lost).toMatchObject({ events: 76 });
    } finally {
      await close();
    }
  });

  it.each([false, true])(
    'places replayed opening-cursor history before the greeting: %s',
    async (beforeHello) => {
      const ev = fakeEvents(null);
      const { call, close } = await connect({ webSocket: ev.factory });
      try {
        const first = call('poll_events', { since: 'cur-0' });
        await until('the first socket', () => ev.sockets.length === 1);
        ev.last().open();
        const greet = () => ev.last().send({ ...HELLO, ready: false, cursor: 'cur-100' });
        if (!beforeHello) greet();
        for (let i = 1; i <= 100; i++) {
          ev.last().send(frame('window.opened', { id: `0x${i}` }, `cur-${i}`));
        }
        if (beforeHello) greet();
        await first;
        for (let i = 101; i <= 1124; i++) {
          ev.last().send(frame('window.opened', { id: `0x${i}` }, `cur-${i}`));
          if (i % 100 === 0) await call('poll_events');
        }
        await call('poll_events');
        const retained = await call('poll_events', { since: 'cur-100', limit: 500 });
        expect(eventsOf(retained)[0].cursor).toBe('cur-101');
        expect(dataOf(retained).lost).toBeUndefined();
        ev.last().send(frame('window.opened', { id: '0x1125' }, 'cur-1125'));
        const evicted = await call('poll_events', { since: 'cur-100', limit: 500 });
        expect(eventsOf(evicted)[0].cursor).toBe('cur-102');
        expect(dataOf(evicted).lost).toMatchObject({ events: 1 });
      } finally {
        await close();
      }
    },
  );

  it('places a replacement opening cursor after the previous connection’s buffer', async () => {
    const hello = { ready: false, cursor: 'cur-0' };
    const { call, close, ev } = await attach(hello);
    try {
      for (let i = 1; i <= 1100; i++) {
        ev.last().send(frame('window.opened', { id: `0x${i}` }, `cur-${i}`));
        if (i % 100 === 0) await call('poll_events');
      }
      hello.cursor = 'cur-new';
      ev.last().close();
      await until('a replacement greeting', () => ev.sockets.length === 2 && ev.last().greeted);
      const empty = await call('poll_events', { since: 'cur-new' });
      expect(eventsOf(empty)).toHaveLength(0);
      expect(dataOf(empty).lost).toBeUndefined();
      ev.last().send(frame('window.opened', { id: '0x1101' }, 'cur-1101'));
      const next = await call('poll_events', { since: 'cur-new' });
      expect(eventsOf(next).map((e) => e.cursor)).toEqual(['cur-1101']);
      expect(dataOf(next).lost).toBeUndefined();
    } finally {
      await close();
    }
  });

  it('keeps a replacement opening cursor at the retained eviction frontier', async () => {
    const hello = { ready: false, cursor: 'cur-initial' };
    const ev = fakeEvents(hello);
    const hub = new EventHub(new Api('com_test', BASE), ev.factory);
    try {
      const sub = hub.open('vm-1');
      await until('the first greeting', () => ev.last()?.greeted === true);
      sub.read();
      for (let i = 0; i < MAX_BUFFERED + 1; i++) {
        ev.last().send(frame('window.opened', { id: `0x${i}` }, `cur-item-${i}`));
      }

      hello.cursor = 'cur-item-0';
      ev.last().close();
      await until('the replacement greeting', () => ev.sockets.length === 2 && ev.last().greeted);

      const empty = sub.read({ through: 0, limit: 100 });
      expect(empty.events).toEqual([]);
      expect(empty.cursor).toBe('cur-item-0');
      expect(empty.more).toBe(MAX_BUFFERED);
      const first = sub.read({ since: empty.cursor, limit: 500 });
      expect(first.events[0]).toMatchObject({ cursor: 'cur-item-1' });
      expect(first.loss).toBeUndefined();

      const rewind = sub.read({ since: empty.cursor, limit: 10 });
      expect(rewind.events[0]).toMatchObject({ cursor: 'cur-item-1' });
      expect(rewind.loss).toBeUndefined();

      ev.last().send(frame('window.opened', { id: '0x-next' }, 'cur-item-1025'));
      const afterEviction = sub.read({ since: empty.cursor, limit: 10 });
      expect(afterEviction.events[0]).toMatchObject({ cursor: 'cur-item-2' });
      expect(afterEviction.loss).toMatchObject({ events: 1 });
    } finally {
      hub.closeAll();
    }
  });

  it('rewinds an opening cursor without loss while its history is retained', async () => {
    const { call, close, ev, first } = await attach({ ready: false });
    try {
      ev.last().send(frame('window.opened', { id: '0x1' }, 'cur-1'));
      ev.last().send(frame('window.closed', { id: '0x1' }, 'cur-2'));
      await call('poll_events');
      const res = await call('poll_events', { since: dataOf(first).cursor });
      expect(eventsOf(res).map((e) => e.cursor)).toEqual(['cur-1', 'cur-2']);
      expect(dataOf(res).lost).toBeUndefined();
      expect(eventsOf(await call('poll_events'))).toHaveLength(0);
    } finally {
      await close();
    }
  });

  it('does not re-deliver read events for a cursor it cannot place', async () => {
    // A delivered event stays in the ring until the cap evicts it, so resuming
    // an unplaceable cursor at the OLDEST thing buffered re-sent events the
    // model already had — and attached a loss note saying they "were not kept",
    // which was false about exactly the events being re-sent. The right place
    // is the unread frontier.
    const { call, close, ev } = await attach({ ready: false });
    ev.last().send(frame('window.opened', { id: '0x1' }, 'cur-1'));
    expect(eventsOf(await call('poll_events'))).toHaveLength(1);

    const res = await call('poll_events', { since: 'cur-from-another-session' });
    expect(eventsOf(res)).toHaveLength(0);
    expect((dataOf(res).lost as { events: null }).events).toBeNull();
    await close();
  });

  it('says so when a cursor is older than anything it still holds', async () => {
    const { call, close, ev } = await attach({ ready: false });
    ev.last().send(frame('window.opened', { id: '0x1' }, 'cur-1'));
    const res = await call('poll_events', { since: 'cur-from-another-session' });
    const lost = dataOf(res).lost as { events: null; reason: string };
    expect(lost.events).toBeNull();
    expect(lost.reason).toContain('not a place this session can find');
    // The event itself is unread, so it comes back; what must not come back is
    // an event already handed over — see the test below.
    expect(eventsOf(res)).toHaveLength(1);
    expect(dataOf(res).windows_now).toBeTruthy();
    await close();
  });
});

describe('the socket underneath', () => {
  let platform: ReturnType<typeof installFakePlatform>;
  beforeEach(() => {
    platform = installFakePlatform();
  });
  afterEach(() => platform.restore());

  it('re-reads the computer for a fresh URL on every reconnect', async () => {
    const { call, close, ev } = await attach({ ready: false });
    ev.last().send(frame('window.opened', { id: '0x1' }, 'cur-1'));
    await call('poll_events');
    const before = platform.calls.filter((c) => c.path === '/computers/vm-1').length;

    ev.last().close();
    await until('a reconnect', () => ev.sockets.length === 2);
    // The credential in `events_url` is rotated by a restart, and a restart is
    // one of the ordinary reasons the socket dropped. Reusing the URL that was
    // open a second ago is a 401 that reaches a WebSocket client as nothing at
    // all — no status, no body, just a close.
    expect(platform.calls.filter((c) => c.path === '/computers/vm-1').length).toBeGreaterThan(
      before,
    );
    expect(ev.last().since).toBe('cur-1');
    await close();
  });

  it('keeps its own place, not the model’s', async () => {
    // The subscription resumes from the last event RECEIVED; the model reads
    // from wherever it had got to. A reconnect that asked for the model's
    // position would re-request everything already in the buffer.
    const { call, close, ev } = await attach({ ready: false });
    ev.last().send(frame('window.opened', { id: '0x1' }, 'cur-1'));
    ev.last().send(frame('window.opened', { id: '0x2' }, 'cur-2'));
    ev.last().close();
    await until('a reconnect', () => ev.sockets.length === 2);
    expect(ev.last().since).toBe('cur-2');

    // And nothing buffered was lost by the reconnect.
    const res = await call('poll_events');
    expect(eventsOf(res)).toHaveLength(2);
    await close();
  });

  it('takes a capabilities frame as replacing what hello advertised', async () => {
    const { call, close, ev } = await attach({ ready: false });
    ev.last().send({
      type: 'capabilities',
      events: ['computer.started', 'computer.stopped'],
      detail: 'this guest has no window watcher',
    });
    const res = await call('wait_for_event', { types: ['window.opened'], timeout_s: 30 });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain('cannot emit window.opened');
    // And the frame itself is not an event about the computer.
    await close();
  });

  it('refuses a suspended computer with the one thing that fixes it', async () => {
    const real = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      if (url.host !== new URL(BASE).host) return real(input as never);
      return new Response(
        JSON.stringify({ id: 'vm-1', status: 'suspended', running_ram_mb: 0, os: 'linux' }),
        {
          headers: { 'Content-Type': 'application/json' },
        },
      );
    }) as typeof fetch;
    try {
      const ev = fakeEvents();
      const { call, close } = await connect({ webSocket: ev.factory });
      const res = await call('poll_events');
      expect(res.isError).toBe(true);
      // Listening is not using, so a computer nobody touches suspends
      // underneath its own stream — and this is the one part of the API that
      // does not resume one for you. A websocket refusal carries neither the
      // 409 nor the `resume_required` that says so, which is why this is read
      // off the computer rather than inferred from a socket that just closed.
      expect(textOf(res)).toContain('start_computer');
      expect(ev.sockets).toHaveLength(0);
      await close();
    } finally {
      globalThis.fetch = real;
    }
  });

  it('waits through a computer that is still starting', async () => {
    // Settling on everything that is not `running` broke the flow the README
    // advertises: create_computer, then wait_for_event("computer.ready"). That
    // meets `starting`, which is the ordinary weather of a machine coming up
    // and is precisely what the caller is waiting through — not a refusal.
    const real = globalThis.fetch;
    // `stopped`, not `starting`: the platform reports no such status — its set
    // is running, stopped, suspended, building, build-failed, half-removed — so
    // this test exercised neither guard it was written for. A cold boot that has
    // been admitted IS `stopped` with a reservation, which is the real shape of
    // "the ordinary weather of a machine coming up" (Codex review).
    let status = 'stopped';
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      if (url.host !== new URL(BASE).host) return real(input as never);
      return new Response(
        JSON.stringify({
          id: 'vm-1',
          status,
          // Mid-start: the reservation is held from admission, before the guest
          // process this status is read from exists (OPL-4631).
          running_ram_mb: 2048,
          os: 'linux',
          vnc: { events_url: 'wss://app.test/api/v1/computers/vm-1/events?token=t' },
        }),
        { headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;
    try {
      const ev = fakeEvents({ ready: true });
      const hub = new EventHub(new Api('com_test', BASE), ev.factory);
      try {
        const sub = hub.open('vm-1');
        // It backs off rather than stopping, and connects once it is running.
        await new Promise((r) => setTimeout(r, 100));
        expect(sub.state.status).not.toBe('stopped');
        // And has NOT connected yet — without this, a subscription that
        // ignored the guard and opened a socket immediately would satisfy the
        // wait below just as well (Codex review).
        expect(ev.sockets).toHaveLength(0);
        status = 'running';
        await until('a connection once it is running', () => ev.sockets.length === 1, 5_000);
      } finally {
        hub.closeAll();
      }
    } finally {
      globalThis.fetch = real;
    }
  });

  it('ignores frames from a connection it has already given up on', async () => {
    // `finish()` does not stop a socket from delivering: a close is a handshake
    // rather than an instant, and a connect-timeout finish leaves the socket
    // open by definition. Frames from the abandoned connection would otherwise
    // land in the same subscription as the live one's.
    const ev = fakeEvents({ ready: false });
    const hub = new EventHub(new Api('com_test', BASE), ev.factory);
    try {
      const sub = hub.open('vm-1');
      await until('the first connection', () => ev.sockets.length === 1);
      const abandoned = ev.sockets[0];
      abandoned.close();
      await until('a reconnect', () => ev.sockets.length === 2, 5_000);

      abandoned.send(frame('window.opened', { id: '0xdead' }, 'cur-ghost'));
      expect(sub.read({ limit: 100 }).events).toHaveLength(0);
    } finally {
      hub.closeAll();
    }
  });

  it('refuses a Windows guest by naming what it does not have', async () => {
    const real = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      if (url.host !== new URL(BASE).host) return real(input as never);
      return new Response(
        JSON.stringify({ id: 'vm-1', status: 'running', os: 'windows', vnc: { url: 'wss://x' } }),
        { headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;
    try {
      const ev = fakeEvents();
      const { call, close } = await connect({ webSocket: ev.factory });
      const res = await call('wait_for_event', { timeout_s: 1 });
      expect(res.isError).toBe(true);
      expect(textOf(res)).toContain('Windows');
      expect(ev.sockets).toHaveLength(0);
      await close();
    } finally {
      globalThis.fetch = real;
    }
  });

  it('refuses a macOS computer by naming its OS, not an old host or a watch-only key', async () => {
    const real = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      if (url.host !== new URL(BASE).host) return real(input as never);
      return new Response(
        JSON.stringify({
          id: 'vm-1',
          status: 'running',
          os: 'macos',
          vnc: { url: 'wss://x', token: 't', view_token: 'v', view_url: 'wss://v' },
        }),
        { headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;
    try {
      const ev = fakeEvents();
      const { call, close } = await connect({ webSocket: ev.factory });
      const res = await call('wait_for_event', { timeout_s: 1 });
      expect(res.isError).toBe(true);
      expect(textOf(res)).toContain('macOS');
      expect(textOf(res)).not.toContain('watch-only');
      expect(textOf(res)).not.toContain('predate');
      expect(ev.sockets).toHaveLength(0);
      await close();
    } finally {
      globalThis.fetch = real;
    }
  });

  it('drops the stream when the computer is deleted', async () => {
    const { call, close, ev } = await attach({ ready: false });
    ev.last().send(frame('window.opened', { id: '0x1' }, 'cur-1'));
    await call('delete_computer', { computer_id: 'vm-1', confirm: true });
    // A destroyed computer has no more events, and its buffer is the history of
    // a machine that no longer exists.
    await until('the socket to be closed', () => ev.last().closed);
    await close();
  });

  it('opens a fresh stream on the next call after a stop', async () => {
    // The refusal tells the model to fix the cause and call again, and this is
    // what makes that sentence true. A stopped subscription left in place would
    // answer "suspended" for the whole idle window after start_computer had
    // already fixed it — and a model told to do something, doing it, and being
    // told the same thing again stops believing the tool.
    const real = globalThis.fetch;
    let status = 'suspended';
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      if (url.host !== new URL(BASE).host) return real(input as never);
      return new Response(
        JSON.stringify({
          id: 'vm-1',
          status,
          // Idle, not mid-start: the waits key on this, and a suspended
          // computer whose resume has been admitted is waited for (OPL-4631).
          running_ram_mb: status === 'running' ? 2048 : 0,
          os: 'linux',
          vnc: { events_url: 'wss://app.test/api/v1/computers/vm-1/events?token=t' },
        }),
        { headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;
    try {
      const ev = fakeEvents({ ready: false });
      const { call, close } = await connect({ webSocket: ev.factory });
      expect((await call('poll_events')).isError).toBe(true);
      status = 'running';
      const res = await call('poll_events');
      expect(res.isError).toBeFalsy();
      expect(ev.sockets).toHaveLength(1);
      await close();
    } finally {
      globalThis.fetch = real;
    }
  });

  it('resumes from where a reaped stream had got to', async () => {
    // Five minutes without a tool call is an ordinary thing for a model to do —
    // a long exec, a detour onto another computer. A subscription that reopened
    // at the head afterwards would lose exactly the process.exited the detour
    // was waiting on, so the cursor outlives the socket.
    const ev = fakeEvents({ ready: false });
    const hub = new EventHub(new Api('com_test', BASE), ev.factory);
    try {
      const sub = hub.open('vm-1');
      await until('the first connection', () => ev.sockets.length === 1);
      ev.last().send(frame('window.opened', { id: '0x1' }, 'cur-1'));
      sub.read({ limit: 100 });

      hub.drop('vm-1', 'idle', true);
      hub.open('vm-1');
      await until('the second connection', () => ev.sockets.length === 2);
      expect(ev.last().since).toBe('cur-1');
    } finally {
      hub.closeAll();
    }
  });

  it('resumes from what the MODEL was handed, not from what the socket received', async () => {
    // The two are the same only when the model is caught up, and the case where
    // they differ is the case the memory exists for: events arrive, the model is
    // busy on another computer, the sweep reaps the subscription and the ring
    // goes with it. Resuming from the last event RECEIVED would ask the platform
    // to replay from after the unread ones — losing exactly what was being kept,
    // and losing it silently, because a `since` the platform can honour produces
    // no gap to report.
    const ev = fakeEvents({ ready: false });
    const hub = new EventHub(new Api('com_test', BASE), ev.factory);
    try {
      const sub = hub.open('vm-1');
      await until('the first connection', () => ev.sockets.length === 1);
      ev.last().send(frame('window.opened', { id: '0x1' }, 'cur-1'));
      sub.read({ limit: 100 });
      // Never read: this is the process.exited the detour was waiting on.
      ev.last().send(frame('process.exited', { pid: 9, exit_code: 0 }, 'cur-2', 'daemon'));

      hub.drop('vm-1', 'idle', true);
      hub.open('vm-1');
      await until('the second connection', () => ev.sockets.length === 2);
      expect(ev.last().since).toBe('cur-1');
    } finally {
      hub.closeAll();
    }
  });

  it('replays the whole buffer when the model was handed nothing at all', async () => {
    const ev = fakeEvents({ ready: false });
    const hub = new EventHub(new Api('com_test', BASE), ev.factory);
    try {
      hub.open('vm-1');
      await until('the first connection', () => ev.sockets.length === 1);
      ev.last().send(frame('window.opened', { id: '0x1' }, 'cur-1'));

      hub.drop('vm-1', 'idle', true);
      hub.open('vm-1');
      await until('the second connection', () => ev.sockets.length === 2);
      // Where this stream BEGAN, which is the opening frame's own cursor.
      expect(ev.last().since).toBe('cur-0');
    } finally {
      hub.closeAll();
    }
  });

  it('opens no socket for a subscription closed while it was reading the URL', async () => {
    // `#url()` is a network round trip, and a close can land inside it — a
    // session ending, a computer deleted, an idle drop. A socket opened after
    // that abort is one nothing holds and nothing will ever close: close() has
    // already run, and an abort listener added to a signal that has ALREADY
    // fired never fires. It would sit open and buffering for the life of the
    // process.
    const real = globalThis.fetch;
    let release: (() => void) | undefined;
    const held = new Promise<void>((r) => {
      release = r;
    });
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      if (url.host !== new URL(BASE).host) return real(input as never);
      await held;
      return new Response(
        JSON.stringify({
          id: 'vm-1',
          status: 'running',
          os: 'linux',
          vnc: { events_url: 'wss://app.test/api/v1/computers/vm-1/events?token=t' },
        }),
        { headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;
    try {
      const ev = fakeEvents({ ready: false });
      const hub = new EventHub(new Api('com_test', BASE), ev.factory);
      hub.open('vm-1');
      // Closed while the read is still in flight, then the read completes.
      hub.closeAll();
      release?.();
      await new Promise((r) => setTimeout(r, 50));
      expect(ev.sockets).toHaveLength(0);
    } finally {
      globalThis.fetch = real;
    }
  });

  it('forgets the place when there is no stream left to resume', async () => {
    // A deleted computer's cursor names a position in a stream that no longer
    // exists, and asking the platform to resume from it would be asking about a
    // machine that is gone.
    const ev = fakeEvents({ ready: false });
    const hub = new EventHub(new Api('com_test', BASE), ev.factory);
    try {
      hub.open('vm-1');
      await until('the first connection', () => ev.sockets.length === 1);
      ev.last().send(frame('window.opened', { id: '0x1' }, 'cur-1'));

      hub.drop('vm-1', 'deleted');
      hub.open('vm-1');
      await until('the second connection', () => ev.sockets.length === 2);
      expect(ev.last().since).toBeNull();
    } finally {
      hub.closeAll();
    }
  });

  it('closes every socket when the session ends', async () => {
    const { close, ev } = await attach({ ready: false });
    await close();
    // Nothing in a tool can close these, because they outlive every tool call
    // by design. The session is the lifetime they actually have — without this
    // an HTTP transport whose client went away leaves one websocket per
    // computer open and reconnecting for as long as the process lives.
    await until('the socket to be closed', () => ev.last().closed);
  });

  it('will not let a stale handle drop the stream that replaced it', async () => {
    // Two calls on one computer overlap by design here — a wait parked while a
    // poll runs — and each holds its own handle. The first finds its stream
    // stopped, drains it and drops it; the model's next call opens a fresh,
    // healthy one; the second wakes with the handle the first already dropped
    // and drops again. Looked up by id, that second drop closed a stream
    // nothing was wrong with, out from under whoever had just opened it.
    const ev = fakeEvents({ ready: false });
    const hub = new EventHub(new Api('com_test', BASE), ev.factory);
    try {
      const stale = hub.open('vm-1');
      await until('the first connection', () => ev.sockets.length === 1);
      hub.drop('vm-1', 'the stream stopped', true, stale);

      const fresh = hub.open('vm-1');
      await until('the second connection', () => ev.sockets.length === 2);
      hub.drop('vm-1', 'the stream stopped', true, stale);

      expect(fresh.state.status).not.toBe('stopped');
      expect(hub.open('vm-1')).toBe(fresh);
    } finally {
      hub.closeAll();
    }
  });

  it('answers a through read another call emptied with the caller’s own place', async () => {
    // The cursor is documented as where the caller is, and with nothing
    // delivered it was read off the socket instead — after the last event
    // RECEIVED. The two are the same on an ordinary empty poll, which is why
    // this went unnoticed; they part on a `through` read, where a wait resolves
    // on an event that a concurrent call takes before the wait can read up to
    // it. The answer then carried more_waiting beside a cursor that, passed
    // back as `since`, resolves past exactly those events.
    const ev = fakeEvents({ ready: false });
    const hub = new EventHub(new Api('com_test', BASE), ev.factory);
    try {
      const sub = hub.open('vm-1');
      await until('the first connection', () => ev.sockets.length === 1);
      ev.last().send(frame('window.opened', { id: '0x1' }, 'cur-1'));
      // The other call on this computer, taking the event the wait matched.
      expect(sub.read({ limit: 100 }).events).toHaveLength(1);
      ev.last().send(frame('window.focused', { id: '0x1' }, 'cur-2'));
      ev.last().send(frame('window.closed', { id: '0x1' }, 'cur-3'));

      const d = sub.read({ limit: 100, through: 0 });
      expect(d.events).toHaveLength(0);
      expect(d.more).toBe(2);
      expect(d.cursor).toBe('cur-1');
      // Which is the whole point: round-tripping it hands over the two the
      // answer said were waiting, rather than resolving past them in silence.
      expect(sub.read({ since: d.cursor, limit: 100 }).events.map((e) => e.cursor)).toEqual([
        'cur-2',
        'cur-3',
      ]);
    } finally {
      hub.closeAll();
    }
  });

  it('counts one buffered event in the singular', async () => {
    const { call, close, ev } = await attach({ ready: false });
    ev.last().send(frame('window.opened', { id: '0x1' }, 'cur-1'));
    ev.last().send(frame('window.closed', { id: '0x1' }, 'cur-2'));
    const res = await call('poll_events', { limit: 1 });
    // This module pluralises meticulously three lines away, in `stopped()`.
    expect(textOf(res)).toContain('1 more is buffered — call again for it.');
    await close();
  });

  it('publishes the capability list a capabilities frame left, not the one hello opened with', async () => {
    // `can_emit` is shown exactly once, on the first read, and is what stops a
    // model waiting for something the machine cannot produce. A `capabilities`
    // frame replaces what `hello` advertised — a guest that turns out to have
    // no watcher withdraws the half `hello` promised — and one landing in the
    // window before that first read published a vocabulary contradicting the
    // one every refusal path in this server already acts on.
    const sockets: FakeSocket[] = [];
    const factory = (url: string) => {
      const socket = new FakeSocket(url);
      sockets.push(socket);
      setTimeout(() => {
        if (socket.closed) return;
        socket.open();
        socket.send({ ...HELLO, ready: false });
        socket.greeted = true;
        socket.send({ type: 'capabilities', events: ['file.changed', 'process.exited'] });
      }, 0);
      return socket;
    };
    const { call, close } = await connect({ webSocket: factory });
    const res = await call('poll_events');
    expect(dataOf(res).can_emit).toEqual(['file.changed', 'process.exited']);
    await close();
  });

  it('names only the reconciliation keys the reconciliation actually produced', async () => {
    // `reconcile` assigns each key on a fulfilled read and swallows the rest,
    // so `{}` is a real return value — the windows read 409s while the guest is
    // busy, the computer read fails. The loss sentence named both regardless,
    // pointing a model at two keys that are not in the payload, on the one
    // answer that is already admitting a hole.
    const { call, close } = await attach({ ready: false });
    const real = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: 'guest busy' }), {
        status: 409,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;
    try {
      const res = await call('poll_events', { since: 'cur-nowhere' });
      const text = textOf(res);
      expect(text).toContain('there is a hole in the history here');
      expect(text).not.toContain('windows_now');
      expect(text).not.toContain('computer_now');
      expect(text).toContain('call list_windows and get_computer');
    } finally {
      globalThis.fetch = real;
    }
    await close();
  });
});

// --- grok bug hunt, OPL-4218 ---------------------------------------------

describe('an events_url the platform sent but nothing can parse', () => {
  it('says so, rather than reporting the exception that used to escape', async () => {
    const real = globalThis.fetch;
    // A relative URL: a string, so it passes the `typeof` check, and not
    // something `new URL` can take on its own.
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      if (url.host !== new URL(BASE).host) return real(input as never);
      return new Response(
        JSON.stringify({
          id: 'vm-1',
          status: 'running',
          os: 'linux',
          vnc: { events_url: '/not-an-absolute-url?token=SECRET-CONTROL' },
        }),
        { headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;
    try {
      const ev = fakeEvents();
      const { call, close } = await connect({ webSocket: ev.factory });
      const res = await call('poll_events');
      // It used to throw out of the connection's Promise executor, reject past
      // a `#loop` that does not catch, and arrive as "the event stream failed:
      // Invalid URL". Decided in `#url()` now, where the missing-events_url
      // case is already decided, and said as a sentence.
      expect(res.isError).toBe(true);
      expect(textOf(res)).toContain('cannot parse');
      expect(textOf(res)).toContain('screenshot');
      // The raw URL used to be JSON-stringified into this sentence. events_url
      // is inside vnc, which is root-equivalent, and this text is tool-visible
      // (adversarial review, OPL-4314).
      expect(textOf(res)).not.toContain('SECRET-CONTROL');
      expect(textOf(res)).not.toContain('not-an-absolute-url');
      // And nothing was opened on a URL there was no way to open.
      expect(ev.sockets).toHaveLength(0);
      await close();
    } finally {
      globalThis.fetch = real;
    }
  });
});

describe('a capability withdrawn while somebody is already waiting', () => {
  let platform: ReturnType<typeof installFakePlatform>;
  beforeEach(() => {
    platform = installFakePlatform();
  });
  afterEach(() => platform.restore());

  it('answers at once instead of sitting until the timeout', async () => {
    const { call, close, ev } = await attach({ ready: false });
    // The wait starts while the guest still advertises window events, so the
    // refusal cannot be computed up front — which is exactly the case the
    // one-shot check missed.
    const waiting = call('wait_for_event', { types: ['window.opened'], timeout_s: 30 });
    await new Promise((r) => setTimeout(r, 20));
    ev.last().send({
      type: 'capabilities',
      events: ['computer.started', 'computer.stopped'],
      detail: 'the window watcher went away',
    });
    const res = await waiting;
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain('cannot emit window.opened');
    await close();
  });

  it('still returns the event when one arrives, capabilities notwithstanding', async () => {
    const { call, close, ev } = await attach({ ready: false });
    const waiting = call('wait_for_event', { types: ['window.opened'], timeout_s: 30 });
    await new Promise((r) => setTimeout(r, 20));
    ev.last().send(frame('window.opened', { id: '0x1' }, 'cur-1'));
    const res = await waiting;
    expect(res.isError).toBeFalsy();
    expect(eventsOf(res).map((e) => e.type)).toContain('window.opened');
    await close();
  });

  it('reports a stopped stream and its final buffer before withdrawn capabilities', async () => {
    type Handler = (
      args: Record<string, unknown>,
      extra: { signal?: AbortSignal },
    ) => Promise<CallToolResult>;
    const handlers: Record<string, Handler> = {};
    const ev = fakeEvents({ ready: false });
    const session = new Session({
      apiKey: 'com_test',
      baseUrl: BASE,
      computerId: 'vm-1',
      webSocket: ev.factory,
    });
    registerEvents(
      {
        registerTool: (name: string, _definition: unknown, handler: Handler) => {
          handlers[name] = handler;
        },
      } as never,
      session,
      { lifecycle: true },
    );
    const signal = new AbortController().signal;
    try {
      await handlers.poll_events({ limit: 100 }, { signal });
      const waiting = handlers.wait_for_event(
        { types: ['process.exited'], timeout_s: 5, limit: 100 },
        { signal },
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
      ev.last().send(frame('window.opened', { id: '0x1' }, 'cur-buffered'));
      ev.last().send({ type: 'capabilities', events: ['window.opened'] });
      session.events.open('vm-1').close('the stream stopped during the wait');

      const result = await waiting;
      expect(textOf(result)).toContain('the stream stopped during the wait');
      expect(eventsOf(result)).toEqual([expect.objectContaining({ cursor: 'cur-buffered' })]);
    } finally {
      session.events.closeAll();
    }
  });
});

describe('a hello that carried no events list', () => {
  let platform: ReturnType<typeof installFakePlatform>;
  beforeEach(() => {
    platform = installFakePlatform();
  });
  afterEach(() => platform.restore());

  it('is unknown rather than "can emit nothing", and does not end a wait', async () => {
    // `list(frame.events) ?? []` renders an absent key and an empty list
    // identically, so reading an empty list as a refusal would abandon a
    // healthy wait the moment a reconnect landed on such a frame.
    const { call, close, ev } = await attach({ ready: false, events: undefined });
    const waiting = call('wait_for_event', { types: ['window.opened'], timeout_s: 30 });
    await new Promise((r) => setTimeout(r, 20));
    ev.last().send(frame('window.opened', { id: '0x1' }, 'cur-1'));
    const res = await waiting;
    expect(res.isError).toBeFalsy();
    expect(eventsOf(res).map((e) => e.type)).toContain('window.opened');
    await close();
  });
});

describe('an event stream and a start already admitted', () => {
  // OPL-4631 where it costs most: SettledError ends a subscription for GOOD, so
  // a stream opened against a computer mid-resume used to die permanently and
  // name the resume as the reason.
  //
  // Driven through EventHub rather than poll_events, which is what the "still
  // starting" test above does and for the same reason: a subscription that is
  // backing off correctly never returns from a poll, so a tool call could only
  // prove it by timing out.
  const serve = (body: Record<string, unknown>) => {
    const real = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      if (url.host !== new URL(BASE).host) return real(input as never);
      return new Response(
        JSON.stringify({
          id: 'vm-1',
          os: 'linux',
          vnc: { events_url: 'wss://app.test/api/v1/computers/vm-1/events?token=t' },
          ...body,
        }),
        { headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;
    return () => {
      globalThis.fetch = real;
    };
  };

  const settledReason = (sub: { state: { status: string; reason?: string } }) =>
    sub.state.status === 'stopped' ? String(sub.state.reason ?? '') : '';

  it.each([
    ['stopped', 2048, false],
    ['suspended', 2048, false],
    ['stopped', undefined, false],
    ['suspended', undefined, false],
    ['stopped', 0, true],
    ['suspended', 0, true],
  ])('%s with a pool of %s settles: %s', async (status, pool, settles) => {
    const restore = serve(pool === undefined ? { status } : { status, running_ram_mb: pool });
    try {
      const ev = fakeEvents({ ready: true });
      const hub = new EventHub(new Api('com_test', BASE), ev.factory);
      try {
        const sub = hub.open('vm-1');
        await new Promise((r) => setTimeout(r, 100));
        expect(sub.state.status === 'stopped').toBe(settles);
        if (settles) expect(settledReason(sub)).toContain('start_computer');
        // The fake socket opens whenever it is asked, without consulting the
        // computer — so "not settled" alone would also be satisfied by a
        // subscription that skipped the guard and connected to a machine that
        // is not running (Codex review). NOTHING may connect here either way:
        // the settled rows never reach a socket, and the waiting rows are
        // waiting precisely because they must not.
        expect(ev.sockets).toHaveLength(0);
      } finally {
        hub.closeAll();
      }
    } finally {
      restore();
    }
  });

  it('tells a build-failed stream to delete and rebuild, not to start', async () => {
    // The platform's own remedy for a disk that was never finished, and the
    // one thing start_computer cannot do for it (Codex review).
    const restore = serve({ status: 'build-failed', running_ram_mb: 0 });
    try {
      const ev = fakeEvents({ ready: true });
      const hub = new EventHub(new Api('com_test', BASE), ev.factory);
      try {
        const sub = hub.open('vm-1');
        await new Promise((r) => setTimeout(r, 100));
        expect(sub.state.status).toBe('stopped');
        expect(settledReason(sub)).toMatch(/[Dd]elete it and build it again/);
        expect(settledReason(sub)).not.toContain('start_computer');
        expect(ev.sockets).toHaveLength(0);
      } finally {
        hub.closeAll();
      }
    } finally {
      restore();
    }
  });

  it('is terminal about a half-removed computer, which will never start again', async () => {
    // Not a state anybody can admit a start for: its disk is gone, and the
    // reference says only deleting it again clears it. Backing off on that
    // would re-read the record every fifteen seconds for the whole session.
    const restore = serve({ status: 'half-removed' });
    try {
      const ev = fakeEvents({ ready: true });
      const hub = new EventHub(new Api('com_test', BASE), ev.factory);
      try {
        const sub = hub.open('vm-1');
        await new Promise((r) => setTimeout(r, 100));
        expect(sub.state.status).toBe('stopped');
        expect(settledReason(sub)).toContain('half-removed');
        expect(ev.sockets).toHaveLength(0);
      } finally {
        hub.closeAll();
      }
    } finally {
      restore();
    }
  });
});

describe("a stream past the platform's cap on open streams (OPL-5643)", () => {
  // The platform refuses a stream past 8 open on one computer, or 128 per
  // account on one server, with a 409 on the upgrade and no reason, and
  // waiting does not lift it until one of the caller's own streams closes.
  // undici reports that 409 as every other refused upgrade, and the computer
  // reads `running` — so this loop used to back off and retry for the life of
  // the session, with poll_events answering `connecting` the whole time.
  let platform: ReturnType<typeof installFakePlatform>;
  beforeEach(() => {
    platform = installFakePlatform();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    vi.useRealTimers();
    platform.restore();
  });

  /** Sockets scripted per connection, numbered from 1. */
  const scripted = (plan: (n: number) => 'refuse' | 'greet' | 'greet-and-drop') => {
    const sockets: FakeSocket[] = [];
    const factory = (url: string) => {
      const socket = new FakeSocket(url);
      const n = sockets.push(socket);
      // On a later turn, because the server attaches its listeners after the
      // factory returns.
      setTimeout(() => {
        if (socket.closed) return;
        const step = plan(n);
        if (step === 'refuse') return socket.fail();
        socket.open();
        socket.send({ ...HELLO, ready: false });
        if (step === 'greet-and-drop') socket.close();
      }, 0);
      return socket;
    };
    return { factory, sockets };
  };

  const reasonOf = (sub: { state: { status: string; reason?: string } }) =>
    sub.state.status === 'stopped' ? String(sub.state.reason ?? '') : '';

  it('stops with the cap after a run of refusals on a running computer', async () => {
    const ev = scripted(() => 'refuse');
    const hub = new EventHub(new Api('com_test', BASE), ev.factory);
    try {
      const sub = hub.open('vm-1');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sub.state.status).toBe('stopped');
      expect(reasonOf(sub)).toContain('past 8 open on one computer or 128 per account');
      expect(reasonOf(sub)).toContain('close another stream on this computer');
      expect(ev.sockets).toHaveLength(RUNNING_REFUSALS_TO_SETTLE);
    } finally {
      hub.closeAll();
    }
  });

  it('says so through poll_events instead of staying connecting', async () => {
    const ev = scripted(() => 'refuse');
    const { call, close } = await connect({ webSocket: ev.factory });
    const pending = call('poll_events');
    await vi.advanceTimersByTimeAsync(60_000);
    const res = await pending;
    expect(textOf(res)).toContain('128 per account on one server');
    expect(ev.sockets).toHaveLength(RUNNING_REFUSALS_TO_SETTLE);
    await close();
  });

  it('still connects after refusals that stop short of the run', async () => {
    const ev = scripted((n) => (n < RUNNING_REFUSALS_TO_SETTLE ? 'refuse' : 'greet'));
    const hub = new EventHub(new Api('com_test', BASE), ev.factory);
    try {
      const sub = hub.open('vm-1');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sub.state.status).toBe('open');
      expect(ev.sockets).toHaveLength(RUNNING_REFUSALS_TO_SETTLE);
    } finally {
      hub.closeAll();
    }
  });

  it('counts only refusals in a row: a connection that greeted starts again', async () => {
    // Four refusals, one connection that greets and drops, four more, then
    // one that stays: never five in a row.
    const ev = scripted((n) => (n === 5 ? 'greet-and-drop' : n < 10 ? 'refuse' : 'greet'));
    const hub = new EventHub(new Api('com_test', BASE), ev.factory);
    try {
      const sub = hub.open('vm-1');
      await vi.advanceTimersByTimeAsync(120_000);
      expect(sub.state.status).toBe('open');
      expect(ev.sockets).toHaveLength(10);
    } finally {
      hub.closeAll();
    }
  });

  it('starts the count again when a read does not say running', async () => {
    // A computer between states is not the cap, which refuses only a running
    // computer's upgrade. The fifth read answers `building`, which opens no
    // socket and breaks the run.
    let reads = 0;
    const faked = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      if (url.pathname.endsWith('/computers/vm-1') && (init?.method ?? 'GET') === 'GET') {
        reads += 1;
        platform.state.status = reads === 5 ? 'building' : 'running';
      }
      return faked(input as never, init);
    }) as typeof fetch;
    const ev = scripted((n) => (n < 9 ? 'refuse' : 'greet'));
    const hub = new EventHub(new Api('com_test', BASE), ev.factory);
    try {
      const sub = hub.open('vm-1');
      await vi.advanceTimersByTimeAsync(120_000);
      expect(reads).toBeGreaterThan(5);
      expect(sub.state.status).toBe('open');
      expect(ev.sockets).toHaveLength(9);
    } finally {
      hub.closeAll();
    }
  });
});
