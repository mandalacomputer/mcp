import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { type AddressInfo, createServer as createSocketServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  Api,
  causes,
  filenameFrom,
  PLATFORM_BODY_TIMEOUT_MS,
  PLATFORM_DISPATCHER,
  PLATFORM_HEADERS_TIMEOUT_MS,
  platformFetch,
} from '../src/api.js';
import {
  isEntrypoint,
  lifecycleEnabled,
  parse,
  port,
  str,
  wantsHelp,
  wantsVersion,
} from '../src/cli.js';
import {
  APIError,
  CancelledError,
  ConflictError,
  ConnectivityError,
  ConnectivityInterruptedError,
  errorForStatus,
  GatewayTimeoutError,
  isTransient,
  isTransientForPoll,
  MandalaError,
  OriginResponseError,
  OriginTLSError,
  OriginUnreachableError,
  platformSaid,
  RangeNotSatisfiableError,
  RateLimitError,
  RedirectError,
  reasonAdvice,
  reasonKind,
  UNCLASSIFIED_CONFLICT_ADVICE,
  UnavailableError,
} from '../src/errors.js';
import { EventHub, MAX_BUFFERED } from '../src/events.js';
import { failed, MAX_INLINE_IMAGE_BYTES, unwrapComputer } from '../src/format.js';
import { hostSpellings, isLoopbackHost } from '../src/http.js';
import {
  CancelledError as PublicCancelledError,
  ConnectivityError as PublicConnectivityError,
  ConnectivityInterruptedError as PublicConnectivityInterruptedError,
  GatewayTimeoutError as PublicGatewayTimeoutError,
  OriginResponseError as PublicOriginResponseError,
  OriginTLSError as PublicOriginTLSError,
  OriginUnreachableError as PublicOriginUnreachableError,
  RangeNotSatisfiableError as PublicRangeNotSatisfiableError,
  RateLimitError as PublicRateLimitError,
  reasonKind as publicReasonKind,
} from '../src/index.js';
import * as P from '../src/paths.js';
import { windowBody } from '../src/paths.js';
import { SERVER_VERSION } from '../src/server.js';
import { Session } from '../src/session.js';
import { BASE, connect, download, FakeSocket, fakeEvents, installFakePlatform } from './harness.js';

/** Everything a tool said, as one string. */
const said = (res: CallToolResult) =>
  res.content.map((c) => ('text' in c ? c.text : '')).join('\n');

// --- latest adversarial review -------------------------------------------

describe('platform response deadlines', () => {
  it("gives a 300-second exec slack beyond undici's old 300-second header race", async () => {
    const real = globalThis.fetch;
    let dispatcher: unknown;
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      dispatcher = (init as RequestInit & { dispatcher?: unknown })?.dispatcher;
      return new Response('{}', {
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;
    try {
      await new Api('com_test', BASE).json('GET', 'computers');
      expect(PLATFORM_HEADERS_TIMEOUT_MS).toBeGreaterThan(300_000);
      expect(PLATFORM_BODY_TIMEOUT_MS).toBe(0);
      expect(dispatcher).toBeTruthy();
    } finally {
      globalThis.fetch = real;
    }
  });

  /**
   * Two undicis, and the Agent above belongs to only one of them.
   *
   * The dispatcher is an Agent from the `undici` PACKAGE; Node's built-in fetch
   * is a different COPY of undici, the one bundled with the runtime. Handing
   * one's Agent to the other's fetch works only while the two agree on an
   * internal handler interface, and they have stopped: Node 26 bundles undici
   * 8.9, whose fetch rejects an undici 6 Agent with `invalid onError method`.
   * The Api class wraps that as "could not reach app.mandala.computer", so on
   * Node 26 every call this server made reported the platform as down before a
   * packet was sent — and no test could see it, because every test in this repo
   * stands its own function in `globalThis.fetch` and never reaches the built-in
   * one at all.
   *
   * No version bump reaches it either: npm's newest undici is 7.x against the
   * runtime's 8.x, and a dependency chosen to match Node 26 would mismatch the
   * Node 20 `engines` still admits. So the pin is the shape of the fix rather
   * than a request — the untouched global is NOT what a platform request goes
   * through, and a replaced one is.
   */
  it('does not hand the undici package’s Agent to the runtime’s own fetch', () => {
    const real = globalThis.fetch;
    try {
      // Nothing has replaced it: the request goes through undici's own fetch,
      // which is the only one that understands the Agent it is given.
      expect(platformFetch()).not.toBe(globalThis.fetch);
      // And a replacement is honoured — which is what every stub in this file
      // relies on, and what an embedder installing an instrumented fetch means.
      const stub = (async () => new Response('{}')) as typeof fetch;
      globalThis.fetch = stub;
      expect(platformFetch()).toBe(stub);
    } finally {
      globalThis.fetch = real;
    }
  });
});

describe('capped download truthfulness', () => {
  it('does not call a short EOF truncated merely because Content-Length claimed more', async () => {
    const real = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(new Uint8Array([1, 2, 3]), {
        headers: { 'Content-Type': 'text/plain', 'Content-Length': '100' },
      })) as typeof fetch;
    try {
      const file = await new Api('com_test', BASE).bytes('GET', 'files', {}, 5);
      expect([...file.bytes]).toEqual([1, 2, 3]);
      expect(file.truncated).toBe(false);
      expect(file.totalBytes).toBe(3);
    } finally {
      globalThis.fetch = real;
    }
  });
});

describe('agent stream media types and payloads', () => {
  it('names a successful non-SSE response as a content-type mismatch', async () => {
    const real = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response('<html>sign in</html>', {
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      })) as typeof fetch;
    try {
      const consume = async () => {
        for await (const _event of new Api('com_test', BASE).sse('POST', 'agent')) {
          // The content type is rejected before any event can be read.
        }
      };
      await expect(consume()).rejects.toThrow(/expected text\/event-stream.*text\/html/i);
    } finally {
      globalThis.fetch = real;
    }
  });

  it('skips null step and done events without aborting a later valid result', async () => {
    const real = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        'event: step\ndata: null\n\n' +
          'event: done\ndata: null\n\n' +
          'event: step\ndata: {"n":1,"detail":"clicked"}\n\n' +
          'event: done\ndata: {"stop":"end_turn","text":"Done"}\n\n',
        { headers: { 'Content-Type': 'text/event-stream' } },
      )) as typeof fetch;
    try {
      const { call, close } = await connect({ modelKey: 'sk-test' });
      const res = await call('run_agent', { prompt: 'finish' });
      expect(res.isError).toBeFalsy();
      expect(said(res)).toMatch(/finished/);
      expect(said(res)).toMatch(/clicked/);
      await close();
    } finally {
      globalThis.fetch = real;
    }
  });

  it('keeps step and done frames separated by mixed legal line endings', async () => {
    const real = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        'event: step\ndata: {"n":1,"detail":"clicked"}\n\r' +
          'event: done\r\ndata: {"stop":"end_turn","text":"Done"}\r\n\r',
        { headers: { 'Content-Type': 'text/event-stream' } },
      )) as typeof fetch;
    try {
      const { call, close } = await connect({ modelKey: 'sk-test' });
      const res = await call('run_agent', { prompt: 'finish' });
      expect(res.isError).toBeFalsy();
      expect(said(res)).toMatch(/finished/);
      expect(said(res)).toMatch(/clicked/);
      await close();
    } finally {
      globalThis.fetch = real;
    }
  });
});

describe('explicit lifecycle flags', () => {
  it('reads the usual spellings of yes, not only the digit', () => {
    // `=== '1'` meant MANDALA_NO_LIFECYCLE=true left every lifecycle tool
    // registered on a server whose operator had just said to withhold them. The
    // vocabulary is the mirror of the FALSEY set the `--http=` parser already
    // uses, rather than a second one invented here (OPL-4506).
    for (const yes of ['1', 'true', 'yes', 'on', 'TRUE', ' On ']) {
      expect(lifecycleEnabled(parse([]), yes), yes).toBe(false);
    }
    for (const no of ['0', 'false', 'no', 'off', 'OFF', undefined]) {
      expect(lifecycleEnabled(parse([]), no), String(no)).toBe(true);
    }
  });

  it('refuses a spelling it does not know rather than reading it as off', () => {
    // The direction matters because this is a safety control. Read as "off", a
    // typo leaves create_computer and delete_computer registered on a server
    // whose operator believes they are gone, and says nothing about it. A
    // deliberate `MANDALA_NO_LIFECYCLE=ture` is not a thing anybody types.
    expect(() => lifecycleEnabled(parse([]), 'ture')).toThrow(/not a yes or a no/);
    expect(() => lifecycleEnabled(parse([]), '2')).toThrow(/MANDALA_NO_LIFECYCLE=2/);
    // And the message says both halves of the vocabulary, since being told only
    // that the value is wrong leaves the reader guessing at the right one.
    expect(() => lifecycleEnabled(parse([]), 'maybe')).toThrow(/true, 1, yes, on/);
    expect(() => lifecycleEnabled(parse([]), 'maybe')).toThrow(/false, 0, no, off/);
  });

  it('treats a set-but-empty variable as unset rather than refusing it', () => {
    // `FOO=` is the ordinary shape of an unset value in a compose file, and it
    // is what plugin.json's `${MANDALA_NO_LIFECYCLE:-}` expands to. `env` folds
    // it away before the parser sees it, but `lifecycleEnabled` takes the value
    // as a parameter, so the guard belongs where the refusal is.
    expect(lifecycleEnabled(parse([]), '')).toBe(true);
    expect(lifecycleEnabled(parse([]), '   ')).toBe(true);
  });

  it('reports a misspelled variable even when a flag overrides it', () => {
    // Precedence and validation are separable, and conflating them reintroduces
    // the silence. An operator who set MANDALA_NO_LIFECYCLE=ture meaning to
    // withhold the tools, under a launcher that also passes --no-lifecycle=false,
    // would otherwise be told nothing and get them.
    expect(() => lifecycleEnabled(parse(['--no-lifecycle=false']), 'ture')).toThrow(
      /not a yes or a no/,
    );
    expect(() => lifecycleEnabled(parse(['--no-lifecycle']), 'ture')).toThrow(/not a yes or a no/);
  });

  it('still lets a present flag decide against any environment spelling', () => {
    // Widening the variable does not introduce a precedence question: presence
    // of the flag was already what settled it, and this pins that the wider
    // vocabulary did not quietly change which side wins.
    for (const yes of ['1', 'true', 'yes', 'on']) {
      expect(lifecycleEnabled(parse(['--no-lifecycle=false']), yes), yes).toBe(true);
    }
    for (const no of ['0', 'false', 'off', undefined]) {
      expect(lifecycleEnabled(parse(['--no-lifecycle']), no), String(no)).toBe(false);
    }
  });

  it('lets --no-lifecycle=false override a disabling environment value', () => {
    expect(lifecycleEnabled(parse(['--no-lifecycle=false']), '1')).toBe(true);
    expect(lifecycleEnabled(parse([]), '1')).toBe(false);
    expect(lifecycleEnabled(parse(['--no-lifecycle']), undefined)).toBe(false);
  });
});

describe('empty image files', () => {
  it('refuses zero bytes instead of emitting invalid MCP image content', async () => {
    const real = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(new Uint8Array(), {
        headers: { 'Content-Type': 'image/png' },
      })) as typeof fetch;
    try {
      const { call, close } = await connect();
      const res = await call('read_file', { path: '/tmp/empty.png' });
      expect(res.isError).toBe(true);
      expect(res.content.some((item) => item.type === 'image')).toBe(false);
      expect(said(res)).toMatch(/empty image\/png/i);
      await close();
    } finally {
      globalThis.fetch = real;
    }
  });
});

describe('wait deadlines under wall-clock changes', () => {
  it('stops on its monotonic timeout even when Date.now moves backward', async () => {
    const realFetch = globalThis.fetch;
    const realNow = Date.now;
    globalThis.fetch = ((_input: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        const fail = () => {
          const err = new Error('This operation was aborted');
          err.name = 'AbortError';
          reject(err);
        };
        if (init?.signal?.aborted) fail();
        else init?.signal?.addEventListener('abort', fail, { once: true });
      })) as typeof fetch;
    Date.now = () => 1;
    try {
      const { call, close } = await connect();
      const res = await call('wait_for_computer', { timeout_s: 5 });
      expect(res.isError).toBe(true);
      expect(said(res)).toMatch(/Gave up after 5s/);
      await close();
    } finally {
      Date.now = realNow;
      globalThis.fetch = realFetch;
    }
  }, 15_000);
});

/**
 * One test per bug an adversarial review found and this repo then fixed.
 *
 * Kept together rather than filed by subject, because what they have in common
 * is not a module — it is that each one passed review, shipped, and was wrong
 * anyway. The comment on each says what the code used to do.
 */

describe('argv parsing', () => {
  it('keeps a value that contains an equals sign', () => {
    // `split('=', 2)` truncates rather than splits: the limit discards the
    // remainder instead of keeping it, so the key silently became `com_a`.
    expect(parse(['--key=com_a=b'])).toEqual({ key: 'com_a=b' });
    expect(parse(['--base-url=https://h/v1?a=b'])).toEqual({
      'base-url': 'https://h/v1?a=b',
    });
  });

  it('still takes a separate value, and a bare flag as true', () => {
    expect(parse(['--port', '3000'])).toEqual({ port: '3000' });
    expect(parse(['--http'])).toEqual({ http: true });
  });

  it('rejects unknown long flags instead of silently ignoring them', () => {
    expect(() => parse(['--computer-id', 'vm-1'])).toThrow(/unknown flag.*--computer-id/i);
    expect(() => parse(['--api-key=com_test'])).toThrow(/unknown flag.*--api-key/i);
    expect(() => parse(['--api-key=com_test'])).toThrow(/--computer.*--key/);
  });
});

describe('a computer that would not boot', () => {
  it('keeps a start_error the platform nested with the computer', () => {
    // The outer value was written unconditionally, so a nested reason was
    // replaced with `undefined` — losing the only account of why a machine
    // that exists and is billable never came up.
    expect(
      unwrapComputer({
        computer: { id: 'vm-1', start_error: 'no host capacity' },
      }),
    ).toEqual({
      id: 'vm-1',
      start_error: 'no host capacity',
    });
  });

  it('still prefers the sibling form the SDK flattens', () => {
    expect(unwrapComputer({ computer: { id: 'vm-1' }, start_error: 'boom' }).start_error).toBe(
      'boom',
    );
  });
});

describe('window actions', () => {
  it('refuses half a coordinate instead of sending it', () => {
    // A move with only x went to the platform as a partial body. The window
    // manager places the frame where it likes, so the result of that does not
    // look like an error — it looks like the usual approximation.
    expect(() => windowBody({ action: 'move', x: 5 })).toThrow(/both x and y/);
    expect(() => windowBody({ action: 'resize' })).toThrow(/both width and height/);
    expect(() => windowBody({ action: 'resize', width: 7 })).toThrow(/both width and height/);
  });

  it('leaves the actions that take no geometry alone', () => {
    expect(windowBody({ action: 'focus' })).toEqual({ action: 'focus' });
    expect(windowBody({ action: 'move', x: 5, y: 6 })).toEqual({
      action: 'move',
      x: 5,
      y: 6,
    });
  });

  it('does not forward geometry that belongs to another action', () => {
    expect(windowBody({ action: 'close', x: 5, y: 6, width: 7, height: 8 })).toEqual({
      action: 'close',
    });
    expect(windowBody({ action: 'move', x: 5, y: 6, width: 7, height: 8 })).toEqual({
      action: 'move',
      x: 5,
      y: 6,
    });
    expect(windowBody({ action: 'resize', x: 5, y: 6, width: 7, height: 8 })).toEqual({
      action: 'resize',
      width: 7,
      height: 8,
    });
  });
});

describe('an empty body from a route that should have answered', () => {
  let real: typeof globalThis.fetch;
  beforeEach(() => {
    real = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = real;
  });

  it('is a named failure, not undefined cast to the expected type', async () => {
    // `as T` handed every caller `undefined` typed as present. What a caller
    // did with it was either `text: undefined` — not a valid tool result, so
    // the client rejected the whole call — or a TypeError reading a field.
    globalThis.fetch = (async () => new Response(null, { status: 204 })) as typeof fetch;
    const api = new Api('com_test', BASE);
    await expect(api.json('GET', 'templates')).rejects.toThrow(/empty body/);
  });

  it('is an ordinary answer on the routes that may legitimately be silent', async () => {
    globalThis.fetch = (async () => new Response(null, { status: 204 })) as typeof fetch;
    const api = new Api('com_test', BASE);
    await expect(api.send('DELETE', 'snapshots/snap-1')).resolves.toBeUndefined();
  });

  it('rejects JSON null on a route that must answer', async () => {
    globalThis.fetch = (async () =>
      new Response('null', {
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;
    const api = new Api('com_test', BASE);
    await expect(api.json('GET', 'computers/vm-1')).rejects.toThrow(/JSON null/);
  });
});

describe('a desktop link the platform did not send', () => {
  let real: typeof globalThis.fetch;
  beforeEach(() => {
    real = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = real;
  });

  it('is said in words, not printed as an empty object', async () => {
    // `JSON.stringify` drops an undefined value rather than recording it, so a
    // vnc object without the requested key produced `{}` underneath a sentence
    // promising full control of the machine.
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          id: 'vm-1',
          status: 'running',
          vnc: { view_url: 'wss://v' },
        }),
        {
          headers: { 'Content-Type': 'application/json' },
        },
      )) as typeof fetch;

    const { call, close } = await connect();
    const res = await call('get_desktop_url', { control: true });
    const said = res.content.map((c) => ('text' in c ? c.text : '')).join('\n');
    expect(said).not.toContain('{}');
    expect(said).toMatch(/no control URL/i);
    await close();
  });
});

describe('refusals this server decides on its own', () => {
  let platform: ReturnType<typeof installFakePlatform>;
  beforeEach(() => {
    platform = installFakePlatform();
  });
  afterEach(() => platform.restore());

  // Every one of these used to come back as a successful tool call carrying a
  // sentence of bad news, which a caller reading isError could not tell from a
  // step that worked.
  it.each([
    ['update_computer', {}],
    // A right double click was refused here until OPL-5472 gave every button a
    // repeat count; a count past the platform's ten is what is refused now.
    ['click', { count: 11 }],
    ['write_file', { path: '/a', content: '!!!!', encoding: 'base64' }],
    ['snapshot_schedule', { set: { enabled: true, hour: 3 }, clear: true }],
  ])('%s says isError when it refuses', async (tool, args) => {
    const { call, close } = await connect();
    const res = await call(tool, args);
    expect(res.isError, `${tool} reported a refusal as a success`).toBe(true);
    await close();
  });

  it('does not clear a schedule that was sent alongside a set', async () => {
    const { call, close } = await connect();
    await call('snapshot_schedule', {
      set: { enabled: true, hour: 3 },
      clear: true,
    });
    expect(platform.calls.filter((c) => c.method === 'DELETE')).toHaveLength(0);
    await close();
  });
});

describe('the guard that decides this file is the program', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mcp-entry-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('recognises the module when argv[1] is a symlink to it', () => {
    // How the published binary is always started: npm writes
    // node_modules/.bin/mandala-computer-mcp as a symlink to dist/cli.js, Node
    // resolves the ESM entry through it and leaves argv[1] as the link. The
    // raw URL comparison never matched, so the installed command exited 0
    // having started no server and said nothing.
    const real = join(dir, 'cli.js');
    const link = join(dir, 'mandala-computer-mcp');
    writeFileSync(real, '');
    symlinkSync(real, link);

    // What Node puts in import.meta.url: the module path with every symlink
    // resolved, which on macOS includes /var itself.
    const moduleUrl = pathToFileURL(realpathSync(real)).href;
    expect(isEntrypoint(moduleUrl, link)).toBe(true);
    expect(isEntrypoint(moduleUrl, real)).toBe(true);
  });

  it('still says no to an import, and to an argv[1] that is not there', () => {
    const real = join(dir, 'cli.js');
    writeFileSync(real, '');
    const moduleUrl = pathToFileURL(realpathSync(real)).href;
    expect(isEntrypoint(pathToFileURL(join(realpathSync(dir), 'other.js')).href, real)).toBe(false);
    expect(isEntrypoint(moduleUrl, undefined)).toBe(false);
    expect(isEntrypoint(moduleUrl, join(dir, 'gone.js'))).toBe(false);
  });
});

describe('a 204 from a route a tool calls', () => {
  let real: typeof globalThis.fetch;
  beforeEach(() => {
    real = globalThis.fetch;
    globalThis.fetch = (async () => new Response(null, { status: 204 })) as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = real;
  });

  it('never leaves cursor_position emitting text: undefined', async () => {
    // The shared input `post` was moved to `send`, which may resolve to
    // undefined — and `JSON.stringify(undefined)` is undefined, not a string,
    // which is the invalid content the json/send split existed to abolish. A
    // route that must answer says so, and its silence is reported as a failure
    // that names the route.
    const { call, close } = await connect();
    const res = await call('cursor_position');
    for (const c of res.content) if (c.type === 'text') expect(typeof c.text).toBe('string');
    expect(res.isError).toBe(true);
    expect(res.content.map((c) => ('text' in c ? c.text : '')).join('\n')).toMatch(/empty body/);
    await close();
  });

  it('is how a DELETE ordinarily answers, so exec_kill reports the kill', async () => {
    // `json` on the DELETE turned a kill that had in fact worked into an
    // error, sending the model back at a pid that no longer existed.
    const { call, close } = await connect();
    const res = await call('exec_kill', { pid: 4242 });
    expect(res.isError).toBeFalsy();
    expect(res.content.map((c) => ('text' in c ? c.text : '')).join('\n')).toContain(
      'Killed pid 4242',
    );
    await close();
  });
});

// --- round three ----------------------------------------------------------
//
// The same rule as everything above: one test per bug that passed review,
// shipped, and was wrong anyway. The comment says what the code used to do.

describe('an id that is not an id', () => {
  it('refuses a dot segment instead of encoding it into a different route', () => {
    // `encodeURIComponent` leaves `.` alone, so `..` survived it byte for byte
    // and `new URL` then resolved the segment away: `computers/../exec` became
    // `/api/v1/exec` — a route the tool never asked for, reached with the
    // caller's key.
    expect(() => P.computer('..')).toThrow(/must not be/);
    expect(() => P.computer('.')).toThrow(/must not be/);
    expect(() => P.computer('  ')).toThrow(/must not be empty/);
    expect(() => P.computer('a/b')).toThrow(/slash/);
    expect(() => P.snapshot('..')).toThrow(/must not be/);
    expect(() => P.window_('vm-1', '..')).toThrow(/must not be/);
  });

  it('normalises to nothing once the refusal is in place', () => {
    // The property that made it a bug, pinned: this path, resolved against the
    // base URL, is not the path it looks like.
    expect(new URL(`${BASE}/computers/../exec`).pathname).toBe('/api/v1/exec');
  });

  it('leaves an ordinary id alone', () => {
    expect(P.computer('vm-1')).toBe('computers/vm-1');
    expect(P.computerAction('vm-1', 'exec')).toBe('computers/vm-1/exec');
    expect(P.snapshot('snap-1')).toBe('snapshots/snap-1');
    // Still encoded, just checked first.
    expect(P.computer('a b')).toBe('computers/a%20b');
  });
});

describe('a flag given without a value', () => {
  it('is refused by name rather than cast to a string', () => {
    // `parse` yields the boolean `true` for a valueless flag, and every one of
    // these was `as string`. `--key` bare reached the platform as
    // `Authorization: Bearer true`; `--base-url` bare threw a TypeError from
    // inside String.prototype.replace naming neither the flag nor the mistake.
    expect(() => str(true, 'key')).toThrow(/--key needs a value/);
    expect(() => str(true, 'base-url')).toThrow(/--base-url needs a value/);
    expect(str('com_abc', 'key')).toBe('com_abc');
    expect(str(undefined, 'key')).toBeUndefined();
  });
});

describe('PORT set to an empty string', () => {
  const saved = process.env.PORT;
  afterEach(() => {
    if (saved === undefined) delete process.env.PORT;
    else process.env.PORT = saved;
  });

  it('falls through to the default instead of binding a random port', () => {
    // `??` only skips null and undefined, so a set-but-empty PORT passed it
    // intact — and `Number('')` is 0, which passes every range check and means
    // "any free port". A server asked for 3000 bound something random.
    process.env.PORT = '';
    expect(port(undefined)).toBe(3000);
    process.env.PORT = '  ';
    expect(port(undefined)).toBe(3000);
    process.env.PORT = '8080';
    expect(port(undefined)).toBe(8080);
    // 0 still means "any free port" when it is asked for on purpose.
    expect(port('0')).toBe(0);
  });

  it('refuses hex and scientific notation rather than binding the coerced port', () => {
    // `Number('0x12')` is 18 and `Number('1e3')` is 1000; both used to pass
    // Number.isInteger and the 0–65535 range (adversarial review, OPL-4314).
    expect(() => port('0x12')).toThrow(/not a port number/);
    expect(() => port('1e3')).toThrow(/not a port number/);
    expect(port('3000')).toBe(3000);
  });
});

describe('the version a user quotes in a bug report', () => {
  it('is the one the server reports over the protocol', () => {
    // Printed from a literal in cli.ts, a second in server.ts and a third in
    // package.json. Three copies drift silently, and --version is the one that
    // must never lie.
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      version: string;
    };
    expect(SERVER_VERSION).toBe(pkg.version);
  });

  it('is the one the Claude Code plugin declares', () => {
    // A fourth copy (OPL-3914), and a fifth beside it: the plugin manifest
    // starts `npx -y mandala-computer-mcp@<version>`, pinned (OPL-6081) so a
    // plugin installs the server its skill was written against rather than
    // whatever npm's latest is. Both have to move with the rest.
    //
    // Under plugin/ and not at the root, because a marketplace entry's `source`
    // is the directory Claude Code copies into its plugin cache — and copying
    // the root copies this whole repository, node_modules and dist included,
    // into a plugin that starts the server from npm and reads none of it.
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      version: string;
    };
    const plugin = JSON.parse(
      readFileSync(new URL('../plugin/.claude-plugin/plugin.json', import.meta.url), 'utf8'),
    ) as {
      version: string;
      mcpServers: Record<string, { command: string; args: string[] }>;
    };
    expect(plugin.version).toBe(pkg.version);
    // And it starts the package this repository publishes, not a path.
    expect(plugin.mcpServers.mandala.command).toBe('npx');
    expect(plugin.mcpServers.mandala.args).toEqual(['-y', `mandala-computer-mcp@${pkg.version}`]);
  });

  it('is the one the MCP Registry entry names, twice', () => {
    // Checked by the release workflow at tag time too; here so a bump that
    // misses server.json fails on the branch rather than on the tag (OPL-6081).
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      version: string;
    };
    const entry = JSON.parse(readFileSync(new URL('../server.json', import.meta.url), 'utf8')) as {
      version: string;
      packages: { identifier: string; version: string }[];
    };
    expect(entry.version).toBe(pkg.version);
    expect(entry.packages[0]?.identifier).toBe('mandala-computer-mcp');
    expect(entry.packages[0]?.version).toBe(pkg.version);
  });
});

describe('a Content-Disposition this server did not expect', () => {
  it('reads a filename* in any charset, not only UTF-8', () => {
    // Matching only the UTF-8 spelling meant an ISO-8859-1 filename was read
    // by neither branch — the plain form cannot match it, since there is no
    // `filename=` in it — so a download the platform had named arrived unnamed.
    expect(filenameFrom("attachment; filename*=ISO-8859-1''report.txt")).toBe('report.txt');
    expect(filenameFrom("attachment; filename*=ISO-8859-1''a%20b.txt")).toBe('a b.txt');
    // A byte that is not valid UTF-8 keeps its raw spelling rather than
    // throwing — a download whose bytes arrived intact is not a failure over
    // the label on it. What matters is that it is no longer `undefined`.
    expect(filenameFrom("attachment; filename*=ISO-8859-1''caf%E9.txt")).toBe('caf%E9.txt');
    expect(filenameFrom("attachment; filename*=UTF-8''a%20b.txt")).toBe('a b.txt');
    expect(filenameFrom('attachment; filename="plain.txt"')).toBe('plain.txt');
    expect(filenameFrom(null)).toBeUndefined();
  });
});

describe('bodies the platform is not supposed to send', () => {
  let real: typeof globalThis.fetch;
  beforeEach(() => {
    real = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = real;
  });

  const answer = (v: unknown, headers: Record<string, string> = {}) => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify(v), {
        headers: { 'Content-Type': 'application/json', ...headers },
      })) as typeof fetch;
  };

  it('does not read a listing that is not a list as an empty account', async () => {
    // `listing<unknown[]>` is a claim, not a guarantee. An object body made
    // `list.length` undefined, which read as "no computers on this account
    // yet, create one" — the duplicate-create the partial-listing logic exists
    // to prevent, arrived at from the other side.
    answer({ items: [], next: null });
    const { call, close } = await connect();
    const res = await call('list_computers');
    expect(res.isError).toBe(true);
    expect(said(res)).not.toMatch(/No computers on this account yet/);
    await close();
  });

  it('returns the image preparation token without replaying a create', async () => {
    let requests = 0;
    globalThis.fetch = (async () => {
      requests++;
      return new Response(
        JSON.stringify({
          error: 'preparing',
          code: 'template_image_preparing',
          template_transfer: 'prepare-token',
        }),
        { status: 409, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;
    const { call, close } = await connect();
    const res = await call('create_computer', { template: 'acc-1/tool@1.0.0' });
    expect(res.isError).toBe(true);
    expect(said(res)).toContain('prepare-token');
    expect(said(res)).toContain('No computer has been created');
    expect(requests).toBe(1);
    await close();
  });

  it('does not report a create with no id as selected', async () => {
    // The bind was conditional on `c.id` and the sentence was not, so a
    // response without one left the session pointing at whatever it held
    // before while claiming the new machine was selected.
    answer({ name: 'desk', status: 'running' });
    const { call, close } = await connect();
    const res = await call('create_computer', { name: 'desk' });
    expect(res.isError).toBe(true);
    expect(said(res)).toMatch(/no id/i);
    await close();
  });

  it('does not tell the model to poll a pid it was never given', async () => {
    // "Started as pid undefined. Read its output with exec_poll" — an
    // instruction that cannot be followed, reported as a success, over a
    // command that is still running in the guest.
    answer({ started: true });
    const { call, close } = await connect();
    const res = await call('exec', { command: 'sleep 60', background: true });
    expect(res.isError).toBe(true);
    expect(said(res)).toMatch(/no pid/i);
    await close();
  });

  it('does not render a null exit code as the word null', async () => {
    // `!== undefined` admits null, which is the natural JSON encoding of "no
    // exit code yet" for a command that was killed or timed out.
    answer({ running: false, exit_code: null, timed_out: true });
    const { call, close } = await connect();
    const res = await call('exec', { command: 'true' });
    expect(said(res)).not.toMatch(/exit null/);
    await close();
  });

  it('keeps the parameters off an image mimeType', async () => {
    // The raw Content-Type went through as MCP image content's mimeType, which
    // takes a media type — a client matching on `image/png` renders nothing
    // for `image/png; charset=binary`.
    globalThis.fetch = (async () =>
      new Response(new Uint8Array([1, 2, 3]), {
        headers: { 'Content-Type': 'image/png; charset=binary' },
      })) as typeof fetch;
    const { call, close } = await connect();
    const res = await call('screenshot');
    const img = res.content.find((c) => c.type === 'image');
    expect(img && 'mimeType' in img ? img.mimeType : undefined).toBe('image/png');
    await close();
  });

  it('refuses a screenshot too large to put in a context', async () => {
    // read_file enforced this bound and screenshot walked straight past it, so
    // the cap sat on the smaller of the two paths that produce an image.
    let pulls = 0;
    let cancelled = false;
    globalThis.fetch = (async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            pulls++;
            if (pulls > 200) return controller.close();
            controller.enqueue(new Uint8Array(64 * 1024));
          },
          cancel() {
            cancelled = true;
          },
        }),
        { headers: { 'Content-Type': 'image/png' } },
      )) as typeof fetch;
    const { call, close } = await connect();
    const res = await call('screenshot');
    expect(res.isError).toBe(true);
    expect(res.content.some((c) => c.type === 'image')).toBe(false);
    expect(said(res)).toMatch(/width/);
    expect(cancelled).toBe(true);
    expect(pulls).toBeLessThan(200);
    await close();
  });
});

describe('a wait that never reached what it waited for', () => {
  let real: typeof globalThis.fetch;
  beforeEach(() => {
    real = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = real;
  });

  it('says isError on a build that failed', async () => {
    // Reported with `said`, so a caller reading isError could not tell a build
    // that will never resolve from a guest that answered. The file's own
    // `cancelled` helper had said why that was wrong since the beginning.
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          id: 'vm-1',
          status: 'build-failed',
          build: { source: 'x' },
        }),
        {
          headers: { 'Content-Type': 'application/json' },
        },
      )) as typeof fetch;
    const { call, close } = await connect();
    const res = await call('wait_for_computer', {
      until: 'running',
      timeout_s: 5,
    });
    expect(res.isError).toBe(true);
    await close();
  });

  it('says isError when the deadline passes', async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ id: 'vm-1', status: 'starting' }), {
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;
    const { call, close } = await connect();
    const res = await call('wait_for_computer', {
      until: 'running',
      timeout_s: 5,
    });
    expect(res.isError).toBe(true);
    expect(said(res)).toMatch(/Gave up/);
    await close();
    // The floor on timeout_s is 5s and the loop sleeps 2s between polls, so
    // this one genuinely takes longer than the default per-test budget.
  }, 15_000);
});

