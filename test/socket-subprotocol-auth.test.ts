import { createHash } from 'node:crypto';
import { createServer as createHttpServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Api } from '../src/api.js';
import {
  authSubprotocol,
  defaultEventSocket,
  EVENT_SUBPROTOCOL,
  EventHub,
  type EventSocketFactory,
  socketTarget,
} from '../src/events.js';
import { BASE, connect, fakeEvents } from './harness.js';

/**
 * The credential in a subprotocol entry rather than the URL (OPL-7236).
 *
 * A computer whose connect surface reports `subprotocol_auth: true` accepts its
 * socket credential as a `Sec-WebSocket-Protocol` entry. These pin the three
 * things that have to hold for that to be safe to adopt: the new form is used
 * only when the platform said so on the read the URL came from, a socket
 * factory written before the second argument existed keeps the URL form, and
 * nothing this server prints carries the entry.
 *
 * And the credential comes from its field (`vnc.token`), not out of the URL
 * (OPL-7286): a URL without `token` is the normal case, and the field wins.
 */

const CREDENTIAL = 'SECRET-CONTROL';
const EVENTS_URL = `wss://app.test/api/v1/computers/vm-1/events?token=${CREDENTIAL}`;
const BARE_URL = 'wss://app.test/api/v1/computers/vm-1/events';

type Opened = { url: string; protocols?: string[]; argc: number };

/** fakeEvents, recording how each socket was asked for. */
function recording(acceptsProtocols: boolean) {
  const ev = fakeEvents({});
  const opened: Opened[] = [];
  const plain = (...args: [string, string[]?]) => {
    opened.push({ url: args[0], protocols: args[1], argc: args.length });
    return ev.factory(args[0]);
  };
  const factory: EventSocketFactory = acceptsProtocols
    ? Object.assign(plain, { acceptsProtocols: true })
    : plain;
  return { ev, opened, factory };
}

/**
 * A platform whose computer answers with this connect surface, re-read on
 * every call so a test can change what the next connection sees.
 */
function platformWith(vnc: () => Record<string, unknown>) {
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(typeof input === 'string' ? input : input.toString());
    if (url.host !== new URL(BASE).host) return real(input as never);
    return new Response(
      JSON.stringify({ id: 'vm-1', status: 'running', os: 'linux', vnc: vnc() }),
      { headers: { 'Content-Type': 'application/json' } },
    );
  }) as typeof fetch;
  return () => {
    globalThis.fetch = real;
  };
}