describe('a desktop link request that produced no link', () => {
  let real: typeof globalThis.fetch;
  beforeEach(() => {
    real = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = real;
  });

  it('says isError rather than reporting the absence as a success', async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ id: 'vm-1', status: 'stopped', running_ram_mb: 0 }), {
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;
    const { call, close } = await connect();
    const res = await call('get_desktop_url');
    expect(res.isError).toBe(true);
    await close();
  });
});

describe('an event stream with no boundary in it', () => {
  let real: typeof globalThis.fetch;
  beforeEach(() => {
    real = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = real;
  });

  it('is given up on rather than buffered forever', async () => {
    // The trim only runs when the separator matches, so a stream that never
    // sends a blank line was appended to until the process ran out of memory.
    const chunk = new TextEncoder().encode('data: '.concat('x'.repeat(1024 * 1024)));
    globalThis.fetch = (async () =>
      new Response(
        new ReadableStream({
          pull(controller) {
            controller.enqueue(chunk);
          },
        }),
        { headers: { 'Content-Type': 'text/event-stream' } },
      )) as typeof fetch;
    const api = new Api('com_test', BASE);
    await expect(async () => {
      for await (const _ of api.sse('POST', 'computers/vm-1/agent')) {
        // The stream never yields an event; the bound is what ends this.
      }
    }).rejects.toThrow(/no event boundary/);
  });

  it('still strips exactly the one leading space the spec strips', async () => {
    // `trimStart()` took every leading space and tab. Whitespace inside a data
    // field is payload the moment an event carries text rather than JSON.
    globalThis.fetch = (async () =>
      new Response('event: step\ndata:   two spaces kept\n\n', {
        headers: { 'Content-Type': 'text/event-stream' },
      })) as typeof fetch;
    const api = new Api('com_test', BASE);
    const seen = [];
    for await (const ev of api.sse('POST', 'computers/vm-1/agent')) seen.push(ev);
    expect(seen).toEqual([{ event: 'step', data: '  two spaces kept' }]);
  });
});

// --- round four -----------------------------------------------------------

describe('a Content-Disposition with a language tag', () => {
  it('reads the filename out of one', () => {
    // RFC 5987 writes the value as charset, language, then text, and the
    // language is ordinarily empty — so a regex demanding the two apostrophes
    // be adjacent matched only that ordinary case. `UTF-8'en'report.pdf` is as
    // legal as `UTF-8''report.pdf` and was read by neither branch, which is
    // the same unnamed download the last round set out to fix.
    expect(filenameFrom("attachment; filename*=UTF-8'en'report.pdf")).toBe('report.pdf');
    expect(filenameFrom("attachment; filename*=ISO-8859-1'de'a%20b.txt")).toBe('a b.txt');
    // And the empty-language form still works, since that is what the platform
    // actually sends.
    expect(filenameFrom("attachment; filename*=UTF-8''hello%20world.txt")).toBe('hello world.txt');
  });

  it('takes the name from a filename parameter, not from one that merely ends in it', () => {
    // Unanchored, the pattern matched the tail of any longer parameter name, so
    // a header carrying `x-filename=` — from a proxy, or an origin that is not
    // the platform — supplied the name a download is written under.
    expect(filenameFrom('inline; x-filename=q.txt')).toBeUndefined();
    expect(filenameFrom('attachment; myfilename=b.txt')).toBeUndefined();
    // The real parameter is still read when both are there, whichever is first.
    expect(filenameFrom('attachment; x-filename=q.txt; filename="real.txt"')).toBe('real.txt');
    expect(filenameFrom("inline; xfilename*=UTF-8''q.txt; filename=real.txt")).toBe('real.txt');
  });
});

describe('the classification of a refusal, for whoever is embedding this (OPL-4506)', () => {
  it('answers with how the refusal behaves, not with prose about it', () => {
    // The narrow half of the pair, and the one that is published. `reasonAdvice`
    // beside it is this server's sentences for a language model, rewritten
    // whenever a model reads one wrong; exporting those would make their wording
    // something this package versions. What an embedder needs does not move:
    // whether waiting can change the answer.
    expect(reasonKind('contention')).toBe('clears');
    expect(reasonKind('starting')).toBe('clears');
    expect(reasonKind('unavailable')).toBe('permanent');
    expect(reasonKind('unsupported')).toBe('permanent');
    // The platform's fifth word, and the first about the CALLER rather than about
    // a computer: the authority the request arrived with no longer holds
    // (OPL-4801/4826). Named rather than left to fall through — a 401 or a 403 is
    // none of the transient classes, so it already answered "not transient", and
    // the point of naming it is that a future status for this refusal cannot
    // quietly make it look replayable.
    expect(reasonKind('revoked')).toBe('permanent');
    // A resize of a running computer (platform OPL-5050): stopping it is the
    // fix, and waiting never is.
    expect(reasonKind('running')).toBe('permanent');
  });

  it('tells a model the refusal is about the caller when the status has no sentence', () => {
    // The formatter asks `statusAdvice` first, and the platform sends `revoked` on
    // 401 and 403, which both have sentences — so this clause is for a status those do
    // not cover. It exists so that a different status tomorrow still says the one
    // thing a model has to be told: this is about who is calling, not the computer.
    expect(reasonAdvice('revoked')).toMatch(
      /authority this server is calling with no longer holds/,
    );
    expect(reasonAdvice('revoked')).toMatch(/refused the same way/);
  });

  it('has no opinion about a word this version has not heard of', () => {
    // The platform's set is documented as open, and "absent means unclassified"
    // is its contract. Guessing at a new word is the mistake that contract
    // exists to prevent, so an unknown one is undefined rather than a default.
    expect(reasonKind('something-new')).toBeUndefined();
    expect(reasonKind(undefined)).toBeUndefined();
    expect(reasonKind('')).toBeUndefined();
  });

  it('is the same answer the retry predicate acts on', () => {
    // One source of truth: `isTransient` reads this classifier rather than the
    // sets directly, so what an embedder is told and what this server does
    // cannot drift into two answers.
    for (const reason of [
      'contention',
      'starting',
      'unavailable',
      'unsupported',
      'revoked',
      'running',
    ]) {
      const err = errorForStatus(409, 'refused', { reason });
      expect(err.reason, reason).toBe(reason);
      expect(isTransient(err), reason).toBe(reasonKind(reason) === 'clears');
    }
    // 409 above is the status that proves the WORD is answering for `revoked`: a
    // ConflictError is transient by class, so an unnamed word there says "send it
    // again" to a caller whose authority has gone.
    expect(isTransient(errorForStatus(409, 'refused', { reason: 'revoked' }))).toBe(false);
  });

  it('classifies the word, which is not the same as deciding a retry', () => {
    // The hazard the docstring warns about, kept honest here. `isTransient`
    // answers MoveRequiredError before it looks at `reason` (OPL-3775), so an
    // embedder reading `reasonKind(...) !== 'permanent'` as "retry" would send a
    // resize refusal round forever — it is a decision about the size asked for
    // and answers the same every time.
    const err = errorForStatus(409, 'too big', {
      reason: 'contention',
      move: { required: true, possible: true },
    });
    expect(err.constructor.name).toBe('MoveRequiredError');
    expect(reasonKind(err.reason)).toBe('clears');
    expect(isTransient(err)).toBe(false);
  });

  it('is the same function through the public entrypoint', () => {
    expect(publicReasonKind).toBe(reasonKind);
  });
});

describe('a Content-Disposition whose parameters have to be parsed, not matched', () => {
  // OPL-4495. Two earlier attempts at this each shipped a worse bug than the
  // one they fixed, and both failed at the same point: deciding what a `"`
  // means without tracking where in the grammar the reader is. These are the
  // cases that broke them.

  it('does not let a quoted value smuggle a filename parameter', () => {
    // A `;` inside a quoted string is content, not a parameter boundary. Read
    // as a boundary, whoever controls any parameter's value chooses the name a
    // download is written under.
    expect(filenameFrom('attachment; note="a; filename=evil.txt"; filename=real.txt')).toBe(
      'real.txt',
    );
    expect(filenameFrom('attachment; filename="a; b.txt"')).toBe('a; b.txt');
  });

  it('does not let an escaped quote end the value that hides the smuggle', () => {
    // `\"` is a quoted-pair: it is a quote IN the value, and it does not close
    // it. A reader that stops at the first `"` it meets hands the rest of the
    // header back to the sender — which is how the second attempt reintroduced
    // the injection it was written to close.
    expect(filenameFrom('attachment; note="a; filename=evil.txt\\"')).toBeUndefined();
    expect(filenameFrom('attachment; filename="say \\"hi\\".txt"')).toBe('say "hi".txt');
  });

  it('reads a quote that is not where a value begins as an ordinary character', () => {
    // `note=a"b` is a token with a quote in it, and nothing is opened. The
    // first attempt toggled on every quote it saw, so this became one run to
    // the end of the header and the real parameter after it was never at the
    // start of a parameter again — the download came back unnamed.
    expect(filenameFrom('attachment; note=a"b; filename=real.txt')).toBe('real.txt');
  });

  it('does not carry the header’s own spacing into the name', () => {
    // A token value has no delimiters, so the whitespace around it is
    // formatting. `real.txt ` is a different file from `real.txt`.
    expect(filenameFrom('attachment; filename=real.txt ; x=1')).toBe('real.txt');
    expect(filenameFrom('attachment; filename =  real.txt')).toBe('real.txt');
  });

  it('falls through to filename when filename* is present but names nothing', () => {
    // An empty ext-value answered with the whitespace after it, which is a
    // name no file has, in front of the perfectly good one beside it.
    expect(filenameFrom("attachment; filename*=UTF-8'' ; filename=real.txt")).toBe('real.txt');
    expect(filenameFrom("attachment; filename*=UTF-8''")).toBeUndefined();
  });

  it('answers with no name rather than an empty one', () => {
    expect(filenameFrom('attachment; filename=')).toBeUndefined();
    expect(filenameFrom('attachment; filename=""')).toBeUndefined();
    expect(filenameFrom('attachment')).toBeUndefined();
    expect(filenameFrom('')).toBeUndefined();
  });

  it('reads an unterminated quoted value as the value it was opening', () => {
    // The common sloppy header: the quote is never closed and the filename is
    // what follows it. Stripping quotes naively left the opening one on.
    expect(filenameFrom('attachment; filename="report.pdf')).toBe('report.pdf');
  });

  it('does not stop at a repeated parameter it cannot read', () => {
    // The regex this replaced walked on from an occurrence it could not read —
    // `[^";]+` cannot match an empty value — and answered from the next one. A
    // reader that stops at the first occurrence by name loses a name that was
    // there. Malformed headers either way, and the platform sends none of them,
    // but this direction is a regression rather than a defence: every parameter
    // in the list is one the sender wrote at the top level, because a smuggled
    // one never becomes a parameter at all.
    expect(filenameFrom('attachment; filename=""; filename=real.txt')).toBe('real.txt');
    expect(filenameFrom('attachment; filename=; filename=real.txt')).toBe('real.txt');
    expect(filenameFrom('attachment; filename; filename=real.txt')).toBe('real.txt');
    expect(filenameFrom("attachment; filename*=UTF-8''; filename*=UTF-8''real.txt")).toBe(
      'real.txt',
    );
    // And the first one is still what answers when it can.
    expect(filenameFrom('attachment; filename=real.txt; filename=second.txt')).toBe('real.txt');
  });

  it('gives no name when an unterminated value swallows the filename after it', () => {
    // A DECIDED trade, not an oversight, and the one row of OPL-4495's table
    // this does not satisfy — it asked for `report.pdf` here.
    //
    // Both of these are the same header shape: `type; param="junk; filename=X`,
    // a value opened and never closed with a `filename=` inside it. No rule can
    // answer them differently, so the choice is which one to serve. The escaped
    // quote in the second is not what makes it an attack — an attacker simply
    // omits the backslash and writes the first shape — so a reader that
    // recovers the name from one recovers it from both, and whoever controls
    // any parameter's value names the download.
    //
    // So an unterminated value consumes the rest of the header, which is what
    // WHATWG's "collect an HTTP quoted string" does. The cost is here: a sender
    // who forgets a closing quote loses the name that followed it.
    expect(
      filenameFrom('inline; creation-date="Wed, 12 Feb 2026; filename=report.pdf'),
    ).toBeUndefined();
    expect(filenameFrom('attachment; note="a; filename=evil.txt')).toBeUndefined();
  });
});

describe('a listing the platform answered with no body at all', () => {
  let real: typeof globalThis.fetch;
  beforeEach(() => {
    real = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = real;
  });

  /** A 200 with nothing in it — what a gateway answers when it has nothing. */
  const empty = () => {
    globalThis.fetch = (async () => new Response('', { status: 200 })) as typeof fetch;
  };

  it('does not read it as an empty account', async () => {
    // `items ?? []` covered the null and object shapes and left this one: an
    // absent body decodes to undefined, skips a guard written as
    // `items !== undefined && !Array.isArray(items)`, and comes out as "No
    // computers on this account yet" — the duplicate-create that guard exists
    // to prevent, reached through the one door it did not close.
    empty();
    const { call, close } = await connect();
    const res = await call('list_computers');
    expect(res.isError).toBe(true);
    expect(said(res)).not.toMatch(/No computers on this account yet/);
    await close();
  });

  it('does not read it as a computer with no snapshots', async () => {
    // Same decode, one file over, and one consequence milder: nothing is
    // created off it, but "0 snapshot(s)" is still a confident statement about
    // an inventory that never arrived.
    empty();
    const { call, close } = await connect();
    const res = await call('list_snapshots', { computer_id: 'vm-1' });
    expect(res.isError).toBe(true);
    expect(said(res)).not.toMatch(/^0 snapshot/m);
    await close();
  });
});

describe('a fourth adversarial review', () => {
  const real = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = real;
  });

  it('says isError when read_file refuses an oversized image', async () => {
    // The image branch answered with a plain `text()`. Nothing was delivered —
    // the file never entered the conversation — but without `isError` a caller
    // reading it to decide whether the read worked saw a refusal and a file as
    // the same answer. `screenshot` used `refused` for the identical condition.
    globalThis.fetch = (async () =>
      new Response(new Uint8Array(MAX_INLINE_IMAGE_BYTES + 1), {
        headers: { 'Content-Type': 'image/png' },
      })) as typeof fetch;
    const { call, close } = await connect();
    const res = await call('read_file', { path: '/tmp/big image&.png' });
    expect(res.isError).toBe(true);
    expect(said(res)).toMatch(/inline limit/);
    expect(said(res)).toContain("convert '/tmp/big image&.png'");
    await close();
  });

  it('does not hand back a non-image as a screenshot', async () => {
    // A captive portal or a misconfigured proxy answering 200 with an HTML page
    // was passed straight through to `image()`, which typed it `text/html` and
    // called it a picture. The model got something that would not decode and
    // nothing saying why.
    globalThis.fetch = (async () =>
      new Response('<html>sign in to continue</html>', {
        headers: { 'Content-Type': 'text/html' },
      })) as typeof fetch;
    const { call, close } = await connect();
    const res = await call('screenshot');
    expect(res.isError).toBe(true);
    expect(res.content.some((c) => c.type === 'image')).toBe(false);
    expect(said(res)).toMatch(/text\/html/);
    await close();
  });

  it('does not hand back an empty image as a screenshot', async () => {
    globalThis.fetch = (async () =>
      new Response(new Uint8Array(), {
        headers: { 'Content-Type': 'image/png' },
      })) as typeof fetch;
    const { call, close } = await connect();
    const res = await call('screenshot');
    expect(res.isError).toBe(true);
    expect(res.content.some((c) => c.type === 'image')).toBe(false);
    expect(said(res)).toMatch(/empty/i);
    await close();
  });

  it('does not print what a build came from as the reason it failed', async () => {
    // `Build failed: ${c.build?.source}` put the image the machine was built
    // from in the grammatical position of a cause, so the model was told a
    // template name when it asked what went wrong.
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          id: 'vm-1',
          status: 'build-failed',
          build: { source: 'ubuntu-22.04' },
          start_error: 'no capacity in region',
        }),
        { headers: { 'Content-Type': 'application/json' } },
      )) as typeof fetch;
    const { call, close } = await connect();
    const res = await call('wait_for_computer', {
      computer_id: 'vm-1',
      timeout_s: 5,
    });
    expect(res.isError).toBe(true);
    expect(said(res)).toMatch(/no capacity in region/);
    expect(said(res)).not.toMatch(/Build failed: ubuntu-22\.04/);
    await close();
  });

  it('binds the id the platform echoed back, not the one that was typed', async () => {
    // `use_computer` stored the caller's string. `P.segment` trims before the
    // call, so " vm-1 " reached the API as vm-1 and worked — but `unbind`
    // compares with `===`, so deleting vm-1 left the session pointed at a
    // machine that no longer exists.
    const platform = installFakePlatform();
    const { call, close } = await connect({ computerId: undefined });
    const bound = await call('use_computer', { computer_id: ' vm-1 ' });
    expect(bound.isError, 'the binding call itself failed').toBeFalsy();
    const gone = await call('delete_computer', {
      computer_id: 'vm-1',
      confirm: true,
    });
    expect(gone.isError, 'the delete itself failed').toBeFalsy();
    // The binding has to be gone with it. Left in place, the next call drives a
    // machine that no longer exists.
    const res = await call('screenshot');
    expect(res.isError).toBe(true);
    expect(said(res)).toMatch(/use_computer|no computer/i);
    await close();
    platform.restore();
  });
});

describe('flags that are a yes-or-no', () => {
  it('does not let a boolean flag eat the next argument', () => {
    // Every flag consumed the following token, so `--http false` set `http` to
    // the string "false" — truthy — and started the server the user had just
    // said they did not want. `--no-lifecycle false` withheld the lifecycle
    // tools for the same reason. A leftover token is now a refusal, not a
    // silent skip that still starts HTTP.
    expect(() => parse(['--http', 'false'])).toThrow(/unexpected argument false/);
    expect(() => parse(['--no-lifecycle', '0'])).toThrow(/unexpected argument 0/);
    expect(parse(['--http', '--port', '3000'])).toEqual({
      http: true,
      port: '3000',
    });
  });

  it('reads an explicit --flag=false as false', () => {
    expect(parse(['--http=false'])).toEqual({ http: false });
    expect(parse(['--http=off'])).toEqual({ http: false });
    expect(parse(['--http=true'])).toEqual({ http: true });
  });

  it('refuses a spelling that is neither a yes nor a no', () => {
    // "Anything that is not a no is a yes" turned a misspelled NO into a YES.
    // `--http=ture` started a network listener the operator was trying not to
    // start — the direction that is not fail-safe — and `--no-lifecycle=fasle`
    // withheld the tools that make and destroy computers from someone who meant
    // to keep them (OPL-4515).
    expect(() => parse(['--http=ture'])).toThrow(/not a yes or a no/);
    expect(() => parse(['--no-lifecycle=fasle'])).toThrow(/not a yes or a no/);
    // Empty is neither, and `--port=` is already refused for being neither a
    // number nor absent.
    expect(() => parse(['--http='])).toThrow(/not a yes or a no/);
    // The message names the flag and both vocabularies, since being told only
    // that the value is wrong leaves the reader guessing at the right one.
    expect(() => parse(['--http=maybe'])).toThrow(/--http=maybe/);
    expect(() => parse(['--http=maybe'])).toThrow(/true, 1, yes, on/);
    expect(() => parse(['--http=maybe'])).toThrow(/false, 0, no, off/);
  });

  it('reads the same vocabulary the environment half reads', () => {
    // Two spellings of one control, so they agree about what yes means.
    for (const yes of ['true', '1', 'yes', 'on', 'TRUE', ' On ']) {
      expect(parse([`--http=${yes}`]), yes).toEqual({ http: true });
    }
    for (const no of ['false', '0', 'no', 'off', 'OFF', ' off ']) {
      expect(parse([`--http=${no}`]), no).toEqual({ http: false });
    }
  });

  it('does not turn --help into another error for someone already confused', () => {
    // The vocabulary is checked only where a misread arms something. `--help`
    // and `--version` print and exit either way, and refusing `--help=` — which
    // is what a wrapper appending `=$SOMETHING` produces — would answer the one
    // flag people reach for when they are stuck with a refusal (OPL-4515).
    expect(parse(['--help='])).toEqual({ help: true });
    expect(parse(['--help=ture'])).toEqual({ help: true });
    expect(parse(['--version=x'])).toEqual({ version: true });
    // The explicit no still works on them, as it did before.
    expect(parse(['--help=false'])).toEqual({ help: false });
  });

  it('says what a bare flag does, and does not call it a way to say no', () => {
    // The tail used to follow "to turn it off", but a bare `--no-lifecycle`
    // turns it ON — an operator who typed `--no-lifecycle=nope` meaning "do not
    // withhold" and followed the message got the opposite of what they wanted.
    const message = (() => {
      try {
        parse(['--no-lifecycle=nope']);
      } catch (e) {
        return (e as Error).message;
      }
      throw new Error('expected a refusal');
    })();
    expect(message).toMatch(/--no-lifecycle with no value at all/);
    expect(message).not.toMatch(/to turn it off, or just/);
    // And the claim it makes is true.
    expect(parse(['--no-lifecycle'])).toEqual({ 'no-lifecycle': true });
  });

  it('leaves the spellings this change was not about alone', () => {
    // The three properties the tightening had to preserve.
    expect(parse(['--http'])).toEqual({ http: true });
    expect(parse(['--no-lifecycle'])).toEqual({ 'no-lifecycle': true });
    // Presence of the flag is still what settles precedence, whatever it says.
    expect(lifecycleEnabled(parse(['--no-lifecycle=false']), '1')).toBe(true);
    // And a value flag's empty value is still a value, not a refusal — only the
    // yes-or-no flags gained a vocabulary.
    expect(parse(['--key='])).toEqual({ key: '' });
  });

  it('still lets a value flag take its value', () => {
    expect(parse(['--port', '3000'])).toEqual({ port: '3000' });
    expect(parse(['--key', 'com_a'])).toEqual({ key: 'com_a' });
  });

  it('takes an empty value token as the value it is', () => {
    // A truthiness test skipped `""` rather than consuming it, so the flag was
    // set to the boolean `true` and the empty token came round again as a stray
    // argument: `--key ""` died with `unexpected argument .`, naming nothing the
    // user could act on, while `--key=` is the empty value `str()` documents.
    // Both spellings are the same flag and now answer the same.
    expect(parse(['--key', ''])).toEqual({ key: '' });
    expect(parse(['--key='])).toEqual({ key: '' });
    // The leftover-token refusal a boolean flag depends on is untouched: those
    // are handled a branch above this one.
    expect(() => parse(['--http', 'false'])).toThrow(/unexpected argument false/);
  });

  it('answers the short forms every CLI is expected to answer', () => {
    // `parse` skipped anything without a `--`, so `-h` fell through to a normal
    // startup and exited 2 with "No API key" — the one message least like the
    // help that was asked for.
    expect(parse(['-h'])).toEqual({ help: true });
    expect(parse(['-v'])).toEqual({ version: true });
  });
});

describe('a call nobody is waiting for any more', () => {
  it('does not report a cancellation as the platform being unreachable', async () => {
    // Every fetch failure was wrapped as `could not reach <base>`, including an
    // abort. So a client that hung up — which its own 60s request timeout makes
    // routine — was told the platform was down, a failure it retries, about a
    // call it had itself stopped caring about.
    const real = globalThis.fetch;
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      // What undici raises for an aborted request: no mention of the signal, no
      // status, nothing the old wrap could have told apart from a DNS failure.
      const err = new Error('This operation was aborted');
      err.name = 'AbortError';
      void init;
      throw err;
    }) as typeof fetch;
    const controller = new AbortController();
    controller.abort();
    const api = new Api('com_test', BASE, controller.signal);
    await expect(api.json('GET', 'computers')).rejects.toMatchObject({
      name: 'CancelledError',
    });
    await expect(api.json('GET', 'computers')).rejects.toThrow(/cancelled/i);
    await expect(api.json('GET', 'computers')).rejects.not.toThrow(/could not reach/);
    globalThis.fetch = real;
  });

  it('still calls a real connectivity failure what it is', async () => {
    const real = globalThis.fetch;
    // Shaped like a refused socket, which is what a real one looks like: the
    // rejection is a `TypeError: fetch failed` and the phase is only legible on
    // its cause. Without one this is now read as a possible dispatch (OPL-3855),
    // so the cause is what keeps this about the cancellation confusion it was
    // written for rather than about the new split.
    globalThis.fetch = (async () => {
      throw Object.assign(new TypeError('fetch failed'), {
        cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:443'), {
          code: 'ECONNREFUSED',
          syscall: 'connect',
        }),
      });
    }) as typeof fetch;
    const api = new Api('com_test', BASE);
    await expect(api.json('GET', 'computers')).rejects.toThrow(/could not reach/);
    await expect(api.json('GET', 'computers')).rejects.toBeInstanceOf(ConnectivityError);
    await expect(api.json('GET', 'computers')).rejects.not.toBeInstanceOf(
      ConnectivityInterruptedError,
    );
    globalThis.fetch = real;
  });

  it('does not call an unrecognised transport failure a connect failure', async () => {
    // The fail-closed half. A rejection this client cannot place — no cause, or
    // one it has no rule for — must be read as possibly dispatched, because the
    // caller who pays for a wrong answer here is an embedder replaying a create.
    const real = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new TypeError('fetch failed');
    }) as typeof fetch;
    try {
      const api = new Api('com_test', BASE);
      await expect(api.json('GET', 'computers')).rejects.toBeInstanceOf(
        ConnectivityInterruptedError,
      );
      const err = await api.json('GET', 'computers').catch((e: unknown) => e);
      expect(isTransient(err)).toBe(false);
      expect(isTransientForPoll(err)).toBe(true);
    } finally {
      globalThis.fetch = real;
    }
  });

  it('does not report a stalled guest probe as a platform outage', async () => {
    // The status read checked the signal before judging the error and the guest
    // probe below it did not — it asked `isTransient` alone, and a cancelled
    // fetch is not transient, so it threw. Half the loop knew and half did not.
    // Here the status read answers `running` and the probe never comes back, so
    // the probe is what the wait's own deadline lands on.
    const real = globalThis.fetch;
    globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      if (url.pathname.endsWith('/exec')) {
        return new Promise((_resolve, reject) => {
          const fail = () => {
            const err = new Error('This operation was aborted');
            err.name = 'AbortError';
            reject(err);
          };
          if (init?.signal?.aborted) return fail();
          init?.signal?.addEventListener('abort', fail, { once: true });
        });
      }
      return Promise.resolve(
        new Response(JSON.stringify({ id: 'vm-1', status: 'running' }), {
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    }) as typeof fetch;
    const { call, close } = await connect();
    const res = await call('wait_for_computer', {
      computer_id: 'vm-1',
      until: 'guest',
      timeout_s: 5,
    });
    expect(res.isError).toBe(true);
    // The give-up message, naming what was in flight — not the connectivity
    // failure the old catch turned this into.
    expect(said(res)).toMatch(/Gave up after 5s/);
    expect(said(res)).not.toMatch(/could not reach/);
    await close();
    globalThis.fetch = real;
  }, 30_000);
});

describe('a wait that means the deadline it was given', () => {
  it('bounds the request in flight, not only the next one', async () => {
    // timeout_s gated the top of the loop and nothing else, so a single poll
    // that never answered held a wait told to give up in five seconds for as
    // long as the connection stayed open — up to undici's own five-minute
    // header timeout, on a tool whose entire contract is coming back when it
    // said it would.
    const real = globalThis.fetch;
    globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
      void input;
      // Never answers, and resolves only when the request is aborted.
      return new Promise((_resolve, reject) => {
        const signal = init?.signal;
        const fail = () => {
          const err = new Error('This operation was aborted');
          err.name = 'AbortError';
          reject(err);
        };
        if (signal?.aborted) return fail();
        signal?.addEventListener('abort', fail, { once: true });
      });
    }) as typeof fetch;
    const { call, close } = await connect();
    const started = Date.now();
    const res = await call('wait_for_computer', {
      computer_id: 'vm-1',
      timeout_s: 5,
    });
    const elapsed = Date.now() - started;
    expect(res.isError).toBe(true);
    expect(said(res)).toMatch(/Gave up after 5s/);
    // Comfortably inside undici's 300s header timeout, which is what bounded
    // this before.
    expect(elapsed).toBeLessThan(20_000);
    await close();
    globalThis.fetch = real;
  }, 30_000);
});

describe('a base URL that carries a query', () => {
  it('joins the path onto the path, not into the search string', async () => {
    // `${base}/${path}` put the route inside the query: a base of
    // `https://h/api/v1?tenant=x` produced `https://h/api/v1?tenant=x/computers`
    // — a request to /api/v1 carrying a nonsense parameter, not to /computers.
    const real = globalThis.fetch;
    let seen = '';
    globalThis.fetch = ((input: string | URL | Request) => {
      seen = typeof input === 'string' ? input : input.toString();
      return Promise.resolve(
        new Response('{}', { headers: { 'Content-Type': 'application/json' } }),
      );
    }) as typeof fetch;
    await new Api('com_test', 'https://h/api/v1?tenant=x').json('GET', 'computers');
    globalThis.fetch = real;
    const url = new URL(seen);
    expect(url.pathname).toBe('/api/v1/computers');
    // The base's own parameters are part of how it was addressed, so they stay.
    expect(url.searchParams.get('tenant')).toBe('x');
  });

  it('refuses a base URL whose scheme is not the one the message promises', () => {
    expect(() => new Api('com_test', 'file:///etc/passwd')).toThrow(/http\(s\)/);
    expect(() => new Api('com_test', 'ftp://h/api')).toThrow(/http\(s\)/);
    expect(() => new Api('com_test', 'https://h/api')).not.toThrow();
  });
});

describe('ids that differ only in whitespace', () => {
  it('unbinds a startup computer that a model names without the padding', async () => {
    // MANDALA_COMPUTER_ID was stored exactly as the environment gave it, and a
    // .env file or a --env-file leaves a newline on it. `P.segment` trims before
    // the call, so the padded id drove the right machine; `unbind` compares with
    // `===`, so no id a model could type ever cleared it, and the session went
    // on driving a computer that had been deleted.
    const platform = installFakePlatform();
    const { call, close } = await connect({ computerId: ' vm-1\n' });
    const gone = await call('delete_computer', {
      computer_id: 'vm-1',
      confirm: true,
    });
    expect(gone.isError, 'the delete itself failed').toBeFalsy();
    const res = await call('screenshot');
    expect(res.isError).toBe(true);
    expect(said(res)).toMatch(/use_computer|no computer/i);
    await close();
    platform.restore();
  });

  it('treats a startup id that is only whitespace as no id at all', async () => {
    const platform = installFakePlatform();
    const { call, close } = await connect({ computerId: '  ' });
    const res = await call('screenshot');
    expect(res.isError).toBe(true);
    expect(said(res)).toMatch(/use_computer|no computer/i);
    await close();
    platform.restore();
  });

  it('keeps the screen size when a call names the bound computer with padding', async () => {
    // noteResolution compared the same way, so naming the bound machine with a
    // space around it dropped the resolution instead of recording it — and the
    // resolution is the coordinate space every click is measured in.
    const platform = installFakePlatform();
    const { call, close } = await connect({ computerId: 'vm-1' });
    await call('get_computer', { computer_id: ' vm-1 ' });
    // The screenshot prints the bound machine's geometry, and only ever the
    // bound machine's — so this is where a dropped resolution shows.
    const shot = await call('screenshot');
    expect(shot.isError).toBeFalsy();
    expect(JSON.stringify(shot.content)).toMatch(/Screen is 1280x800x24/);
    await close();
    platform.restore();
  });
});

describe('the tools an operator turned off', () => {
  it('withholds clone_snapshot with the rest of the lifecycle', async () => {
    // clone_snapshot mints a billable computer and binds it, exactly as
    // create_computer and clone_computer do — but it was registered above the
    // gate, so MANDALA_NO_LIFECYCLE withheld every way of making a computer
    // except this one.
    const { client, close } = await connect({ lifecycle: false });
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).not.toContain('clone_snapshot');
    expect(names).not.toContain('create_computer');
    expect(names).not.toContain('clone_computer');
    expect(names).not.toContain('delete_computer');
    expect(names).not.toContain('delete_snapshot');
    // The reads either side of it are untouched.
    expect(names).toContain('list_snapshots');
    expect(names).toContain('restore_snapshot');
    await close();
  });

  it('offers it when the lifecycle is on', async () => {
    const { client, close } = await connect();
    expect((await client.listTools()).tools.map((t) => t.name)).toContain('clone_snapshot');
    await close();
  });
});

describe('annotations a client acts on', () => {
  it('does not call a consuming cursor read-only', async () => {
    // exec_poll advances a cursor in the guest: the bytes it returns are bytes
    // no later poll can return. readOnlyHint invites a client to call it without
    // asking and to retry one that timed out, and a retried poll silently drops
    // whatever the first attempt had already consumed.
    const { client, close } = await connect();
    const tools = (await client.listTools()).tools;
    const poll = tools.find((t) => t.name === 'exec_poll');
    expect(poll?.annotations?.readOnlyHint).toBeFalsy();
    // The genuinely read-only neighbours keep the hint.
    expect(tools.find((t) => t.name === 'list_computers')?.annotations?.readOnlyHint).toBe(true);
    await close();
  });
});