async function until(what: string, cond: () => boolean, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

const textOf = (res: CallToolResult) =>
  res.content
    .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
    .map((c) => c.text)
    .join('\n');

describe('the credential as a subprotocol entry', () => {
  it('encodes the credential as base64url without padding', () => {
    expect(authSubprotocol('a')).toBe('mandala.auth.YQ');
    // Bytes whose standard base64 has `+`, `/` and padding: none of the three
    // is a character a subprotocol token may carry.
    const awkward = 'ûÿ¾?>';
    const entry = authSubprotocol(awkward);
    expect(entry).toMatch(/^mandala\.auth\.[A-Za-z0-9_-]+$/);
    expect(Buffer.from(entry.slice('mandala.auth.'.length), 'base64url').toString('utf8')).toBe(
      awkward,
    );
    // The watch-only credential's shape round-trips too.
    const view = 'view-3f9a_b7c2-11e0';
    const viewEntry = authSubprotocol(view);
    expect(viewEntry).not.toContain('=');
    expect(Buffer.from(viewEntry.slice('mandala.auth.'.length), 'base64url').toString()).toBe(view);
  });

  it('moves only the token, keeping every other parameter on the URL', () => {
    const target = new URL(`${EVENTS_URL}&session=s1&cols=80&rows=24`);
    target.searchParams.set('since', 'cur-9');
    target.searchParams.append('watch', '/home/a');
    target.searchParams.append('watch', '/home/b,c');
    const how = socketTarget(target, true, defaultEventSocket);
    const url = new URL(how.url);
    expect(url.searchParams.has('token')).toBe(false);
    expect(url.searchParams.get('session')).toBe('s1');
    expect(url.searchParams.get('cols')).toBe('80');
    expect(url.searchParams.get('rows')).toBe('24');
    expect(url.searchParams.get('since')).toBe('cur-9');
    expect(url.searchParams.getAll('watch')).toEqual(['/home/a', '/home/b,c']);
    expect(how.protocols).toEqual([EVENT_SUBPROTOCOL, authSubprotocol(CREDENTIAL)]);
    expect(how.protocols?.filter((p) => p.startsWith('mandala.auth.'))).toHaveLength(1);
    // The URL it was given is not mutated: the caller still holds it.
    expect(target.searchParams.get('token')).toBe(CREDENTIAL);
  });

  it('keeps the URL form when the flag is absent, the factory cannot carry protocols, or there is no token', () => {
    const target = new URL(EVENTS_URL);
    const plain: EventSocketFactory = () => {
      throw new Error('not called');
    };
    expect(socketTarget(target, false, defaultEventSocket)).toEqual({ url: EVENTS_URL });
    expect(socketTarget(target, true, plain)).toEqual({ url: EVENTS_URL });
    const bare = new URL('wss://app.test/api/v1/computers/vm-1/events');
    expect(socketTarget(bare, true, defaultEventSocket)).toEqual({ url: bare.toString() });
  });
});

describe('the credential from its field', () => {
  const want = [EVENT_SUBPROTOCOL, authSubprotocol(CREDENTIAL)];

  it('opens a URL with no token, which is the normal case', () => {
    expect(
      socketTarget(new URL(`${BARE_URL}?since=c1`), true, defaultEventSocket, CREDENTIAL),
    ).toEqual({
      url: `${BARE_URL}?since=c1`,
      protocols: want,
    });
  });

  it('gives the same result whether or not the URL carries the token', () => {
    expect(socketTarget(new URL(EVENTS_URL), true, defaultEventSocket, CREDENTIAL)).toEqual(
      socketTarget(new URL(BARE_URL), true, defaultEventSocket, CREDENTIAL),
    );
  });

  it('sends the field when the URL carries a different token, and takes every token out', () => {
    for (const q of ['token=stale', 'token=a&token=b', 'token=']) {
      const how = socketTarget(
        new URL(`${BARE_URL}?${q}&since=c1`),
        true,
        defaultEventSocket,
        CREDENTIAL,
      );
      expect(how).toEqual({ url: `${BARE_URL}?since=c1`, protocols: want });
    }
  });

  it('changes nothing without the flag', () => {
    for (const url of [EVENTS_URL, BARE_URL]) {
      expect(socketTarget(new URL(url), false, defaultEventSocket, CREDENTIAL)).toEqual({ url });
    }
  });

  it('never hands an unmarked or opted-out factory the protocols, whatever the URL carries', () => {
    const plain: EventSocketFactory = () => {
      throw new Error('not called');
    };
    const optedOut: EventSocketFactory = Object.assign(
      () => {
        throw new Error('not called');
      },
      { acceptsProtocols: false },
    );
    for (const f of [plain, optedOut]) {
      expect(socketTarget(new URL(EVENTS_URL), true, f, CREDENTIAL)).toEqual({ url: EVENTS_URL });
      expect(socketTarget(new URL(BARE_URL), true, f, CREDENTIAL)).toEqual({ url: BARE_URL });
    }
  });
});

describe('the event stream and subprotocol_auth', () => {
  let restore: (() => void) | undefined;
  afterEach(() => {
    restore?.();
    restore = undefined;
  });

  it('opens without the token and offers exactly its two protocols when the computer says so', async () => {
    restore = platformWith(() => ({ events_url: EVENTS_URL, subprotocol_auth: true }));
    const { ev, opened, factory } = recording(true);
    const hub = new EventHub(new Api('com_test', BASE), factory);
    try {
      hub.open('vm-1');
      await until('the first connection', () => ev.sockets.length === 1 && ev.sockets[0].greeted);
      // A reconnect resumes, so `since` rides on the URL beside the moved token.
      ev.sockets[0].close();
      await until('a reconnect', () => ev.sockets.length === 2);
      for (const o of opened) {
        expect(new URL(o.url).searchParams.has('token')).toBe(false);
        expect(o.url).not.toContain(CREDENTIAL);
        expect(o.protocols).toEqual(['mandala.v1', authSubprotocol(CREDENTIAL)]);
        expect(o.argc).toBe(2);
      }
      expect(new URL(opened[1].url).searchParams.get('since')).toBe('cur-0');
    } finally {
      hub.closeAll();
    }
  });

  it('keeps the URL with its token and offers nothing when the flag is absent', async () => {
    restore = platformWith(() => ({ events_url: EVENTS_URL }));
    const { ev, opened, factory } = recording(true);
    const hub = new EventHub(new Api('com_test', BASE), factory);
    try {
      hub.open('vm-1');
      await until('the first connection', () => ev.sockets.length === 1);
      expect(opened[0]).toEqual({ url: EVENTS_URL, protocols: undefined, argc: 1 });
    } finally {
      hub.closeAll();
    }
  });

  it('treats anything but true as absent', async () => {
    restore = platformWith(() => ({ events_url: EVENTS_URL, subprotocol_auth: 'true' }));
    const { ev, opened, factory } = recording(true);
    const hub = new EventHub(new Api('com_test', BASE), factory);
    try {
      hub.open('vm-1');
      await until('the first connection', () => ev.sockets.length === 1);
      expect(opened[0].argc).toBe(1);
      expect(new URL(opened[0].url).searchParams.get('token')).toBe(CREDENTIAL);
    } finally {
      hub.closeAll();
    }
  });

  it('gives a factory without the marker the URL form it was written for', async () => {
    restore = platformWith(() => ({ events_url: EVENTS_URL, subprotocol_auth: true }));
    const { ev, opened, factory } = recording(false);
    const hub = new EventHub(new Api('com_test', BASE), factory);
    try {
      hub.open('vm-1');
      await until('the first connection', () => ev.sockets.length === 1);
      expect(opened[0]).toEqual({ url: EVENTS_URL, protocols: undefined, argc: 1 });
    } finally {
      hub.closeAll();
    }
  });

  it('opens a URL with no token with the credential from vnc.token', async () => {
    for (const url of [BARE_URL, `${BARE_URL}?token=stale`]) {
      restore = platformWith(() => ({
        events_url: url,
        token: CREDENTIAL,
        subprotocol_auth: true,
      }));
      const { ev, opened, factory } = recording(true);
      const hub = new EventHub(new Api('com_test', BASE), factory);
      try {
        hub.open('vm-1');
        await until('the first connection', () => ev.sockets.length === 1);
        expect(opened[0]).toEqual({
          url: BARE_URL,
          protocols: ['mandala.v1', authSubprotocol(CREDENTIAL)],
          argc: 2,
        });
      } finally {
        hub.closeAll();
        restore();
        restore = undefined;
      }
    }
  });

  it('puts the same on the wire whether or not the URL carries the token', async () => {
    const wire: Opened[] = [];
    for (const url of [EVENTS_URL, BARE_URL]) {
      restore = platformWith(() => ({
        events_url: url,
        token: CREDENTIAL,
        subprotocol_auth: true,
      }));
      const { ev, opened, factory } = recording(true);
      const hub = new EventHub(new Api('com_test', BASE), factory);
      try {
        hub.open('vm-1');
        await until('the first connection', () => ev.sockets.length === 1);
        wire.push(opened[0] as Opened);
      } finally {
        hub.closeAll();
        restore();
        restore = undefined;
      }
    }
    expect(wire[0]).toEqual(wire[1]);
  });

  it('calls an unmarked factory with the URL alone even when it has no token', async () => {
    restore = platformWith(() => ({
      events_url: BARE_URL,
      token: CREDENTIAL,
      subprotocol_auth: true,
    }));
    const { ev, opened, factory } = recording(false);
    const hub = new EventHub(new Api('com_test', BASE), factory);
    try {
      hub.open('vm-1');
      await until('the first connection', () => ev.sockets.length === 1);
      expect(opened[0]).toEqual({ url: BARE_URL, protocols: undefined, argc: 1 });
    } finally {
      hub.closeAll();
    }
  });

  it('opens a URL with no token as given when the flag is absent', async () => {
    restore = platformWith(() => ({ events_url: BARE_URL, token: CREDENTIAL }));
    const { ev, opened, factory } = recording(true);
    const hub = new EventHub(new Api('com_test', BASE), factory);
    try {
      hub.open('vm-1');
      await until('the first connection', () => ev.sockets.length === 1);
      expect(opened[0]).toEqual({ url: BARE_URL, protocols: undefined, argc: 1 });
    } finally {
      hub.closeAll();
    }
  });

  it('reads the flag again on every connection', async () => {
    // A computer that moves to a host without the subprotocol form must be
    // reached over the URL form on the next connection.
    let offered = true;
    restore = platformWith(() => ({
      events_url: EVENTS_URL,
      ...(offered ? { subprotocol_auth: true } : {}),
    }));
    const { ev, opened, factory } = recording(true);
    const hub = new EventHub(new Api('com_test', BASE), factory);
    try {
      hub.open('vm-1');
      await until('the first connection', () => ev.sockets.length === 1 && ev.sockets[0].greeted);
      expect(opened[0].argc).toBe(2);
      offered = false;
      ev.sockets[0].close();
      await until('a reconnect', () => ev.sockets.length === 2);
      expect(opened[1].argc).toBe(1);
      const url = new URL(opened[1].url);
      expect(url.searchParams.get('token')).toBe(CREDENTIAL);
      expect(url.searchParams.get('since')).toBe('cur-0');
    } finally {
      hub.closeAll();
    }
  });

  it.each([EVENTS_URL, BARE_URL])(
    'prints neither the credential nor its subprotocol entry (%#)',
    async (eventsUrl) => {
      restore = platformWith(() => ({
        events_url: eventsUrl,
        token: CREDENTIAL,
        subprotocol_auth: true,
      }));
      const { ev, factory } = recording(true);
      const written: string[] = [];
      const spies = [
        vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
          written.push(String(chunk));
          return true;
        }),
        ...(['log', 'error', 'warn', 'info', 'debug'] as const).map((m) =>
          vi.spyOn(console, m).mockImplementation((...a: unknown[]) => {
            written.push(a.map(String).join(' '));
          }),
        ),
      ];
      const { call, close } = await connect({ webSocket: factory });
      try {
        const first = await call('poll_events');
        await until('the connection', () => ev.sockets.length === 1 && ev.sockets[0].greeted);
        const second = await call('poll_events');
        const entry = authSubprotocol(CREDENTIAL);
        const encoded = entry.slice('mandala.auth.'.length);
        for (const out of [
          JSON.stringify(first),
          JSON.stringify(second),
          textOf(second),
          ...written,
        ]) {
          expect(out).not.toContain(CREDENTIAL);
          expect(out).not.toContain(entry);
          expect(out).not.toContain(encoded);
        }
      } finally {
        await close();
        for (const s of spies) s.mockRestore();
      }
    },
  );
});