describe('flags and the environment they override', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  it('reads --flag= as an empty value rather than as not given', () => {
    // `flag || undefined` folded an explicit empty back into "not given", so the
    // environment answered — the opposite of the usage text's promise that flags
    // override it.
    expect(str('', 'key')).toBe('');
    expect(str(undefined, 'key')).toBeUndefined();
    expect(str('com_a', 'key')).toBe('com_a');
  });

  it('trims a value that came through a shell with a newline on it', () => {
    expect(str(' com_a\n', 'key')).toBe('com_a');
  });

  it('prints the version for --v as well as -v and --version', () => {
    // `v` is in BOOLEAN, so `--v` set a flag nothing read and the server started
    // instead of printing a number. `--h` was already handled and `--v` was not,
    // which made the pair inconsistent in the direction nobody checks.
    expect(parse(['--v'])).toEqual({ v: true });
    expect(wantsVersion(parse(['--v']))).toBe(true);
    expect(wantsVersion(parse(['-v']))).toBe(true);
    expect(wantsVersion(parse(['--version']))).toBe(true);
    expect(wantsVersion(parse(['--http']))).toBe(false);
    expect(wantsHelp(parse(['--h']))).toBe(true);
    expect(wantsHelp(parse(['-h']))).toBe(true);
  });
});

describe('a file too large to put in a conversation', () => {
  it('names the way past the truncation it just applied', async () => {
    // The note said how much it had kept and stopped there. read_file had no
    // offset argument and the platform served whole files, so a reader who hit
    // this had been told exactly what they were missing and nothing at all
    // about how to reach it. Now the way past it is this tool itself, and the
    // note has to say so with the offset already worked out — a reader that
    // adds 256 KiB by hand is wrong the moment a window comes back short.
    const real = globalThis.fetch;
    const size = 600 * 1024;
    globalThis.fetch = ((_input: unknown, init?: RequestInit) =>
      Promise.resolve(
        download('x'.repeat(size), new Headers(init?.headers ?? {}).get('range') ?? undefined),
      )) as typeof fetch;
    const { call, close } = await connect();
    const res = await call('read_file', { path: '/var/log/big file&.log' });
    const out = said(res);
    expect(out).toMatch(/showed 262144 of 614400 bytes/);
    expect(out).toContain('read_file again with offset: 262144');
    // The exec workaround is gone from this note. It cost a shell in the guest
    // and an off-by-one on tail's one-based count to read the next 256 KiB.
    expect(out).not.toContain('tail -c');
    // And the way to move the file rather than read it, which is still the
    // right answer for a file you want whole.
    expect(out).toContain("curl -T '/var/log/big file&.log'");
    await close();
    globalThis.fetch = real;
  });

  it('says none of that about a file that fitted', async () => {
    const platform = installFakePlatform();
    const { call, close } = await connect();
    const out = said(await call('read_file', { path: '/home/user/a.txt' }));
    expect(out).toMatch(/hello/);
    expect(out).not.toMatch(/truncated|offset:/);
    await close();
    platform.restore();
  });
});

describe('wait failures that are worth another poll', () => {
  it('retries HTTP 429 for anyone', () => {
    expect(isTransient(errorForStatus(429, 'HTTP 429'))).toBe(true);
  });

  // OPL-5975: a 409 is published as transient only where the platform says it
  // is passing. A bare one is unclassified — the poll predicate still rides it
  // out, since it replays reads under a deadline.
  it('retries HTTP 409 only where the platform says it clears, and polls a bare one only where the route settles through it', () => {
    const bare = errorForStatus(409, 'HTTP 409');
    expect(isTransient(bare)).toBe(false);
    // OPL-6081: a 409 with no word ends a wait unless the polled route
    // documents one as a settling state, as the desktop probe's does.
    expect(isTransientForPoll(bare)).toBe(false);
    expect(isTransientForPoll(bare, { reasonless409: true })).toBe(true);
    for (const reason of ['contention', 'starting']) {
      expect(isTransient(errorForStatus(409, 'x', { error: 'x', reason })), reason).toBe(true);
    }
  });

  it('retries HTTP 503 only for a request that is safe to repeat', () => {
    // A change answered 503 may or may not have happened (OPL-5025 docs), so
    // the exported predicate says yes only where a repeat cannot do it twice.
    // The poll predicate still rides every one of them out: it replays reads.
    for (const method of ['GET', 'HEAD', 'get']) {
      const err = errorForStatus(503, 'HTTP 503', undefined, undefined, { method });
      expect(isTransient(err), method).toBe(true);
    }
    for (const method of ['POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS', undefined]) {
      const err = errorForStatus(503, 'HTTP 503', undefined, undefined, { method });
      expect(isTransient(err), String(method)).toBe(false);
      expect(isTransientForPoll(err)).toBe(true);
    }
  });

  it.each([502, 504, 520, 521, 522, 523])(
    'polls through HTTP %s but does not publish it',
    (status) => {
      // The OPL-3724 split, per status. Both predicates used to be allow-lists
      // and 502/504 were on both, which said an embedder could safely replay a
      // create through a failure whose outcome nobody knows. The wait tools still
      // ride every one of these out — they only ever replay a read.
      const err = errorForStatus(status, `HTTP ${status}`);
      expect(isTransientForPoll(err)).toBe(true);
      expect(isTransient(err)).toBe(false);
    },
  );

  it('polls through a status nobody has mapped, and fails fast on a bad request', () => {
    // Why the poll predicate is a deny-list. Under the old allow-list every
    // status the edge invents next was fatal to a wait until somebody noticed
    // and added a number; a 5xx is a moment and a wait exists to outlast one.
    // The line is REQUEST versus MOMENT, and a 4xx is the request — written as
    // a range so an unmapped one lands on the right side too.
    expect(isTransientForPoll(errorForStatus(500, 'HTTP 500'))).toBe(true);
    expect(isTransientForPoll(errorForStatus(507, 'HTTP 507'))).toBe(true);
    expect(isTransientForPoll(errorForStatus(400, 'HTTP 400'))).toBe(false);
    expect(isTransientForPoll(errorForStatus(405, 'HTTP 405'))).toBe(false);
    expect(isTransientForPoll(errorForStatus(418, 'HTTP 418'))).toBe(false);
    // 408 is the third 4xx that describes a moment: RFC 9110 defines it as a
    // request the client may repeat unchanged, and the edge in front of this
    // surface emits it.
    expect(isTransientForPoll(errorForStatus(408, 'HTTP 408'))).toBe(true);
    // And a 3xx goes with the 4xx, which is why the test is `>= 500` rather
    // than "not a 4xx". Api does not follow redirects and treats every non-2xx
    // as an error, so a MANDALA_BASE_URL missing its trailing path answers 301
    // — polled to the deadline under a 4xx-only rule, ending in a give-up that
    // named nothing about the redirect.
    for (const status of [301, 302, 303, 307, 308]) {
      expect(isTransientForPoll(errorForStatus(status, `HTTP ${status}`))).toBe(false);
    }
    // And 5xx has an UPPER bound too. The HTTP parser under fetch accepts any
    // three digits, so a broken origin can answer 700 — which `>= 500` alone
    // called a passing moment and polled until the caller's deadline.
    for (const status of [600, 700, 999]) {
      expect(isTransientForPoll(errorForStatus(status, `HTTP ${status}`))).toBe(false);
    }
  });

  it.each([
    // header, expected retryAfterMs
    ['12', 12_000],
    ['0', 0],
    // The one that mattered. 2147484 seconds is under a month and a perfectly
    // ordinary thing for a platform to ask for, and 2147484000ms does not fit
    // the 32-bit signed int Node stores a timer in — so setTimeout warns and
    // fires at 1ms. Honouring the header verbatim was therefore the way to
    // retry a month-long rate limit immediately, and keep doing it until the
    // caller's deadline (Codex adversarial review).
    ['2147484', 2_147_483_647],
    ['99999999999', 2_147_483_647],
  ])('caps Retry-After: %s so a timer cannot wrap to 1ms', async (header, expected) => {
    const real = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response('{"error":"slow down"}', {
        status: 429,
        headers: {
          'Content-Type': 'application/json',
          'Retry-After': header,
        },
      })) as typeof fetch;
    try {
      const err = await new Api('com_test', BASE).json('GET', 'computers').catch((e) => e);
      expect(err).toBeInstanceOf(RateLimitError);
      expect((err as RateLimitError).retryAfterMs).toBe(expected);
      // And whatever it is, a sleep can hold it: the cap is exactly the largest
      // delay setTimeout takes without wrapping.
      expect((err as RateLimitError).retryAfterMs).toBeLessThanOrEqual(2_147_483_647);
    } finally {
      globalThis.fetch = real;
    }
  });

  it.each(['0x10', '1e3'])(
    'does not honour Retry-After: %s, which the header grammar does not spell',
    async (header) => {
      // delta-seconds is digits, and everything else is an HTTP-date. `Number()`
      // took `1e3` for 1000 seconds, so three characters from a broken or
      // hostile intermediary put a poll loop to sleep for sixteen minutes.
      // Nothing readable means nothing: the loop keeps its own interval.
      const real = globalThis.fetch;
      globalThis.fetch = (async () =>
        new Response('{"error":"slow down"}', {
          status: 429,
          headers: {
            'Content-Type': 'application/json',
            'Retry-After': header,
          },
        })) as typeof fetch;
      try {
        const err = await new Api('com_test', BASE).json('GET', 'computers').catch((e) => e);
        expect(err).toBeInstanceOf(RateLimitError);
        expect((err as RateLimitError).retryAfterMs).toBeUndefined();
      } finally {
        globalThis.fetch = real;
      }
    },
  );

  it('does not poll through anything that is not a failed request', () => {
    // The floor a deny-list needs, and it is narrower than "our error": only an
    // APIError or a ConnectivityError describes an exchange that did not work.
    //
    // A TypeError from a bug in this server is not a hypervisor being slow. A
    // caller who hung up is not either. And a bare MandalaError is the case
    // that actually bit — Api raises them for a response that arrived and made
    // no sense, and a poll loop raises them as verdicts about a poll that
    // SUCCEEDED ("this move is no longer listed"). Polling through a verdict is
    // an infinite loop with a deadline on it; the TypeScript SDK's suite caught
    // exactly that when this predicate was ported there with MandalaError as
    // its floor, in three tests that stopped terminating.
    expect(isTransientForPoll(new TypeError('cannot read properties of undefined'))).toBe(false);
    expect(isTransientForPoll(new CancelledError('the caller gave up'))).toBe(false);
    expect(isTransientForPoll(new MandalaError('that move is no longer listed'))).toBe(false);
    // What the floor lets through, so it is not merely an allow-list wearing a
    // deny-list's shape.
    expect(isTransientForPoll(new ConnectivityError('fetch failed'))).toBe(true);
    expect(isTransientForPoll(errorForStatus(503, 'HTTP 503'))).toBe(true);
  });

  it('retries a connectivity blip but not a cancellation', () => {
    expect(isTransient(new ConnectivityError('fetch failed'))).toBe(true);
    expect(isTransient(new Error('cancelled'))).toBe(false);
  });

  it('does not put base-URL credentials into a reachability error', async () => {
    // Both classes, because the split gave this message a second spelling and a
    // secret leaks just as well from either (OPL-3855). Each names the origin
    // and only the origin — `URL.origin` drops userinfo and the query, which is
    // what makes that true.
    const real = globalThis.fetch;
    const refused = Object.assign(new Error('connect ECONNREFUSED'), {
      code: 'ECONNREFUSED',
      syscall: 'connect',
    });
    const reset = Object.assign(new Error('other side closed'), {
      code: 'UND_ERR_SOCKET',
    });
    try {
      for (const [cause, expected] of [
        [refused, 'could not reach https://example.test'],
        [reset, 'GET /computers to https://example.test'],
      ] as const) {
        globalThis.fetch = (async () => {
          throw Object.assign(new TypeError('fetch failed'), { cause });
        }) as typeof fetch;
        const api = new Api(
          'com_test',
          'https://operator:secret@example.test/api/v1?access_token=also-secret',
        );
        await expect(api.json('GET', 'computers')).rejects.toThrow(expected);
        await expect(api.json('GET', 'computers')).rejects.not.toThrow(
          /secret|operator|access_token/,
        );
      }
    } finally {
      globalThis.fetch = real;
    }
  });
});

describe('results that did not reach their requested condition', () => {
  it.each(['suspended', 'stopped'])('marks a %s wait as an error', async (status) => {
    const real = globalThis.fetch;
    // `running_ram_mb: 0` is the platform's word for idle, and it is what makes
    // these two refusals right: the same statuses with a reservation are a
    // machine on its way up, which the wait now waits for (OPL-4631).
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ id: 'vm-1', status, running_ram_mb: 0 }), {
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;
    try {
      const { call, close } = await connect();
      const res = await call('wait_for_computer', {
        until: 'guest',
        timeout_s: 5,
      });
      expect(res.isError).toBe(true);
      expect(said(res)).toMatch(/start_computer/);
      await close();
    } finally {
      globalThis.fetch = real;
    }
  });

  it.each(['max_steps', 'refusal', 'future_stop_reason'])(
    'marks an agent %s stop as an error',
    async (stop) => {
      const real = globalThis.fetch;
      globalThis.fetch = (async () =>
        new Response(`event: done\ndata: ${JSON.stringify({ stop, text: 'not done' })}\n\n`, {
          headers: { 'Content-Type': 'text/event-stream' },
        })) as typeof fetch;
      try {
        const { call, close } = await connect({ modelKey: 'sk-test' });
        const res = await call('run_agent', { prompt: 'finish the task' });
        expect(res.isError).toBe(true);
        await close();
      } finally {
        globalThis.fetch = real;
      }
    },
  );
});

describe('absolute guest paths', () => {
  it.each([
    ['exec', { command: 'pwd', cwd: 'tmp' }],
    ['write_file', { path: 'tmp/a', content: 'x' }],
    ['read_file', { path: 'tmp/a' }],
  ])('rejects a relative path for %s before calling the platform', async (tool, args) => {
    const platform = installFakePlatform();
    try {
      const { call, close } = await connect();
      const res = await call(tool, args);
      expect(res.isError).toBe(true);
      expect(platform.calls).toHaveLength(0);
      await close();
    } finally {
      platform.restore();
    }
  });

  it('rejects a negative idle-suspend window', async () => {
    const platform = installFakePlatform();
    try {
      const { call, close } = await connect();
      const res = await call('update_computer', { idle_suspend_min: -1 });
      expect(res.isError).toBe(true);
      expect(platform.calls).toHaveLength(0);
      await close();
    } finally {
      platform.restore();
    }
  });
});

describe('malformed computer listings', () => {
  it('fails on a null row rather than dropping it (OPL-6081)', async () => {
    const real = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify([null, { id: 'vm-1', name: 'desk', status: 'running' }]), {
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;
    try {
      const { call, close } = await connect();
      const res = await call('list_computers');
      expect(res.isError).toBe(true);
      expect(said(res)).toMatch(/1 malformed entry \(not an object, or without an id\)/);
      expect(said(res)).toMatch(/not an empty account/);
      await close();
    } finally {
      globalThis.fetch = real;
    }
  });
});

describe('computer and snapshot rows without an id', () => {
  it.each([
    ['list_computers', [{ id: 'vm-1', name: 'desk', status: 'running' }, { name: 'nameless' }]],
    [
      'list_snapshots',
      [
        { id: 'snap-1', computer_id: 'vm-1' },
        { id: ' ', computer_id: 'vm-1' },
      ],
    ],
  ] as const)('%s fails the listing (OPL-6081)', async (tool, rows) => {
    const real = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify(rows), {
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;
    try {
      const { call, close } = await connect();
      const res = await call(tool);
      expect(res.isError).toBe(true);
      expect(said(res)).toMatch(/1 malformed entry/);
      await close();
    } finally {
      globalThis.fetch = real;
    }
  });
});

describe('malformed snapshot listings', () => {
  it('fails on null and non-object rows rather than dropping them (OPL-6081)', async () => {
    const real = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify([null, 'not-a-snapshot', [], { id: 'snap-1', computer_id: 'vm-1' }]),
        { headers: { 'Content-Type': 'application/json' } },
      )) as typeof fetch;
    try {
      const { call, close } = await connect();
      const res = await call('list_snapshots');
      expect(res.isError).toBe(true);
      expect(said(res)).toMatch(/3 malformed entries/);
      await close();
    } finally {
      globalThis.fetch = real;
    }
  });

  it('does not call an all-malformed inventory empty', async () => {
    const real = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify([null, 7]), {
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;
    try {
      const { call, close } = await connect();
      const res = await call('list_snapshots');
      expect(res.isError).toBe(true);
      expect(said(res)).toMatch(/2 malformed entries/);
      expect(said(res)).not.toMatch(/^0 snapshot/m);
      await close();
    } finally {
      globalThis.fetch = real;
    }
  });
});

describe('a large file download', () => {
  it('cancels the response stream once the inline prefix is known', async () => {
    const real = globalThis.fetch;
    let pulls = 0;
    let cancelled = false;
    globalThis.fetch = (async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            pulls++;
            if (pulls > 64) return controller.close();
            controller.enqueue(new Uint8Array(64 * 1024).fill(120));
          },
          cancel() {
            cancelled = true;
          },
        }),
        { headers: { 'Content-Type': 'text/plain' } },
      )) as typeof fetch;
    try {
      const { call, close } = await connect();
      const res = await call('read_file', { path: '/var/log/large.log' });
      expect(res.isError).toBeFalsy();
      expect(said(res)).toMatch(/truncated/);
      expect(cancelled).toBe(true);
      expect(pulls).toBeLessThan(64);
      await close();
    } finally {
      globalThis.fetch = real;
    }
  });
});

describe('response-body failures', () => {
  let real: typeof globalThis.fetch;

  beforeEach(() => {
    real = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = real;
  });

  const aborted = () => {
    const err = new Error('This operation was aborted');
    err.name = 'AbortError';
    return Promise.reject(err);
  };

  it('classifies aborts after headers as transport failures unless the caller signal fired', async () => {
    const response = (status: number) =>
      new Response(
        new ReadableStream({
          pull(controller) {
            aborted().catch((err) => controller.error(err));
          },
        }),
        { status, headers: { 'Content-Type': 'application/json' } },
      );
    const api = new Api('com_test', BASE);

    globalThis.fetch = (async () => response(200)) as typeof fetch;
    await expect(api.json('GET', 'computers')).rejects.toBeInstanceOf(ConnectivityError);

    globalThis.fetch = (async () => response(409)) as typeof fetch;
    await expect(api.json('GET', 'computers')).rejects.toMatchObject({
      status: 409,
    });
  });

  it('classifies binary and streamed body aborts as transport failures', async () => {
    const api = new Api('com_test', BASE);
    globalThis.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        headers: new Headers({ 'Content-Type': 'image/png' }),
        arrayBuffer: aborted,
      }) as unknown as Response) as typeof fetch;
    await expect(api.bytes('GET', 'computers/vm-1/screenshot')).rejects.toBeInstanceOf(
      ConnectivityError,
    );

    globalThis.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        headers: new Headers({ 'Content-Type': 'text/event-stream' }),
        body: {
          getReader: () => ({ read: aborted, cancel: async () => undefined }),
        },
      }) as unknown as Response) as typeof fetch;
    const events = async () => {
      for await (const _event of api.sse('POST', 'agent')) {
        // The mocked stream aborts before yielding.
      }
    };
    await expect(events()).rejects.toBeInstanceOf(ConnectivityError);
  });

  it('cancels a capped reader even when read itself throws', async () => {
    let cancelled = false;
    globalThis.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        headers: new Headers({ 'Content-Type': 'text/plain' }),
        body: {
          getReader: () => ({
            read: async () => {
              throw new Error('stream broke');
            },
            cancel: async () => {
              cancelled = true;
            },
          }),
        },
      }) as unknown as Response) as typeof fetch;
    const api = new Api('com_test', BASE);
    await expect(api.bytes('GET', 'files', {}, 10)).rejects.toThrow('stream broke');
    expect(cancelled).toBe(true);
  });
});

describe('bounded JSON and error bodies', () => {
  let real: typeof globalThis.fetch;

  beforeEach(() => {
    real = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = real;
  });

  const endless = (status: number, onCancel: () => void) =>
    new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(new Uint8Array(1024 * 1024).fill(120));
        },
        cancel: onCancel,
      }),
      { status, headers: { 'Content-Type': 'application/json' } },
    );

  it('stops a successful response that exceeds the JSON ceiling', async () => {
    let cancelled = false;
    globalThis.fetch = (async () => endless(200, () => (cancelled = true))) as typeof fetch;

    await expect(new Api('com_test', BASE).json('GET', 'computers')).rejects.toThrow(
      /more than .* bytes of JSON/,
    );
    expect(cancelled).toBe(true);
  });

  it('keeps only a bounded prefix of an oversized error response', async () => {
    let cancelled = false;
    globalThis.fetch = (async () => endless(400, () => (cancelled = true))) as typeof fetch;

    await expect(new Api('com_test', BASE).json('GET', 'computers')).rejects.toMatchObject({
      status: 400,
    });
    expect(cancelled).toBe(true);
  });
});

describe('a selection concurrent with deletion', () => {
  it('cannot rebind the session to the computer after delete unbound it', async () => {
    const real = globalThis.fetch;
    let releaseSelection!: () => void;
    let selectionStarted!: () => void;
    const held = new Promise<void>((resolve) => {
      releaseSelection = resolve;
    });
    const started = new Promise<void>((resolve) => {
      selectionStarted = resolve;
    });
    const calls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      const method = init?.method ?? 'GET';
      calls.push(`${method} ${url.pathname}`);
      if (method === 'GET' && url.pathname.endsWith('/computers/vm-2')) {
        selectionStarted();
        await held;
        return new Response(
          JSON.stringify({
            id: 'vm-2',
            status: 'running',
            resolution: '1280x800x24',
          }),
          { headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (method === 'DELETE' && url.pathname.endsWith('/computers/vm-2')) {
        // The platform's answer to a delete it carried out. An empty 2xx
        // confirms nothing, and is no longer called a deletion (OPL-5975).
        return new Response(JSON.stringify({ ok: true, snapshots_deleted: 0 }), {
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.pathname.endsWith('/screenshot')) {
        return new Response(new Uint8Array([1]), {
          headers: { 'Content-Type': 'image/png' },
        });
      }
      throw new Error(`unexpected request: ${method} ${url.pathname}`);
    }) as typeof fetch;

    try {
      const { call, close } = await connect({ computerId: 'vm-1' });
      const selecting = call('use_computer', { computer_id: 'vm-2' });
      await started;
      expect(
        (await call('delete_computer', { computer_id: 'vm-2', confirm: true })).isError,
      ).toBeFalsy();
      releaseSelection();
      expect((await selecting).isError).toBe(true);
      expect((await call('screenshot')).isError).toBeFalsy();
      expect(calls.at(-1)).toMatch(/\/computers\/vm-1\/screenshot$/);
      await close();
    } finally {
      releaseSelection();
      globalThis.fetch = real;
    }
  });
});

describe('non-deadline response cancellation during a wait', () => {
  it('does not call a transport abort a cancellation', async () => {
    const real = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        new ReadableStream({
          async pull(controller) {
            await new Promise((resolve) => setTimeout(resolve, 4_800));
            const err = new Error('response stream was cancelled early');
            err.name = 'AbortError';
            controller.error(err);
          },
        }),
        { headers: { 'Content-Type': 'application/json' } },
      )) as typeof fetch;

    try {
      const { call, close } = await connect();
      const res = await call('wait_for_computer', { timeout_s: 5 });
      expect(res.isError).toBe(true);
      expect(said(res)).toMatch(/Gave up after 5s/);
      expect(said(res)).not.toContain('was cancelled while reading the platform response');
      await close();
    } finally {
      globalThis.fetch = real;
    }
  }, 15_000);
});

describe('press_key validation', () => {
  it('rejects empty and whitespace-only key names before calling the platform', async () => {
    const platform = installFakePlatform();
    try {
      const { call, close } = await connect();
      expect((await call('press_key', { keys: [''] })).isError).toBe(true);
      expect((await call('press_key', { keys: ['  '] })).isError).toBe(true);
      expect(platform.calls).toHaveLength(0);
      await close();
    } finally {
      platform.restore();
    }
  });
});

describe('truthful recovery results', () => {
  let real: typeof globalThis.fetch;

  beforeEach(() => {
    real = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = real;
  });

  it('normalises a padded computer id before filtering snapshots', async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify([
          { id: 'snap-1', computer_id: 'vm-1' },
          { id: 'snap-2', computer_id: 'vm-2' },
          { id: 'snap-3', unreachable: true },
        ]),
        { headers: { 'Content-Type': 'application/json' } },
      )) as typeof fetch;
    const { call, close } = await connect();
    const out = said(await call('list_snapshots', { computer_id: '  vm-1  ' }));
    expect(out).toContain('snap-1');
    expect(out).toContain('snap-3');
    expect(out).not.toContain('snap-2');
    await close();
  });

  it('does not invent zero holdings or a missing fingerprint', async () => {
    globalThis.fetch = (async () =>
      new Response('{}', {
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;
    const { call, close } = await connect();
    const out = said(await call('snapshot_holdings'));
    expect(out).toContain('unknown count');
    expect(out).toContain('unknown total size');
    expect(out).toContain('did not provide a fingerprint');
    expect(out).not.toMatch(/holds 0 snapshot|0\.00 GB/);
    await close();
  });

  it('refuses a clone result that cannot identify the copy', async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ name: 'copy' }), {
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;
    const { call, close } = await connect();
    const res = await call('clone_computer');
    expect(res.isError).toBe(true);
    expect(said(res)).toMatch(/no id|list_computers/i);
    await close();
  });

  it('refuses a snapshot clone result that cannot identify the copy', async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ name: 'copy' }), {
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;
    const { call, close } = await connect();
    const res = await call('clone_snapshot', { snapshot_id: 'snap-1' });
    expect(res.isError).toBe(true);
    expect(said(res)).toMatch(/no computer id|list_computers/i);
    await close();
  });
});

describe('background process handles', () => {
  it('refuses pids that cannot be represented safely in a path', async () => {
    const platform = installFakePlatform();
    try {
      const { call, close } = await connect();
      for (const pid of [0, -1, Number.MAX_SAFE_INTEGER + 1]) {
        expect((await call('exec_poll', { pid })).isError, `poll accepted ${pid}`).toBe(true);
        expect((await call('exec_kill', { pid })).isError, `kill accepted ${pid}`).toBe(true);
      }
      expect(platform.calls).toHaveLength(0);
      await close();
    } finally {
      platform.restore();
    }
  });

  it('defends the path builder against an unsafe pid', () => {
    expect(() => P.execHandle('vm-1', 0)).toThrow(/positive safe integer/i);
    expect(() => P.execHandle('vm-1', 1e21)).toThrow(/positive safe integer/i);
    expect(P.execHandle('vm-1', Number.MAX_SAFE_INTEGER)).toBe(
      `computers/vm-1/exec/${Number.MAX_SAFE_INTEGER}`,
    );
  });
});

describe('a proxy giving up is not reported as a bare status', () => {
  it('names the ceiling, the survivor, and the way out', () => {
    // Cloudflare content-negotiates its error page, and every request from this
    // server asks for JSON, so the 524 arrives with an EMPTY body — which left
    // Api's fallback message as the bare string 'HTTP 524'.
    const err = errorForStatus(524, 'HTTP 524');
    expect(err).toBeInstanceOf(GatewayTimeoutError);
    expect(err.status).toBe(524);
    expect(err.message).toMatch(/proxy/);
    expect(err.message).toMatch(/outlived the request/);
    expect(err.message).toMatch(/background: true/);
  });

  it('keeps a structured message rather than overwriting it', () => {
    // The substitution is for a body that said nothing, not for every 504. A
    // gateway status can be raised by any proxy in the chain, and one that
    // speaks JSON has said something more specific than this file can.
    const err = errorForStatus(504, 'upstream unavailable before dispatch', {
      error: 'upstream unavailable before dispatch',
    });
    expect(err).toBeInstanceOf(GatewayTimeoutError);
    expect(err.message).toBe('upstream unavailable before dispatch');
  });

  it('still substitutes when the body is empty or is a proxy page', () => {
    expect(errorForStatus(524, 'HTTP 524').message).toMatch(/proxy/);
    expect(errorForStatus(524, 'HTTP 524', {}).message).toMatch(/proxy/);
    expect(errorForStatus(524, 'HTTP 524', { error: '' }).message).toMatch(/proxy/);
    expect(errorForStatus(524, 'HTTP 524', { error: 42 }).message).toMatch(/proxy/);
    expect(errorForStatus(524, '<!DOCTYPE html>', '<!DOCTYPE html>').message).toMatch(/proxy/);
  });

  it('does not tell a 520 that its work never happened', () => {
    // Cloudflare returns 520 when the origin DID receive the request and
    // answered unreadably. Filed with the unreachable statuses it inherited
    // "the request never arrived, so nothing was started" — said to a create
    // that may have just made a billable computer.
    const err = errorForStatus(520, 'HTTP 520');
    expect(err).toBeInstanceOf(OriginResponseError);
    expect(err).not.toBeInstanceOf(OriginUnreachableError);
    expect(err.message).not.toMatch(/never arrived/);
    expect(err.message).toMatch(/did arrive/);
    expect(err.message).toMatch(/creates something/);
  });

  it('keeps a 520 body the platform may itself have written', () => {
    // As Api calls it: the message is already lifted from the body's `error`,
    // and the question is only whether this file then replaces it.
    const said = 'the hypervisor closed the connection';
    expect(errorForStatus(520, said, { error: said }).message).toBe(said);
    // And still substitutes when nothing structured came back.
    expect(errorForStatus(520, 'HTTP 520', undefined).message).toMatch(/did arrive/);
  });

  it('still lets a wait loop ride out a 520, and does not tell an embedder to', () => {
    // Unsafe to replay a create, safe to replay a poll — so the two questions
    // are two predicates. The wait tools ask the one that knows it only ever
    // reads; isTransient is exported, so it answers for a caller who may be
    // retrying a create and would get two billable computers for the trouble.
    expect(isTransientForPoll(errorForStatus(520, 'HTTP 520'))).toBe(true);
    expect(isTransient(errorForStatus(520, 'HTTP 520'))).toBe(false);
  });

  it('keeps the proxy error page on the error even though it never shows it', () => {
    // The page is the wrong thing to put in front of a model and the right
    // thing to still have: the Ray ID support asks for is in that HTML and
    // nowhere else, and substituting the message was dropping it.
    const page = '<html><body>error code: 522 Ray ID: 8f2a1c</body></html>';
    const err = errorForStatus(522, page, page);
    expect(err.message).not.toMatch(/Ray ID/);
    expect(String(err.body)).toMatch(/8f2a1c/);
  });

  it('keeps the whole page, not the 500 characters the message was cut to', async () => {
    // The test above calls errorForStatus directly with a page short enough to
    // survive any truncation, so it cannot see this: Api slices the page to 500
    // for the message, and stashing that slice instead of the text kept only
    // the opening tags. A real Cloudflare 52x page runs to several KB with the
    // Ray ID in the footer, which is to say past the cut, which is to say the
    // one field the stash exists for was the one field it dropped.
    const page =
      `<!DOCTYPE html><html><head><title>522: Connection timed out</title></head><body>` +
      `<!-- ${'padding '.repeat(200)} -->` +
      `<div class="footer">Ray ID: 8f2a1c9d4e7b0000</div></body></html>`;
    expect(page.indexOf('8f2a1c9d4e7b0000')).toBeGreaterThan(500);
    const real = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(page, {
        status: 522,
        headers: { 'Content-Type': 'text/html' },
      })) as typeof fetch;
    try {
      const err = await new Api('com_test', BASE).json('GET', 'computers').then(
        () => null,
        (e: unknown) => e as APIError,
      );
      expect(err).toBeInstanceOf(OriginUnreachableError);
      expect(err?.message).not.toMatch(/Ray ID/);
      expect(String(err?.body)).toMatch(/8f2a1c9d4e7b0000/);
    } finally {
      globalThis.fetch = real;
    }
  });

  it('discards the proxy error page rather than truncating it into the message', () => {
    const html = '<!DOCTYPE html><html><body>error code: 524</body></html>';
    expect(errorForStatus(524, html).message).not.toMatch(/DOCTYPE/);
  });

  it('reaches the model as a readable failure, not a status line', () => {
    expect(said(failed(errorForStatus(524, 'HTTP 524')))).toMatch(/proxy.*\(HTTP 524\)/s);
  });

  it('keeps 504 pollable and 524 not', () => {
    // Same class, different answer, and the split is by where each is reachable
    // from: the wait tools poll with short requests, where a 504 is a blip. A
    // 524 is only reached past the ceiling, where retrying reproduces it.
    //
    // The one place a STATUS still decides a retry, and it has to be: a type
    // cannot separate two statuses that share it. Everything else moved to
    // classes in OPL-3724.
    expect(isTransientForPoll(errorForStatus(504, 'HTTP 504'))).toBe(true);
    expect(isTransientForPoll(errorForStatus(524, 'HTTP 524'))).toBe(false);
    // Neither is published. A gateway timeout is the case where the platform
    // has most likely acted already, so an embedder must not replay one blind.
    expect(isTransient(errorForStatus(504, 'HTTP 504'))).toBe(false);
    expect(isTransient(errorForStatus(524, 'HTTP 524'))).toBe(false);
  });

  it('keeps the ceiling on the status that has one, not on the class', () => {
    // 504 and 524 share a class and cannot share this wording. The
    // ceiling, "a larger timeout_s buys no time" and "background: true is what
    // runs something slower" are facts about a 524. A 504 comes from any hop at
    // no fixed deadline — an exec with timeout_s: 30 can take one after three
    // seconds — so every one of those sentences is false there. Hedging on "if
    // this was an exec" was the first attempt and did not fix it: the wrong
    // half was the status, not the route.
    const timedOut = errorForStatus(504, 'HTTP 504').message;
    for (const ceiling of ['two minutes', 'timeout_s', 'background: true', 'exec_poll']) {
      expect(timedOut).not.toMatch(ceiling);
    }
    // And it must not contradict the retry policy the same file acts on: this
    // wording tells the reader to try again, and the wait tools do.
    expect(isTransientForPoll(errorForStatus(504, 'HTTP 504'))).toBe(true);
    expect(timedOut).toMatch(/the same call again is the move/);

    // 524 keeps all of it, still hedged on the route, because a screenshot or a
    // listing can meet the same ceiling and neither takes a timeout_s.
    const ceiling = errorForStatus(524, 'HTTP 524').message;
    expect(ceiling).toContain('a larger timeout_s buys no time from that proxy');
    expect(ceiling).not.toMatch(/two minutes/);
    expect(ceiling).not.toMatch(/Re-run it with/);
    const hedge = ceiling.indexOf('if this one was');
    expect(hedge).toBeGreaterThan(-1);
    for (const advice of ['timeout_s', 'background: true', 'exec_poll', 'guest agent as busy']) {
      expect(ceiling.indexOf(advice)).toBeGreaterThan(hedge);
    }
    // Both halves still say the thing the whole class exists to say.
    for (const said of [timedOut, ceiling]) {
      expect(said).toMatch(/Nothing was cancelled/);
    }
  });
});

describe('an edge that never reached the platform is not reported as a bare status', () => {
  // 520 is deliberately absent: it means the platform WAS reached and answered
  // unreadably, so it is neither this nor a gateway timeout. See its own tests.
  it.each([521, 522, 523])('writes a message for HTTP %s', (status) => {
    // The same bug as the 524 above, a few statuses along: these fell through
    // to Api's fallback and left the model reading `HTTP 522`.
    const err = errorForStatus(status, `HTTP ${status}`);
    expect(err).toBeInstanceOf(OriginUnreachableError);
    expect(err.status).toBe(status);
    expect(err.message).not.toMatch(/^HTTP /);
    expect(err.message).toMatch(/could not reach it/);
  });

  it.each([525, 526])('gives HTTP %s its own class, not the unreachable one', (status) => {
    // Same retry answer isTransient already gave by number, now visible in the
    // type: an unreachable origin is a passing outage, a certificate is not.
    const err = errorForStatus(status, `HTTP ${status}`);
    expect(err).toBeInstanceOf(OriginTLSError);
    expect(err).not.toBeInstanceOf(OriginUnreachableError);
    expect(err.message).toMatch(/TLS handshake/);
    expect(isTransient(err)).toBe(false);
  });

  it('says nothing survived, which is the opposite of what a 524 says', () => {
    // Worth pinning as a pair. A 524 means the request arrived and its work
    // carries on; these mean it never arrived. A caller reading either to
    // decide whether to expect a busy guest agent next must get opposite
    // answers, so the two messages must not converge.
    expect(errorForStatus(522, 'HTTP 522').message).toMatch(/nothing was started/);
    expect(errorForStatus(524, 'HTTP 524').message).toMatch(/carries on without it/);
  });

  it('retries an origin that is down but not a handshake that will not agree', () => {
    // An origin restart clears within a wait window. An expired or mismatched
    // certificate fails identically for the whole of one, so polling it just
    // spends the window to arrive at the same place.
    for (const status of [520, 521, 522, 523]) {
      expect(isTransientForPoll(errorForStatus(status, `HTTP ${status}`))).toBe(true);
    }
    for (const status of [525, 526]) {
      expect(isTransientForPoll(errorForStatus(status, `HTTP ${status}`))).toBe(false);
      expect(errorForStatus(status, `HTTP ${status}`).message).toMatch(/misconfigured/);
    }
  });

  it('gives 521-526 this server’s wording whatever the body says, as the SDKs do', () => {
    // These statuses say the platform was never reached, so a body on one is
    // not its account of the request. Both SDKs substitute unconditionally, and
    // since OPL-5522 so does this server: one answer in three clients. (A
    // self-hosted operator's gateway sentence was kept here until then.)
    const said = 'backend pool empty; scale the worker group';
    for (const status of [521, 522, 523, 525, 526]) {
      expect(errorForStatus(status, said, { error: said }).message).not.toBe(said);
      expect(errorForStatus(status, `HTTP ${status}`).message).not.toBe(`HTTP ${status}`);
    }
  });

  it('writes a message for a 502, the other status a proxy invents', () => {
    // Left out of the mapping while its neighbours were added, so it fell
    // through to a bare APIError — the model read `HTTP 502` or 500 characters
    // of nginx's HTML, which is the failure this whole range exists to remove.
    // It polls through isTransientForPoll, so the wait tools reach it and
    // replay whichever of those two it was into their give-up text.
    // A bare APIError since OPL-5522, as in both SDKs, but still not a bare
    // message.
    const err = errorForStatus(502, 'HTTP 502');
    expect(err.constructor).toBe(APIError);
    expect(err).not.toBeInstanceOf(OriginResponseError);
    expect(err.message).not.toBe('HTTP 502');
    // And it must claim neither of the two things it cannot know. A 520 knows
    // the request arrived; a 502 is that failure and the unreachable one at
    // once, indistinguishable from here.
    expect(err.message).not.toMatch(/did arrive/);
    expect(err.message).not.toMatch(/nothing was started/);
    expect(err.message).toMatch(/unknown/);
    expect(err.message).toMatch(/check/);
    expect(isTransientForPoll(err)).toBe(true);
  });

  it('keeps the exported retry policy off every status whose outcome is unknown', () => {
    // The published contract, which an embedder wraps around calls this server
    // knows nothing about. Every one of these means the request may or may not
    // have been carried out, so `if (isTransient(err)) retry()` around a create
    // is how one computer becomes two.
    //
    // 502 and 504 were on this list until OPL-3724 and are the reason it was
    // rewritten: the docstring beside them already conceded that both can
    // arrive after the platform has acted, which is the same hazard the 52x
    // range was kept out for. A status that is not safe for the riskiest caller
    // of an exported predicate does not belong in it.
    for (const status of [502, 504, 520, 521, 522, 523, 524, 525, 526]) {
      expect(isTransient(errorForStatus(status, `HTTP ${status}`))).toBe(false);
    }
    // What survives is answered by TYPE, with no status numbers at all — the
    // same four classes the TypeScript and Python SDKs now name, so one
    // question has one answer in three clients. A 409 among them only where
    // the platform says it clears (OPL-5975).
    expect(isTransient(errorForStatus(429, 'HTTP 429'))).toBe(true);
    expect(isTransient(errorForStatus(409, 'HTTP 409'))).toBe(false);
    expect(isTransient(errorForStatus(409, 'x', { error: 'x', reason: 'contention' }))).toBe(true);
    // 503 is on the list only for a request that is safe to repeat (OPL-5026).
    expect(
      isTransient(errorForStatus(503, 'HTTP 503', undefined, undefined, { method: 'GET' })),
    ).toBe(true);
    expect(
      isTransient(errorForStatus(503, 'HTTP 503', undefined, undefined, { method: 'POST' })),
    ).toBe(false);
    expect(isTransient(new ConnectivityError('fetch failed'))).toBe(true);
  });

  it('discards the proxy error page rather than truncating it into the message', () => {
    const html = '<!DOCTYPE html><html><body>error code: 522</body></html>';
    expect(errorForStatus(522, html).message).not.toMatch(/DOCTYPE/);
  });
});

describe('the public error surface', () => {
  it('exports both non-HTTP errors thrown by Api', () => {
    expect(PublicCancelledError).toBe(CancelledError);
    expect(PublicConnectivityError).toBe(ConnectivityError);
  });

  it('exports the edge errors an embedder would want to branch on', () => {
    // A host application embedding this server catches by class, and these are
    // the ones whose handling differs most: a gateway timeout leaves work
    // running behind it, an unreachable origin leaves none, and the other two
    // say where the exchange broke. Every class this branch adds to the public
    // surface is pinned, so dropping any one export line fails here rather
    // than silently narrowing what an embedder can catch.
    expect(PublicGatewayTimeoutError).toBe(GatewayTimeoutError);
    expect(PublicOriginResponseError).toBe(OriginResponseError);
    expect(PublicOriginTLSError).toBe(OriginTLSError);
    expect(PublicOriginUnreachableError).toBe(OriginUnreachableError);
  });

  it('exports every class its own retry predicate names', () => {
    // isTransient is exported and answers by TYPE alone since OPL-3724, so an
    // embedder who wants to know WHY it said yes has to be able to catch the
    // four classes it asks about. RateLimitError was the gap: 429 used to be a
    // number inside the predicate and had no class at all, so `retryAfterMs`
    // could not reach a caller and the platform's own "wait this long" was
    // thrown away by everyone but the poll loops.
    // A ConflictError only where the platform says it clears (OPL-5975).
    expect(
      isTransient(
        new ConflictError('the guest agent is not answering yet', 409, {
          error: 'the guest agent is not answering yet',
          reason: 'starting',
        }),
      ),
    ).toBe(true);
    expect(isTransient(new RateLimitError('slow down', 429))).toBe(true);
    // A 503 is transient for a request that is safe to repeat; a change, or a
    // request whose method is unknown, may have happened (OPL-5026).
    expect(
      isTransient(
        new UnavailableError('a hypervisor is out of reach', 503, undefined, undefined, {
          method: 'GET',
        }),
      ),
    ).toBe(true);
    expect(isTransient(new UnavailableError('a hypervisor is out of reach', 503))).toBe(false);
    expect(isTransient(new ConnectivityError('fetch failed'))).toBe(true);
    expect(PublicRateLimitError).toBe(RateLimitError);
    expect(new RateLimitError('slow down', 429, undefined, 30_000).retryAfterMs).toBe(30_000);
  });

  it('exports the one error that carries a number rather than only a message', () => {
    // A 416 answers with the file's real length on its Content-Range, and
    // RangeNotSatisfiableError is where that number survives the trip. An
    // embedder paging a guest file catches this to find out how long the file
    // it guessed about actually is; caught as a bare APIError, the length is
    // gone and the only way on is another guess.
    expect(PublicRangeNotSatisfiableError).toBe(RangeNotSatisfiableError);
    expect(new RangeNotSatisfiableError('outside the file', 416, undefined, 4096).size).toBe(4096);
  });

  it('does not repeat an empty HTTP error status', () => {
    // A 409 the platform did not classify says so (OPL-5975); the status is
    // still said once, not twice.
    const unclassified =
      ' — the platform did not say whether this clears, so treat it as one that does not: do not send it again unchanged. The message usually says what to do instead';
    expect(said(failed(errorForStatus(409, 'HTTP 409')))).toBe(`HTTP 409${unclassified}`);
    expect(said(failed(errorForStatus(409, 'guest still booting')))).toBe(
      `guest still booting (HTTP 409)${unclassified}`,
    );
    expect(said(failed(errorForStatus(400, 'HTTP 400')))).toBe('HTTP 400');
  });
});

describe('a snapshot with a reason attached to it', () => {
  let platform: ReturnType<typeof installFakePlatform>;

  beforeEach(() => {
    platform = installFakePlatform();
  });
  afterEach(() => platform.restore());

  const captures = () => platform.calls.filter((c) => c.method === 'POST');

  it('sends the name the caller gave it', async () => {
    const { call, close } = await connect();
    await call('create_snapshot', { name: 'before the upgrade', memory: true });
    await close();
    expect(captures()).toHaveLength(1);
    expect(captures()[0].body).toEqual({
      name: 'before the upgrade',
      memory: true,
    });
  });

  it('omits a name nobody gave, rather than sending an empty one', async () => {
    // The platform reads an ABSENT name as "generate one from the computer and
    // the time" and an empty string as a name — so a `name: ''` on the wire is
    // the one way to end up with a snapshot that has no name at all, which is
    // worse than the generated one it replaced. Whitespace is the same input
    // wearing a disguise.
    const { call, close } = await connect();
    await call('create_snapshot', {});
    await call('create_snapshot', { name: '   ' });
    await close();
    expect(captures()).toHaveLength(2);
    for (const c of captures()) expect(c.body).toEqual({ memory: false });
  });

  it('says what the snapshot ended up called', async () => {
    // Including when the caller named nothing: the generated name is what
    // list_snapshots will show, and a caller who is never told it has to go
    // looking for the capture it just took.
    const { call, close } = await connect();
    expect(said(await call('create_snapshot', {}))).toContain('as "s"');
    await close();
  });

  it('does not invent a name when the platform sends none back', async () => {
    const real = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ id: 'snap-9' }), {
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;
    try {
      const { call, close } = await connect();
      // `wait: false`, because this is a question about the ACCEPTANCE and the
      // stub answers every request with the same nameless body — a waiting call
      // would spend its whole timeout polling a `/snapshots` that answers an
      // object rather than a list. The sentence under test is the one the 202
      // produces (OPL-4568).
      const out = said(await call('create_snapshot', { name: 'clean install', wait: false }));
      expect(out).toContain('Capture of vm-1 started');
      expect(out).not.toContain(' as "');
      await close();
    } finally {
      globalThis.fetch = real;
    }
  });

  it('builds the body from named arguments, not a positional flag', () => {
    // snapshotBody took a bare boolean until OPL-3747. The shape is pinned so
    // a second boolean cannot be appended to it later and be read the wrong way
    // round at the one call site.
    expect(P.snapshotBody({ memory: false })).toEqual({ memory: false });
    expect(P.snapshotBody({ memory: true, name: '  spaced  ' })).toEqual({
      memory: true,
      name: 'spaced',
    });
  });
});

describe('a guest that will not shut down', () => {
  let platform: ReturnType<typeof installFakePlatform>;

  beforeEach(() => {
    platform = installFakePlatform();
  });
  afterEach(() => platform.restore());

  const stops = () => platform.calls.filter((c) => c.path.endsWith('/stop'));

  it('asks for the forced stop the caller asked for', async () => {
    const { call, close } = await connect();
    await call('stop_computer', { force: true });
    await close();
    expect(stops()).toHaveLength(1);
    // A string, not `1` and not `true`: the platform's schema for this one is
    // `enum: ['true']`, so anything else is a parameter it does not recognise.
    expect(stops()[0].query.get('force')).toBe('true');
  });

  it('omits force on a polite stop rather than sending it false', async () => {
    // `force=false` would be a value outside the platform's enum, which is a
    // 400 at best and an ignored parameter at worst — and the polite stop is
    // the one a caller gets by not asking for anything.
    const { call, close } = await connect();
    await call('stop_computer', {});
    await call('stop_computer', { force: false });
    await close();
    expect(stops()).toHaveLength(2);
    for (const s of stops()) expect(s.query.get('force')).toBeNull();
  });

  it('says the power was pulled, and says it only when it was', async () => {
    // The two stops are indistinguishable in the computer they leave behind:
    // both stopped, both with their disk. Only the answer can say which one
    // threw away what was in RAM.
    const { call, close } = await connect();
    expect(said(await call('stop_computer', { force: true }))).toContain('power was pulled');
    expect(said(await call('stop_computer', {}))).not.toContain('power was pulled');
    await close();
  });

  it('reads the Ack a power action answers as the ok it is', async () => {
    // OPL-3914, found by the first agent to drive this server from the skill.
    // The platform answers every power action with its Ack — `{ok: true}` and
    // no computer — and this server described that as a computer record:
    // `suspend: (unnamed) · (no id) · unknown`, which the agent read as a
    // suspend that had not taken. The id is the one we sent, and the fake
    // platform now answers the real shape, so the record path is only reached
    // if the platform ever changes its mind.
    const { call, close } = await connect();
    for (const tool of [
      'start_computer',
      'stop_computer',
      'suspend_computer',
      'restart_computer',
    ]) {
      const text = said(await call(tool, {}));
      expect(text, tool).toContain('ok — vm-1');
      expect(text, tool).not.toContain('unnamed');
      expect(text, tool).not.toContain('no id');
      expect(text, tool).not.toContain('unknown');
    }
    // A start is the one where "ok" and "usable" are furthest apart.
    expect(said(await call('start_computer', {}))).toContain('until="guest"');
    expect(said(await call('suspend_computer', {}))).not.toContain('until="guest"');
    await close();
  });

  it('still describes a computer record, and still strips its credentials, on either branch', async () => {
    // The fake platform answers the documented Ack, which means the record
    // path in `power` — and the credential sweep in behaviour.test.ts, which
    // runs the four power tools against that same fake — would otherwise be
    // exercised by nothing. So the record is answered here, once with an id and
    // once without: the second is the shape the Ack test is inferred from, and
    // a body with no id is not a body with no `vnc`.
    const { call, close } = await connect();
    const fake = globalThis.fetch;
    const answer = (record: Record<string, unknown>) => {
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(typeof input === 'string' ? input : input.toString());
        if (url.pathname.endsWith('/suspend'))
          return new Response(JSON.stringify(record), {
            headers: { 'Content-Type': 'application/json' },
          });
        return fake(input as never, init);
      }) as typeof fetch;
    };
    const vnc = { url: 'wss://app.test/vnc?token=SECRET-CONTROL' };
    try {
      answer({
        id: 'vm-1',
        name: 'desk',
        status: 'suspended',
        running_ram_mb: 0,
        vnc,
      });
      const record = await call('suspend_computer', {});
      expect(said(record)).toContain('suspend: desk · vm-1 · suspended');
      expect(JSON.stringify(record)).not.toContain('SECRET-CONTROL');

      answer({ ok: true, vnc });
      const ack = await call('suspend_computer', {});
      expect(said(ack)).toContain('suspend: ok — vm-1');
      expect(JSON.stringify(ack)).not.toContain('SECRET-CONTROL');
    } finally {
      globalThis.fetch = fake;
      await close();
    }
  });

  it('offers force on stop and on no other power tool', async () => {
    // start, suspend and restart are different operations with different
    // outcomes; the reason this GAP mattered is that a model with no `force`
    // reaches for one of them, or for delete_computer, instead.
    const { client, close } = await connect();
    const tools = new Map((await client.listTools()).tools.map((t) => [t.name, t]));
    await close();
    // `idempotency_key` on all four since OPL-5127: every lifecycle call takes one.
    expect(Object.keys(tools.get('stop_computer')?.inputSchema.properties ?? {}).sort()).toEqual([
      'computer_id',
      'force',
      'idempotency_key',
    ]);
    // start_computer's own second argument since OPL-5323: resume_only.
    expect(Object.keys(tools.get('start_computer')?.inputSchema.properties ?? {}).sort()).toEqual([
      'computer_id',
      'idempotency_key',
      'resume_only',
    ]);
    for (const other of ['suspend_computer', 'restart_computer']) {
      expect(Object.keys(tools.get(other)?.inputSchema.properties ?? {}).sort()).toEqual([
        'computer_id',
        'idempotency_key',
      ]);
    }
  });

  it('warns about the lost work in the description, not only in the schema', async () => {
    const { client, close } = await connect();
    const stop = (await client.listTools()).tools.find((t) => t.name === 'stop_computer');
    await close();
    expect(stop?.description).toContain('force');
    const force = stop?.inputSchema.properties?.force as { description?: string } | undefined;
    expect(force?.description).toMatch(/lost|written to disk/);
  });
});

describe('an environment for a command, rather than a shell prefix', () => {
  let platform: ReturnType<typeof installFakePlatform>;

  beforeEach(() => {
    platform = installFakePlatform();
  });
  afterEach(() => platform.restore());

  const execs = () => platform.calls.filter((c) => c.path.endsWith('/exec'));

  it('sends the variables the caller named', async () => {
    const { call, close } = await connect();
    await call('exec', {
      command: 'npm run build',
      env: { NODE_ENV: 'production' },
    });
    await close();
    expect(execs()).toHaveLength(1);
    expect(execs()[0].body).toMatchObject({ env: { NODE_ENV: 'production' } });
  });

  it('carries a value the shell would have taken apart', async () => {
    // The whole reason this argument exists. As `FOO=... cmd` every one of
    // these needs the caller to quote it, and the failure is silent: the
    // variable gets the first word, or the rest becomes another argument, or
    // $HOME is expanded by the guest's shell into something the caller never
    // wrote.
    const awkward = {
      MESSAGE: 'two words',
      QUOTED: `it's "fine"`,
      LITERAL: '$HOME and `date`',
      MULTILINE: 'first\nsecond',
    };
    const { call, close } = await connect();
    await call('exec', { command: 'env', env: awkward });
    await close();
    expect((execs()[0].body as Record<string, unknown>).env).toEqual(awkward);
  });

  it('omits an environment nobody gave, rather than sending an empty one', async () => {
    const { call, close } = await connect();
    await call('exec', { command: 'true' });
    await call('exec', { command: 'true', env: {} });
    await close();
    expect(execs()).toHaveLength(2);
    for (const c of execs()) expect(c.body).not.toHaveProperty('env');
  });

  it('refuses a name that is the assignment, before waking the computer', async () => {
    // `{'FOO=bar': ''}` is the prefix-assignment mistake moved into the object,
    // and the platform only notices it after `use` has resumed a suspended
    // guest and billed for the resume. Refused here, nothing is called at all.
    const { call, close } = await connect();
    const res = await call('exec', { command: 'true', env: { 'FOO=bar': '' } });
    expect(res.isError).toBe(true);
    expect(said(res)).toContain("{FOO: 'bar'}");
    expect(execs()).toHaveLength(0);
    await close();
  });

  it.each([
    ['an empty name', { '': 'x' }, /empty name/i],
    ['a NUL in a name', { 'A\0B': 'x' }, /NUL/],
    ['a NUL in a value', { A: 'x\0y' }, /NUL/],
  ])('refuses %s, which the guest agent would silently truncate', async (_what, env, why) => {
    const { call, close } = await connect();
    const res = await call('exec', { command: 'true', env });
    expect(res.isError).toBe(true);
    expect(said(res)).toMatch(why);
    expect(execs()).toHaveLength(0);
    await close();
  });

  it('refuses past the published ceilings on how many and how long (OPL-6081)', () => {
    // The ceilings (64 entries, 4096 bytes an entry) are the platform's policy,
    // now published in its surface manifest and held to it by check-surface,
    // so mirroring them no longer means a change has to land in two places.
    const many = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`V${i}`, 'x']));
    expect(() => P.execEnv(many)).toThrow(/at most 64/);
    expect(() => P.execEnv({ BIG: 'x'.repeat(10_000) })).toThrow(/at most 4096/);
  });

  it('drops an empty environment at the body rather than at the tool', () => {
    expect(P.execEnv(undefined)).toBeUndefined();
    expect(P.execEnv({})).toBeUndefined();
    expect(P.execBody({ command: 'true', env: {} })).toEqual({
      command: 'true',
    });
    expect(P.execBody({ command: 'true', env: { A: '1' } })).toEqual({
      command: 'true',
      env: { A: '1' },
    });
  });

  it('is a launch argument, so exec_poll does not take one', async () => {
    // `env` belongs to starting a process. Offering it on the poll would be an
    // argument that changes nothing, on the one tool a model calls repeatedly.
    const { client, close } = await connect();
    const { tools } = await client.listTools();
    await close();
    const poll = tools.find((t) => t.name === 'exec_poll');
    expect(Object.keys(poll?.inputSchema.properties ?? {})).not.toContain('env');
  });
});

describe('leftover argv', () => {
  it('refuses a positional instead of starting the stdio server', () => {
    expect(() => parse(['help'])).toThrow(/unexpected argument help/);
    expect(() => parse(['--http', 'please'])).toThrow(/unexpected argument please/);
  });
});

describe('read_file raster images and text', () => {
  const real = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = real;
  });

  it('does not return SVG as MCP image content', async () => {
    globalThis.fetch = (async () =>
      new Response('<svg xmlns="http://www.w3.org/2000/svg"></svg>', {
        status: 200,
        headers: { 'Content-Type': 'image/svg+xml', 'Content-Length': '47' },
      })) as typeof fetch;
    const { call, close } = await connect();
    const res = await call('read_file', { path: '/tmp/icon.svg' });
    await close();
    expect(res.content.some((c) => c.type === 'image')).toBe(false);
    expect(said(res)).toContain('<svg');
  });

  it('keeps a file of real U+FFFD characters as text', async () => {
    const body = 'one \uFFFD two \uFFFD three';
    globalThis.fetch = (async () =>
      new Response(Buffer.from(body, 'utf8'), {
        status: 200,
        headers: {
          'Content-Type': 'text/plain',
          'Content-Length': String(Buffer.byteLength(body)),
        },
      })) as typeof fetch;
    const { call, close } = await connect();
    const res = await call('read_file', { path: '/tmp/replacements.txt' });
    await close();
    expect(said(res)).toContain(body);
    expect(said(res)).not.toMatch(/Base64:/);
  });

  it('refuses an empty body for a non-empty 206 window', async () => {
    globalThis.fetch = (async () =>
      new Response(new Uint8Array(), {
        status: 206,
        headers: {
          'Content-Type': 'text/plain',
          'Accept-Ranges': 'bytes',
          'Content-Range': 'bytes 5-5/100',
          'Content-Length': '0',
        },
      })) as typeof fetch;
    const { call, close } = await connect();
    const res = await call('read_file', { path: '/tmp/log.txt', offset: 5 });
    await close();
    expect(res.isError).toBe(true);
    expect(said(res)).toMatch(/206.*Content-Range/i);
    expect(said(res)).not.toMatch(/bytes 5--1/);
  });

  it('applies the text cap to SVG instead of the 8 MiB image window', async () => {
    const body = `<svg>${'x'.repeat(300 * 1024)}</svg>`;
    globalThis.fetch = (async () =>
      new Response(body, {
        status: 200,
        headers: {
          'Content-Type': 'image/svg+xml',
          'Content-Length': String(Buffer.byteLength(body)),
        },
      })) as typeof fetch;
    const { call, close } = await connect();
    const res = await call('read_file', { path: '/tmp/big.svg' });
    await close();
    expect(res.content.some((c) => c.type === 'image')).toBe(false);
    expect(said(res)).toContain(`bytes 0-${256 * 1024 - 1}`);
    expect(said(res)).toMatch(/truncated: showed 262144 of 307211/);
    expect(said(res).length).toBeLessThan(MAX_INLINE_IMAGE_BYTES);
  });

  it('does not treat an invalid 0xff 0xfe suffix as truncated UTF-8', async () => {
    const body = Buffer.concat([Buffer.from('hello'), Buffer.from([0xff, 0xfe])]);
    globalThis.fetch = (async () =>
      new Response(body, {
        status: 200,
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(body.length),
        },
      })) as typeof fetch;
    const { call, close } = await connect();
    const res = await call('read_file', { path: '/tmp/blob.bin' });
    await close();
    expect(said(res)).toMatch(/Base64:/);
    expect(said(res)).toContain(body.toString('base64'));
  });
});

describe('selection generations under eviction pressure', () => {
  it('does not evict a generation an in-flight use_computer still holds', () => {
    const session = new Session({ apiKey: 'com_test', baseUrl: BASE });
    const snapped = session.beginSelection('vm-target');
    expect(snapped).toBe(0);
    session.unbind('vm-target');
    for (let i = 0; i < 300; i++) session.unbind(`vm-other-${i}`);
    expect(session.bindIfCurrent('vm-target', '1280x800x24', snapped)).toBe(false);
    session.endSelection('vm-target');
  });
});