describe('the default socket', () => {
  it('says it carries protocols, and offers them in the handshake', async () => {
    expect(defaultEventSocket.acceptsProtocols).toBe(true);
    // A real upgrade over loopback, because the point is what undici puts on
    // the wire: the offered list in Sec-WebSocket-Protocol, no token in the
    // request line.
    const seen: { url?: string; protocol?: string } = {};
    const server = createHttpServer();
    server.on('upgrade', (req: IncomingMessage, sock: Duplex) => {
      seen.url = req.url;
      seen.protocol = req.headers['sec-websocket-protocol'] as string | undefined;
      const accept = createHash('sha1')
        .update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest('base64');
      sock.write(
        'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
          `Sec-WebSocket-Accept: ${accept}\r\nSec-WebSocket-Protocol: ${EVENT_SUBPROTOCOL}\r\n\r\n`,
      );
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    try {
      const how = socketTarget(
        new URL(`ws://127.0.0.1:${port}/events?token=${CREDENTIAL}&since=c1`),
        true,
        defaultEventSocket,
      );
      const socket = defaultEventSocket(how.url, how.protocols);
      await new Promise<void>((resolve, reject) => {
        socket.addEventListener('open', () => resolve());
        socket.addEventListener('error', () => reject(new Error('handshake failed')));
      });
      socket.close();
      expect(seen.url).toBe('/events?since=c1');
      expect(seen.protocol?.split(',').map((p) => p.trim())).toEqual([
        'mandala.v1',
        authSubprotocol(CREDENTIAL),
      ]);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});