describe('a connection failure after the request was sent (OPL-3855)', () => {
  // The hazard, as one sentence: `computers.create()` reaches the platform, the
  // platform builds the computer, and the socket dies while the response is
  // being read. Every client wrapped that in the class whose name says the
  // request never left, so `isTransient` said yes, an embedder replayed the
  // create, and the account paid for two computers.
  //
  // Real sockets rather than a stubbed fetch, deliberately. What is under test
  // is whether undici's cause chain can be read to tell the two phases apart —
  // a stub that throws a hand-made error would only test the classifier against
  // errors this file invented, which is the half that was never in doubt.

  /** A TCP server that behaves however the test needs, and the base URL for it. */
  const serving = async (
    handler: (socket: Socket) => void,
    scheme: 'http' | 'https' = 'http',
  ): Promise<{ url: string; close: () => Promise<void> }> => {
    const server = createSocketServer(handler);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    return {
      url: `${scheme}://127.0.0.1:${port}/api/v1`,
      close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    };
  };

  const failureFrom = async (url: string): Promise<unknown> => {
    try {
      await new Api('com_test', url).json('GET', 'computers');
      throw new Error('expected the request to fail');
    } catch (err) {
      return err;
    }
  };

  // A label of 64 characters, where RFC 1035 allows 63. The resolver rejects the
  // name on its own grammar and answers without a query, so this is `ENOTFOUND`
  // with `syscall: 'getaddrinfo'` in about a millisecond, off the network
  // entirely (OPL-4504).
  //
  // It replaced `no-such-host-xyzzy.invalid`, which reddened main once on the
  // Node 24 leg. `.invalid` is reserved by RFC 2606 and SHOULD NXDOMAIN at once,
  // but that is a statement about the runner's resolver rather than about this
  // code: one that pauses, retries, or walks a search-domain list spends the
  // whole budget, and the assertion never runs. Measured over 40 runs on Node 20
  // and 26, the spelling below never exceeded 38ms.
  //
  // Still a real lookup rather than a stubbed fetch, which is the point of the
  // note at the top of this describe: what is under test is that undici really
  // does surface a DNS failure as `getaddrinfo` — the branch of the allow-list
  // in `neverDispatched` that the closed port beside it does not reach. A
  // hand-made error would test that allow-list against this file's own guess at
  // the spelling, which is the half that was never in doubt.
  const UNRESOLVABLE = `${'a'.repeat(64)}.invalid`;

  it('says the request never left only when it can prove that', async () => {
    // A closed port and a name that does not resolve. Nothing was written, so
    // replaying even a create is safe and the public predicate may say so.
    //
    // Port 2 rather than an ephemeral one bound and closed here: the OS is free
    // to hand a just-released ephemeral port to another listener, and this suite
    // runs files concurrently with test/http.test.ts binding dozens of them — a
    // collision would dispatch the request and fail below, pointing at the
    // classifier rather than at the port. Not port 1, which fetch refuses
    // outright as a bad port, so it never reaches a connect to be refused.
    for (const url of ['http://127.0.0.1:2/api/v1', `http://${UNRESOLVABLE}/api/v1`]) {
      const err = await failureFrom(url);
      expect(err).toBeInstanceOf(ConnectivityError);
      expect(err).not.toBeInstanceOf(ConnectivityInterruptedError);
      expect(isTransient(err)).toBe(true);
      expect(isTransientForPoll(err)).toBe(true);
    }
    // An explicit budget as well, because the default is what ran out. Two real
    // connect failures need milliseconds; 20s is the file's own figure for "a
    // loaded runner is not a failing assertion", and a test that has already
    // reddened main should not be left on an implicit clock.
  }, 20000);

  it('still gets a getaddrinfo failure out of the runtime for that name', async () => {
    // A statement about the runtime rather than about this client, and it has to
    // ask the RIGHT runtime: `platformFetch()` is undici's own fetch with the
    // platform dispatcher, which is a different copy of undici from the one
    // Node bundles, and the note above `platformFetch` records that the two have
    // already diverged behaviourally. A bare `globalThis.fetch` here would watch
    // the copy no platform call goes through, so the package changing its DNS
    // spelling would break real requests while this stayed green.
    //
    // What it guards is narrower than "the error shape changed" — that case is
    // already loud, because the loop above asserts per URL and a DNS failure
    // `neverDispatched` no longer matches throws `ConnectivityInterruptedError`
    // on the second iteration. The silent case is the name starting to RESOLVE:
    // a wildcard resolver behind a captive portal answers an address, the
    // failure becomes `syscall: 'connect'`, and the case above passes on the
    // closed port's own branch while the `getaddrinfo` half of
    // `neverDispatched`'s allow-list is exercised by nothing at all.
    const raw = await platformFetch()(`http://${UNRESOLVABLE}/api/v1`, {
      dispatcher: PLATFORM_DISPATCHER,
    } as RequestInit).then(
      // Resolving is the failure this is watching for, and an undrained body
      // holds the socket open — a teardown hang on top of the real assertion
      // buries which of the two went wrong.
      async (resp: Response) => {
        await resp.body?.cancel();
        return resp;
      },
      (e: unknown) => e,
    );
    // The production walk, not a copy of it: bounded against a cyclic `cause`,
    // guarded on a non-array `errors`, and it recurses into the dual-stack
    // `AggregateError`'s members the way the classifier reading this chain does.
    expect([...causes(raw)].map((c) => c.syscall)).toContain('getaddrinfo');
  }, 20000);

  it('does not read a TLS alert after the handshake as a connect failure', async () => {
    // The prefix that used to be here — `ERR_SSL_` — is how Node spells every
    // OpenSSL reason, fatal alerts included, and an alert can arrive on any
    // record. A TLS-terminating proxy that dies while the response is being
    // read answers one of these with the request long since on the wire, so the
    // prefix put a possibly-dispatched failure into the class that says nothing
    // was sent. That is the bug this whole file is about, reintroduced by the
    // first fix for it.
    const real = globalThis.fetch;
    try {
      for (const code of [
        'ERR_SSL_TLSV1_ALERT_INTERNAL_ERROR',
        'ERR_SSL_SSLV3_ALERT_BAD_RECORD_MAC',
        'ERR_SSL_DECRYPTION_FAILED_OR_BAD_RECORD_MAC',
        // Node's own prefix is no safer, which is why neither survived:
        // renegotiation is by definition mid-connection.
        'ERR_TLS_RENEGOTIATION_DISABLED',
      ]) {
        globalThis.fetch = (async () => {
          throw Object.assign(new TypeError('fetch failed'), {
            cause: Object.assign(new Error(code), { code }),
          });
        }) as typeof fetch;
        const err = await new Api('com_test', BASE)
          .json('GET', 'computers')
          .catch((e: unknown) => e);
        expect(err, code).toBeInstanceOf(ConnectivityInterruptedError);
        expect(isTransient(err), code).toBe(false);
      }
      // And the handshake codes that ARE named still answer the other way, so
      // this is a narrowing rather than a surrender.
      for (const code of ['ERR_SSL_WRONG_VERSION_NUMBER', 'CERT_HAS_EXPIRED']) {
        globalThis.fetch = (async () => {
          throw Object.assign(new TypeError('fetch failed'), {
            cause: Object.assign(new Error(code), { code }),
          });
        }) as typeof fetch;
        const err = await new Api('com_test', BASE)
          .json('GET', 'computers')
          .catch((e: unknown) => e);
        expect(err, code).toBeInstanceOf(ConnectivityError);
        expect(err, code).not.toBeInstanceOf(ConnectivityInterruptedError);
        expect(isTransient(err), code).toBe(true);
      }
    } finally {
      globalThis.fetch = real;
    }
  });

  it('treats a handshake failure as a connect failure', async () => {
    // TLS completes before the request exists, so a certificate or protocol
    // mismatch is still "never left" — here, https onto a plaintext port.
    const { url, close } = await serving((socket) => {
      socket.on('data', () => socket.write('not tls at all\r\n'));
    }, 'https');
    try {
      const err = await failureFrom(url);
      expect(err).toBeInstanceOf(ConnectivityError);
      expect(err).not.toBeInstanceOf(ConnectivityInterruptedError);
      expect(isTransient(err)).toBe(true);
    } finally {
      await close();
    }
  });

  it('does not promise a blind replay once the request is on the wire', async () => {
    // Three shapes of the same outcome — the platform got the request and the
    // answer was lost — and the phase is what they share, not the errno.
    const cases: Array<[string, (socket: Socket) => void]> = [
      ['reset with the request sent', (socket) => socket.on('data', () => socket.destroy())],
      [
        'a response that is not HTTP',
        (socket) =>
          socket.on('data', () => {
            socket.write('NOT HTTP AT ALL\r\n\r\n');
            socket.end();
          }),
      ],
      [
        'a body that dies mid-stream',
        (socket) =>
          socket.on('data', () => {
            socket.write(
              'HTTP/1.1 200 OK\r\nContent-Length: 100\r\nContent-Type: application/json\r\n\r\n{"a":',
            );
            setTimeout(() => socket.destroy(), 30);
          }),
      ],
    ];
    for (const [what, handler] of cases) {
      const { url, close } = await serving(handler);
      try {
        const err = await failureFrom(url);
        expect(err, what).toBeInstanceOf(ConnectivityInterruptedError);
        // Still a ConnectivityError, which is what makes the split non-breaking:
        // an existing catch block, and the poll predicate's floor, see no change.
        expect(err, what).toBeInstanceOf(ConnectivityError);
        // The two predicates, disagreeing on purpose. A create must not be
        // replayed blind; a GET the wait loops poll may be read again.
        expect(isTransient(err), what).toBe(false);
        expect(isTransientForPoll(err), what).toBe(true);
        // And the message says which of the two happened, since the old one
        // told every reader the platform had not been reached.
        expect((err as Error).message, what).toMatch(/unknown rather than undone/);
      } finally {
        await close();
      }
    }
  });

  it('is the same class through the public entrypoint', () => {
    // src/index.ts is the library face, and a second copy of a class is a
    // silent `instanceof` that never matches.
    expect(PublicConnectivityInterruptedError).toBe(ConnectivityInterruptedError);
    expect(new PublicConnectivityInterruptedError('lost') instanceof PublicConnectivityError).toBe(
      true,
    );
  });

  it('rides out a body reset it used to die on', () => {
    // The half of this that was not a predicate bug. A socket that dies
    // mid-body surfaces from fetch as `TypeError: terminated`, which the old
    // name-only test in readBody did not match, so it came out as a raw
    // TypeError — neither transient nor pollable. A wait loop ended reporting a
    // machine unreachable over a blip it existed to outlast.
    const terminated = new TypeError('terminated');
    (terminated as { cause?: unknown }).cause = Object.assign(new Error('other side closed'), {
      code: 'UND_ERR_SOCKET',
    });
    expect(isTransientForPoll(terminated)).toBe(false);
    expect(isTransientForPoll(new ConnectivityInterruptedError('lost'))).toBe(true);
  });
});

describe('the tools our own prose tells a model to call', () => {
  let platform: ReturnType<typeof installFakePlatform>;
  beforeEach(() => {
    platform = installFakePlatform();
  });
  afterEach(() => platform.restore());

  // OPL-3869. `get_desktop_url` spent its whole life telling the agent to move
  // text with `run_command`, and there has never been a tool by that name — the
  // command tool is `exec`. Nothing caught it because a description is a
  // string, and a string that names a tool is indistinguishable from a string
  // that does not until a model tries to call it and gets nothing back.
  //
  // So: every tool-shaped identifier we write, in a description or in an answer,
  // has to be a tool we register. The pattern is anchored on the verbs the
  // registry actually uses, which is what keeps `computer_id`, `allow_partial`
  // and `view_url` out of it while `run_command` lands squarely in.
  // Every snake_case identifier, not a verb allowlist. The allowlist was the
  // second version of this test and it was wrong in the way allowlists are:
  // `execute_command` and `invoke_tool` are exactly the shape of the bug and
  // neither starts with a verb we thought to enumerate. So the net is cast wide
  // and the non-tool wire identifiers we legitimately write are named here,
  // where adding one is a deliberate line in a diff rather than a silence.
  //
  // EVERY ENTRY MUST BE A WIRE IDENTIFIER — a parameter, a response field, a
  // header — and never a tool. That is a rule for the reader, because no test
  // can enforce it: `take_snapshot` sat on this list whitelisting the exact
  // phantom name the commit above had just deleted from `get_desktop_url`, and
  // an attempt to catch that automatically foundered on `view_token` and
  // `clipboard_channel`, which are genuine platform fields this server never
  // spells in its own source either. Absence from `src/` does not separate the
  // two. So: before adding a line here, say which field it is. If you cannot
  // name one, it is a tool that does not exist and the fix is in the prose.
  const IDENTIFIER = /\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g;
  const SKILL = new URL('../plugin/skills/mandala-computer/SKILL.md', import.meta.url);
  const NOT_TOOLS = new Set([
    'upload_id', // resumable upload identity parameter, not a tool
    // build_template names it: the code a build refused for want of a builder
    // verified as encrypting its storage carries. A refusal code, not a tool.
    'store_not_encrypted',
    // exec, open_url and clone_snapshot name them: the reason and codes a
    // macOS computer is refused with, and the code a clone of a macOS snapshot
    // from a release the host no longer offers is refused with. Not tools.
    'unsupported_on_macos',
    'not_supported_on_macos',
    'template_unavailable',
    // Parameters and response fields we name in prose, on purpose.
    'computer_id',
    'allow_partial',
    'ram_mb',
    'disk_gb',
    // list_audit_log's fields and an example action, named in its description.
    'key_id',
    'retention_days',
    'role_changed',
    // The account closure actions list_audit_log's description names: entries
    // of the log, not tools. No tool reads or cancels a closure (OPL-7187).
    'closure_requested',
    'closure_cancelled',
    'closure_started',
    // get_account's disk pool fields, named in its description.
    'configured_disk_gb',
    'kept_build_gb',
    'idle_suspend_min',
    // A computer's end time, in its two spellings: parameters of
    // create_computer and update_computer, and a field get_computer answers.
    'ends_at',
    'ends_in_hours',
    'timeout_s',
    // The wait before the picture an input tool takes with screenshot: true
    // (OPL-7285). A parameter of the input tools, not a tool.
    'settle_ms',
    // That picture's shape (OPL-7285), named in one another's descriptions,
    // and press_key's hold, which the flag cannot be sent with. Parameters.
    'screenshot_width',
    'screenshot_scale',
    'screenshot_format',
    'screenshot_quality',
    'hold_seconds',
    // run_agent's own loop bound, named in its description because a client
    // that cannot hold the request open past its default timeout has to lower
    // it. A parameter, not a tool.
    'max_steps',
    // set_computer_secrets names it: an entry keeps its current pin only by
    // naming it. A field of one entry in `secrets`, not a tool.
    'revision_id',
    // update_computer names both: a browser proxy's credentials are kept only
    // by copying the id from get_computer's browser_proxy. A parameter and its
    // field, not tools.
    'browser_proxy',
    'credentials_secret_id',
    // Agent stop terminal values, not callable tools.
    'end_turn',
    'time_limit',
    // exec_poll names it: the field that says a background command's output
    // cannot be read. A response field, not a tool.
    'output_unavailable',
    // get_execution and read_execution_output name it: today's one value of
    // output_unavailable. A response value, not a tool.
    'daemon_restarted',
    // exec_poll names it: the field that says a recovered command line was
    // cut. A response field, not a tool.
    'command_truncated',
    // suspend_computer names both: the refusal field that says saving never
    // began, and its one value. A response field and value, not tools.
    'suspend_outcome',
    'not_started',
    // list_public_urls and create_public_url name it: the domain every public
    // URL's label sits under, a field of the listing. Not a tool.
    'base_domain',
    // The MANDALA_TAGS tag for the four public URL tools, named in the skill's
    // list of tags; the first tag with an underscore in it. Not a tool.
    'public_urls',
    // The credential gateway tools name these: fields of a binding, and the
    // MANDALA_TAGS tag for the three tools (OPL-6246). Not tools.
    'base_url',
    'path_prefix',
    'auth_header',
    'credential_gateway',
    // whoami and list_api_keys name it: the field saying whether a key may
    // manage API keys (OPL-5053). A response field, not a tool.
    'manage_keys',
    // And these two: when a key stops working, and the computers it is limited
    // to. Response fields, not tools.
    'expires_at',
    'computer_ids',
    // The lifecycle operation tools name the id a lifecycle answer carries,
    // and the platform's failure codes a failed one carries (OPL-5124).
    // Response fields and values, not tools.
    'operation_id',
    // Every lifecycle tool's own parameter (OPL-5127), named in the descriptions
    // that say how to send a call again without it being done twice.
    'idempotency_key',
    'start_failed',
    'build_failed',
    'computer_gone',
    'move_failed',
    'restore_failed',
    'resize_not_applied',
    // Activity-page history continuation and revision-change checkpoints.
    'next_cursor',
    'changes_cursor',
    'snapshot_id',
    'template_id',
    'build_id',
    'workspace_id',
    'exit_code',
    // The two output fields on every exec route (OPL-4542). Response fields —
    // named in prose because a model that gets one has to know it is holding
    // base64 rather than the text the sibling field carries.
    'stdout_b64',
    'stderr_b64',
    'view_url',
    'view_token',
    'embed_url',
    'terminal_url',
    'created_at',
    'started_at',
    'finished_at',
    'build_failed',
    'snapshot_schedule',
    'idle_console',
    'boot_capture',
    'clipboard_channel',
    'cheapest_plan',
    'from_x',
    'from_y',
    // A field on what poll_events and wait_for_event answer with (OPL-3926):
    // how many events are still buffered behind the batch that was returned.
    'more_waiting',
    // A delivery state on what list_webhook_deliveries answers with (OPL-4306):
    // an attempt is running. A state, not a tool.
    'in_flight',
    // Stable execution identity and independent byte-position parameters.
    'execution_id',
    'stdout_offset',
    'stderr_offset',
    // Retained metadata identity and explicit artifact nomination/presentation parameters.
    'result_id',
    'expected_size',
    'expected_sha256',
    'max_bytes',
    // clone_snapshot's consent to resuming a memory snapshot of a computer
    // that held secrets (OPL-4965). A parameter, named in its own description.
    'inherit_secrets',
    // A file transfer's opt-out of resuming a computer (OPL-5026). A parameter.
    'no_wake',
    // Response fields named in prose (OPL-5026): whether a snapshot can be
    // restored where its computer now lives, and whether a computer is still
    // missing a change to its secrets.
    'restore_available',
    'secrets_pending',
    // OPL-5323: the key that minted a key (list_api_keys), a workspace
    // member's fields (list_workspace_members), and the platform's refusal code
    // a spent or still-running idempotency key answers with. Response fields
    // and codes.
    'minted_by_key_id',
    'user_id',
    'accepted_at',
    // A member waiting for a seat (OPL-5919), named by list_workspace_members
    // since OPL-5975. A response field.
    'seat_suspended',
    'idempotency_outcome_unknown',
    'idempotency_in_progress',
    // The refusal a pinned screenshot gets once its capture is gone (OPL-5856),
    // named in the skill (OPL-5905).
    'stale_capture',
    // OPL-5866: the credit journal's paging field (get_credits), and a run on
    // credits' cost cap and the stop reasons that report it.
    'next_before',
    'max_cost_usd',
    'max_cost',
    'credits_exhausted',
    // OPL-6085: the thread a run is kept in and a background run's id, both
    // parameters, and the stop a run that ran out of rate budget reports.
    'thread_id',
    'run_id',
    'rate_limited',
    // get_agent_thread's paging parameter.
    'before_turn',
    // OPL-6587: the retained store's quota refusal code, an artifact listing
    // row's id, a webhook delivery's newest error, and the field of an SSH key
    // challenge holding the command that signs it. Codes and response fields.
    'result_quota_exhausted',
    'artifact_id',
    'last_error',
    'sign_command',
    // Agent schedules: a schedule's id, a parameter of the tools that name one.
    'schedule_id',
    // OPL-7035: the retained store's capacity refusal code, and the field and
    // word a schedule reports when the thread it continued was deleted.
    'result_capacity',
    'paused_reason',
    'thread_deleted',
    // OPL-7737: the code a macOS suspend is refused with when its host lacks
    // the disk space to save the session. Not a tool.
    'insufficient_storage',
    // OPL-7741: the code a snapshot of a macOS computer that is not stopped is
    // refused with, a webhook's field, and a computer's proxy setting.
    'not_stopped',
    'disabled_reason',
    'egress_proxy',
    // OPL-7988: a suspend's refusal codes on a macOS computer, the code of a
    // create or clone on a full Mac, and the quota field get_account's Mac limit
    // is not part of. Codes and a response field.
    'suspend_failed',
    'secrets_bound',
    'host_full',
    'kept_computers',
    // OPL-7989: the halves of the `object.verb` actions list_audit_log names,
    // such as computer.stopped_no_plan. Values of an entry's action.
    'two_factor',
    'desktop_credentials',
    'signed_in',
    'switched_in',
    'suspended_over_plan',
    'stopped_over_plan',
    'stopped_no_plan',
    'suspended_out_of_credit',
    'deleted_out_of_credit',
    'deletion_warned',
    'suspended_trial_ended',
    'stopped_trial_ended',
    'deleted_trial_ended',
    'started_after_host_restart',
    'start_failed_after_host_restart',
    'seat_restored',
    // OPL-7990: the field of get_credits' plan grant that reads 0 until a renewal
    // is paid. A response field.
    'granted_micros',
  ]);

  it('names only tools that exist', async () => {
    // WITH a model key, which is not a detail. `run_agent` is registered only
    // when one is present, so a keyless server hides both its own description
    // and its name — and a scan run that way would have called a mention of
    // `run_agent` in somebody else's description a phantom tool. The registry
    // has to be the widest one this server can have.
    const { client, call, close } = await connect({ modelKey: 'sk-test' });
    const registered = new Set((await client.listTools()).tools.map((t) => t.name));
    expect(registered.has('run_agent'), 'the keyed server registers run_agent').toBe(true);
    // These closed non-tool exceptions must still name real registered parameters.
    const tools = (await client.listTools()).tools;
    for (const [tool, parameter] of [
      ['get_result', 'result_id'],
      ['publish_artifact', 'expected_size'],
      ['publish_artifact', 'expected_sha256'],
      ['read_artifact', 'max_bytes'],
      ['clone_snapshot', 'inherit_secrets'],
    ]) {
      expect(
        tools.find((entry) => entry.name === tool)?.inputSchema.properties,
        tool,
      ).toHaveProperty(parameter);
    }

    const prose: { where: string; text: string }[] = [];
    // The server's own instructions, which are prose a model reads BEFORE any
    // tool description and which name eight tools. They were outside the scan
    // entirely — the largest single piece of tool-naming text we ship.
    prose.push({
      where: 'server instructions',
      text: client.getInstructions() ?? '',
    });
    // The Claude Code skill (OPL-3914), which is prose a model reads before it
    // has even started this server, and which names more tools than the
    // instructions do. It is the text most likely to drift: a tool renamed here
    // is renamed in its description by the same diff, and in the skill by
    // nobody — the skill is a Markdown file the compiler never reads.
    prose.push({
      where: 'plugin/skills/mandala-computer/SKILL.md',
      text: readFileSync(SKILL, 'utf8'),
    });
    // And run_agent as a session on AI credits has it (OPL-5866): another
    // description, and another set of arguments, that the keyed scan cannot see.
    // start_agent_run has its own funded variant (OPL-6085).
    const funded = await connect({ funded: true });
    const fundedTools = (await funded.client.listTools()).tools.filter(
      (t) => t.name === 'run_agent' || t.name === 'start_agent_run',
    );
    await funded.close();
    expect(fundedTools, 'the funded server registers both run starters').toHaveLength(2);
    for (const t of [...(await client.listTools()).tools, ...fundedTools]) {
      prose.push({ where: `${t.name} description`, text: t.description ?? '' });
      for (const [arg, schema] of Object.entries(t.inputSchema.properties ?? {})) {
        const d = (schema as { description?: string }).description;
        if (d) prose.push({ where: `${t.name}.${arg} description`, text: d });
      }
    }
    // The answers too, not only the schema. The bug was in an answer — and
    // `get_desktop_url` has TWO of them behind the platform's clipboard field
    // (OPL-3870), so the bridged fixture is asked for as well. The branch it
    // reaches is the one that names no cold-boot recipe; the branch the default
    // computer reaches names five tools, and a scan that saw only one of the
    // two would be blind to whichever it missed.
    for (const args of [{}, { control: true }, { computer_id: 'vm-bridged', control: true }]) {
      prose.push({
        where: `get_desktop_url(${JSON.stringify(args)}) answer`,
        text: said(await call('get_desktop_url', args)),
      });
    }

    const wrong: string[] = [];
    for (const { where, text } of prose) {
      for (const name of text.match(IDENTIFIER) ?? []) {
        if (registered.has(name) || NOT_TOOLS.has(name)) continue;
        wrong.push(`${where} names \`${name}\``);
      }
    }
    expect(wrong, 'text that tells a model to call something we do not register').toEqual([]);
    await close();
  });

  // OPL-3680. The tool half of the skill is guarded above; the environment half
  // was not guarded at all, and it is the half a reader acts on BEFORE any tool
  // exists to be wrong about. A variable renamed in `cli.ts` is renamed in the
  // usage text by the same diff and in this Markdown file by nobody, and the
  // failure that produces is the worst-shaped one this server has: the server
  // starts, the variable is ignored, and every symptom surfaces somewhere else.
  const MANDALA_VAR = /\bMANDALA_[A-Z_]+\b/g;

  function environmentReads(source: string): Set<string> {
    const read = new Set<string>();
    const tree = ts.createSourceFile('settings.ts', source, ts.ScriptTarget.Latest, true);
    const processEnv = (node: ts.Node) =>
      ts.isPropertyAccessExpression(node) &&
      node.name.text === 'env' &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'process';
    const record = (name: string) => {
      if (/^MANDALA_[A-Z_]+$/.test(name)) read.add(name);
    };
    const visit = (node: ts.Node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'env' &&
        node.arguments.length &&
        ts.isStringLiteralLike(node.arguments[0])
      )
        record(node.arguments[0].text);
      if (ts.isPropertyAccessExpression(node) && processEnv(node.expression))
        record(node.name.text);
      if (
        ts.isElementAccessExpression(node) &&
        processEnv(node.expression) &&
        ts.isStringLiteralLike(node.argumentExpression)
      )
        record(node.argumentExpression.text);
      ts.forEachChild(node, visit);
    };
    visit(tree);
    return read;
  }

  it('distinguishes environment reads from unknown variables in comments and prose', () => {
    const read = environmentReads(`
      env('MANDALA_FILTER');
      process.env.MANDALA_PROFILE;
      process.env['MANDALA_API_KEY'];
      // process.env.MANDALA_UNKNOWN; env('MANDALA_UNKNOWN');
      const help = "process.env.MANDALA_UNKNOWN env('MANDALA_UNKNOWN')";
    `);
    expect([...read].sort()).toEqual(['MANDALA_API_KEY', 'MANDALA_FILTER', 'MANDALA_PROFILE']);
    const documented = ['MANDALA_PROFILE', 'MANDALA_UNKNOWN'];
    expect(documented.filter((name) => !read.has(name))).toEqual(['MANDALA_UNKNOWN']);
  });

  it('names only environment variables the CLI and local resolver read', () => {
    // Parse actual reads in both startup modules. Usage strings and comments
    // cannot make an unsupported setting appear implemented.
    const modules = ['../src/cli.ts', '../src/credentials.ts'];
    const read = new Set(
      modules.flatMap((module) => [
        ...environmentReads(readFileSync(new URL(module, import.meta.url), 'utf8')),
      ]),
    );
    expect(read.size, 'the reader found the startup environment accesses').toBeGreaterThan(4);
    const named = new Set(readFileSync(SKILL, 'utf8').match(MANDALA_VAR) ?? []);
    expect(named.size, 'the skill still documents the environment').toBeGreaterThan(0);
    expect(
      [...named].filter((v) => !read.has(v)).sort(),
      'the skill tells a user to export something the server never reads',
    ).toEqual([]);
  });

  it('passes every stdio variable it documents through the plugin manifest', () => {
    // The manifest is the only path those variables take under the plugin:
    // Claude Code starts the server with that env block and nothing else, so a
    // variable documented in the skill and absent there is documented and
    // inert. The exemptions are not stdio settings — they configure the --http
    // listener, which the plugin does not start.
    const HTTP_ONLY = new Set(['MANDALA_ALLOWED_HOSTS', 'MANDALA_ALLOWED_ORIGINS']);
    const plugin = JSON.parse(
      readFileSync(new URL('../plugin/.claude-plugin/plugin.json', import.meta.url), 'utf8'),
    ) as { mcpServers: Record<string, { env?: Record<string, string> }> };
    const passed = plugin.mcpServers.mandala.env ?? {};
    const named = [...new Set(readFileSync(SKILL, 'utf8').match(MANDALA_VAR) ?? [])].filter(
      (v) => !HTTP_ONLY.has(v),
    );
    expect(
      named.filter((v) => !Object.hasOwn(passed, v)).sort(),
      'documented in the skill, and the plugin never hands it to the server',
    ).toEqual([]);
    // Each forwarded from the variable of the same name, and defaulting to
    // empty rather than leaving the literal `${…}` an unset variable would
    // otherwise become — every one of these reads an empty value as unset.
    for (const [name, value] of Object.entries(passed)) {
      expect(value, `${name} is forwarded from the shell's own ${name}`).toBe(`\${${name}:-}`);
    }
  });
});

describe('a refusal the platform put a word on', () => {
  // OPL-3898, and the case it was filed for is the clipboard's. A read or a
  // write against a computer that is STOPPED answers 409, and so does a write
  // that lost the X selection for an instant. One is fixed by sending the same
  // request again and the other only by starting the computer, and until the
  // platform added `reason` the two differed by a sentence it is free to
  // reword — so `isTransient` said yes to both and a generic retry loop spun
  // against a stopped machine until somebody's deadline.
  it('is told apart by the word and not by the sentence', () => {
    const stopped = errorForStatus(409, 'this computer is not running, so it has no clipboard', {
      error: 'this computer is not running, so it has no clipboard',
      reason: 'unavailable',
    });
    const taken = errorForStatus(409, 'the desktop did not take the text', {
      error: 'the desktop did not take the text (something else claimed its clipboard); try again',
      reason: 'contention',
    });
    // Both 409s, both ConflictError, and the answer differs — which is the
    // whole point. Before this, the type was all there was to go on.
    expect(stopped).toBeInstanceOf(ConflictError);
    expect(taken).toBeInstanceOf(ConflictError);
    expect((stopped as APIError).reason).toBe('unavailable');
    expect(isTransient(stopped)).toBe(false);
    expect(isTransient(taken)).toBe(true);
  });

  it('is read off a 400 as readily as off a 409', () => {
    // `unavailable` arrives on both: whoever loses the race to the running
    // check hears the same fact the caller a moment earlier heard, answered
    // 400. Reading the word only on ConflictError would have classified the
    // one and not the other, and a status is not what this is a property of.
    const underfoot = errorForStatus(400, 'the computer stopped underfoot', {
      error: 'the computer stopped underfoot',
      reason: 'unavailable',
    });
    const windows = errorForStatus(400, 'the clipboard is not supported on Windows computers', {
      error: 'the clipboard is not supported on Windows computers',
      reason: 'unsupported',
    });
    expect((underfoot as APIError).reason).toBe('unavailable');
    expect((windows as APIError).reason).toBe('unsupported');
    expect(isTransient(underfoot)).toBe(false);
    expect(isTransient(windows)).toBe(false);
  });

  it('leaves a fifth word, and a malformed one, to the answer we had before', () => {
    // The platform states that an unrecognised value means "no classification
    // given" — which is what makes adding a word later safe. Both memberships
    // are tested rather than one being inferred from the other, so a word this
    // version has never heard of falls through to the type instead of reading
    // as permanent. Since OPL-5975 the type's answer for a 409 is no: the
    // platform documents an absent word as no classification, and treating
    // 409 as uniformly transient "loops forever on half of them". So a fifth
    // word, a malformed one and none at all all answer as unclassified.
    const fifth = errorForStatus(409, 'something new', {
      error: 'something new',
      reason: 'wedged',
    });
    expect((fifth as APIError).reason).toBe('wedged');
    expect(reasonKind((fifth as APIError).reason)).toBeUndefined();
    expect(isTransient(fifth)).toBe(false);
    // Shape-checked like the move offer, and for its reason: this decides a
    // retry policy, so a `reason` that is not a string has to read as nothing
    // said.
    const wrongType = errorForStatus(409, 'x', { error: 'x', reason: 5 });
    expect((wrongType as APIError).reason).toBeUndefined();
    expect(isTransient(wrongType)).toBe(false);
    const unclassified = errorForStatus(409, 'x', { error: 'x' });
    expect((unclassified as APIError).reason).toBeUndefined();
    expect(isTransient(unclassified)).toBe(false);
    // A fifth word on a status that is not a 409 still falls through to that
    // status's own answer: a 429 is a cadence whatever word it carries.
    expect(isTransient(errorForStatus(429, 'x', { error: 'x', reason: 'wedged' }))).toBe(true);
  });

  it('is polled through only by a wait that reads the status next', () => {
    // The deliberate divergence between the two predicates. `unavailable` is a
    // permanent answer to whoever asked — and a computer coming up passes
    // through it, so wait_for_computer's probes, which are followed by a
    // status read that names a stop itself, keep riding it out. Every other
    // wait ends on it (OPL-6081), like every other permanent word.
    const stopped = errorForStatus(409, 'this computer is not running', {
      error: 'this computer is not running',
      reason: 'unavailable',
    });
    expect(isTransient(stopped)).toBe(false);
    expect(isTransientForPoll(stopped)).toBe(false);
    expect(isTransientForPoll(stopped, { unavailable: true })).toBe(true);
  });

  it('reaches the model as the sentence it means', async () => {
    // The word is for a program, and the program on the other end of a tool
    // call is a model that sees nothing but text. So the classification is
    // rendered rather than dropped — without this, the model reads the same
    // prose the predicate could not act on and loops on a stopped computer.
    const real = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          error: 'this computer is not running, so it has no clipboard',
          reason: 'unavailable',
        }),
        { status: 409, headers: { 'Content-Type': 'application/json' } },
      )) as typeof fetch;
    try {
      const { call, close } = await connect();
      const res = await call('read_clipboard', { computer_id: 'vm-1' });
      expect(res.isError).toBe(true);
      const text = said(res);
      expect(text).toContain('this computer is not running, so it has no clipboard');
      // The classification still reaches the model as prose. What it no longer
      // claims is that the state cannot clear: a start that has been admitted
      // raises this same `unavailable` from the platform's bare pid check, and
      // "does NOT clear by waiting" was false of exactly that case (OPL-4631).
      expect(text).toMatch(/will not clear on its own/);
      expect(text).toContain('start_computer');
      expect(text).toContain('wait_for_computer');
      await close();
    } finally {
      globalThis.fetch = real;
    }
  });

  it('says only that it is unclassified about a refusal the platform did not classify', async () => {
    // Appended rather than substituted. A refusal with no word used to read
    // exactly as it did before words existed, which left a model to its
    // instinct, and its instinct is to retry. Since OPL-5975 it says the one
    // thing that is true of it — the platform did not say it clears — after
    // the platform's own sentence, unedited.
    const real = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: "the guest's desktop is not answering yet" }), {
        status: 409,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;
    try {
      const { call, close } = await connect();
      const res = await call('read_clipboard', { computer_id: 'vm-1' });
      expect(said(res)).toBe(
        "the guest's desktop is not answering yet (HTTP 409) — the platform did not say whether this clears, so treat it as one that does not: do not send it again unchanged. The message usually says what to do instead",
      );
      await close();
    } finally {
      globalThis.fetch = real;
    }
  });
});

describe("the desktop socket's clipboard, as the platform now reports it", () => {
  // OPL-3870. This answer used to say "there is no capability field, and a
  // failed attempt does not distinguish an absent channel from a browser that
  // refused the paste" — instruction handed to an agent whose honest form was
  // "try it and see". The platform resolves all three terms it could not see
  // — the vdagent channel, whether the image was verified to carry the agent,
  // and the guest's OS — into one boolean on the body this tool already reads.
  const real = globalThis.fetch;
  const computerWith = (vnc: Record<string, unknown>) =>
    (globalThis.fetch = (async () =>
      new Response(JSON.stringify({ id: 'vm-1', status: 'running', os: 'linux', vnc }), {
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch);
  afterEach(() => {
    globalThis.fetch = real;
  });

  it('says the clipboard crosses the socket where the platform says it was provisioned', async () => {
    computerWith({ url: 'wss://app.test/vnc?token=SECRET', clipboard: true });
    const { call, close } = await connect();
    const text = said(await call('get_desktop_url', { control: true }));
    expect(text).toMatch(/CLIPBOARD CROSSES THIS SOCKET/);
    // Provisioning rather than a live check, which is the caveat a caller acts
    // on: root in that guest can stop the agent afterwards and this does not
    // move, so the endpoints stay the fallback.
    expect(text).toMatch(/PROVISIONED/);
    expect(text).toContain('read_clipboard');
    // And no cold-boot recipe, which is advice for the other branch entirely.
    expect(text).not.toMatch(/stop_computer/);
    await close();
  });

  it('says it does not, and which half to go and get, where the platform says false', async () => {
    computerWith({ url: 'wss://app.test/vnc?token=SECRET', clipboard: false });
    const { call, close } = await connect();
    const text = said(await call('get_desktop_url', { control: true }));
    expect(text).toMatch(/DOES NOT CROSS THIS SOCKET/);
    expect(text).toContain('stop_computer');
    expect(text).toContain('write_clipboard');
    await close();
  });

  it('reads an absent field as false rather than as unknown', async () => {
    // The two ways to be wrong are not symmetric. A false about a working
    // bridge costs the model nothing, since the clipboard tools work there
    // too; a true about an absent one is the silently dropped paste the field
    // exists to end. mandala-computer-python defaults it the same way.
    computerWith({ url: 'wss://app.test/vnc?token=SECRET' });
    const { call, close } = await connect();
    const text = said(await call('get_desktop_url', { control: true }));
    expect(text).toMatch(/DOES NOT CROSS THIS SOCKET/);
    // And never the sentence this ticket was raised over.
    expect(text).not.toMatch(/no capability field/i);
    await close();
  });

  it('does not let a non-string URL through as a link', async () => {
    // `vnc` carries a boolean now, so the object is no longer one type. A
    // number where a URL goes has to read as an absent link rather than be
    // handed on as one and printed under a sentence promising full control.
    computerWith({ url: 42, clipboard: true });
    const { call, close } = await connect();
    const res = await call('get_desktop_url', { control: true });
    expect(res.isError).toBe(true);
    expect(said(res)).toMatch(/no control URL/i);
    await close();
  });
});

describe('a computer whose background slots are all held', () => {
  // OPL-3909. A computer runs at most sixteen background commands (platform
  // OPL-3584), and the seventeenth is refused 409 with no `reason` on it —
  // deliberately, because the slots may be held by servers and the platform
  // will not advise a retry it cannot promise (OPL-3898). This client
  // then said nothing about any of it: `background` recommends the flag for
  // exactly the workload that accumulates handles, no description mentioned a
  // ceiling, and `isTransient` fell back to the type answer for a 409 — which
  // is yes. A host application looping on that predicate spun against a full
  // slot table while the model read a sentence with no next step in it.
  //
  // What is pinned here is the seam. The refusal becomes a next step that names
  // the tool which frees a slot; the two predicates are untouched and still
  // answer by type and by the platform's word; and every other conflict on this
  // route reads exactly as it did before, because the match is on prose and
  // prose is what OPL-3724 got this client out of everywhere it decides a
  // program's behaviour.
  const real = globalThis.fetch;
  const conflict = (body: Record<string, unknown>) =>
    (globalThis.fetch = (async () =>
      new Response(JSON.stringify(body), {
        status: 409,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch);
  afterEach(() => {
    globalThis.fetch = real;
  });

  it('is answered with the tool that frees a slot, not with another attempt', async () => {
    conflict({
      error: 'this computer already has 16 background commands running',
    });
    const { call, close } = await connect();
    const res = await call('exec', {
      command: 'npm run dev',
      background: true,
    });
    await close();

    expect(res.isError).toBe(true);
    const text = said(res);
    // The platform's own sentence survives whole: it is the one that says how
    // many are running and on which computer.
    expect(text).toContain('this computer already has 16 background commands running');
    // And the two things that sentence does not say.
    expect(text).toContain('exec_kill');
    expect(text).toContain('16 are held now');
    // Stopping short of "never retry", which would be false: a build among the
    // sixteen finishes on its own. The answer names both situations.
    expect(text).toMatch(/servers, they do not exit/);
    expect(text).toMatch(/builds or installs/);
  });

  it('reads the cap back off the message rather than writing sixteen into it', async () => {
    // The count is the platform's, so raising the cap there cannot turn this
    // paragraph into a lie about how many are running.
    conflict({
      error: 'this computer already has 32 background commands running',
    });
    const { call, close } = await connect();
    const text = said(await call('exec', { command: 'sleep 600', background: true }));
    await close();
    expect(text).toContain('all 32 are held now');
    expect(text).not.toContain('16');
  });

  it('leaves every other conflict on this route exactly as it was', async () => {
    // The guard against the failure mode of matching prose. A guest agent busy
    // with another call is the ordinary 409 here, it clears on its own, and
    // dressing it up as a full slot table would send the model to kill a
    // command that is not the problem.
    conflict({ error: 'the guest agent is busy with another call' });
    const { call, close } = await connect();
    const text = said(await call('exec', { command: 'true', background: true }));
    await close();
    // Unclassified, so it says so (OPL-5975), and nothing about slots.
    expect(text).toBe(
      `the guest agent is busy with another call (HTTP 409) — ${UNCLASSIFIED_CONFLICT_ADVICE}`,
    );
    expect(text).not.toContain('exec_kill');
  });

  it('defers to the platform if a later version does classify this refusal', async () => {
    // The word is the channel built for deciding this, and it wins. A future
    // platform that says `contention` here knows something this file does not,
    // and two answers arriving at once — one of them guessed off a sentence —
    // is worse than the one that was designed.
    conflict({
      error: 'this computer already has 16 background commands running',
      reason: 'contention',
    });
    const { call, close } = await connect();
    const text = said(await call('exec', { command: 'sleep 600', background: true }));
    await close();
    expect(text).toContain('worth sending again');
    expect(text).not.toContain('exec_kill');
  });

  it('does not read a foreground conflict as a full slot table', async () => {
    // The refusal is only reachable by asking for a slot, so a foreground exec
    // that somehow met this sentence is a platform this client does not
    // understand — and the conservative answer there is the one it gave before.
    conflict({
      error: 'this computer already has 16 background commands running',
    });
    const { call, close } = await connect();
    const text = said(await call('exec', { command: 'true' }));
    await close();
    expect(text).not.toContain('exec_kill');
  });

  it('says the cap in the descriptions a model reads before it calls anything', async () => {
    // The other half of the ticket, and the half that prevents the refusal
    // rather than explaining it. `background` is recommended for servers, which
    // is the workload that fills the table, so the ceiling belongs beside that
    // recommendation and not only in the error.
    const { client, close } = await connect();
    const tools = new Map((await client.listTools()).tools.map((t) => [t.name, t]));
    await close();

    const exec = tools.get('exec');
    expect(exec?.description).toMatch(/sixteen background commands/);
    const background = exec?.inputSchema.properties?.background as {
      description?: string;
    };
    expect(background.description).toMatch(/sixteen/);
    expect(background.description).toContain('exec_kill');
    // And the two tools that hold the other end of a handle say what a slot is
    // and what returns one.
    expect(tools.get('exec_kill')?.description).toMatch(/sixteen background commands/);
    expect(tools.get('exec_poll')?.description).toMatch(/releases[\s\S]*background slot/);
  });

  it('leaves the exported retry predicates answering by type and by word', () => {
    // The line this change does not cross. `isTransient` is a contract with
    // embedders, mirrored word for word by two other clients, and teaching it
    // this sentence is the OPL-3724 mistake with a wider blast radius. It
    // answers by the word alone: none was sent, so the refusal is unclassified,
    // and since OPL-5975 an unclassified 409 is not transient — the slots may
    // be held by servers that never exit. The next step lives in the tool that
    // can print the platform's words beside it.
    const full = errorForStatus(409, 'this computer already has 16 background commands running', {
      error: 'this computer already has 16 background commands running',
    });
    expect(full).toBeInstanceOf(ConflictError);
    expect((full as APIError).reason).toBeUndefined();
    expect(isTransient(full)).toBe(false);
    expect(isTransientForPoll(full)).toBe(false);
  });
});

describe('a window action whose outcome came back unknown', () => {
  // OPL-3910. The platform gives `POST /computers/:id/windows/:window` a 504
  // and the sentence that goes with it: if the guest accepts the action and does
  // not report the result before the deadline, the route answers 504 with no
  // `reason` on purpose, because the action may already have happened and an
  // uncertain outcome is not permission to repeat it (OPL-3898).
  //
  // Nothing in this server retries this route — `isTransientForPoll` rides a 504
  // out, but only the wait loops ask it, and they replay reads. The exposure is
  // the MODEL: it met a timeout under a message ending "the same call again is
  // the move", written for the reads and creates that wording is true of. For a
  // `move` a second attempt is untidy; a `close` asks the application, so the
  // window may be gone, closing, or showing a save prompt.
  const real = globalThis.fetch;
  const answering = (status: number, body?: Record<string, unknown>) =>
    (globalThis.fetch = (async () =>
      new Response(body === undefined ? null : JSON.stringify(body), {
        status,
        headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      })) as typeof fetch);
  afterEach(() => {
    globalThis.fetch = real;
  });

  it('is answered with a read, and never with the same call again', async () => {
    answering(504);
    const { call, close } = await connect();
    const res = await call('window_action', {
      window_id: '0x2600003',
      action: 'move',
      x: 10,
      y: 20,
    });
    await close();

    expect(res.isError).toBe(true);
    const text = said(res);
    expect(text).toContain('UNKNOWN');
    expect(text).toContain('may already have been applied');
    expect(text).toContain('list_windows');
    // And not the generic 504 tail, which is the sentence this route cannot
    // afford: it is written for callers whose request is safe to replay.
    expect(text).not.toContain('the same call again is the move');
  });

  it('says a close may be waiting on a save prompt, and not so of the rest', async () => {
    answering(504);
    const { call, close } = await connect();
    const closing = said(await call('window_action', { window_id: '0x2600003', action: 'close' }));
    const resizing = said(
      await call('window_action', {
        window_id: '0x2600003',
        action: 'resize',
        width: 640,
        height: 480,
      }),
    );
    await close();

    expect(closing).toContain('showing a save prompt');
    expect(closing).toContain('If list_windows no longer has it, the close is done');
    // The others are untidy on a repeat, and saying otherwise would train the
    // model to distrust an answer that is usually harmless.
    expect(resizing).toContain('untidy rather than destructive');
    expect(resizing).not.toContain('save prompt');
  });

  it.each([
    'the guest agent accepted the action and did not report back',
    'the guest did not answer in time; the window action may have completed',
    'gateway timeout',
    'the action might already have run',
    'timed out before dispatch could be confirmed',
    'could not confirm that the request was not dispatched',
  ])(
    'adds the next step when a structured response leaves dispatch possible: %s',
    async (error) => {
      // The platform's own timeout sentence is structured too, so a body cannot
      // by itself mean that this handler has nothing to add. Positive acceptance,
      // a generic gateway timeout, an unfamiliar rewording and a sentence that
      // merely contains "before dispatch", or quotes non-dispatch as something
      // unconfirmed, are all unsafe to replay. Only a complete explicit
      // assertion of non-dispatch can settle the outcome. The second sentence
      // is the current platform's exact wire message.
      answering(504, { error });
      const { call, close } = await connect();
      const text = said(
        await call('window_action', {
          window_id: '0x2600003',
          action: 'close',
        }),
      );
      await close();

      expect(text).toContain(error);
      expect(text).toContain('UNKNOWN');
      expect(text).toContain('list_windows');
    },
  );

  it.each([
    'upstream unavailable before dispatch',
    'the window action was not dispatched',
    'the request has not been dispatched',
  ])('leaves an explicit non-dispatch response authoritative: %s', async (error) => {
    // A gateway that rejected the request before dispatch knows the outcome is
    // not unknown. Prefixing this sentence and then forbidding a retry would
    // make the tool contradict the one hop that can settle that question.
    answering(504, { error });
    const { call, close } = await connect();
    const text = said(
      await call('window_action', {
        window_id: '0x2600003',
        action: 'close',
      }),
    );
    await close();

    expect(text).toBe(`${error} (HTTP 504)`);
    expect(text).not.toContain('UNKNOWN');
    expect(text).not.toContain('list_windows');
    expect(text).not.toContain('Do not send this call again');
  });

  it('covers the ceiling as well as the deadline, because both leave it unknown', async () => {
    // A 524 is the same event reached from a proxy's ceiling
    // instead of from the guest's silence, and it carries the stronger form of
    // the same fact: the platform very likely has the request and is working on
    // it. Repeating a close through one is the worse version of the same bug.
    answering(524);
    const { call, close } = await connect();
    const text = said(await call('window_action', { window_id: '0x2600003', action: 'close' }));
    await close();

    expect(text).toContain('HTTP 524');
    expect(text).toContain('list_windows');
    // The 524 tail is about foreground exec and a timeout_s this route does not
    // take, so it goes with the rest of the substituted prose.
    expect(text).not.toContain('timeout_s');
  });

  it('leaves every other failure on this route exactly as it was', async () => {
    answering(409, { error: 'the guest agent is busy with another call' });
    const { call, close } = await connect();
    const text = said(await call('window_action', { window_id: '0x2600003', action: 'focus' }));
    await close();
    expect(text).toBe(
      `the guest agent is busy with another call (HTTP 409) — ${UNCLASSIFIED_CONFLICT_ADVICE}`,
    );
    expect(text).not.toContain('list_windows');
  });

  it('says it in the description too, where a model reads it before it calls', async () => {
    // The error arrives once and is read once; the description is what shapes
    // the call that does not need to fail first.
    const { client, close } = await connect();
    const tools = new Map((await client.listTools()).tools.map((t) => [t.name, t]));
    await close();
    const d = tools.get('window_action')?.description ?? '';
    expect(d).toMatch(/504/);
    expect(d).toContain('list_windows');
    expect(d).toMatch(/not permission to repeat it/);
  });

  it('asks the body, not the message, whether a hop said anything', () => {
    // What `platformSaid` is for. By the time the error exists the message may
    // have been written by this file, so asking it to vouch for itself would
    // answer yes to prose the tool is trying to replace.
    const bare = errorForStatus(504, 'HTTP 504', undefined);
    expect(bare).toBeInstanceOf(GatewayTimeoutError);
    expect(bare.message).not.toBe('HTTP 504');
    expect(platformSaid(bare.body)).toBeUndefined();
    const named = errorForStatus(504, 'upstream gave up', {
      error: 'upstream gave up',
    });
    expect(platformSaid(named.body)).toBe('upstream gave up');
    // Shape-checked like every other body read here: a non-string reads as
    // nothing said rather than being printed as a sentence.
    expect(platformSaid({ error: 5 })).toBeUndefined();
    expect(platformSaid({ error: '' })).toBeUndefined();
    expect(platformSaid('a string body')).toBeUndefined();
  });

  it('leaves the exported retry predicates untouched', () => {
    // The seam, again. A 504 is not transient for an embedder wrapping a create
    // and still is for a wait loop replaying a read — this ticket changes one
    // tool's answer and neither predicate.
    const timeout = errorForStatus(504, 'HTTP 504', undefined);
    expect(isTransient(timeout)).toBe(false);
    expect(isTransientForPoll(timeout)).toBe(true);
  });
});

// --- grok bug hunt, OPL-4218 ---------------------------------------------
//
// One block per confirmed finding, in the order the ticket lists them. What is
// pinned here is the answer a caller gets, not the shape of the fix — several
// of these are one line, and a line is exactly the kind of thing a later
// refactor puts back the way it was.

describe('run_agent under a client that is counting the seconds', () => {
  const stream =
    'event: step\ndata: {"n":1,"detail":"clicked"}\n\n' +
    'event: step\ndata: {"n":2,"detail":"typed"}\n\n' +
    'event: done\ndata: {"stop":"end_turn","text":"Done"}\n\n';

  it('sends notifications/progress, which is the only frame that holds a request open', async () => {
    const real = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(stream, {
        headers: { 'Content-Type': 'text/event-stream' },
      })) as typeof fetch;
    try {
      const { client, close } = await connect({ modelKey: 'sk-test' });
      const seen: { progress: number; total?: number }[] = [];
      const res = (await client.callTool(
        { name: 'run_agent', arguments: { prompt: 'finish' } },
        undefined,
        {
          onprogress: (p) => seen.push({ progress: p.progress, total: p.total }),
        },
      )) as CallToolResult;
      expect(res.isError).toBeFalsy();
      // One per step, increasing, against the total the caller asked for —
      // which is what the SDK's ProgressSchema requires and what a client
      // showing a bar needs.
      expect(seen.map((p) => p.progress)).toEqual([1, 2]);
      expect(seen.every((p) => p.total === 20)).toBe(true);
      await close();
    } finally {
      globalThis.fetch = real;
    }
  });

  it('says in its own description that a run outlasts a default timeout', async () => {
    const { client, close } = await connect({ modelKey: 'sk-test' });
    const tool = (await client.listTools()).tools.find((t) => t.name === 'run_agent');
    expect(tool?.description).toMatch(/resetTimeoutOnProgress/);
    expect(tool?.description).toMatch(/MINUTES/);
    await close();
  });

  it('stops at a well-formed done rather than waiting for a close that may not come', async () => {
    const real = globalThis.fetch;
    let cancelled = false;
    // A stream that sends `done` with a lone-CR blank line and then never ends —
    // the shape a proxy that holds the connection open produces. The second CR
    // completes the frame before it can acquire an optional LF from a later
    // network chunk, so the tool must act on the answer already in hand.
    globalThis.fetch = (async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(`${stream.slice(0, -2)}\r\r`));
          },
          cancel() {
            cancelled = true;
          },
        }),
        { headers: { 'Content-Type': 'text/event-stream' } },
      )) as typeof fetch;
    try {
      const { call, close } = await connect({ modelKey: 'sk-test' });
      const res = await call('run_agent', { prompt: 'finish' });
      expect(res.isError).toBeFalsy();
      expect(said(res)).toMatch(/finished/);
      expect(said(res)).toMatch(/clicked/);
      // The break is what lets the body be released rather than read to an EOF
      // that was never coming.
      expect(cancelled).toBe(true);
      await close();
    } finally {
      globalThis.fetch = real;
    }
  });

  it('still steps over a null done, which is not a result', async () => {
    const real = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        'event: done\ndata: null\n\n' +
          'event: step\ndata: {"n":1,"detail":"clicked"}\n\n' +
          'event: done\ndata: {"stop":"end_turn","text":"Done"}\n\n',
        { headers: { 'Content-Type': 'text/event-stream' } },
      )) as typeof fetch;
    try {
      const { call, close } = await connect({ modelKey: 'sk-test' });
      const res = await call('run_agent', { prompt: 'finish' });
      expect(res.isError).toBeFalsy();
      expect(said(res)).toMatch(/clicked/);
      await close();
    } finally {
      globalThis.fetch = real;
    }
  });
});

describe('deleting a computer that is already gone', () => {
  it('unbinds the session on a 404 rather than leaving it driving a ghost', async () => {
    const real = globalThis.fetch;
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      if ((init?.method ?? 'GET').toUpperCase() === 'DELETE') {
        return new Response(JSON.stringify({ error: 'no such computer' }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      // Everything else answers as the live fixture would, so the tools that
      // run after the delete have a platform to talk to.
      return new Response(JSON.stringify({ id: 'vm-1', status: 'running' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;
    try {
      const { call, close } = await connect();
      const res = await call('delete_computer', {
        computer_id: 'vm-1',
        confirm: true,
      });
      // Not an error: the state the caller asked for is the state that holds.
      expect(res.isError).toBeFalsy();
      // It names both readings of a 404 rather than asserting a deletion: the
      // id may simply not be one on this account.
      expect(said(res)).toMatch(/Nothing was deleted/i);
      expect(said(res)).toMatch(/already destroyed/i);
      expect(said(res)).toMatch(/not one on this account/i);
      // And the binding is gone with it — the next call has nothing to drive
      // and says so, rather than acting on a destroyed machine.
      const after = await call('screenshot', {});
      expect(said(after)).toMatch(/No computer selected/i);
      await close();
    } finally {
      globalThis.fetch = real;
    }
  });
});

describe('a snapshot filter that is only whitespace', () => {
  it('is refused rather than silently listing the whole account', async () => {
    const fake = installFakePlatform();
    try {
      const { call, close } = await connect();
      const res = await call('list_snapshots', { computer_id: '   ' });
      expect(res.isError).toBe(true);
      expect(said(res)).toMatch(/blank/i);
      // The refusal has to name the failure it prevents, because the wrong
      // answer here looked exactly like a correct one.
      expect(said(res)).toMatch(/every snapshot on the account/i);
      await close();
    } finally {
      fake.restore();
    }
  });

  it('still trims a real id, which has always named the same computer', async () => {
    const fake = installFakePlatform();
    try {
      const { call, close } = await connect();
      const res = await call('list_snapshots', { computer_id: '  vm-1  ' });
      expect(res.isError).toBeFalsy();
      await close();
    } finally {
      fake.restore();
    }
  });
});

describe('write_file and half a character', () => {
  it('refuses an unpaired surrogate instead of writing U+FFFD and reporting success', async () => {
    const fake = installFakePlatform();
    try {
      const { call, close } = await connect();
      const res = await call('write_file', {
        path: '/tmp/a.txt',
        content: 'hello \ud800 there',
        encoding: 'utf8',
      });
      expect(res.isError).toBe(true);
      expect(said(res)).toMatch(/unpaired surrogate/i);
      expect(said(res)).toMatch(/Nothing was written/i);
      // Nothing reached the platform — the point is that the file is untouched.
      expect(fake.calls.some((c) => c.method === 'PUT')).toBe(false);
      await close();
    } finally {
      fake.restore();
    }
  });

  it('leaves a whole character alone, emoji included', async () => {
    const fake = installFakePlatform();
    try {
      const { call, close } = await connect();
      const res = await call('write_file', {
        path: '/tmp/a.txt',
        content: 'hello 😀 there',
        encoding: 'utf8',
      });
      expect(res.isError).toBeFalsy();
      await close();
    } finally {
      fake.restore();
    }
  });

  it('shares one scan with the clipboard, which has always refused it', () => {
    expect(P.hasUnpairedSurrogate('\ud800')).toBe(true);
    expect(P.hasUnpairedSurrogate('\udc00')).toBe(true);
    expect(P.hasUnpairedSurrogate('a\ud800b')).toBe(true);
    expect(P.hasUnpairedSurrogate('😀')).toBe(false);
    expect(P.hasUnpairedSurrogate('plain')).toBe(false);
    expect(() => P.clipboardBody('\ud800')).toThrow(/unpaired surrogate/i);
  });
});

describe('a moves table with a malformed row in it', () => {
  it('says how many it could not read, rather than dropping them silently', async () => {
    const real = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      if (url.pathname.endsWith('/moves')) {
        return new Response(
          JSON.stringify({
            moves: [null, { computer_id: 'vm-1', state: 'done', live: false }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ id: 'vm-1', status: 'running' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;
    try {
      const { call, close } = await connect();
      const res = await call('list_moves', {});
      expect(said(res)).toMatch(/ignored 1 malformed move entry/i);
      expect(said(res)).toMatch(/vm-1/);
      await close();
    } finally {
      globalThis.fetch = real;
    }
  });

  it('refuses rather than calling a listing of nothing but bad rows an empty account', async () => {
    const real = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      if (url.pathname.endsWith('/moves')) {
        return new Response(JSON.stringify({ moves: [null, 'nonsense'] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ id: 'vm-1', status: 'running' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;
    try {
      const { call, close } = await connect();
      const res = await call('list_moves', {});
      // "No moves on this account" is an affirmative claim, and an unreadable
      // listing does not establish it.
      expect(res.isError).toBe(true);
      expect(said(res)).not.toMatch(/No moves on this account/);
      expect(said(res)).toMatch(/may still be running/i);
      await close();
    } finally {
      globalThis.fetch = real;
    }
  });

  it('drops the row rather than throwing past the refusal that says the move is still running', async () => {
    const real = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      if (url.pathname.endsWith('/moves')) {
        return new Response(
          JSON.stringify({
            moves: [null, 'nonsense', { computer_id: 'vm-1', state: 'done', live: false }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ id: 'vm-1', status: 'running' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;
    try {
      const { call, close } = await connect();
      const res = await call('list_moves', {});
      // A TypeError here used to escape as a generic failure. The readable row
      // is still readable, and it is the answer.
      expect(said(res)).toMatch(/vm-1/);
      await close();
    } finally {
      globalThis.fetch = real;
    }
  });
});

describe('the Host allowlist an operator actually writes', () => {
  it('matches with and without the bound port, because the SDK compares the whole header', () => {
    // The case that 403'd every direct client: a bare name, a non-default port.
    expect(hostSpellings('mcp.example.com', 3000)).toEqual([
      'mcp.example.com',
      'mcp.example.com:3000',
    ]);
  });

  it('leaves an entry that already names a port exactly as written', () => {
    // That operator has said which port their callers send, and it need not be
    // the one bound here — a proxy in front is the ordinary reason.
    expect(hostSpellings('mcp.example.com:443', 3000)).toEqual(['mcp.example.com:443']);
    expect(hostSpellings('[::1]:3000', 9999)).toEqual(['[::1]:3000']);
  });

  it('brackets a bare IPv6 address rather than appending a port to it', () => {
    // `::1` + `:3000` is `::1:3000`, a string no client can ever send — and
    // leaving `::1` alone would be a list entry matching nothing, which is the
    // same 403 this function exists to prevent. Bracketing is the expansion.
    expect(hostSpellings('::1', 3000)).toEqual(['[::1]', '[::1]:3000']);
  });
});

describe('what counts as a loopback bind', () => {
  it('takes the whole of 127.0.0.0/8 and the names for it', () => {
    for (const h of ['localhost', 'LOCALHOST', '127.0.0.1', '127.0.0.2', '::1', '[::1]']) {
      expect(isLoopbackHost(h), h).toBe(true);
    }
  });

  it('takes IPv4-mapped loopback, which is a local bind by any other spelling', () => {
    // The hole: a v6 socket carrying a v4 loopback address read as "not
    // loopback", so no default Host allowlist and rebinding protection off.
    for (const h of ['::ffff:127.0.0.1', '[::ffff:127.0.0.1]', '::ffff:127.0.0.1%lo']) {
      expect(isLoopbackHost(h), h).toBe(true);
    }
  });

  it('takes every compression of IPv6 loopback, not only the canonical ::1', () => {
    // Node accepts these, reports the bound address as ::1, and leaves
    // cfg.host as the operator's spelling. A string match on ::1 alone
    // skipped the default Host allowlist (adversarial review, OPL-4314).
    for (const h of [
      '0:0:0:0:0:0:0:1',
      '::0:1',
      '0::1',
      '[0:0:0:0:0:0:0:1]',
      '0:0:0:0:0:0:0:1%lo',
    ]) {
      expect(isLoopbackHost(h), h).toBe(true);
    }
  });

  it('still refuses the binds that mean every interface', () => {
    // Unchanged on purpose: these are an operator saying they want this
    // reachable from elsewhere, and a default allowlist would 403 everything.
    for (const h of ['0.0.0.0', '::', 'example.com', '10.0.0.1', '::ffff:10.0.0.1']) {
      expect(isLoopbackHost(h), h).toBe(false);
    }
  });
});

describe('screenshots and the types image content may carry', () => {
  it('refuses an SVG, which read_file has always refused', async () => {
    const real = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response('<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>', {
        headers: { 'Content-Type': 'image/svg+xml' },
      })) as typeof fetch;
    try {
      const { call, close } = await connect();
      const res = await call('screenshot', {});
      expect(res.isError).toBe(true);
      expect(res.content.some((item) => item.type === 'image')).toBe(false);
      expect(said(res)).toMatch(/image\/svg\+xml/);
      await close();
    } finally {
      globalThis.fetch = real;
    }
  });

  it('still hands over a raster capture', async () => {
    const real = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(new Uint8Array([137, 80, 78, 71]), {
        headers: { 'Content-Type': 'image/png' },
      })) as typeof fetch;
    try {
      const { call, close } = await connect();
      const res = await call('screenshot', {});
      expect(res.isError).toBeFalsy();
      expect(res.content.some((item) => item.type === 'image')).toBe(true);
      await close();
    } finally {
      globalThis.fetch = real;
    }
  });
});

describe('a build whose response carries no ref', () => {
  it('omits the clause rather than saying it started for undefined', async () => {
    const real = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ id: 'bld-1' }), {
        status: 202,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;
    try {
      const { call, close } = await connect();
      const res = await call('build_template', {
        document: '{"apiVersion":"mandala/v1"}',
      });
      expect(said(res)).toMatch(/Build bld-1 started\./);
      expect(said(res)).not.toMatch(/undefined/);
      await close();
    } finally {
      globalThis.fetch = real;
    }
  });
});

describe('instructions under MANDALA_NO_LIFECYCLE', () => {
  it('stops naming create_computer once it is no longer registered', async () => {
    const withLifecycle = await connect({ lifecycle: true });
    expect(withLifecycle.client.getInstructions()).toMatch(/create_computer/);
    await withLifecycle.close();

    const without = await connect({ lifecycle: false });
    const text = without.client.getInstructions() ?? '';
    const names = new Set((await without.client.listTools()).tools.map((t) => t.name));
    expect(names.has('create_computer')).toBe(false);
    // A tool a model can see is a tool it will try, and the instructions are
    // the first thing it sees.
    expect(text).not.toMatch(/create_computer/);
    expect(text).toMatch(/use_computer binds/);
    await without.close();
  });
});

describe('a done frame that is not a result', () => {
  it('does not end the run on a record with no stop, discarding the real one behind it', async () => {
    const real = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        'event: step\ndata: {"n":1,"detail":"clicked"}\n\n' +
          // A record, so the old break fired here and reported "ended: unknown"
          // for a run that had in fact succeeded one frame later.
          'event: done\ndata: {}\n\n' +
          'event: done\ndata: {"stop":"end_turn","text":"Done"}\n\n',
        { headers: { 'Content-Type': 'text/event-stream' } },
      )) as typeof fetch;
    try {
      const { call, close } = await connect({ modelKey: 'sk-test' });
      const res = await call('run_agent', { prompt: 'finish' });
      expect(res.isError).toBeFalsy();
      expect(said(res)).toMatch(/finished/);
      expect(said(res)).not.toMatch(/ended: unknown/);
      await close();
    } finally {
      globalThis.fetch = real;
    }
  });

  it('does not hand back a result that is not a string as [object Object]', async () => {
    // The file type-checks `done.stop` three lines earlier and put `done.text`
    // through a bare `String()`. A content-block array — a plausible shape for
    // an agent result — then rendered the run's whole output as
    // `[object Object]`, in the sentence that carries it.
    const real = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        'event: done\ndata: {"stop":"end_turn","text":[{"type":"text","text":"Done"}]}\n\n',
        { headers: { 'Content-Type': 'text/event-stream' } },
      )) as typeof fetch;
    try {
      const { call, close } = await connect({ modelKey: 'sk-test' });
      const res = await call('run_agent', { prompt: 'finish' });
      expect(res.isError).toBeFalsy();
      expect(said(res)).not.toMatch(/\[object Object\]/);
      // Unfamiliar but readable beats confident and empty.
      expect(said(res)).toContain('"Done"');
      await close();
    } finally {
      globalThis.fetch = real;
    }
  });
});

describe('a Host allowlist written as an IPv6 address', () => {
  it('brackets it into the spellings a client can actually send', () => {
    // `::1` is not a legal Host header and `::1:3000` is not a thing at all, so
    // an unbracketed entry would sit in the list matching nothing.
    expect(hostSpellings('::1', 3000)).toEqual(['[::1]', '[::1]:3000']);
    expect(hostSpellings('::ffff:127.0.0.1', 3000)).toEqual([
      '[::ffff:127.0.0.1]',
      '[::ffff:127.0.0.1]:3000',
    ]);
  });

  it('gives a bracketed entry with no port its ported spelling too', () => {
    expect(hostSpellings('[::1]', 3000)).toEqual(['[::1]', '[::1]:3000']);
  });
});

// --- second adversarial hunt (OPL-4244) -----------------------------------

describe('an event stream that stopped with events still in it', () => {
  it('hands over what was buffered instead of dropping it with the subscription', async () => {
    // The designed weather for this: listening is not using, so a computer
    // nobody touches suspends underneath its own open stream. The gate that
    // reports the stop used to run ahead of every read, so a process.exited
    // that had already arrived went into `drop` unread and the caller got a
    // bare refusal.
    const platform = installFakePlatform();
    const events = fakeEvents();
    const { call, close } = await connect({ webSocket: events.factory });
    try {
      await call('poll_events', {});
      events.last().send({
        type: 'process.exited',
        cursor: 'cur-1',
        data: { pid: 4242, exit_code: 0 },
      });
      await new Promise((r) => setTimeout(r, 20));

      // The computer suspends, so the reconnect settles rather than retrying.
      const real = globalThis.fetch;
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith('/computers/vm-1')) {
          return new Response(
            JSON.stringify({
              id: 'vm-1',
              status: 'suspended',
              running_ram_mb: 0,
            }),
            {
              headers: { 'Content-Type': 'application/json' },
            },
          );
        }
        return real(input as never, init);
      }) as typeof fetch;
      events.last().close();
      await new Promise((r) => setTimeout(r, 1600));
      globalThis.fetch = real;

      const res = await call('poll_events', {});
      // Still a refusal — the stream really has stopped and the cause needs
      // fixing — but the event is in the answer rather than lost with the ring.
      expect(res.isError).toBe(true);
      expect(said(res)).toMatch(/suspended/);
      expect(said(res)).toMatch(/had already arrived before it stopped/);
      expect(said(res)).toMatch(/process\.exited/);
      expect(said(res)).toMatch(/4242/);
    } finally {
      await close();
      platform.restore();
    }
  }, 20000);
});

describe('a stopped stream holding more than one batch', () => {
  it('keeps the buffer until it is drained rather than dropping the rest with it', async () => {
    // The drain fixed the first-batch loss and, dropping on the first call,
    // moved the rest of it: the read is bounded by the caller's `limit` while
    // the ring holds up to MAX_BUFFERED, so 5 unread events with limit 2 became
    // 2 delivered and 3 discarded — under a sentence calling them the last this
    // stream has and a more_waiting that said otherwise.
    const platform = installFakePlatform();
    const events = fakeEvents();
    const { call, close } = await connect({ webSocket: events.factory });
    try {
      await call('poll_events', {});
      for (let i = 1; i <= 5; i++) {
        events.last().send({
          type: 'process.exited',
          cursor: `cur-${i}`,
          data: { pid: i },
        });
      }
      await new Promise((r) => setTimeout(r, 20));

      const real = globalThis.fetch;
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith('/computers/vm-1')) {
          return new Response(
            JSON.stringify({
              id: 'vm-1',
              status: 'suspended',
              running_ram_mb: 0,
            }),
            {
              headers: { 'Content-Type': 'application/json' },
            },
          );
        }
        return real(input as never, init);
      }) as typeof fetch;
      events.last().close();
      await new Promise((r) => setTimeout(r, 1600));
      globalThis.fetch = real;

      // First call: two of the five, and it must not claim they are the last.
      const first = await call('poll_events', { limit: 2 });
      expect(first.isError).toBe(true);
      expect(said(first)).toMatch(/still held here/);
      expect(said(first)).not.toMatch(/the last this stream has/);
      expect(said(first)).toMatch(/"pid": 1/);
      expect(said(first)).toMatch(/"pid": 2/);

      // The rest survive, rather than having gone with the subscription.
      const second = await call('poll_events', { limit: 2 });
      expect(said(second)).toMatch(/"pid": 3/);
      expect(said(second)).toMatch(/"pid": 4/);
      const third = await call('poll_events', { limit: 2 });
      expect(said(third)).toMatch(/"pid": 5/);
      // Now the ring is empty, so this one is the last and says so.
      expect(said(third)).toMatch(/the last this stream has/);
    } finally {
      await close();
      platform.restore();
    }
  }, 20000);
});

describe('wait_for_event and the deadline it was given', () => {
  it('bounds the attach with timeout_s rather than spending ATTACH_MS in front of it', async () => {
    // A socket that opens and never sends `hello`. The attach used to be its
    // own 20-second budget, armed BEFORE timeout_s — so timeout_s: 1 answered
    // after twenty seconds, and timeout_s: 55 could run past the sixty most
    // MCP clients allow a request, which is what MAX_WAIT_S exists to prevent.
    const platform = installFakePlatform();
    const factory = (url: string) => {
      const socket = new FakeSocket(url);
      setTimeout(() => socket.open(), 0);
      return socket;
    };
    const { call, close } = await connect({ webSocket: factory });
    try {
      const started = Date.now();
      const res = await call('wait_for_event', { timeout_s: 2 });
      const elapsed = Date.now() - started;
      expect(elapsed).toBeLessThan(10_000);
      expect(res.isError).toBe(true);
      expect(said(res)).toMatch(/Could not open the event stream/);
      // And it says what it actually spent, not a constant it no longer used.
      expect(said(res)).not.toMatch(/in 20s/);
    } finally {
      await close();
      platform.restore();
    }
  }, 30000);

  it('leaves a subscription that is still connecting alone rather than dropping it', async () => {
    // `#url()` treats `starting` as weather and keeps backing off. Dropping the
    // subscription here threw that progress away on every call, so the
    // create-then-wait flow the README advertises never got further.
    const platform = installFakePlatform();
    const events = fakeEvents(null);
    const { call, close } = await connect({ webSocket: events.factory });
    try {
      const res = await call('wait_for_event', { timeout_s: 1 });
      expect(res.isError).toBe(true);
      expect(said(res)).toMatch(/still coming up/);
      // The socket the first call opened is still the live one: nothing was
      // torn down and reopened underneath it.
      const opened = events.sockets.length;
      await call('wait_for_event', { timeout_s: 1 });
      expect(events.sockets.length).toBe(opened);
      expect(events.last().closed).toBe(false);
    } finally {
      await close();
      platform.restore();
    }
  }, 30000);
});

describe('an origin-only base URL', () => {
  it('joins the path with one slash rather than two', () => {
    // `pathname.replace(/\/+$/, '')` leaves `''`, which the WHATWG setter puts
    // straight back as `/` — so the join wrote `https://host//computers`, a
    // different path to any router that normalises and a 404 to one that does
    // not. Invisible on the default base, which carries `/api/v1`.
    const calls: string[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      calls.push(String(input));
      return new Response('{}', {
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;
    try {
      for (const base of ['https://gateway.example.com', 'https://gateway.example.com/']) {
        calls.length = 0;
        void new Api('com_test', base).json('GET', 'computers');
        expect(calls[0]).toBe('https://gateway.example.com/computers');
      }
    } finally {
      globalThis.fetch = real;
    }
  });

  it('still carries a base that has a path of its own', () => {
    const calls: string[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      calls.push(String(input));
      return new Response('{}', {
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;
    try {
      void new Api('com_test', 'https://app.mandala.computer/api/v1').json('GET', 'computers');
      expect(calls[0]).toBe('https://app.mandala.computer/api/v1/computers');
    } finally {
      globalThis.fetch = real;
    }
  });
});

describe('text typed at the keyboard', () => {
  it('refuses an unpaired surrogate rather than typing U+FFFD and reporting success', async () => {
    // The third path that carries a caller's own characters into the guest.
    // clipboardBody and write_file have refused this since they were written:
    // Go's encoding/json decodes a lone surrogate to U+FFFD, so the desktop is
    // typed a replacement character where the caller's text was.
    const platform = installFakePlatform();
    const { call, close } = await connect();
    try {
      const res = await call('type_text', { text: 'hello \ud800 there' });
      expect(res.isError).toBe(true);
      expect(said(res)).toMatch(/unpaired surrogate/);
      expect(said(res)).toMatch(/Nothing was typed/);
      expect(platform.calls.some((c) => c.path.endsWith('/input'))).toBe(false);
    } finally {
      await close();
      platform.restore();
    }
  });

  it('still types a whole astral character', () => {
    expect(P.typeBody('a 😀 b')).toEqual({ action: 'type', text: 'a 😀 b' });
  });

  it('counts an astral character once rather than twice', async () => {
    // `.length` is UTF-16 code units, so an emoji was announced as two
    // characters typed — a number nothing acts on but a model may repeat to
    // whoever asked. The neighbours here already count in units that mean
    // something: hasUnpairedSurrogate in code points, clipboardBody in bytes.
    const platform = installFakePlatform();
    const { call, close } = await connect();
    try {
      const res = await call('type_text', { text: 'ok 👍' });
      expect(res.isError).toBeFalsy();
      expect(said(res)).toContain('Typed 4 character(s)');
    } finally {
      await close();
      platform.restore();
    }
  });
});

describe('an environment entry with half a character in it', () => {
  it("is refused rather than run with U+FFFD where the caller's text was", () => {
    // The fourth path a caller's own characters take into the guest, and the
    // one nothing was checking: `env` is a bare record of strings on the tool,
    // so a model emitting half of a truncated emoji reaches Go's encoding/json,
    // which decodes the escaped lone unit to U+FFFD. The process then runs with
    // an environment value that is not the one asked for, and the exec is
    // reported as an ordinary success.
    expect(() => P.execEnv({ TOKEN: 'abc\ud83d' })).toThrow(/unpaired surrogate/);
    expect(() => P.execEnv({ '\udc00NAME': 'x' })).toThrow(/unpaired surrogate/);
    // A whole character is text, not corruption, and still goes.
    expect(P.execEnv({ GREETING: 'hi 😀' })).toEqual({ GREETING: 'hi 😀' });
  });
});

describe('a command with a NUL in it', () => {
  it('is refused rather than truncated at the guest and reported as a success', () => {
    // The platform refuses a NUL in `cwd` and in every file path — it rejects
    // the whole control range there — and checks `command` only for emptiness. So a NUL there truncates the command at the guest's
    // argv boundary: a shorter command runs and its exit code is reported as an
    // ordinary success. execEnv has refused the same byte since it was written.
    expect(() => P.execBody({ command: 'echo hello\0rm -rf /' })).toThrow(/NUL/);
    expect(P.execBody({ command: 'echo hello' })).toEqual({
      command: 'echo hello',
    });
  });

  it('refuses half a character in the command for the same reason it refuses a NUL', () => {
    // The comment above that NUL refusal calls it "the same shape as the
    // surrogate refusals", and the surrogate half of the shape was the one
    // `command` did not have. A model emitting a command cut through the middle
    // of an emoji reaches Go's encoding/json, which decodes the escaped lone
    // unit to U+FFFD: a command other than the one asked for runs, and its exit
    // code comes back as an ordinary success. `cwd` corrupts the same way and
    // names a directory that is not there.
    expect(() => P.execBody({ command: 'echo "hi \ud83d"' })).toThrow(/unpaired surrogate/);
    expect(() => P.execBody({ command: 'ls', cwd: '/home/\udc00user' })).toThrow(
      /unpaired surrogate/,
    );
    // open_url builds the command itself, so the refusal it gets must name what
    // it actually passed. `z.string().url()` lets half a character through, and
    // "cut the command on a character boundary" names a parameter that tool
    // does not take and a string its caller never saw.
    expect(() => P.openUrlCommand('https://example.com/\ud83d')).toThrow(
      /url must not contain an unpaired surrogate/,
    );
    // A whole character is text, not corruption, and still goes.
    expect(P.execBody({ command: 'echo "hi 😀"' })).toEqual({
      command: 'echo "hi 😀"',
    });
  });
});

describe('the event tools and what their annotations claim', () => {
  it('does not call a consuming read read-only, destructive, or safe to retry', async () => {
    // No readOnlyHint because a poll advances a cursor, and a client that treats
    // the hint as licence to retry drops whatever the first attempt consumed.
    // `sub.read()` is the same mechanics with a ring in this session instead of
    // a cursor in the guest.
    //
    // All FOUR of them, where this covered two: `exec_poll` and
    // `wait_for_file_change` were never in this loop, which is what an invariant
    // that names its members by hand looks like when members are added
    // elsewhere.
    const platform = installFakePlatform();
    const { client, close } = await connect();
    try {
      const { tools } = await client.listTools();
      for (const name of ['exec_poll', 'poll_events', 'wait_for_event', 'wait_for_file_change']) {
        const tool = tools.find((t) => t.name === name);
        expect(tool, name).toBeDefined();
        expect(tool?.annotations?.readOnlyHint, name).toBeFalsy();
        // Asserted as an explicit false, not merely falsy. Left unset it would
        // rely on the host applying the spec default — the same reliance this
        // whole ticket is about not having.
        expect(tool?.annotations?.idempotentHint, name).toBe(false);
      }
      // Three read; the fourth also CONFIGURES, and a nomination past
      // MAX_WATCHES evicts another tree's watch outright. `false` claims
      // additive-only, so it would be a false all-clear on the one member of
      // this set that can end event delivery somewhere else.
      for (const name of ['exec_poll', 'poll_events', 'wait_for_event']) {
        expect(tools.find((t) => t.name === name)?.annotations?.destructiveHint, name).toBe(false);
      }
      expect(
        tools.find((t) => t.name === 'wait_for_file_change')?.annotations?.destructiveHint,
      ).toBe(true);
    } finally {
      await close();
      platform.restore();
    }
  });

  it('claims non-destructive for exactly the reviewed read and additive effects', async () => {
    // A CLOSED set rather than a per-name loop, which is the half a hand-listed
    // invariant cannot do: this fails both when a tool stops declaring it and
    // when one starts declaring it that should not.
    //
    // Deliberately not the wider rule "every tool without readOnlyHint must set
    // destructiveHint". Several tools here set neither — `click`,
    // `write_file`, `stop_computer` — and for every one of them the default of
    // TRUE is correct, so that rule would demand an annotation on tools whose
    // behaviour is already described. What is worth pinning is the exception:
    // the tools that do not destroy existing state. This includes additive
    // creation and consuming cursor reads; it does not imply readOnlyHint or
    // idempotentHint. Captures create versions and are not safe to repeat;
    // retained deletes remain destructive and therefore outside this set.
    const platform = installFakePlatform();
    const { client, close } = await connect();
    try {
      const { tools } = await client.listTools();
      const nonDestructive = tools
        .filter((t) => t.annotations?.destructiveHint === false)
        .map((t) => t.name)
        .sort();
      expect(nonDestructive).toEqual(
        [
          // Agent schedules: the reads read, and a pause stops runs. A create
          // or a resume lets runs act on the desktop, so neither is here.
          'create_computer',
          // Stores a new secret; replaces nothing (a taken name is a 409).
          'create_secret',
          'cursor_position',
          'exec_poll',
          'get_account',
          'get_activity',
          'get_activity_results',
          'get_agent_schedule',
          'get_artifact',
          // Reads only (OPL-5866).
          'get_credits',
          'get_desktop_url',
          'get_execution',
          'get_file_upload',
          // Reads only (OPL-5124).
          'get_operation',
          'get_result',
          'list_activities',
          'list_agent_schedules',
          // Read the retained store's rows and quota usage only (OPL-6587).
          'list_artifacts',
          // Reads only (OPL-7140).
          'list_audit_log',
          'list_results',
          // Reads only; never a raw key (OPL-5053).
          'list_api_keys',
          // Reads only (OPL-5124).
          'list_operations',
          'list_directory',
          'pause_agent_schedule',
          'poll_events',
          'publish_artifact',
          'read_artifact',
          'read_execution_output',
          'read_file',
          'read_result_output',
          'read_signals',
          'retain_execution_output',
          'use_computer',
          'wait_for_computer',
          'wait_for_event',
          // Polls a read (OPL-5124).
          'wait_for_operation',
          // Reads only (OPL-5053).
          'whoami',
          // Reads only (OPL-5057, exposed by OPL-5323).
          'get_workspace',
          'list_workspace_members',
          'list_workspaces',
          // Makes a new workspace; replaces nothing (a taken name is a 400).
          'create_workspace',
          // Reads only (OPL-6085).
          'get_agent_run',
          'list_agent_runs',
          'get_agent_thread',
          'list_agent_threads',
        ].sort(),
      );
    } finally {
      await close();
      platform.restore();
    }
  });
});

describe('tools that only read, but reach the computer to do it', () => {
  it('does not call a read that can start a machine read-only', async () => {
    // cursor_position reads as read-only — nothing is created, nothing is
    // destroyed, and the answer is a coordinate — but it POSTs the input drive
    // route, which resumes a suspended computer and bills for the time. Clients
    // gate a consent prompt on this hint, so it is the field that decides
    // whether anybody is asked before a read starts a machine.
    const platform = installFakePlatform();
    const { client, close } = await connect();
    try {
      const { tools } = await client.listTools();
      // Every tool whose route the platform marks `spends: true`. Both reach
      // the guest agent, and reaching it resumes a suspended computer — the
      // API reference's note on the files routes says such a read can even come back
      // 402. read_file was missed on the first pass, which is what an invariant
      // announced in one file and violated in the next looks like.
      for (const name of ['cursor_position', 'read_file']) {
        const tool = tools.find((t) => t.name === name);
        expect(tool, name).toBeDefined();
        expect(tool?.annotations?.readOnlyHint, name).toBeFalsy();
        // Not read-only, but not destructive either: the spec defaults
        // destructiveHint to TRUE once readOnlyHint is false, and a host that
        // warns on it would be asking about destructive updates in order to
        // read a log or a pointer coordinate.
        expect(tool?.annotations?.destructiveHint, name).toBe(false);
        // And idempotent, which defaults the other way once readOnlyHint is
        // gone: a host gating retry-of-a-timed-out-call on this flag would
        // otherwise refuse to retry a plain read.
        expect(tool?.annotations?.idempotentHint, name).toBe(true);
        // The description carries it too, for a caller that reads tools/list
        // text and never looks at annotations.
        expect(tool?.description, name).toMatch(/resum/i);
      }
      // The ones whose routes do NOT spend keep their hint. The claim is about
      // what the route does, not about reads as a class.
      for (const name of ['screenshot', 'read_clipboard', 'list_windows']) {
        expect(tools.find((t) => t.name === name)?.annotations?.readOnlyHint, name).toBe(true);
      }
    } finally {
      await close();
      platform.restore();
    }
  });
});

describe('a read that hands back a credential (OPL-4505)', () => {
  it('does not call get_desktop_url read-only', async () => {
    // The second reason to withhold the hint, and the only tool under it today.
    // `GET /computers/:id` modifies nothing and spends nothing, so the spend
    // rule from OPL-4499 said the hint was accurate — and it was, about the
    // route. What it missed is that the annotation is also the consent gate:
    // clients treat it as licence to call without asking, which is the reading
    // input.ts states beside cursor_position. This call hands back a
    // credential, and with `control: true` one that is root-equivalent on the
    // machine, so under a host that auto-approves read-only tools a model could
    // pass out control of a desktop with nobody asked.
    const platform = installFakePlatform();
    const { client, close } = await connect();
    try {
      const { tools } = await client.listTools();
      const tool = tools.find((t) => t.name === 'get_desktop_url');
      expect(tool).toBeDefined();
      expect(tool?.annotations?.readOnlyHint).toBeFalsy();
      // Both set, for the reason cursor_position sets them: the spec's defaults
      // are wrong in both directions once readOnlyHint is gone.
      expect(tool?.annotations?.destructiveHint).toBe(false);
      expect(tool?.annotations?.idempotentHint).toBe(true);
      // And the text says it too, for a caller that reads tools/list and never
      // looks at annotations — the same belt-and-braces the spend rule keeps.
      expect(tool?.description).toMatch(/credential/i);
    } finally {
      await close();
      platform.restore();
    }
  });
});

describe('delete_snapshot answering 404', () => {
  it('does not report the retry it invites as a failure', async () => {
    // idempotentHint invites a client to retry a lost 2xx, and every non-OK
    // throws — so that invited retry came back isError saying the delete had
    // FAILED, about bytes the first attempt had already destroyed.
    // delete_computer carries the same hint and handles 404 for this reason.
    const real = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if ((init?.method ?? 'GET') === 'DELETE' && url.pathname.includes('/snapshots/')) {
        return new Response(JSON.stringify({ error: 'no such snapshot' }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('{}', {
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;
    try {
      const { call, close } = await connect();
      const res = await call('delete_snapshot', {
        snapshot_id: 'snap-1',
        confirm: true,
      });
      expect(res.isError).toBeFalsy();
      // And it does not claim a deletion either: a 404 is equally the answer
      // for an id that was never on this account.
      expect(said(res)).toMatch(/Nothing was deleted/);
      expect(said(res)).toMatch(/list_snapshots/);
      await close();
    } finally {
      globalThis.fetch = real;
    }
  });
});

describe('a server with the lifecycle tools withheld', () => {
  it('names no tool it did not register, in a description or in an answer', async () => {
    // The instructions were parameterised on `lifecycle` because a tool a model
    // can see is a tool it will try — and a name in a surviving neighbour's
    // description is the same idea by a different route. The phantom-tool scan
    // only ever ran with lifecycle ON, where every name was legal.
    const platform = installFakePlatform();
    const { client, call, close } = await connect({ lifecycle: false });
    try {
      const { tools } = await client.listTools();
      const registered = new Set(tools.map((t) => t.name));
      const withheld = [
        'create_computer',
        'clone_computer',
        'clone_snapshot',
        'delete_computer',
        'delete_snapshot',
      ];
      for (const gone of withheld) expect(registered.has(gone), gone).toBe(false);

      for (const tool of tools) {
        const prose = `${tool.description ?? ''} ${JSON.stringify(tool.inputSchema)}`;
        for (const gone of withheld) {
          expect(prose.includes(gone), `${tool.name} names ${gone}`).toBe(false);
        }
      }

      // And at run time, which is where an empty account used to be handed
      // `create_computer` in a sentence.
      const real = globalThis.fetch;
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith('/api/v1/computers')) {
          return new Response('[]', {
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return real(input as never, init);
      }) as typeof fetch;
      const empty = await call('list_computers', {});
      globalThis.fetch = real;
      expect(said(empty)).not.toMatch(/create_computer/);

      const holdings = await call('snapshot_holdings', {});
      expect(said(holdings)).not.toMatch(/delete_computer/);
    } finally {
      await close();
      platform.restore();
    }
  });

  it('still names them when the lifecycle tools are there', async () => {
    const platform = installFakePlatform();
    const { client, close } = await connect();
    try {
      const { tools } = await client.listTools();
      const sizes = tools.find((t) => t.name === 'list_sizes');
      expect(sizes?.description).toMatch(/create_computer/);
      await close();
    } finally {
      platform.restore();
    }
  });
});

describe('an explicit empty --port', () => {
  it('is refused rather than falling through to PORT', () => {
    // `str()` was fixed so `--key=` and `--base-url=` do not defer to the
    // environment the usage text promises they override. `port()` still used
    // `given || fromEnv`, so the clearest way to say "not the environment's
    // port" silently deferred to it.
    const before = process.env.PORT;
    process.env.PORT = '8080';
    try {
      const flags = parse(['--http', '--port=']);
      expect(flags.port).toBe('');
      expect(() => port(flags.port as string)).toThrow(/--port needs a number/);
      // An absent flag still reads the environment, which is the documented order.
      expect(port(undefined)).toBe(8080);
    } finally {
      if (before === undefined) delete process.env.PORT;
      else process.env.PORT = before;
    }
  });
});

describe('a stdio server whose client closed the pipe', () => {
  it('closes the session, and its event sockets, on stdin EOF', async () => {
    // The SDK's StdioServerTransport.start() registers `data` and `error` on
    // stdin and nothing else, so EOF never called close(), never fired the
    // server's onclose, and never ran the events.closeAll() createServer hangs
    // there. What was left behind held a websocket to the platform and the
    // user's API key, and an open socket keeps the event loop alive by itself:
    // measured against the built CLI, a child was still running and still
    // holding its socket ten seconds after its stdin closed.
    const { Readable, Writable } = await import('node:stream');
    const stdin = new Readable({ read() {} });
    const stdout = new Writable({
      write(_chunk, _enc, cb) {
        cb();
      },
    });
    const realIn = Object.getOwnPropertyDescriptor(process, 'stdin');
    const realOut = Object.getOwnPropertyDescriptor(process, 'stdout');
    Object.defineProperty(process, 'stdin', {
      value: stdin,
      configurable: true,
    });
    Object.defineProperty(process, 'stdout', {
      value: stdout,
      configurable: true,
    });
    const platform = installFakePlatform();
    const events = fakeEvents();
    try {
      const { runStdio } = await import('../src/stdio.js');
      await runStdio({
        apiKey: 'com_test',
        baseUrl: BASE,
        computerId: 'vm-1',
        webSocket: events.factory,
      });
      const send = (msg: unknown) => stdin.push(`${JSON.stringify(msg)}\n`);
      send({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 't', version: '0' },
        },
      });
      send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      // poll_events is what opens the socket that outlives the call.
      send({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'poll_events', arguments: {} },
      });
      await new Promise((r) => setTimeout(r, 300));
      expect(events.sockets.length).toBeGreaterThan(0);
      expect(events.last().closed).toBe(false);

      // The client goes away without a shutdown, which is the ordinary case.
      stdin.push(null);
      await new Promise((r) => setTimeout(r, 200));
      expect(events.last().closed).toBe(true);
    } finally {
      platform.restore();
      if (realIn) Object.defineProperty(process, 'stdin', realIn);
      if (realOut) Object.defineProperty(process, 'stdout', realOut);
    }
  }, 20000);
});

describe('a platform address that answers with a redirect', () => {
  it('reports a redirect instead of following it', async () => {
    // The default `redirect: 'follow'` made isTransientForPoll's docstring
    // false: it argues its `>= 500` bound from "Api does not follow redirects",
    // and under 'follow' a 3xx never reached the predicate at all. Following one
    // also carries the bearer on a same-origin hop and leaves an operator whose
    // MANDALA_BASE_URL is wrong paying an extra round trip on every request
    // forever, with nothing ever saying so.
    const real = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return new Response(null, {
        status: 301,
        headers: { Location: 'https://app.mandala.computer/api/v1/computers' },
      });
    }) as typeof fetch;
    try {
      await expect(new Api('com_test', BASE).json('GET', 'computers')).rejects.toBeInstanceOf(
        RedirectError,
      );
      // One request, not two: the hop was answered, not taken.
      expect(calls).toBe(1);
    } finally {
      globalThis.fetch = real;
    }
  });

  it('names a resource Location but tells the operator to verify the API root', async () => {
    const real = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(null, {
        status: 308,
        headers: { Location: 'https://elsewhere.example/api/v1/' },
      })) as typeof fetch;
    try {
      await new Api('com_test', BASE).json('GET', 'computers');
      expect.unreachable('a 3xx should not resolve');
    } catch (err) {
      const said = (err as Error).message;
      expect(said).toContain('https://elsewhere.example/api/v1/');
      expect(said).toContain('MANDALA_BASE_URL');
      expect(said).toMatch(/API root/i);
      expect(said).toMatch(/resource URL in Location is not itself a base URL/i);
      // A bare `HTTP 308` is what the general mapping would have produced, and
      // it names nothing the operator can act on.
      expect(said).not.toMatch(/^HTTP 308$/);
    } finally {
      globalThis.fetch = real;
    }
  });

  it('asks fetch not to follow one, which is what the stubs above cannot show', async () => {
    // The two tests above stand a stub in globalThis.fetch, and a stub ignores
    // `init.redirect` — so they pin what this client DOES with a 3xx, and not
    // that it asked for one in the first place. Under the default 'follow' a
    // 3xx never reaches this client at all and both would still pass. The
    // option itself is the thing isTransientForPoll's docstring argues from, so
    // it is asserted where it is actually set.
    const real = globalThis.fetch;
    let sent: RequestInit | undefined;
    globalThis.fetch = ((_input: string | URL | Request, init?: RequestInit) => {
      sent = init;
      return Promise.resolve(
        new Response('{}', { headers: { 'Content-Type': 'application/json' } }),
      );
    }) as typeof fetch;
    try {
      await new Api('com_test', BASE).json('GET', 'computers');
      expect(sent?.redirect).toBe('manual');
    } finally {
      globalThis.fetch = real;
    }
  });

  it('resolves a relative Location, because a path is not a value anyone can set', async () => {
    // `redirect: 'manual'` hands back the raw header, and Location is very often
    // relative. "set MANDALA_BASE_URL to /api/v1/computers" names something that
    // is not a URL and would not work if pasted — and naming the value to paste
    // is the whole reason this is not just a bare HTTP 301.
    const real = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(null, {
        status: 301,
        headers: { Location: '/moved/api/v1' },
      })) as typeof fetch;
    try {
      await new Api('com_test', BASE).json('GET', 'computers');
      expect.unreachable('a 3xx should not resolve');
    } catch (err) {
      const said = (err as Error).message;
      expect(said).toContain(`${new URL(BASE).origin}/moved/api/v1`);
      expect(said).not.toMatch(/to \/moved\/api\/v1\b/);
      expect(said).toMatch(/API root/i);
      expect(said).not.toMatch(/set MANDALA_BASE_URL to that URL/i);
    } finally {
      globalThis.fetch = real;
    }
  });

  it('files a 3xx with the 4xx, so a poll gives up instead of spending its deadline', async () => {
    // The paragraph in isTransientForPoll that this makes true. A redirect
    // repeats identically forever, so polling one to a deadline ends in a
    // give-up that names nothing about the redirect.
    expect(isTransientForPoll(new RedirectError('redirected', 301))).toBe(false);
    expect(isTransientForPoll(new RedirectError('redirected', 308))).toBe(false);
  });
});

describe('exec output arrives as base64', () => {
  const real = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = real;
  });

  /** Answer each call with the next body in the queue, as the platform would. */
  const answering = (...bodies: unknown[]) => {
    let n = 0;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify(bodies[Math.min(n++, bodies.length - 1)]), {
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;
  };

  const b64 = (bytes: number[] | string) =>
    Buffer.from(typeof bytes === 'string' ? Buffer.from(bytes, 'utf8') : bytes).toString('base64');

  /** The JSON a tool put under its sentence. */
  const bodyOf = (res: CallToolResult) => {
    const text = said(res);
    return JSON.parse(text.slice(text.indexOf('{'))) as Record<string, unknown>;
  };

  it('decodes both streams, so a model reads output rather than base64', async () => {
    answering({
      exit_code: 0,
      stdout_b64: b64('hello\n'),
      stderr_b64: b64('warn\n'),
      timed_out: false,
    });
    const { call, close } = await connect();
    const res = await call('exec', { command: 'echo hello' });
    await close();

    const body = bodyOf(res);
    expect(body.stdout).toBe('hello\n');
    expect(body.stderr).toBe('warn\n');
    // Gone, not left beside the decoded copy: two fields holding the same
    // output is an invitation to read the unreadable one.
    expect(body).not.toHaveProperty('stdout_b64');
    expect(body).not.toHaveProperty('stderr_b64');
  });

  it('keeps bytes that are not text as base64 rather than as U+FFFD', async () => {
    // The defect this closes, and the test that has to exist for it: a command
    // emitting a byte sequence that is not valid UTF-8. Anything testing only
    // `echo hi` passes against a server that decodes straight to a string and
    // destroys every byte the JSON encoder cannot carry.
    const bytes = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe];
    answering({
      exit_code: 0,
      stdout_b64: b64(bytes),
      stderr_b64: '',
      timed_out: false,
    });
    const { call, close } = await connect();
    const res = await call('exec', { command: 'cat /bin/true' });
    await close();

    const body = bodyOf(res);
    expect(body.stdout_b64).toBe(b64(bytes));
    expect(body).not.toHaveProperty('stdout');
    // Byte for byte, which is the whole promise: what the model can decode is
    // exactly what the command wrote.
    expect([...Buffer.from(body.stdout_b64 as string, 'base64')]).toEqual(bytes);
    expect(said(res)).not.toContain('�');
    expect(said(res)).toContain('stdout is not text');
  });

  it('will not read a NUL-bearing stream as text', async () => {
    const bytes = [0x41, 0x00, 0x42];
    answering({
      exit_code: 0,
      stdout_b64: b64(bytes),
      stderr_b64: '',
      timed_out: false,
    });
    const { call, close } = await connect();
    const res = await call('exec', { command: 'head -c3 /dev/zero' });
    await close();

    expect(bodyOf(res).stdout_b64).toBe(b64(bytes));
  });

  it('carries a character split across two polls without corrupting either half', async () => {
    // The reachable case, and the reason the platform renamed the field rather
    // than adding an `encoding` discriminator: the guest cuts a poll on a BYTE
    // offset, so an ordinary UTF-8 log has a character straddling the cut. Read
    // as a JSON string, both halves came back as U+FFFD.
    answering(
      {
        pid: 4242,
        running: true,
        more: true,
        stdout_b64: b64([0x61, 0xf0, 0x9f]),
        stdout_offset: 3,
      },
      {
        pid: 4242,
        running: false,
        exited: true,
        exit_code: 0,
        stdout_b64: b64([0x98, 0x80, 0x62]),
        stdout_offset: 6,
      },
    );
    const { call, close } = await connect();
    const first = await call('exec_poll', { pid: 4242 });
    const second = await call('exec_poll', { pid: 4242 });
    await close();

    // The valid part of each chunk, as text — not the whole chunk dumped back
    // as base64 because three of its bytes belong to the other poll.
    expect(bodyOf(first).stdout).toBe('a�');
    expect(bodyOf(second).stdout).toBe('b');
    // One marker for one character, on the side that lost it. A model pasting
    // the two together gets the character missing and MARKED, rather than an
    // 'ab' that reads as everything the command printed.
    const joined = `${bodyOf(first).stdout}${bodyOf(second).stdout}`;
    expect(joined).toBe('a�b');
    expect([...joined].filter((c) => c === '�')).toHaveLength(1);
    // And both halves are named rather than dropped, so the character itself is
    // recoverable from the two answers.
    expect(said(first)).toContain('f0 9f');
    expect(said(second)).toContain('98 80');
    expect(Buffer.from('f09f9880', 'hex').toString('utf8')).toBe('\u{1f600}');
  });

  it('does not call the first poll of a pid a continuation of anything', async () => {
    // `continued` says a cursor read MAY follow an earlier one. The first poll
    // of a pid is a cursor read that nothing precedes, and the offset — which
    // counts decoded bytes and names the end of this chunk — is what tells the
    // two apart. Stripping here would delete a byte the command really wrote and
    // explain it with a cut that never happened.
    answering({
      pid: 4242,
      running: true,
      stdout_b64: b64([0x80, 0x41, 0x42]),
      stdout_offset: 3,
    });
    const { call, close } = await connect();
    const res = await call('exec_poll', { pid: 4242 });
    await close();

    const body = bodyOf(res);
    expect(body).not.toHaveProperty('stdout');
    expect(body.stdout_b64).toBe(b64([0x80, 0x41, 0x42]));
    expect(said(res)).not.toContain('an earlier read cut in half');
  });

  it('reads a stream whose deadline passed as cut rather than as binary', async () => {
    // A foreground timeout leaves the command running inside the guest, so its
    // last chunk stops wherever the deadline fell — on a byte offset, like every
    // other cut. Read as the whole of the output, a plain build log ending in
    // half a character would be declared binary.
    answering({
      exit_code: -1,
      timed_out: true,
      stdout_b64: b64([0x6f, 0x6b, 0xf0, 0x9f]),
    });
    const { call, close } = await connect();
    const res = await call('exec', { command: 'sleep 600' });
    await close();

    expect(bodyOf(res).stdout).toBe('ok�');
    expect(said(res)).toContain('TIMED OUT');
  });

  it('will not let a legacy plain field overwrite the bytes it decoded', async () => {
    // A daemon sending both would otherwise decide which wins by JSON key order,
    // and the plain one is the U+FFFD-bearing string this change exists to stop
    // reading. Sent second, which is the order that used to lose.
    answering({
      exit_code: 0,
      stdout_b64: b64('GOOD\n'),
      stdout: 'LEGACY�\n',
      timed_out: false,
    });
    const { call, close } = await connect();
    const res = await call('exec', { command: 'true' });
    await close();

    expect(bodyOf(res).stdout).toBe('GOOD\n');
  });

  it('can receive an exec answer as large as the guest agent will send one', async () => {
    // The ceiling one layer down. The guest agent caps its capture at 16 MiB per
    // stream, and base64 is four characters for every three bytes, so a command
    // that filled both streams arrives as roughly 42.7 MiB of JSON. The JSON
    // body ceiling was 16 MiB — sized when these fields were strings of the
    // decoded bytes — and a body over it is REFUSED rather than truncated, so
    // the whole answer was lost somewhere north of 12 MiB of output, truncation
    // sentence included. Asserted through the API layer rather than the tool:
    // the point is the body arriving, not what a tool result does with it.
    const output = Buffer.alloc(13 * 1024 * 1024, 0x78);
    const body = JSON.stringify({
      exit_code: 0,
      stdout_b64: output.toString('base64'),
    });
    expect(body.length).toBeGreaterThan(16 * 1024 * 1024);
    const real = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(body, {
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;
    try {
      const res = await new Api('com_test', BASE).json<Record<string, string>>(
        'POST',
        'computers/vm-1/exec',
      );
      expect(Buffer.from(res.stdout_b64, 'base64')).toHaveLength(output.length);
    } finally {
      globalThis.fetch = real;
    }
  });

  it('names which stream the 16 MiB cap cut, because the flags are per stream', async () => {
    answering({
      exit_code: 0,
      stderr_b64: b64('boom\n'),
      err_truncated: true,
      out_truncated: false,
    });
    const { call, close } = await connect();
    const res = await call('exec', { command: 'noisy' });
    await close();

    // `exit 0` on its own is the shape this sentence exists to prevent.
    expect(said(res)).toContain(
      'STDERR TRUNCATED at the output cap (16 MiB per stream, 4 MiB on macOS)',
    );
    expect(said(res)).not.toContain('STDOUT');
  });

  it('reads a stream that ends mid-character as bytes once nothing more can arrive', async () => {
    // The same three bytes, with no continuation to expect. A completed command
    // whose output stops inside a character did not write text.
    answering({
      exit_code: 0,
      stdout_b64: b64([0x61, 0xf0, 0x9f]),
      timed_out: false,
    });
    const { call, close } = await connect();
    const res = await call('exec', { command: 'printf' });
    await close();

    expect(bodyOf(res).stdout_b64).toBe(b64([0x61, 0xf0, 0x9f]));
  });

  it('asks about truncation per stream, because the two flags are separate', async () => {
    // The 16 MiB capture cap cuts each stream on its own byte offset and sets
    // its own flag. Reading `out_truncated` for both would call stderr's last
    // character a casualty of a cut that happened to stdout.
    const cut = [0x61, 0xf0, 0x9f];
    answering({
      exit_code: 0,
      stdout_b64: b64(cut),
      stderr_b64: b64(cut),
      out_truncated: true,
      err_truncated: false,
      timed_out: false,
    });
    const { call, close } = await connect();
    const res = await call('exec', { command: 'cat big.log' });
    await close();

    const body = bodyOf(res);
    expect(body.stdout).toBe('a�');
    expect(body).not.toHaveProperty('stderr');
    expect(body.stderr_b64).toBe(b64(cut));
  });

  it('leaves the byte offsets alone, because they already count decoded bytes', async () => {
    answering({
      pid: 4242,
      running: true,
      more: false,
      stdout_b64: b64('héllo'),
      stdout_offset: 6,
      stderr_offset: 0,
    });
    const { call, close } = await connect();
    const res = await call('exec_poll', { pid: 4242 });
    await close();

    const body = bodyOf(res);
    // Six decoded bytes for five characters. Nothing here scales an offset by
    // 4/3 or by the length of the base64 it arrived in.
    expect(body.stdout_offset).toBe(6);
    expect(body.stderr_offset).toBe(0);
    expect(body.stdout).toBe('héllo');
  });

  it('decodes what a kill hands back, which is output no poll had taken', async () => {
    answering({
      pid: 4242,
      killed: true,
      exit_code: null,
      stdout_b64: b64('half a build\n'),
    });
    const { call, close } = await connect();
    const res = await call('exec_kill', { pid: 4242 });
    await close();

    expect(bodyOf(res).stdout).toBe('half a build\n');
  });

  it('decodes the 202 as well, since a background start carries the same fields', async () => {
    answering({ pid: 4242, running: true, stdout_b64: b64('starting\n') });
    const { call, close } = await connect();
    const res = await call('exec', {
      command: 'npm run dev',
      background: true,
    });
    await close();

    expect(bodyOf(res).stdout).toBe('starting\n');
    expect(said(res)).toContain('Started as pid 4242');
  });

  it('says so rather than guessing when a field is not base64 at all', async () => {
    // Node's decoder drops what it does not recognise, so decoding this anyway
    // would hand over a shorter, entirely plausible string.
    answering({ exit_code: 0, stdout_b64: 'not base64 !!!', timed_out: false });
    const { call, close } = await connect();
    const res = await call('exec', { command: 'true' });
    await close();

    expect(bodyOf(res).stdout_b64).toBe('not base64 !!!');
    expect(said(res)).toContain('did not decode as base64');
  });
});

/**
 * The computer's own lifecycle, which is a different fact from what its guest
 * is doing (OPL-4554).
 *
 * `state` is the control plane's record — live, deleting, deleted, lost, or
 * `unreachable` when this listing could not confirm the row against its host —
 * and `status` is the host's answer. A row served from the record has the first
 * and not the second, which is the case this server had no word for: it read
 * every one of them as `unknown`.
 */
describe('a computer described by the record rather than by its host', () => {
  const real = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = real;
  });

  /** Whatever rows the test wants, and the query they were asked for. */
  const rows = (items: unknown[]) => {
    const seen: URLSearchParams[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      seen.push(new URL(typeof input === 'string' ? input : input.toString()).searchParams);
      return new Response(JSON.stringify(items), {
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;
    return seen;
  };

  it('names the state of a row that has no status, instead of calling it unknown', async () => {
    // The whole defect: a deleting, deleted or lost computer arrived with a
    // state and no status, and `c.status ?? 'unknown'` printed the one word
    // that tells a reader nothing about a machine that is on its way out.
    rows([
      {
        id: 'vm-1',
        name: 'gone',
        state: 'deleted',
        deleted_at: '2026-09-01T00:00:00Z',
      },
      {
        id: 'vm-2',
        name: 'missing',
        state: 'lost',
        lost_at: '2026-09-02T00:00:00Z',
      },
    ]);
    const { call, close } = await connect();
    const res = await call('list_computers');
    await close();

    const lines = said(res)
      .split('\n')
      .filter((l) => l.startsWith('- '));
    expect(lines).toEqual(['- gone · vm-1 · deleted', '- missing · vm-2 · lost']);
  });

  it('keeps the status when there is one, because a running computer can be deleting', async () => {
    // `c.state ?? c.status` would have read this row as "deleting" and dropped
    // the fact that the guest is still up — which is the half that says a
    // command sent to it now would still land.
    rows([{ id: 'vm-1', name: 'going', status: 'running', state: 'deleting' }]);
    const { call, close } = await connect();
    const res = await call('list_computers');
    await close();

    expect(said(res)).toContain('going · vm-1 · running · deleting');
  });

  it('says nothing extra for the state every ordinary computer is in', async () => {
    rows([{ id: 'vm-1', name: 'fine', status: 'running', state: 'live' }]);
    const { call, close } = await connect();
    const res = await call('list_computers');
    await close();

    // The one-line summary only: the JSON that follows it is the platform's
    // row verbatim, `state: "live"` and all.
    const line = said(res)
      .split('\n')
      .find((l) => l.startsWith('- '));
    expect(line).toBe('- fine · vm-1 · running');
  });

  it('describes an unreachable row from the identity fields it now carries', async () => {
    // The placeholder stopped being a bare `{id, unreachable: true}` stub: it
    // arrives with the name, the shape and the state the control plane has on
    // record, and only `status` is missing because there was nobody to ask.
    rows([
      {
        id: 'vm-9',
        name: 'elsewhere',
        os: 'linux',
        state: 'unreachable',
        unreachable: true,
      },
    ]);
    const { call, close } = await connect();
    const res = await call('list_computers');
    await close();

    expect(said(res)).toContain('elsewhere · vm-9 · unreachable');
    expect(said(res)).toContain('UNREACHABLE');
  });

  it('forwards the state filter, and sends nothing when none was asked for', async () => {
    const seen = rows([{ id: 'vm-1', name: 'gone', state: 'deleted' }]);
    const { call, close } = await connect();
    await call('list_computers', { state: 'deleted' });
    await call('list_computers');
    await close();

    expect(seen[0].get('state')).toBe('deleted');
    expect(seen[1].has('state')).toBe(false);
  });

  it('does not read an empty filtered listing as an empty account', async () => {
    // The platform answers a filter that matches nothing exactly as it answers
    // an account with nothing in it, so "no computers yet, create one" here is
    // the duplicate-create the rest of this handler guards against — reached by
    // asking whether anything is `deleted`.
    rows([]);
    const { call, close } = await connect();
    const res = await call('list_computers', { state: 'deleted' });
    await close();

    expect(said(res)).not.toMatch(/No computers on this account yet/);
    expect(said(res)).toContain('deleted');
  });

  it('still invites a create when the account itself is empty', async () => {
    rows([]);
    const { call, close } = await connect();
    const res = await call('list_computers');
    await close();

    expect(said(res)).toContain('No computers on this account yet');
  });

  it('refuses a state the platform does not define, rather than sending it', async () => {
    const seen = rows([]);
    const { call, close } = await connect();
    const res = await call('list_computers', { state: 'zombie' });
    await close();

    expect(res.isError).toBe(true);
    expect(seen).toHaveLength(0);
  });
});

describe('a start the platform has already admitted', () => {
  // OPL-4631. `status` is read from the guest process, so a start that has been
  // admitted reads `stopped` while it boots and `suspended` while it resumes.
  // Both used to be answered as "nobody is starting this" — one refusing the
  // wait, one ending an event subscription for good.
  it.each(['suspended', 'stopped'])(
    'waits through a %s computer that is coming up',
    async (status) => {
      const real = globalThis.fetch;
      let reads = 0;
      globalThis.fetch = (async () => {
        reads += 1;
        const body =
          reads < 3
            ? { id: 'vm-1', status, running_ram_mb: 2048 }
            : { id: 'vm-1', status: 'running', running_ram_mb: 2048 };
        return new Response(JSON.stringify(body), {
          headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof fetch;
      try {
        const { call, close } = await connect();
        const res = await call('wait_for_computer', {
          until: 'running',
          timeout_s: 30,
        });
        expect(res.isError).toBeFalsy();
        expect(said(res)).toMatch(/Running/);
        await close();
      } finally {
        globalThis.fetch = real;
      }
    },
  );

  it('still refuses when the platform says it is holding nothing', async () => {
    const real = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ id: 'vm-1', status: 'stopped', running_ram_mb: 0 }), {
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;
    try {
      const { call, close } = await connect();
      const res = await call('wait_for_computer', {
        until: 'running',
        timeout_s: 30,
      });
      expect(res.isError).toBe(true);
      expect(said(res)).toMatch(/start_computer boots it/);
      await close();
    } finally {
      globalThis.fetch = real;
    }
  });

  // A host that could not be reached, or one too old to report the field, has
  // not said nothing is coming — so the wait goes on rather than refusing on a
  // sentence nobody uttered. It costs the timeout, which is the cheaper of the
  // two wrong answers.
  //
  // `timeout_s: 5` is the schema's minimum and is load-bearing: the first cut
  // of this test passed 2, which the input schema rejects, so it asserted on a
  // validation error and made ZERO platform reads while appearing to prove the
  // wait's behaviour (Codex review).
  it.each(['stopped', 'suspended'])(
    'waits through a %s computer when the platform did not say',
    async (status) => {
      const real = globalThis.fetch;
      let reads = 0;
      globalThis.fetch = (async () => {
        reads += 1;
        return new Response(JSON.stringify({ id: 'vm-1', status }), {
          headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof fetch;
      try {
        const { call, close } = await connect();
        const res = await call('wait_for_computer', {
          until: 'running',
          timeout_s: 5,
        });
        expect(res.isError).toBe(true);
        // The wait ran, rather than the schema refusing the arguments.
        expect(reads).toBeGreaterThan(1);
        expect(said(res)).toMatch(/still|last/i);
        expect(said(res)).not.toMatch(/start_computer boots it|does not clear by itself/);
        await close();
      } finally {
        globalThis.fetch = real;
      }
    },
    // The wait really does spend its five seconds here — that is the assertion —
    // so the per-test budget has to be longer than the thing under test.
    20_000,
  );
});

describe('what use_computer tells a model about a machine that is not running', () => {
  // The same inference as the two waits, in the place a model acts on soonest:
  // "start_computer before driving it" said to a computer whose start is
  // already admitted is an instruction to start it twice (Codex review).
  const serve = (body: Record<string, unknown>) => {
    const real = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ id: 'vm-1', name: 'desk', os: 'linux', ...body }), {
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;
    return () => {
      globalThis.fetch = real;
    };
  };

  it.each([
    ['stopped', 0, /start_computer before driving it/],
    ['suspended', 0, /start_computer before driving it/],
    ['stopped', 2048, /wait_for_computer, not start_computer/],
    ['suspended', 2048, /wait_for_computer, not start_computer/],
  ])('a %s computer with a pool of %s', async (status, pool, says) => {
    const restore = serve({ status, running_ram_mb: pool });
    try {
      const { call, close } = await connect();
      const res = await call('use_computer', { computer_id: 'vm-1' });
      expect(said(res)).toMatch(says);
      await close();
    } finally {
      restore();
    }
  });

  it('says the question is open when the platform did not answer it', async () => {
    // Not a prescription dressed as neutrality, which is what the first cut
    // was: it recommended the wait without saying why (Codex review). The
    // honest sentence names the gap, and names the call that closes it without
    // starting anything.
    const restore = serve({ status: 'stopped' });
    try {
      const { call, close } = await connect();
      const res = await call('use_computer', { computer_id: 'vm-1' });
      expect(said(res)).toMatch(/did not say whether a start is under way/);
      expect(said(res)).toMatch(/which starts nothing/);
      expect(said(res)).not.toMatch(/start_computer before driving it/);
      await close();
    } finally {
      restore();
    }
  });

  it.each([
    ['build-failed', /delete_computer and build it again/],
    ['half-removed', /cannot be started or used again/],
    ['building', /wait_for_computer, then start_computer/],
  ])('a %s computer is never told to start', async (status, says) => {
    // The platform refuses to start all three, so
    // "start_computer before driving it" sends a model at a call that will
    // refuse it. The zero pool is what the first cut keyed on, and is exactly
    // what these three report.
    const restore = serve({ status, running_ram_mb: 0 });
    try {
      const { call, close } = await connect();
      const res = await call('use_computer', { computer_id: 'vm-1' });
      expect(said(res)).toMatch(says);
      expect(said(res)).not.toMatch(/start_computer before driving it/);
      await close();
    } finally {
      restore();
    }
  });

  it('says a building memory fork will come up by itself', async () => {
    // It reserves its RAM at the start of the copy and resumes at the end of
    // one, so there is nothing for the caller to do but wait.
    const restore = serve({ status: 'building', running_ram_mb: 2048 });
    try {
      const { call, close } = await connect();
      const res = await call('use_computer', { computer_id: 'vm-1' });
      expect(said(res)).toMatch(/come up on its own when the copy finishes/);
      await close();
    } finally {
      restore();
    }
  });
});

describe('the wait and the states nothing can start', () => {
  // wait_for_computer refused build-failed but not half-removed, so a computer
  // whose disk is gone spent the whole budget and was then reported as "last
  // seen half-removed" — the state the caller passed in (Codex review).
  it('refuses a half-removed computer at once rather than waiting on it', async () => {
    const real = globalThis.fetch;
    let reads = 0;
    globalThis.fetch = (async () => {
      reads += 1;
      return new Response(
        JSON.stringify({
          id: 'vm-1',
          status: 'half-removed',
          running_ram_mb: 0,
        }),
        { headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;
    try {
      const { call, close } = await connect();
      const started = Date.now();
      const res = await call('wait_for_computer', {
        until: 'running',
        timeout_s: 30,
      });
      expect(res.isError).toBe(true);
      expect(said(res)).toMatch(/delete_computer is what clears it/);
      expect(Date.now() - started).toBeLessThan(3_000);
      expect(reads).toBeLessThan(4);
      await close();
    } finally {
      globalThis.fetch = real;
    }
  }, 40_000);
});

describe('a refusal that is about the caller rather than the computer', () => {
  /** Everything `failed` would put in front of a model for one status. */
  const shown = (status: number, message: string, body?: unknown) =>
    said(failed(errorForStatus(status, message, body)));

  it('keeps an unclassified authentication refusal neutral and forbids mutation replay', () => {
    // Authentication and role are checked again while a call is in flight, so
    // one of these can land after part of the work is done. A model reads the
    // sentence and nothing else, and a bare "unauthorized (HTTP 401)" reads like
    // a transport failure — which is the one thing it must not be treated as:
    // the instinct is to send the call again, and for a create, a start, a move
    // or a write that is how the same work happens twice.
    const unauthorized = shown(401, 'unauthorized');
    expect(unauthorized).toMatch(/account key or model key/);
    expect(unauthorized).toMatch(/partway through a call/);
    expect(unauthorized).toMatch(/check what already took effect/);
    // Not a word telling it to try again, which is what the 409 vocabulary says
    // and what this status must never borrow.
    expect(unauthorized).not.toMatch(/worth sending again/);

    const forbidden = shown(403, 'This requires member access to this account.');
    // The platform's own sentence survives — it is the half that says WHAT was
    // refused — and the advice is added to it.
    expect(forbidden).toMatch(/This requires member access to this account\./);
    expect(forbidden).toMatch(/a role too low/);
    expect(forbidden).not.toMatch(/worth sending again/);

    // A plan limit is not a fault on the machine, and it is the same answer
    // whether it arrives at once or after a wait.
    expect(shown(402, 'Choose a plan to start a computer.')).toMatch(/as it stands now/);
  });

  it('leaves a refusal the platform classified with the sentence written for it', () => {
    // The platform's word is specific to one refusal, and on every status but
    // the three above it comes first. A 409 it classified has advice of its own,
    // and this must not displace or duplicate it.
    const contended = shown(409, 'the guest agent is busy', {
      reason: 'contention',
    });
    expect(contended).toMatch(/worth sending again/);
    expect(contended).not.toMatch(/stopped being accepted/);
    // And a status with no advice at all reads exactly as it did before.
    expect(shown(404, 'computer not found')).toBe('computer not found (HTTP 404)');
  });

  it('does not let a busy-sounding reason word invite a replay of an auth refusal', () => {
    // Nothing constrains the two from arriving together: `reason` is a word
    // about a computer, and these three statuses are about the caller. Read in
    // the other order, a 403 carrying `contention` told the model "the same call
    // works once it finishes" — the exact replay this ticket exists to prevent,
    // on the one status where replaying a mutation is dangerous (Codex review).
    for (const reason of ['contention', 'starting', 'unavailable', 'unsupported']) {
      for (const status of [401, 403, 402]) {
        const text = shown(status, 'refused', { reason });
        expect(text, `${status} + ${reason}`).not.toMatch(/worth sending again/);
      }
    }
  });

  it('keeps the work a mid-call refusal says was already done', () => {
    // The completed steps and what they billed are in the error body, and the
    // sentence was all this used to show — so a run that drove the desktop for
    // two steps and was then stopped looked exactly like one that never started,
    // and a model reading it starts again and pays for both a second time.
    const text = shown(401, 'unauthorized', {
      error: 'unauthorized',
      steps_taken: ['1. screenshot', '2. click 40,80'],
      usage: { input_tokens: 1200, output_tokens: 90 },
    });
    expect(text).toMatch(/already recorded work/);
    expect(text).toMatch(/2\. click 40,80/);
    expect(text).toMatch(/input_tokens/);
    // Only the fields that record work. The body's own `error` is the sentence
    // already shown above it, and repeating it would be the same fact twice.
    expect(text.split('unauthorized').length - 1).toBe(1);
  });

  it('does not turn a record of work into a claim about what changed', () => {
    // The fields say what ran and what it cost. Neither is proof that anything
    // on the computer was written — billed model work need not have touched it —
    // and a sentence asserting one is a sentence a caller repeats to a user as a
    // change that happened (Codex review).
    const text = shown(401, 'unauthorized', { usage: { input_tokens: 40 } });
    expect(text).toMatch(/NOT proof of what changed/);
    expect(text).toMatch(/yours to check/);
  });

  it('says nothing extra when the body records no work', () => {
    expect(shown(401, 'unauthorized', { error: 'unauthorized' })).not.toMatch(/already recorded/);
    // Nor when the fields are there and empty: a stopped call that did nothing
    // is what the sentence above already says, and an empty list dressed as a
    // record of work reads as though something is in it.
    const nothing = shown(401, 'unauthorized', {
      steps: 0,
      steps_taken: [],
      usage: {},
    });
    expect(nothing).not.toMatch(/steps_taken/);
    expect(nothing).not.toMatch(/already recorded/);
  });

  it('bounds the record it puts in front of a model', () => {
    // Three field names bound nothing — a step's detail is text from the guest,
    // and an error body is allowed a megabyte of it. One enormous entry became
    // an enormous tool result, which either buries the sentence saying what to
    // do or is cut off by the client, and a record truncated by somebody else
    // supports no conclusion at all (Codex review).
    const text = shown(401, 'unauthorized', {
      steps_taken: ['x'.repeat(900_000)],
    });
    expect(text.length).toBeLessThan(10_000);
    expect(text).toMatch(/shortened here/);
    expect(text).toMatch(/not enough to establish what the call did/);
  });
});

describe('an agent run stopped part way through', () => {
  const errorFrame = (data: Record<string, unknown>) =>
    `event: step\ndata: ${JSON.stringify({ n: 1, detail: 'screenshot' })}\n\n` +
    `event: error\ndata: ${JSON.stringify(data)}\n\n`;

  it('names an auth stop as one, and says not to run the same prompt again', async () => {
    // The stream is the one place the status cannot be read off the response:
    // HTTP 200 went out before the first step, so a run stopped by the
    // credential or the role arrives as a frame. "The run failed" plus a JSON
    // blob left a model with one obvious move — call run_agent again — which
    // pays for every completed step a second time and is refused identically.
    const real = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        errorFrame({
          error: 'unauthorized',
          status: 401,
          steps: 1,
          usage: { input_tokens: 10 },
        }),
        { headers: { 'Content-Type': 'text/event-stream' } },
      )) as typeof fetch;
    try {
      const { call, close } = await connect({ modelKey: 'sk-test' });
      const res = await call('run_agent', { prompt: 'finish the task' });
      expect(res.isError).toBe(true);
      expect(said(res)).toMatch(/HTTP 401/);
      expect(said(res)).toMatch(/account key or model key/);
      expect(said(res)).toMatch(/Do NOT call run_agent again with the same prompt/);
      expect(said(res)).toMatch(/check what already took effect/);
      // And what it did get through, because that is what the next decision is
      // made from — and it is billed.
      expect(said(res)).toMatch(/1\. screenshot/);
      await close();
    } finally {
      globalThis.fetch = real;
    }
  });

  it('does not tell a run refused on role or suspension to authenticate again', async () => {
    // The recovery is not the same one as a 401's. A shared clause sent a caller
    // whose role had been taken away off to re-authenticate, which restores
    // nothing — and then round the same refusal with another prompt's worth of
    // billed steps behind it (Codex review).
    const real = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        errorFrame({
          error: 'This requires member access to this account; your current role is viewer.',
          status: 403,
          reason: 'revoked',
        }),
        { headers: { 'Content-Type': 'text/event-stream' } },
      )) as typeof fetch;
    try {
      const { call, close } = await connect({ modelKey: 'sk-test' });
      const res = await call('run_agent', { prompt: 'finish the task' });
      expect(res.isError).toBe(true);
      expect(said(res)).toMatch(/HTTP 403: this Mandala account no longer permits the run/);
      expect(said(res)).toMatch(/your current role is viewer\./);
      expect(said(res)).toMatch(/say what was refused and stop/);
      expect(said(res)).not.toMatch(/[Rr]e-authenticate/);
      expect(said(res)).not.toMatch(/until the credential is fixed/);
      await close();
    } finally {
      globalThis.fetch = real;
    }
  });

  it('reads a 403 without revoked as the model key, not the role (OPL-5437)', async () => {
    const real = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(errorFrame({ error: 'model API: permission denied', status: 403 }), {
        headers: { 'Content-Type': 'text/event-stream' },
      })) as typeof fetch;
    try {
      const { call, close } = await connect({ modelKey: 'sk-test' });
      const res = await call('run_agent', { prompt: 'finish the task' });
      expect(res.isError).toBe(true);
      expect(said(res)).toMatch(/permission_error/);
      expect(said(res)).not.toMatch(/a role that changed/);
      await close();
    } finally {
      globalThis.fetch = real;
    }
  });

  it.each([
    [402, /billing_error/],
    [504, /timeout_error/],
    [529, /overloaded_error/],
  ])('reads a %i as the model provider, not the plan (OPL-5437)', async (status, word) => {
    const real = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(errorFrame({ error: 'model API: refused', status }), {
        headers: { 'Content-Type': 'text/event-stream' },
      })) as typeof fetch;
    try {
      const { call, close } = await connect({ modelKey: 'sk-test' });
      const res = await call('run_agent', { prompt: 'finish the task' });
      expect(res.isError).toBe(true);
      expect(said(res)).toMatch(word);
      expect(said(res)).toMatch(/check the model-provider account/);
      expect(said(res)).toMatch(/not the Mandala plan/);
      expect(said(res)).not.toMatch(/stopped by the plan/);
      expect(said(res)).toMatch(/model API: refused/);
      await close();
    } finally {
      globalThis.fetch = real;
    }
  });

  it('leaves a stop it has no verdict for as the platform worded it', async () => {
    // A run can fail for something worth another attempt, and inventing a
    // verdict for a status this version was not told about would be the same
    // mistake pointed the other way.
    const real = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(errorFrame({ error: 'the guest agent stopped answering' }), {
        headers: { 'Content-Type': 'text/event-stream' },
      })) as typeof fetch;
    try {
      const { call, close } = await connect({ modelKey: 'sk-test' });
      const res = await call('run_agent', { prompt: 'finish the task' });
      expect(res.isError).toBe(true);
      expect(said(res)).toMatch(/the guest agent stopped answering/);
      expect(said(res)).not.toMatch(/Do NOT call run_agent again/);
      await close();
    } finally {
      globalThis.fetch = real;
    }
  });
});

describe('what the prose a model reads first says about a mid-call refusal', () => {
  it('covers the three statuses that are about the caller, in both texts', async () => {
    // The server's instructions and the Claude Code skill are read before any
    // tool description, and they carried a retry policy for 400, 402, 404, 409
    // and 5xx with nothing at all about authentication dying inside a call. This
    // asserts only that both texts speak about it and that neither invites a
    // retry; what they actually say is a judgement no test can make.
    const platform = installFakePlatform();
    const { client, close } = await connect({ modelKey: 'sk-test' });
    try {
      const skill = readFileSync(
        new URL('../plugin/skills/mandala-computer/SKILL.md', import.meta.url),
        'utf8',
      );
      for (const [where, text] of [
        ['server instructions', client.getInstructions() ?? ''],
        ['the skill', skill],
      ] as const) {
        expect(text, where).toMatch(/401/);
        expect(text, where).toMatch(/403/);
        expect(text, where).toMatch(/402/);
        // The two facts a model has to be told, since neither is visible from a
        // status alone: the refusal can arrive mid-call, and resending is wrong.
        expect(text, where).toMatch(/in flight/);
        expect(text, where).toMatch(/resen[dt]/i);
      }
    } finally {
      await close();
      platform.restore();
    }
  });
});

describe('a gap one call previewed and another call reads', () => {
  async function until(what: string, cond: () => boolean, ms = 3_000): Promise<void> {
    const stop = Date.now() + ms;
    while (!cond()) {
      if (Date.now() > stop) throw new Error(`timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 5));
    }
  }

  /** The JSON half of a `said` result. */
  const bodyOf = (res: CallToolResult): Record<string, unknown> => {
    const at = said(res).indexOf('\n\n');
    if (at < 0) throw new Error(`no data in result: ${said(res)}`);
    return JSON.parse(said(res).slice(at + 2));
  };

  it('does not report it against a later read that asked from somewhere else', async () => {
    // One subscription serves every call on a computer, so the preview that asks
    // whether a read needs reconciliation must not record what it sees. It did:
    // placing an unplaceable `since` stamped the standing loss, and the caller
    // that asked was gone — cancelled during the reconciliation the preview had
    // just triggered — so the next call on that computer was handed the hole.
    // That call named no cursor at all and had lost nothing; it was told a gap
    // it could not have caused and could not act on, and the caller whose cursor
    // the gap really belonged to was never told anything.
    const platform = installFakePlatform();
    const events = fakeEvents();
    const real = globalThis.fetch;
    let reconciling: AbortSignal | null | undefined;
    const { call, client, close } = await connect({
      webSocket: events.factory,
    });
    try {
      await call('poll_events', {});
      // Reconciliation is what the preview's answer buys, and it hangs here so
      // the caller can be cancelled inside it.
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        if (!String(input).endsWith('/windows')) return real(input as never, init);
        reconciling = init?.signal;
        return new Promise<Response>((_resolve, reject) => {
          reconciling?.addEventListener('abort', () => reject(reconciling?.reason), { once: true });
        });
      }) as typeof fetch;

      const controller = new AbortController();
      const cancelled = client.callTool(
        // A cursor this session cannot place: from before a reap, or from another
        // stream. The gap is real and belongs to THIS call.
        {
          name: 'wait_for_event',
          arguments: { since: 'cur-elsewhere', timeout_s: 5 },
        },
        undefined,
        { signal: controller.signal },
      );
      await new Promise((r) => setTimeout(r, 50));
      events.last().send({ type: 'window.opened', cursor: 'cur-1', data: { id: '0x1' } });
      await until('reconciliation to start', () => reconciling !== undefined);
      controller.abort();
      await expect(cancelled).rejects.toThrow();
      globalThis.fetch = real;

      const next = await call('poll_events', {});
      expect(next.isError).toBeFalsy();
      expect(bodyOf(next).lost).toBeUndefined();
      // And the gap is still there for whoever asks from that cursor, rather
      // than having been consumed by a call that never saw it.
      const asked = await call('poll_events', { since: 'cur-elsewhere' });
      expect(bodyOf(asked).lost).toBeDefined();
    } finally {
      globalThis.fetch = real;
      await close();
      platform.restore();
    }
  }, 20_000);

  it('keeps the predicate itself free of side effects', async () => {
    // The same rule stated where it is cheap to check, because the tool path
    // above can only ever exercise one of the callers. A predicate that reports
    // a hole must leave the subscription as it found it.
    const platform = installFakePlatform();
    const events = fakeEvents();
    const hub = new EventHub(new Api('com_test', BASE), events.factory);
    try {
      const sub = hub.open('vm-1');
      await until('the greeting', () => events.sockets.at(-1)?.greeted === true);
      events.last().send({ type: 'window.opened', cursor: 'cur-1', data: { id: '0x1' } });

      expect(sub.needsReconciliation({ since: 'cur-elsewhere', limit: 100 })).toBe(true);
      // Asked twice on purpose: a predicate that recorded its answer would be
      // reporting its own earlier call from here on.
      expect(sub.needsReconciliation({ since: 'cur-elsewhere', limit: 100 })).toBe(true);
      const implicit = sub.read({ limit: 100 });
      expect(implicit.events.map((e) => e.cursor)).toContain('cur-1');
      expect(implicit.loss).toBeUndefined();
      // And the read that does name that cursor reports it, which is the half
      // this must not cost.
      expect(sub.read({ since: 'cur-elsewhere', limit: 100 }).loss).toMatchObject({ events: null });
    } finally {
      hub.closeAll();
      platform.restore();
    }
  }, 20_000);

  it('does not put a count on a hole that starts at a cursor it cannot place', async () => {
    // The gap discipline the rest of this class keeps: an unknown quantity plus
    // a known one is unknown. A cursor this session cannot place may be any
    // distance back, so the buffer's own overflow count must not be handed over
    // as the size of that hole — which is what happens if the standing loss is
    // simply preferred to the one the cursor implies (Codex review).
    const platform = installFakePlatform();
    const events = fakeEvents();
    const hub = new EventHub(new Api('com_test', BASE), events.factory);
    try {
      const sub = hub.open('vm-1');
      await until('the greeting', () => events.sockets.at(-1)?.greeted === true);
      // Unread and over the cap, so the ring establishes a numeric loss of its
      // own before anybody reads.
      for (let i = 1; i <= MAX_BUFFERED + 1; i++) {
        events.last().send({
          type: 'window.opened',
          cursor: `cur-${i}`,
          data: { id: `0x${i}` },
        });
      }

      const plain = sub.read({ since: 'cur-elsewhere', limit: 100 });
      expect(plain.loss?.events).toBeNull();
      expect(plain.loss?.reason).toMatch(/not a place this session can find/);
      // And the same through a `through` read that also had to step over events
      // to reach its match, which is where the two counts would be added.
      const matched = sub.read({
        since: 'cur-elsewhere',
        limit: 1,
        through: MAX_BUFFERED,
      });
      expect(matched.loss?.events).toBeNull();
      expect(matched.loss?.reason).toMatch(/not a place this session can find/);
    } finally {
      hub.closeAll();
      platform.restore();
    }
  }, 20_000);
});
