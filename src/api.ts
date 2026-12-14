import { randomUUID } from 'node:crypto';
import { Agent, type Dispatcher, Headers as UndiciHeaders, fetch as undiciFetch } from 'undici';
import {
  type APIError,
  type APIErrorMetadata,
  CancelledError,
  ConnectivityError,
  ConnectivityInterruptedError,
  createOnlyRefusal,
  errorForStatus,
  isCreateOnlyUpload,
  MandalaError,
  messageFromBody,
  NOT_PLATFORM_JSON_MESSAGE,
  OversizedBodyError,
  RangeNotSatisfiableError,
  RedirectError,
  RejectedLocallyError,
  UnreadableBodyError,
} from './errors.js';
import * as P from './paths.js';
import {
  MalformedSecretAnswerError,
  type SecretRoute,
  sanitizeSecretError,
  secretRouteOf,
} from './secret-errors.js';
import { DOCUMENTED_REASONS, type SecretStore, secretListOf, secretOf } from './secret-store.js';
import { SERVER_VERSION } from './version.js';

export { isSecretStoreRoute } from './secret-errors.js';

export const DEFAULT_BASE_URL = 'https://app.mandala.computer/api/v1';

/** The caller's provider key, forwarded for the hosted agent routes. */
export const MODEL_KEY_HEADER = 'X-Model-Key';

/**
 * The header every lifecycle call carries so that sending it again cannot do
 * it twice (platform OPL-5127). The platform records a call that carries one
 * before carrying it out, and for 24 hours answers the same key with the same
 * request from that record instead of doing the call again: `409` with `code:
 * "idempotency_in_progress"` while it runs, the original answer once it has
 * finished. A different request under the same key is a `422`.
 */
export const IDEMPOTENCY_KEY_HEADER = 'Idempotency-Key';

/** The platform's rule for a key: 1 to 255 characters, each printable ASCII other than a space. */
export const IDEMPOTENCY_KEY_PATTERN = /^[\x21-\x7e]{1,255}$/;

/**
 * The key for ONE lifecycle tool call — the caller's, already checked by the
 * tool's input schema, or a fresh random one — made once, before the request,
 * so that whatever re-sends this call re-sends the same key.
 */
export const idempotencyKeyFor = (given?: string): string => given ?? randomUUID();

/** The header that carries it. */
export const idempotencyHeaders = (key: string): Record<string, string> => ({
  [IDEMPOTENCY_KEY_HEADER]: key,
});

/**
 * Proof, to the platform, that a request comes through the hosted MCP service
 * (OPL-4982). The platform takes an OAuth access token only alongside it, so a
 * token cannot be replayed at the API directly by the app it was issued to.
 *
 * Only this server's own value is ever sent. A header of this name arriving
 * from anywhere else — a caller, or a per-call header set — is dropped in
 * `#fetch`, so a client cannot supply the secret or learn anything by trying.
 */
export const SERVICE_HEADER = 'X-Mandala-MCP-Service';

/**
 * All that is kept of a secret-store refusal's body: its `reason`, if it is a
 * word. Nothing else, and never a sentence.
 */
function secretStoreRefusalBody(text: string | undefined): { reason: string } | undefined {
  if (!text) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const reason = (parsed as { reason?: unknown }).reason;
  return typeof reason === 'string' && DOCUMENTED_REASONS.has(reason) ? { reason } : undefined;
}

function responseMetadata(resp: Response): APIErrorMetadata {
  return {
    requestId: resp.headers.get('x-request-id') ?? undefined,
    allow: resp.headers.get('allow') ?? undefined,
    wwwAuthenticate: resp.headers.get('www-authenticate') ?? undefined,
  };
}

export type RequestOptions = {
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  /** Raw bytes as the request body, for the file upload. Mutually exclusive with `body`. */
  raw?: Uint8Array;
  /** Extra headers for this call only: the model key, and a lifecycle call's Idempotency-Key. */
  headers?: Record<string, string>;
  signal?: AbortSignal;
};

export type Bytes = {
  bytes: Uint8Array;
  contentType: string;
  /** From Content-Disposition, when the platform named the file. */
  filename?: string;
  /** True when the response was deliberately stopped at the caller's cap. */
  truncated: boolean;
  /**
   * Exact size when the response declared one, or when it fitted in full.
   *
   * On a `206` this is the WHOLE file's length, off `Content-Range`, and not
   * the length of the window that came back — which is the number a caller
   * paging through a file needs and the only place it appears.
   */
  totalBytes?: number;
  /**
   * Which bytes of the file these are, when the platform served a window.
   *
   * Present only on a `206`, because that status is the only promise that the
   * `Range` was honoured. A `200` may perfectly well be a response to a request
   * that carried one — an unmeasurable file has no byte positions to name, so
   * the platform ignores the header and sends the whole thing — and reporting
   * the head of a file as the window somebody asked for is how a paging loop
   * reads the same bytes forever.
   *
   * `total` is absent for a `Content-Range` whose total is `*`: the window is
   * known and the file's length is not.
   */
  window?: { start: number; end: number; total?: number };
  /**
   * True when the response said this file cannot be served in windows at all.
   *
   * `Accept-Ranges: none`, which the platform sets for a file whose length the
   * guest could not measure — a `/proc` entry, say. Worth keeping apart from a
   * merely absent window, because it is the difference between "ask again
   * differently" and "there is no offset that will work on this file".
   */
  unrangeable: boolean;
  /**
   * `X-GC-Frame`, when the platform labelled what it served: `suspended` is a
   * screenshot answered with the saved frame of a suspended computer rather
   * than a capture of its screen.
   */
  frame?: string;
  /** X-GC-Capture: the live screenshot's reusable capture name. */
  capture?: string;
  /** X-GC-Capture-Size: the capture's own pixels, before cropping or scaling. */
  captureSize?: { width: number; height: number };
};

function captureSizeFrom(value: string | null): Bytes['captureSize'] {
  if (!value || !/^[1-9]\d*x[1-9]\d*$/.test(value)) return undefined;
  const [width, height] = value.split('x').map(Number);
  return Number.isSafeInteger(width) && Number.isSafeInteger(height)
    ? { width, height }
    : undefined;
}

/**
 * How much of an event stream will be held while waiting for a boundary.
 *
 * Generous for any real event — a run's steps are small — and finite, which is
 * the point: without it a stream that never sends a blank line is buffered
 * until the process runs out of memory.
 */
const MAX_SSE_BUFFER = 8 * 1024 * 1024;

/**
 * Finite response-body ceilings for the two paths that decode text.
 *
 * The JSON one is sized off the largest legitimate response on any route, which
 * is an exec answer (OPL-4542). The guest agent caps its capture at 16 MiB PER
 * STREAM, and both streams now travel as base64 — four characters for every
 * three bytes — so a foreground command that filled both arrives as about
 * 42.7 MiB of JSON. This used to be 16 MiB, sized when those fields were JSON
 * strings of the decoded bytes, and a body over it is not truncated but
 * REFUSED: the model would have lost the whole answer, truncation sentence
 * included, somewhere north of 12 MiB of output. Under the platform's own
 * 64 MiB transfer cap, and still finite, which is the only thing this guard is
 * for — it exists to refuse an unbounded body, not to set a policy on a large
 * one.
 */
const MAX_JSON_BODY_BYTES = 48 * 1024 * 1024;
const MAX_ERROR_BODY_BYTES = 1024 * 1024;

/** Whether a `WWW-Authenticate` value challenges for a Bearer credential. */
function bearerChallenged(value: string | null): boolean {
  return value !== null && /^\s*bearer(?:\s|,|$)/i.test(value);
}

/**
 * The longest foreground guest exec waits 600 seconds before it answers.
 * Node's bundled fetch gives response headers 300 seconds by default, so the
 * client can lose that race while the command is still finishing in the guest.
 * Allow 30 seconds beyond the public exec limit for the timeout response.
 *
 * The body is a different clock. undici's default `bodyTimeout` is 300 seconds
 * of silence *between chunks*, and `run_agent` SSE (or a long exec that has
 * already sent headers) can sit quiet after that. Raising only the header
 * allowance left those streams aborting on the default idle limit. Zero
 * disables it: a quiet gap is not a dead connection, and the caller's
 * AbortSignal is what ends a request nobody is waiting for.
 */
export const PLATFORM_HEADERS_TIMEOUT_MS = 630_000;
/** Disabled. A finite idle limit is what used to kill a quiet SSE stream. */
export const PLATFORM_BODY_TIMEOUT_MS = 0;
export const PLATFORM_DISPATCHER = new Agent({
  headersTimeout: PLATFORM_HEADERS_TIMEOUT_MS,
  bodyTimeout: PLATFORM_BODY_TIMEOUT_MS,
});

/**
 * `globalThis.fetch` as it was before anything replaced it.
 *
 * Captured so {@link platformFetch} can tell "nobody has touched this" from "a
 * test or an embedder installed their own", which are the two cases that need
 * opposite answers below.
 */
const NATIVE_FETCH = globalThis.fetch;

/**
 * The fetch a platform request actually goes through, and why it is not simply
 * `fetch`.
 *
 * The dispatcher above is an Agent from the `undici` PACKAGE, and Node's
 * built-in fetch is a DIFFERENT COPY of undici — the one bundled with the
 * runtime. Handing one's Agent to the other's fetch works only while the two
 * agree on the internal handler interface, and they have stopped agreeing:
 * Node 26 bundles undici 8.9, whose fetch passes a handler that undici 6's
 * Agent rejects outright with `invalid onError method`. That surfaces here as
 * `fetch failed`, which this class then wraps as "could not reach
 * app.mandala.computer" — so on Node 26 every call this server makes reported
 * the platform as down, before a packet was sent.
 *
 * NOT FIXABLE BY A VERSION BUMP, which is the thing worth writing down: npm's
 * newest undici is 7.x and Node 26 bundles 8.x, so no dependency this package
 * can declare matches what the runtime carries — and even if one did, matching
 * Node 26 would mean mismatching Node 20, which `engines` still admits. Two
 * undicis is the bug; using one of them for both halves is the fix.
 *
 * So the request goes through undici's OWN fetch, which understands its own
 * Agent on every Node. The global is still preferred when something has
 * replaced it: that is how the tests stand a stub in front of the platform, and
 * an embedder that installs an instrumented fetch means it to be used.
 */
export const platformFetch = (): typeof globalThis.fetch =>
  globalThis.fetch === NATIVE_FETCH
    ? (undiciFetch as unknown as typeof globalThis.fetch)
    : globalThis.fetch;

/** One server-sent event off the agent route. */
export type SSEEvent = { event: string; data: unknown };

/**
 * The transport for one API key.
 *
 * One per MCP session rather than one per process, because the HTTP transport
 * authenticates each caller with their own `com_…` key and two sessions must
 * never share a client. See `src/session.ts`.
 *
 * The key lives in this object's closure and is never put on an error, a log
 * line, or a tool result. That is not paranoia about our own code: an MCP tool
 * result goes into a model's context and from there into transcripts, and an
 * API key is every computer on the account, forever.
 */
/**
 * What an embedding transport adds to every request one client makes.
 *
 * Both halves exist for the hosted install (OPL-4982), where this server stands
 * between an OAuth client and the platform: the platform takes an access token
 * only from a caller that also proves it is this service, and a refused token
 * has to reach the MCP client as an HTTP 401 rather than as a tool error.
 */
export type ApiOptions = {
  /**
   * Sent as {@link SERVICE_HEADER} with every request to the configured base
   * URL, and nowhere else. Never logged and never put on an error, like the
   * key itself.
   */
  serviceSecret?: string;
  /**
   * Called when the platform refuses THE BEARER: a 401 carrying a `Bearer`
   * challenge. A 401 without one is a model provider refusing a model key,
   * which says nothing about this client's credential, and is not reported.
   */
  onBearerRefused?: () => void;
};

/**
 * The `User-Agent` every request carries: this server and its version, and
 * the Node it runs on, so the platform can tell which client and release sent
 * a request.
 */
export const USER_AGENT = `mandala-computer-mcp/${SERVER_VERSION} node/${process.versions.node}`;

export class Api {
  readonly baseUrl: string;
  /** The same thing parsed, so a path is joined onto the path and nothing else. */
  readonly #base: URL;
  readonly #apiKey: string;
  readonly #headers: Record<string, string>;
  /** Applied to every request that does not carry one of its own. See `with`. */
  readonly #signal?: AbortSignal;
  readonly #options: ApiOptions;

  constructor(
    apiKey: string,
    baseUrl: string = DEFAULT_BASE_URL,
    signal?: AbortSignal,
    options: ApiOptions = {},
  ) {
    if (!apiKey) {
      throw new MandalaError(
        'No API key. Set MANDALA_API_KEY (create one at Settings → Credentials → API keys), ' +
          'or send it as a bearer token when running over HTTP.',
      );
    }
    // Validated here rather than at the first request. An unusable base URL is
    // a configuration mistake, and the place to report one is where it is set —
    // not in the middle of a tool call, and not, as it was, from a startup log
    // line that threw after the transport had already come up and the client
    // was waiting on it.
    let parsed: URL;
    try {
      parsed = new URL(baseUrl);
    } catch {
      throw new MandalaError(
        `not a valid base URL. Set MANDALA_BASE_URL to an absolute http(s) URL, e.g. ${DEFAULT_BASE_URL}`,
      );
    }
    // The scheme the message already promised. `new URL` alone accepts
    // `file:`, `ftp:` and anything else with a colon in it, so a typo that
    // parsed was carried all the way to a fetch that fails with something about
    // the protocol — a message about the request, in a place that was supposed
    // to be about the setting.
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new MandalaError(
        `not an http(s) base URL. Set MANDALA_BASE_URL to an absolute http(s) URL, e.g. ${DEFAULT_BASE_URL}`,
      );
    }
    // Normalised as a URL rather than as a string. `${base}/${path}` looked
    // equivalent and is not, because a base may carry a query — a tenant or an
    // API version — and string concatenation appends the path *into* the search
    // string: `https://h/api/v1?t=x` + `computers` is
    // `https://h/api/v1?t=x/computers`, a request to /api/v1 with a nonsense
    // parameter rather than to the route the tool asked for. The trailing-slash
    // strip had the same blind spot, since the slash is no longer last.
    parsed.hash = '';
    parsed.pathname = parsed.pathname.replace(/\/+$/, '');
    this.#base = parsed;
    // Still the string that was given, minus the trailing slashes it was always
    // stripped of — this is what `with` re-parses, and changing its spelling
    // would change the configured destination.
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.#apiKey = apiKey;
    this.#signal = signal;
    this.#options = options;
    this.#headers = {
      Authorization: `Bearer ${apiKey}`,
      Accept: 'application/json',
      'User-Agent': USER_AGENT,
    };
  }

  /**
   * This same client, with every request bound to one tool call's cancellation.
   *
   * MCP hands a tool handler an `AbortSignal` that fires when the client gives
   * up on the call, and a request nobody is waiting for is one this server
   * should stop making — most of all in the tools that poll. A cancelled
   * `wait_for_computer` would otherwise go on asking the platform about a
   * computer for the rest of its `timeout_s`, which reaches fifteen minutes.
   *
   * Bound per call rather than per session, because a session serves many calls
   * at once and one of them being abandoned says nothing about the others.
   */
  with(signal: AbortSignal | undefined): Api {
    if (!signal || signal === this.#signal) return this;
    return new Api(this.#apiKey, this.baseUrl, signal, this.#options);
  }

  #url(path: string, query?: RequestOptions['query']): string {
    const url = new URL(this.#base);
    // Onto the path component, keeping whatever the base carried in its query.
    // A base's own parameters are part of how it was addressed — a tenant, a
    // version — and dropping them would send the request somewhere else just as
    // surely as appending the path to them did.
    //
    // A root pathname contributes NOTHING rather than its slash. The constructor
    // strips trailing slashes, but a base that is only an origin has `/` for a
    // pathname and the WHATWG setter puts it straight back — so the join wrote
    // `https://gateway.example.com//computers`, a double slash that is a
    // different path to any router that normalises and a 404 to one that does
    // not. Invisible on the default base, which carries `/api/v1`; the case it
    // breaks is a self-hosted MANDALA_BASE_URL whose API sits at the root.
    const base = url.pathname === '/' ? '' : url.pathname;
    url.pathname = `${base}/${path.replace(/^\/+/, '')}`;
    for (const [k, v] of Object.entries(query ?? {})) {
      if (v !== undefined) url.searchParams.set(k, String(v));
    }
    return url.toString();
  }

  /**
   * The secret-store route a path lands on, judged on the URL it is actually
   * sent to — after the same joining and dot-segment normalization dispatch
   * uses, and percent-decoded — so `//secrets`, `./secrets` and
   * `x/../secrets` are the store too. A path whose URL cannot be built is
   * treated as the store: an error from it is sanitized, which costs nothing.
   */
  #secretRoute(path: string): SecretRoute | undefined {
    try {
      const pathname = new URL(this.#url(path)).pathname;
      const base = this.#base.pathname.replace(/\/+$/, '');
      const decode = (p: string) =>
        p
          .split('/')
          .map((seg) => {
            try {
              return decodeURIComponent(seg);
            } catch {
              return seg;
            }
          })
          .join('/');
      if (pathname === base || pathname.startsWith(`${base}/`))
        return secretRouteOf(decode(pathname.slice(base.length)));
      // Above the API root: judge by the last segments, which is where the
      // store's own two routes would be.
      const parts = decode(pathname).toLowerCase().split('/').filter(Boolean);
      if (parts.at(-1) === 'secrets') return 'secrets';
      if (parts.includes('secrets')) return 'secrets/:id';
      return undefined;
    } catch {
      return 'secrets/:id';
    }
  }

  /**
   * The one boundary for the secret store. Every public operation runs inside
   * it, so ANY exception a request to `secrets` or `secrets/:id` raises — a
   * refusal, a redirect, a malformed or empty answer, a body read, a header
   * check, a network failure, an argument that throws when it is read — leaves
   * as the rebuilt error {@link sanitizeSecretError} makes. The request's value
   * is read inside the sanitizer's own guard, never here.
   */
  async #guard<T>(
    method: string,
    path: string,
    opts: RequestOptions | undefined,
    fn: () => Promise<T>,
  ): Promise<T> {
    const route = this.#secretRoute(path);
    if (route === undefined) return fn();
    try {
      return await fn();
    } catch (err) {
      throw sanitizeSecretError(err, method, route, () => opts?.body);
    }
  }

  async #fetch(
    method: string,
    path: string,
    opts: RequestOptions = {},
    bounded = false,
  ): Promise<Response> {
    const headers: Record<string, string> = { ...this.#headers };
    for (const [name, value] of Object.entries(opts.headers ?? {})) {
      // Case-insensitively: a record keyed `x-mandala-mcp-service` beside the
      // canonical spelling would be sent as both, joined into one value.
      if (name.toLowerCase() !== SERVICE_HEADER.toLowerCase()) headers[name] = value;
    }
    if (this.#options.serviceSecret) headers[SERVICE_HEADER] = this.#options.serviceSecret;
    // Typed as what we actually build rather than as BodyInit, which @types/node
    // does not put in the global scope.
    let body: string | Uint8Array | undefined;
    if (opts.raw !== undefined) {
      // The file upload's body IS the file. Content-Type is deliberately
      // octet-stream rather than guessed from the path: the platform writes the
      // bytes it is given and never looks, and a wrong guess here would be a
      // claim about a file we did not read.
      headers['Content-Type'] = 'application/octet-stream';
      body = opts.raw;
    } else if (opts.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(opts.body);
    }

    const signal = opts.signal ?? this.#signal;
    if (bounded && signal?.aborted) throw cancellationError(method, path, 'before dispatch');
    const requested = this.#url(path, opts.query);
    const fetchRequest = platformFetch();

    let resp: Response;
    try {
      // `dispatcher` is Node/undici's extension to RequestInit. It is kept on
      // a typed variable so the standard fetch signature can still be used.
      const init: RequestInit & { dispatcher: Dispatcher } = {
        method,
        headers,
        body,
        signal,
        // Answered, not followed. `isTransientForPoll` has always documented
        // this client as one that does not follow redirects — the `>= 500` rule
        // is argued from it — and the default `'follow'` quietly made that
        // false: up to twenty hops, with the bearer still attached on the
        // same-origin ones, and an operator whose MANDALA_BASE_URL is wrong
        // never finding out. See {@link RedirectError}.
        redirect: 'manual',
        dispatcher: PLATFORM_DISPATCHER,
      };
      resp = bounded
        ? await boundedWait(fetchRequest(requested, init), signal, (value) => {
            void value.body?.cancel().catch(() => {});
          })
        : await fetchRequest(requested, init);
    } catch (cause) {
      // Cancellation first, because it is not a connectivity failure and the
      // wrap below cannot tell the difference. An aborted fetch rejects with a
      // bare `This operation was aborted`, so every cancelled tool call — and
      // an MCP client's own 60s request timeout makes those routine — reported
      // the platform as unreachable. Two readers were misled by that: the model,
      // which retries a connectivity failure and does not retry a cancellation,
      // and the wait loops, which had to test the signal themselves precisely
      // because the message arriving here said nothing true about the cause.
      if (isCancellation(cause, signal)) {
        throw cancellationError(method, path, 'before the platform answered');
      }
      if (
        fetchRequest === (undiciFetch as unknown as typeof globalThis.fetch) &&
        undiciRejectsLocally(requested, headers)
      ) {
        throw new RejectedLocallyError(
          `${method} /${path.replace(/^\/+/, '')} was rejected locally before it could be sent. ` +
            'Check the configured URL and request headers.',
        );
      }
      // Rewritten, because the raw one names the host and the failure a model
      // can act on is "the platform is not reachable", not a DNS error string.
      //
      // Two classes, because a rejected fetch is two different outcomes wearing
      // one shape. A refused socket means nothing was dispatched and a create
      // may be replayed; a socket that died with the request already on the
      // wire means the platform may have acted and the answer was lost. The
      // second says so, and the wording follows the class rather than the other
      // way round (OPL-3855).
      if (neverDispatched(cause)) {
        throw new ConnectivityError(`could not reach ${this.#base.origin}`);
      }
      throw new ConnectivityInterruptedError(
        `${method} /${path.replace(/^\/+/, '')} to ${this.#base.origin} failed after the request ` +
          `was sent. It may have been received, so treat anything it would have ` +
          'changed as unknown rather than undone.',
      );
    }
    // Before the general mapping, because a 3xx carries no error body to read
    // and its one useful field is a HEADER. Left to `#error` it would arrive as
    // a bare `HTTP 301`, which says nothing about the configuration to inspect.
    if (resp.status >= 300 && resp.status < 400) {
      // Resolved against the request, because `Location` is very often relative
      // and `redirect: 'manual'` hands back the raw header. The resolved value
      // is diagnostic only: it names the resource that redirected, not
      // necessarily the API root callers should configure.
      const raw = resp.headers.get('location');
      let to = raw ?? undefined;
      if (raw) {
        try {
          to = new URL(raw, requested).toString();
        } catch {
          // A Location this client cannot parse is still worth repeating
          // verbatim: the operator can see what the platform said.
          to = raw;
        }
      }
      // Cancelled before the throw, the way every other exit in this file
      // cancels its reader. A 3xx body is nothing anybody wants, but an unread
      // one holds its undici connection open until the GC gets to it — and the
      // whole point of this branch is a misconfigured base URL, which means
      // EVERY request takes it.
      if (bounded) void resp.body?.cancel().catch(() => {});
      else await resp.body?.cancel().catch(() => {});
      throw new RedirectError(
        `${method} /${path.replace(/^\/+/, '')} was redirected (HTTP ${resp.status}${
          to ? ` to ${to}` : ', with no Location header'
        }). This client does not follow redirects. Verify that MANDALA_BASE_URL names the API ` +
          `root that serves this request; ${
            to
              ? 'the resource URL in Location is not itself a base URL to copy'
              : 'the configured API root did not identify the resource directly'
          }. Retrying this unchanged gets the same answer.`,
        resp.status,
        undefined,
        undefined,
        responseMetadata(resp),
      );
    }
    if (!resp.ok) {
      // Reported before the body is read, so a transport holding its answer
      // for this can refuse the HTTP request while the tool is still unwinding.
      if (resp.status === 401 && bearerChallenged(resp.headers.get('www-authenticate'))) {
        this.#options.onBearerRefused?.();
      }
      const err = await this.#error(resp, method, path, signal, bounded);
      // A create-only upload's 409 with no usable reason is final, decided here
      // rather than in the tool so an embedder's isTransient agrees (OPL-4994).
      throw isCreateOnlyUpload(method, path, opts.query) ? createOnlyRefusal(err) : err;
    }
    return resp;
  }

  /**
   * The platform's own message, when it sent one.
   *
   * Worth the trouble: these messages are written to be acted on — "send a new
   * name or a new size, not both", "this computer was built from a golden image
   * that predates window actions" — and replacing them with a status line would
   * throw away the only part of the response a model can do anything with.
   */
  async #error(
    resp: Response,
    method: string,
    path: string,
    signal: AbortSignal | undefined,
    bounded = false,
  ): Promise<APIError> {
    let body: unknown;
    let message = `HTTP ${resp.status}`;
    let text = '';
    let truncated = false;
    try {
      ({ text, truncated } = await readBody(method, path, signal, () =>
        bounded
          ? readComplete(resp, 8192, signal).then((bytes) => ({
              text: new TextDecoder().decode(bytes),
              truncated: false,
            }))
          : readTextAtMost(resp, MAX_ERROR_BODY_BYTES),
      ));
    } catch (cause) {
      // A response whose error body itself is broken still has a useful status.
      // Cancellation is different: the caller deliberately ended this read and
      // must not be told the platform answered with an ordinary HTTP failure.
      if (cause instanceof CancelledError) throw cause;
    }
    if (text && this.#secretRoute(path) !== undefined) {
      // The secret store takes a value in its request, so its answers are the
      // one place a platform echoing input would echo a secret. No response
      // text is kept for them at all — not as the message, not as the body:
      // only the one-word `reason`, when it is a word, and the status. A
      // truncated copy of the text cannot be redacted reliably, so none is
      // made (OPL-5026).
      body = secretStoreRefusalBody(truncated ? undefined : text);
    } else if (text) {
      try {
        // A prefix is not JSON even when it happens to end at a syntactically
        // valid boundary. Only trust a structured platform message after the
        // entire body arrived.
        if (truncated) throw new SyntaxError('truncated response body');
        body = JSON.parse(text);
        // An RFC 9457 `detail`/`title` counts for the message, never as the
        // platform naming the failure: see messageFromBody.
        // A JSON body with no sentence in it is not quoted either (OPL-7274).
        message = messageFromBody(body) ?? NOT_PLATFORM_JSON_MESSAGE;
      } catch {
        // Never the text itself: an HTML page or a plain-text body would be
        // repeated into every tool's answer (OPL-7274).
        message = NOT_PLATFORM_JSON_MESSAGE;
        // The bounded page, kept as the body and shown to nobody. errorForStatus replaces
        // the message on every edge status with wording of its own, and this is
        // the only copy of what the edge actually said — a Cloudflare Ray ID
        // lives in that HTML and nowhere else, and it is the first thing
        // support asks for. It sits in the footer of a page that runs to
        // several KB, so slicing to 500 for the message would throw away the
        // one field this exists to keep. The separate body cap prevents a
        // hostile or broken response from turning that diagnostic into an
        // unbounded allocation. Shown to nobody; available to whoever needs it.
        body = text;
      }
    }
    const delay = retryAfterMs(resp.headers.get('retry-after'));
    const metadata = responseMetadata(resp);
    // Content-Range describes the file length, independently of Retry-After.
    if (resp.status === 416) {
      const total = parseContentRange(resp.headers.get('content-range'))?.total;
      return new RangeNotSatisfiableError(message, resp.status, body, total, delay, {
        ...metadata,
        method,
        path,
      });
    }
    return errorForStatus(resp.status, message, body, delay, {
      ...metadata,
      method,
      path,
    });
  }

  /**
   * A JSON body, or nothing, or a named failure.
   *
   * Shared by `json` and `listing` so the two cannot disagree about what a
   * non-JSON 200 is. That is not hypothetical tidiness: a captive portal or a
   * misconfigured proxy answers 200 with an HTML page, and the difference
   * between `expected JSON from GET /computers, got a body that is not JSON`
   * and a bare `SyntaxError: Unexpected token '<'` is whether the reader learns
   * which request went wrong. The page itself is not quoted (OPL-7274).
   */
  async #decode<T>(
    resp: Response,
    method: string,
    path: string,
    signal?: AbortSignal,
  ): Promise<T | undefined> {
    if (resp.status === 204) return undefined;
    const { text, truncated } = await readBody(method, path, signal, () =>
      readTextAtMost(resp, MAX_JSON_BODY_BYTES),
    );
    if (truncated) {
      throw new OversizedBodyError(
        `${method} ${path} sent more than ${MAX_JSON_BODY_BYTES} bytes of JSON; refusing to buffer the rest`,
      );
    }
    if (!text) return undefined;
    try {
      return JSON.parse(text) as T;
    } catch {
      // Never the text in the message (OPL-7274), and not even the excerpt
      // for the secret store: see #error.
      throw new UnreadableBodyError(
        `expected JSON from ${method} ${path}, got a body that is not JSON (not shown)`,
        this.#secretRoute(path) !== undefined ? undefined : text.slice(0, 200),
      );
    }
  }

  /**
   * A JSON body, from a route that is supposed to have one.
   *
   * An empty answer here is a failure, not a value, and it has to be said so
   * rather than cast away. `as T` was a lie the compiler could not catch: a 204
   * on a route that should have answered handed every caller `undefined` typed
   * as present, and what a caller does with that is either `text: undefined` —
   * which is not a valid tool result, so the client rejects the whole call with
   * a schema error naming nothing useful — or a TypeError reading a field off
   * it. Both report the platform's silence as this server's own bug.
   *
   * Routes where an empty body IS the answer use `send`.
   */
  async json<T = unknown>(method: string, path: string, opts: RequestOptions = {}): Promise<T> {
    return this.#guard(method, path, opts, () => this.#jsonRaw<T>(method, path, opts));
  }

  async #jsonRaw<T = unknown>(method: string, path: string, opts: RequestOptions = {}): Promise<T> {
    const resp = await this.#fetch(method, path, opts);
    const body = await this.#decode<T>(resp, method, path, opts.signal ?? this.#signal);
    if (body === undefined || body === null) {
      throw new MandalaError(
        `${method} ${path} answered ${resp.status} with ${body === null ? 'JSON null' : 'an empty body'}, where a JSON value was expected`,
      );
    }
    return body;
  }

  /**
   * `json`, plus whether the platform answered a keyed request from its store
   * (`Idempotent-Replayed: true`): the first request's answer, written when
   * that one was handled rather than now. A caller checking anything relative
   * to when it sent the request needs to know which. `serverDate` is the
   * answer's `Date` header, when it has a parseable one.
   */
  async jsonReplayed<T = unknown>(
    method: string,
    path: string,
    opts: RequestOptions = {},
  ): Promise<{ value: T; replayed: boolean; serverDate?: number }> {
    return this.#guard(method, path, opts, async () => {
      const resp = await this.#fetch(method, path, opts);
      const value = await this.#decode<T>(resp, method, path, opts.signal ?? this.#signal);
      if (value === undefined || value === null) {
        throw new MandalaError(
          `${method} ${path} answered ${resp.status} with ${value === null ? 'JSON null' : 'an empty body'}, where a JSON value was expected`,
        );
      }
      const replayed =
        (resp.headers.get('Idempotent-Replayed') ?? '').trim().toLowerCase() === 'true';
      // The platform's own now, for a check that must not depend on this
      // machine's clock; absent when the header is missing or unparseable.
      const date = Date.parse(resp.headers.get('Date') ?? '');
      return { value, replayed, ...(Number.isNaN(date) ? {} : { serverDate: date }) };
    });
  }

  /** JSON decoding plus observed status, for operations requiring a specific success status. */
  async jsonWithStatus<T>(
    method: string,
    path: string,
    opts: RequestOptions = {},
  ): Promise<{ status: number; value: T }> {
    return this.#guard(method, path, opts, () => this.#jsonWithStatusRaw<T>(method, path, opts));
  }

  async #jsonWithStatusRaw<T>(
    method: string,
    path: string,
    opts: RequestOptions = {},
  ): Promise<{ status: number; value: T }> {
    const resp = await this.#fetch(method, path, opts);
    const value = await this.#decode<T>(resp, method, path, opts.signal ?? this.#signal);
    if (value === undefined || value === null) {
      throw new MandalaError(
        `${method} ${path} answered ${resp.status} without the expected JSON response; the outcome could not be confirmed`,
      );
    }
    return { status: resp.status, value };
  }

  /** Complete bounded responses for immutable retained protocols; never a successful prefix. */
  async boundedBytes(
    method: string,
    path: string,
    limit: number,
    status: number,
    opts: RequestOptions = {},
  ): Promise<BoundedBytes> {
    return this.#guard(method, path, opts, () =>
      this.#boundedBytesRaw(method, path, limit, status, opts),
    );
  }

  async #boundedBytesRaw(
    method: string,
    path: string,
    limit: number,
    status: number,
    opts: RequestOptions = {},
  ): Promise<BoundedBytes> {
    if (!Number.isSafeInteger(limit) || limit < 0 || limit > 64 * 1024 * 1024)
      throw new MandalaError('Invalid bounded response limit');
    const signal = opts.signal ?? this.#signal;
    const resp = await this.#fetch(
      method,
      path,
      { ...opts, headers: { ...opts.headers, 'Accept-Encoding': 'identity' } },
      true,
    );
    try {
      if (
        resp.status !== status ||
        resp.headers.has('Content-Range') ||
        !['', 'identity'].includes(resp.headers.get('Content-Encoding') ?? '')
      )
        throw new MandalaError('Unexpected retained response protocol');
      const length = resp.headers.get('Content-Length');
      if (
        length !== null &&
        (!/^(0|[1-9][0-9]*)$/.test(length) ||
          String(Number(length)) !== length ||
          !Number.isSafeInteger(Number(length)) ||
          Number(length) > limit)
      )
        throw new MandalaError('Invalid retained response length');
      const bytes = await readBody(method, path, signal, () => readComplete(resp, limit, signal));
      if (length !== null && Number(length) !== bytes.length)
        throw new MandalaError('Incomplete retained response');
      if (signal?.aborted)
        throw cancellationError(method, path, 'after reading the platform response');
      const headers: Record<string, string> = {};
      for (const name of [
        'content-type',
        'content-length',
        'x-result-offset',
        'x-result-next-offset',
        'x-result-eof',
      ]) {
        const value = resp.headers.get(name);
        if (value !== null) headers[name] = value;
      }
      return { bytes, headers };
    } finally {
      void resp.body?.cancel().catch(() => {});
    }
  }
  async boundedJson(
    method: string,
    path: string,
    limit: number,
    status: number,
    opts: RequestOptions = {},
  ): Promise<unknown> {
    return this.#guard(method, path, opts, () =>
      this.#boundedJsonRaw(method, path, limit, status, opts),
    );
  }

  async #boundedJsonRaw(
    method: string,
    path: string,
    limit: number,
    status: number,
    opts: RequestOptions = {},
  ): Promise<unknown> {
    const response = await this.boundedBytes(method, path, limit, status, opts);
    if (!/^application\/json(?:\s*;|$)/i.test(response.headers['content-type'] ?? ''))
      throw new MandalaError('Expected retained JSON metadata');
    try {
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(response.bytes));
    } catch {
      throw new MandalaError('Invalid retained JSON metadata');
    }
  }

  /**
   * A request whose answer may legitimately be nothing.
   *
   * The DELETEs and the acknowledgements: /api/v1 answers some of them with a
   * body worth repeating and some with a 204, and both are correct. Typed as
   * possibly-absent so a caller has to decide what to say when it is.
   */
  async send<T = unknown>(
    method: string,
    path: string,
    opts: RequestOptions = {},
  ): Promise<T | undefined> {
    return this.#guard(method, path, opts, () => this.#sendRaw<T>(method, path, opts));
  }

  async #sendRaw<T = unknown>(
    method: string,
    path: string,
    opts: RequestOptions = {},
  ): Promise<T | undefined> {
    const resp = await this.#fetch(method, path, opts);
    return this.#decode<T>(resp, method, path, opts.signal ?? this.#signal);
  }

  /**
   * `send`, plus the status it was answered with and whether the platform
   * honoured a `Prefer: respond-async` (RFC 7240): `Preference-Applied`
   * naming `respond-async` means the work was accepted and is still running,
   * where an ordinary 2xx means it has finished.
   */
  async sendObserved<T = unknown>(
    method: string,
    path: string,
    opts: RequestOptions = {},
  ): Promise<{ status: number; value: T | undefined; respondedAsync: boolean }> {
    return this.#guard(method, path, opts, async () => {
      const resp = await this.#fetch(method, path, opts);
      const value = await this.#decode<T>(resp, method, path, opts.signal ?? this.#signal);
      const applied = (resp.headers.get('Preference-Applied') ?? '')
        .split(',')
        .some((p) => p.split(';')[0]?.trim().toLowerCase() === 'respond-async');
      return { status: resp.status, value, respondedAsync: applied };
    });
  }

  /**
   * A collection read that the platform may have had to answer short.
   *
   * `GET /computers` and `GET /snapshots` are fan-outs across the fleet, so a
   * hypervisor nobody can reach makes the answer incomplete. /api/v1 fails
   * closed about that — without `allow_partial` a short listing is a 503, not a
   * short 200 — but a caller that opts in gets the list plus `X-GC-Incomplete`,
   * and a header is only a warning if something reads it.
   *
   * It is the count of what the host cache could account for, and it is
   * legitimately `0`: a computer created during the outage was never cached
   * against the host now holding it. So presence is the signal and the number is
   * detail, which is why this returns `null` versus a number rather than a
   * count that means nothing at zero.
   */
  async listing<T>(
    path: string,
    opts: RequestOptions = {},
  ): Promise<{ items: T | undefined; incomplete: number | null }> {
    return this.#guard('GET', path, opts, () => this.#listingRaw<T>(path, opts));
  }

  async #listingRaw<T>(
    path: string,
    opts: RequestOptions = {},
  ): Promise<{ items: T | undefined; incomplete: number | null }> {
    const resp = await this.#fetch('GET', path, opts);
    const short = resp.headers.get('X-GC-Incomplete');
    return {
      // `T | undefined` and not `T`, because an empty body is a real answer
      // here. Typing it as present would let a caller write `items.length`
      // against a value the compiler had been told could not be missing.
      items: await this.#decode<T>(resp, 'GET', path, opts.signal ?? this.#signal),
      incomplete: short === null ? null : Number(short),
    };
  }

  /** For the two routes whose body is not JSON: the screenshot and the download. */
  async bytes(
    method: string,
    path: string,
    opts: RequestOptions = {},
    maxBytes?: number | ((contentType: string) => number),
  ): Promise<Bytes> {
    return this.#guard(method, path, opts, () => this.#bytesRaw(method, path, opts, maxBytes));
  }

  async #bytesRaw(
    method: string,
    path: string,
    opts: RequestOptions = {},
    maxBytes?: number | ((contentType: string) => number),
  ): Promise<Bytes> {
    const resp = await this.#fetch(method, path, opts);
    const contentType = mediaType(resp.headers.get('content-type'));
    const limit = typeof maxBytes === 'function' ? maxBytes(contentType) : maxBytes;
    const declared = contentLength(resp);
    // Only off a 206. See Bytes.window: the status is the promise, and a 200
    // carrying a stray Content-Range would otherwise be read as one.
    const served =
      resp.status === 206 ? parseContentRange(resp.headers.get('content-range')) : undefined;
    const window =
      served?.start !== undefined && served.end !== undefined
        ? { start: served.start, end: served.end, total: served.total }
        : undefined;
    // A 206 is a promise that these bytes are a PART of something, and the
    // Content-Range is the only thing that says which part. Without a readable
    // one the response is indistinguishable from a whole-file 200 — same
    // status-free shape, `truncated` false, no window — so a caller stitching a
    // file writes a middle chunk at offset zero, and a caller paging one calls
    // it complete and stops. Refused rather than assumed to start at zero,
    // because assuming is the exact failure the status exists to prevent, and
    // because nothing downstream can tell the difference afterwards.
    //
    // The platform always sends the header, formatted `bytes %d-%d/%d`.
    // A hop in front of it that drops the header is the case this is for, and
    // the same one mandala-computer-typescript's toFileChunk refuses.
    if (resp.status === 206 && !window) {
      await resp.body?.cancel().catch(() => {});
      throw new MandalaError(
        `${method} ${path} answered 206 without a readable Content-Range ` +
          `(${resp.headers.get('content-range') ?? 'header absent'}), so where these bytes ` +
          'belong in the file is unknown',
      );
    }
    const span = window ? window.end - window.start + 1 : undefined;
    if (span !== undefined && declared !== undefined && declared !== span) {
      await resp.body?.cancel().catch(() => {});
      throw new MandalaError(
        `${method} ${path} answered 206 with Content-Range ${resp.headers.get('content-range')} ` +
          `for ${span} bytes but Content-Length ${declared}; refusing an inconsistent partial response`,
      );
    }
    const { bytes, truncated } = await readBody(
      method,
      path,
      opts.signal ?? this.#signal,
      async () =>
        limit === undefined
          ? { bytes: new Uint8Array(await resp.arrayBuffer()), truncated: false }
          : await readAtMost(resp, limit),
    );
    if (
      span !== undefined &&
      ((!truncated && bytes.length !== span) || (truncated && bytes.length >= span))
    ) {
      throw new MandalaError(
        `${method} ${path} answered 206 with Content-Range ${resp.headers.get('content-range')} ` +
          `for ${span} bytes but the body ${
            truncated
              ? `continued after its ${bytes.length}-byte local prefix`
              : `ended at ${bytes.length} bytes`
          }; refusing an inconsistent partial response`,
      );
    }
    return {
      bytes,
      contentType,
      filename: filenameFrom(resp.headers.get('content-disposition')),
      truncated,
      // The window's total first, because on a partial response every other
      // number here is about the window: Content-Length is how long THIS body
      // is, and `bytes.length` is how much of it was kept. Reading either as
      // the file's size is how a caller decides it has the whole thing.
      totalBytes: window
        ? window.total
        : truncated
          ? declared !== undefined && declared > bytes.length
            ? declared
            : undefined
          : bytes.length,
      unrangeable: (resp.headers.get('accept-ranges') ?? '').trim().toLowerCase() === 'none',
      window,
      frame: resp.headers.get('x-gc-frame')?.trim().toLowerCase() || undefined,
      capture: resp.headers.get('x-gc-capture')?.match(/^[a-f0-9]{16}$/)?.[0],
      captureSize: captureSizeFrom(resp.headers.get('x-gc-capture-size')),
    };
  }

  // --- the account's secret store (OPL-4984) ------------------------------

  /**
   * The account's secret store, `GET|POST secrets` and `GET|PUT|DELETE
   * secrets/:id`, as five typed calls.
   *
   * Typed, and decoded strictly, because a value goes IN here and the caller
   * must be able to rely on nothing coming back: every answer is reduced to the
   * documented fields before it is returned, so no answer can hand a value on.
   * A malformed answer is a {@link MandalaError}; for a change it says the
   * change may have been made. Bound to this client, so
   * `api.with(signal).secrets` carries the signal.
   */
  get secrets(): SecretStore {
    // Each call runs wholly inside the boundary: its arguments are read, the
    // request made and the answer decoded within one try, and anything thrown
    // is rebuilt by the sanitizer — which reads the value under its own guard.
    const guard = <T>(
      method: string,
      route: SecretRoute,
      value: () => unknown,
      fn: () => Promise<T>,
    ): Promise<T> =>
      (async () => {
        try {
          return await fn();
        } catch (err) {
          throw sanitizeSecretError(err, method, route, value);
        }
      })();
    const malformed = () => new MalformedSecretAnswerError('malformed');
    return {
      list: (opts) =>
        guard(
          'GET',
          'secrets',
          () => undefined,
          async () => {
            const list = secretListOf(
              await this.json<unknown>('GET', P.SECRETS, {
                query: P.secretScopeQuery(opts?.workspaceId),
              }),
            );
            if (!list) throw malformed();
            return list;
          },
        ),
      create: (args) =>
        guard(
          'POST',
          'secrets',
          () => args.value,
          async () => {
            const body = {
              name: args.name,
              value: args.value,
              ...(args.workspaceId === undefined ? {} : { workspace_id: args.workspaceId }),
            };
            const secret = secretOf(await this.json<unknown>('POST', P.SECRETS, { body }));
            if (!secret) throw malformed();
            return secret;
          },
        ),
      get: (id, opts) =>
        guard(
          'GET',
          'secrets/:id',
          () => undefined,
          async () => {
            const secret = secretOf(
              await this.json<unknown>('GET', P.secret(id), {
                query: P.secretScopeQuery(opts?.workspaceId),
              }),
            );
            if (!secret) throw malformed();
            return secret;
          },
        ),
      replace: (id, args) =>
        guard(
          'PUT',
          'secrets/:id',
          () => args.value,
          async () => {
            const body = {
              value: args.value,
              revision_id: args.revisionId,
              ...(args.workspaceId === undefined ? {} : { workspace_id: args.workspaceId }),
            };
            const secret = secretOf(await this.json<unknown>('PUT', P.secret(id), { body }));
            if (!secret) throw malformed();
            return secret;
          },
        ),
      delete: (id, args) =>
        guard(
          'DELETE',
          'secrets/:id',
          () => undefined,
          async () => {
            await this.send('DELETE', P.secret(id), {
              query: { revision_id: args.revisionId, ...P.secretScopeQuery(args.workspaceId) },
            });
          },
        ),
    };
  }

  /**
   * The agent route, which answers with a stream of steps rather than a result.
   *
   * Yielded rather than collected so the caller can report progress while the
   * run is going. A run is minutes of clicking; a tool that says nothing until
   * it is over is one the person watching cannot tell from a hang.
   */
  async *sse(method: string, path: string, opts: RequestOptions = {}): AsyncGenerator<SSEEvent> {
    // The iterator runs inside the boundary too: an error while reading the
    // stream is raised from here, not from the request.
    const route = this.#secretRoute(path);
    if (route === undefined) {
      yield* this.#sseRaw(method, path, opts);
      return;
    }
    try {
      yield* this.#sseRaw(method, path, opts);
    } catch (err) {
      throw sanitizeSecretError(err, method, route, () => opts.body);
    }
  }

  async *#sseRaw(
    method: string,
    path: string,
    opts: RequestOptions = {},
  ): AsyncGenerator<SSEEvent> {
    const resp = await this.#fetch(method, path, {
      ...opts,
      headers: { ...opts.headers, Accept: 'text/event-stream' },
    });
    const contentType = mediaType(resp.headers.get('content-type'));
    if (contentType !== 'text/event-stream') {
      // No reader owns this body yet; release a rejected response ourselves.
      await resp.body?.cancel().catch(() => {});
      throw new MandalaError(
        `${method} ${path} expected text/event-stream, but the platform answered ${contentType}`,
      );
    }
    if (!resp.body) throw new MandalaError(`${method} ${path} answered with no body`);

    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    // A boundary ending in CR is complete immediately. If that CR later gains
    // an LF in the next network chunk, discard the LF as the optional second
    // byte of the line ending that was already consumed.
    let suppressLeadingLf = false;
    try {
      for (;;) {
        const { done, value } = await readBody(method, path, opts.signal ?? this.#signal, () =>
          reader.read(),
        );
        if (done) break;
        // Buffered exactly as it arrived. Rewriting terminators per chunk was
        // the tempting shortcut and is wrong: a CRLF split across two reads
        // becomes CR-then-LF, each rewritten to its own LF, and the pair reads
        // as the blank line that ends an event — so a frame gets cut in half at
        // a boundary that was never in the stream.
        let decoded = decoder.decode(value, { stream: true });
        if (suppressLeadingLf && decoded) {
          suppressLeadingLf = false;
          if (decoded.startsWith('\n')) decoded = decoded.slice(1);
        }
        buffer += decoded;
        // Events are separated by a blank line. Each of its two line endings
        // may be CRLF, LF, or lone CR, and a proxy that reframes the stream is
        // entitled to mix them.
        // Matching only "\n\n" found no boundary at all in a CRLF stream, which
        // collapsed a whole run into one unparseable event and lost the result
        // of a run that had in fact succeeded.
        for (;;) {
          const sep = sseBoundary(buffer);
          if (!sep) break;
          const chunk = buffer.slice(0, sep.index);
          buffer = buffer.slice(sep.index + sep.length);
          suppressLeadingLf = sep.suppressLeadingLf;
          const parsed = parseEvent(chunk);
          if (parsed) yield parsed;
        }
        // Checked on what the drain could not consume, not on what arrived. A
        // stream that never sends a boundary is buffered forever otherwise:
        // this only bounds the unparseable remainder, so a single read that
        // happens to carry more than the limit in well-formed, boundary-
        // separated events is no longer mistaken for one giant event and the
        // message stays true to what it says — no boundary was found in this.
        if (buffer.length > MAX_SSE_BUFFER) {
          throw new MandalaError(
            `${method} ${path} sent ${buffer.length} characters with no event boundary; giving up rather than buffering the rest of the stream.`,
          );
        }
      }
      // Flushed before the tail is parsed. Every chunk decodes with
      // `{stream: true}`, which holds an incomplete multi-byte sequence back
      // for the next read; on a stream that ends mid-character those bytes are
      // simply dropped without this, rather than surfacing as the replacement
      // character that says something was lost.
      buffer += decoder.decode();
      for (;;) {
        const sep = sseBoundary(buffer);
        if (!sep) break;
        const chunk = buffer.slice(0, sep.index);
        buffer = buffer.slice(sep.index + sep.length);
        const parsed = parseEvent(chunk);
        if (parsed) yield parsed;
      }
      const tail = parseEvent(buffer);
      if (tail) yield tail;
    } finally {
      await reader.cancel().catch(() => {});
    }
  }
}

/**
 * Does undici refuse this request shape before it can put anything on a wire?
 *
 * Its own validation errors quote the rejected header value or full URL. Those
 * values can contain the credentials this client is responsible for keeping
 * out of errors, so inspect the inputs instead of the exception text. The
 * caller checks that undici itself was selected before using this result; a
 * replacement fetch may support URL userinfo or validate headers differently.
 *
 * Kept deliberately narrow. An arbitrary TypeError from fetch does not prove a
 * request stayed local, and treating one as safe to replay could duplicate a
 * mutating operation.
 */
function undiciRejectsLocally(requested: string, headers: Record<string, string>): boolean {
  const url = new URL(requested);
  if (url.username || url.password) return true;
  try {
    new UndiciHeaders(headers);
    return false;
  } catch {
    return true;
  }
}

/**
 * Was this rejection the caller hanging up, rather than the network?
 *
 * The watched signal is the only reliable answer. `AbortSignal.abort(reason)`
 * rejects the fetch with whatever reason was given, which may be any value at
 * all, so the error name cannot be relied on to say what happened. An undici
 * body or idle timeout is also an `AbortError` / `TimeoutError` /
 * `BodyTimeoutError` without that signal ever having fired — those are
 * transport failures. Calling them a cancellation sent wait loops down the
 * "the caller gave up" path while the caller was still waiting.
 */
function isCancellation(_cause: unknown, signal?: AbortSignal): boolean {
  return Boolean(signal?.aborted);
}

/**
 * Every error under one, including the ones a fetch hides two levels down.
 *
 * A rejected fetch is a `TypeError: fetch failed` whose `cause` is what
 * actually went wrong, and on a dual-stack host that cause is an
 * `AggregateError` holding one attempt per address. Neither the top error nor
 * its immediate cause carries the code the classifiers below read, so both
 * links have to be followed. Bounded, because a cause chain is user-reachable
 * data and nothing here needs to be robust to a cycle.
 */
export function* causes(err: unknown, depth = 0): Generator<Record<string, unknown>> {
  if (!err || typeof err !== 'object' || depth > 5) return;
  const e = err as Record<string, unknown>;
  yield e;
  yield* causes(e.cause, depth + 1);
  if (Array.isArray(e.errors)) {
    for (const inner of e.errors) yield* causes(inner, depth + 1);
  }
}

/**
 * TLS failures that can only happen before the handshake finishes.
 *
 * NAMED IN FULL, with no prefix test, and that is the correction worth
 * recording. This started as `ERR_SSL_` and `ERR_TLS_` prefixes, and NEITHER
 * prefix means "handshake". Node spells every OpenSSL reason `ERR_SSL_`,
 * including the fatal alerts a peer can send on any record — a TLS-terminating
 * proxy that dies mid-response answers `ERR_SSL_TLSV1_ALERT_INTERNAL_ERROR`,
 * and a corrupted record answers `ERR_SSL_SSLV3_ALERT_BAD_RECORD_MAC`. Both
 * arrive with the request long since on the wire. `ERR_TLS_` is narrower and
 * still not safe: `ERR_TLS_RENEGOTIATION_DISABLED` is by definition
 * mid-connection. A prefix that admits those puts a possibly-dispatched
 * failure into the class that says nothing was sent, which is the one mistake
 * this whole function exists to avoid.
 *
 * So: an explicit set, holding certificate verification results (OpenSSL's,
 * which carry no prefix), the protocol mismatches that can only be diagnosed
 * from the first record, and the two Node codes that are genuinely handshake
 * events. Add to it when a new one turns up. A missing entry costs an embedder
 * one blind retry it could have made; a wrong entry costs a second extra
 * computer, so the set stays short on purpose.
 */
const TLS_CODES = new Set([
  // Certificate verification, from OpenSSL. All of these end the handshake.
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'CERT_REVOKED',
  'CERT_SIGNATURE_FAILURE',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'HOSTNAME_MISMATCH',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  // Node's own TLS layer, for the two events that are the handshake itself.
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'ERR_TLS_HANDSHAKE_TIMEOUT',
  // Protocol mismatches, diagnosable only from the first record on the wire.
  // `ERR_SSL_WRONG_VERSION_NUMBER` is what https onto a plaintext port gives.
  'ERR_SSL_NO_CIPHERS_AVAILABLE',
  'ERR_SSL_NO_PROTOCOLS_AVAILABLE',
  'ERR_SSL_NO_SHARED_CIPHER',
  'ERR_SSL_PACKET_LENGTH_TOO_LONG',
  'ERR_SSL_UNKNOWN_PROTOCOL',
  'ERR_SSL_UNSUPPORTED_PROTOCOL',
  'ERR_SSL_VERSION_TOO_LOW',
  'ERR_SSL_WRONG_VERSION_NUMBER',
]);

/**
 * Can this rejection be shown to have happened BEFORE the request was written?
 *
 * The one question that decides whether {@link ConnectivityError} or
 * {@link ConnectivityInterruptedError} comes out of `#fetch`, and therefore
 * whether `isTransient` tells an embedder a create is safe to replay.
 *
 * FAIL CLOSED, which is the whole design. The two wrong answers do not cost the
 * same: calling a connect failure a possible dispatch costs one retry that a
 * caller could have made blind, and calling a lost response a connect failure
 * costs a second computer. So this is an ALLOW-LIST of causes that can
 * only arise from the connector, and everything else — anything unrecognised,
 * anything new undici invents — is treated as possibly dispatched.
 *
 * The discriminator is the syscall, not the errno, and that distinction earns
 * its place. `ECONNRESET` alone is ambiguous: it is what a TLS handshake
 * against a non-TLS port produces (`syscall: 'read'`, connect phase) and also
 * what a peer resetting a live connection produces (post-dispatch). `connect`
 * and `getaddrinfo`, by contrast, happen once and only before the request
 * exists. undici's own post-dispatch failures are unmistakable in the other
 * direction — `SocketError`/`UND_ERR_SOCKET`, `HTTPParserError`, the two
 * timeout classes — and none of them match anything here.
 *
 * The allow-list is matched in full rather than by prefix, for the reason
 * {@link TLS_CODES} sets out: the obvious prefixes admit failures that happen
 * after the handshake, and one of those in this branch is exactly the bug this
 * function was written to prevent.
 *
 * Measured against undici 6 on Node 26, 2026-08-27: refused → `ECONNREFUSED`
 * with `syscall: 'connect'`; DNS → `ENOTFOUND` with `syscall: 'getaddrinfo'`;
 * dual-stack refusal → the same, inside an `AggregateError`; unroutable →
 * `UND_ERR_CONNECT_TIMEOUT`; TLS against a plaintext port →
 * `ERR_SSL_WRONG_VERSION_NUMBER`. Post-dispatch: a socket closed after the
 * request → `UND_ERR_SOCKET`, a garbage response → `HPE_INVALID_CONSTANT`, no
 * response → `UND_ERR_HEADERS_TIMEOUT`.
 */
function neverDispatched(err: unknown): boolean {
  for (const cause of causes(err)) {
    const code = typeof cause.code === 'string' ? cause.code : '';
    const syscall = cause.syscall;
    if (syscall === 'connect' || syscall === 'getaddrinfo' || syscall === 'lookup') return true;
    if (code === 'UND_ERR_CONNECT_TIMEOUT') return true;
    if (TLS_CODES.has(code)) return true;
  }
  return false;
}

/** Errnos a live connection dies with, once the request is already on it. */
const SOCKET_ERRNOS = new Set(['ECONNRESET', 'ECONNABORTED', 'EPIPE', 'ENOTCONN', 'ETIMEDOUT']);

/**
 * A transport failure while reading a body, as opposed to a bug in this file.
 *
 * Only reached from {@link readBody}, so the phase is not in question — the
 * response headers already arrived. What is in question is whether the throw
 * came from the connection or from us: `#decode` and `sse` raise
 * {@link MandalaError} for a body that arrived and made no sense, and wrapping
 * one of those as a connectivity failure would send a poll loop round again on
 * a defect.
 *
 * The names were here first and are undici's aborts and idle timeouts. The two
 * tests below them close the case that used to fall straight through: a socket
 * that dies mid-body surfaces from `fetch` as `TypeError: terminated` — a name
 * this list does not have and never will — carrying a `SocketError` as its
 * cause. That reached `throw cause` and came out as a bare `TypeError`, which
 * is neither transient nor pollable, so a wait loop died on a blip it existed
 * to ride out.
 */
function isTransportFailure(cause: unknown): boolean {
  const name = (cause as { name?: string })?.name;
  if (
    name === 'AbortError' ||
    name === 'TimeoutError' ||
    name === 'BodyTimeoutError' ||
    name === 'HeadersTimeoutError'
  ) {
    return true;
  }
  for (const inner of causes(cause)) {
    const code = typeof inner.code === 'string' ? inner.code : '';
    if (code.startsWith('UND_ERR_')) return true;
    if (SOCKET_ERRNOS.has(code)) return true;
  }
  return false;
}

/** The same cancellation semantics for response bodies as for response headers. */
async function readBody<T>(
  method: string,
  path: string,
  signal: AbortSignal | undefined,
  read: () => Promise<T>,
): Promise<T> {
  try {
    return await read();
  } catch (cause) {
    if (isCancellation(cause, signal)) {
      throw cancellationError(method, path, 'while reading the platform response');
    }
    // Always the post-dispatch class. Getting here means the response headers
    // arrived, so the platform received the request and acted on it; what was
    // lost is the answer. That is precisely the case `isTransient` must say no
    // to and the poll predicate must ride out (OPL-3855).
    if (isTransportFailure(cause)) {
      throw new ConnectivityInterruptedError(
        `could not finish reading ${method} /${path.replace(/^\/+/, '')}. ` +
          `The request was received, so treat anything it would have changed as ` +
          'unknown rather than undone.',
      );
    }
    throw cause;
  }
}

function cancellationError(method: string, path: string, when: string): CancelledError {
  return new CancelledError(
    `${method} /${path.replace(/^\/+/, '')} was cancelled ${when}. ` +
      'It may still have been received, so treat anything it would have changed as unknown rather than undone.',
  );
}

/**
 * The bare media type, without the parameters a Content-Type may carry.
 *
 * MCP's image content takes a media type, and `image/png; charset=binary` is a
 * header — a client matching on the former renders nothing for the latter. The
 * parameters say nothing this server uses, so they are dropped at the one place
 * the header is read.
 */
function mediaType(header: string | null): string {
  const bare = (header ?? '').split(';')[0].trim().toLowerCase();
  return bare || 'application/octet-stream';
}

/**
 * `Content-Range`, in both the shapes this surface sends.
 *
 * `bytes A-B/T` on a 206 says which bytes arrived and how long the file is;
 * `bytes *\/T` on a 416 says only the length, which is the one thing a caller
 * who guessed an offset wrong needs. Both are parsed here so the two readers
 * cannot disagree about the grammar, and `*` in either position comes back as
 * `undefined` rather than as a number nothing sent.
 *
 * A malformed header is nothing rather than a throw so each status can decide
 * what absence means. A 206 is rejected because its byte positions would be
 * unknown; a 416 remains useful even when it cannot report the optional size.
 */
function parseContentRange(
  header: string | null,
): { start?: number; end?: number; total?: number } | undefined {
  if (!header) return undefined;
  const m = /^\s*bytes\s+(?:(\d+)-(\d+)|\*)\/(\d+|\*)\s*$/i.exec(header);
  if (!m) return undefined;
  const num = (v: string | undefined): number | undefined => {
    if (v === undefined || v === '*') return undefined;
    const n = Number(v);
    return Number.isSafeInteger(n) ? n : undefined;
  };
  const start = num(m[1]);
  const end = num(m[2]);
  const total = num(m[3]);
  // Numeric fields that do not fit safely cannot be treated as wildcards.
  // Doing so would turn a precise but unusable claim into an unknown one and
  // let callers continue with offsets JavaScript cannot represent exactly.
  if (
    (m[1] && start === undefined) ||
    (m[2] && end === undefined) ||
    (m[3] !== '*' && total === undefined)
  ) {
    return undefined;
  }
  // A window whose end precedes its start describes no bytes. Dropping the pair
  // rather than passing it on keeps `end - start + 1` from being negative in
  // every caller that trusts this.
  if (start !== undefined && end !== undefined && end < start) return undefined;
  if (start !== undefined && end !== undefined) {
    const span = end - start + 1;
    if (!Number.isSafeInteger(span)) return undefined;
    // A satisfied range cannot name bytes at or beyond the complete length.
    if (total !== undefined && end >= total) return undefined;
  }
  return { start, end, total };
}

/**
 * The longest delay `setTimeout` takes without wrapping.
 *
 * Node stores it in a 32-bit signed int, and a larger one does NOT clamp — it
 * warns and fires at 1ms instead, which is the opposite of every use of this
 * number. About 24.9 days.
 */
const MAX_TIMER_MS = 2_147_483_647;

/**
 * A `Retry-After` header, in milliseconds from now.
 *
 * Both spellings the header has: delta-seconds, and an HTTP date. A date in the
 * past is zero rather than negative, because the only consumer is a sleep.
 *
 * CAPPED at {@link MAX_TIMER_MS}, and that is the whole reason this is not four
 * lines. `Retry-After: 2147484` is a valid header — under a month — and it is
 * 2147484000ms, which does not fit a 32-bit signed int, so Node fires the timer
 * at 1ms. A poll loop then retries a rate limit it was told to leave alone for
 * weeks, immediately and for the rest of its deadline: the exact opposite of
 * what the header asked for, reached by honouring it. The TypeScript SDK's
 * `retryAfterMs` has carried this cap since it was written; this copy was made
 * without it (Codex adversarial review, OPL-3724).
 *
 * A malformed value is nothing rather than a throw, for parseContentRange's
 * reason — it is metadata about a refusal that already arrived, and the poll
 * loops have their own interval to fall back on. Note that a NEGATIVE
 * delta-seconds is not malformed enough to stop there: `Date.parse('-5')` is a
 * date in 2001, so it falls through to the branch below and lands on 0, which
 * is the same answer a date in the past gets and is why nothing worse happens.
 *
 * DECIMAL DIGITS for the first branch, not whatever `Number()` will take. The
 * header's grammar is delta-seconds or an HTTP-date, and `0x10` and `1e3` are
 * neither — but `Number()` reads them as 16 and 1000, so a broken or hostile
 * intermediary could spell a sixteen-minute sleep in three characters and have
 * a poll loop honour it as if the platform had asked. Gated the way
 * {@link contentLength} below and `port()` in cli.ts already gate the same
 * `Number()` footgun; anything else falls through to the date branch, which
 * refuses it, and the loop keeps its own interval.
 */
function retryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined;
  const seconds = /^\d+$/.test(header.trim()) ? Number(header) : Number.NaN;
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1_000, MAX_TIMER_MS);
  const value = header.trim();
  const httpDate =
    /^(?:[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT|[A-Za-z]+, \d{2}-[A-Za-z]{3}-\d{2} \d{2}:\d{2}:\d{2} GMT|[A-Za-z]{3} [A-Za-z]{3} {1,2}\d{1,2} \d{2}:\d{2}:\d{2} \d{4})$/;
  if (!httpDate.test(value)) return undefined;
  // HTTP dates are always UTC, including asctime's timezone-free spelling.
  const at = Date.parse(value.endsWith('GMT') ? value : `${value} GMT`);
  if (!Number.isFinite(at)) return undefined;
  return Math.min(Math.max(at - Date.now(), 0), MAX_TIMER_MS);
}

/** A trustworthy response length, when fetch has not transparently decoded it. */
function contentLength(resp: Response): number | undefined {
  const encoding = resp.headers.get('content-encoding');
  if (encoding && encoding.toLowerCase() !== 'identity') return undefined;
  const raw = resp.headers.get('content-length');
  if (raw === null || !/^\d+$/.test(raw)) return undefined;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : undefined;
}

/**
 * Read no more than a tool can return, then cancel the rest of the download.
 *
 * The files route may send 64 MiB while read_file can put only 256 KiB into a
 * conversation. `arrayBuffer()` paid for and retained the other 63.75 MiB just
 * to throw it away. A one-chunk lookahead says whether a response of exactly
 * `limit` bytes was clipped. It also verifies a declared oversize body really
 * had more bytes: Content-Length is useful metadata, not proof that data was
 * discarded.
 */
async function readAtMost(
  resp: Response,
  limit: number,
): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  if (!Number.isSafeInteger(limit) || limit < 0) {
    throw new MandalaError(`byte limit must be a non-negative integer, got ${limit}`);
  }
  if (!resp.body) return { bytes: new Uint8Array(), truncated: false };

  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  let truncated = false;
  try {
    while (length < limit) {
      const { done, value } = await reader.read();
      if (done) break;
      const take = Math.min(value.length, limit - length);
      if (take) {
        chunks.push(value.subarray(0, take));
        length += take;
      }
      if (take < value.length) {
        truncated = true;
        break;
      }
    }

    if (length === limit && !truncated) {
      const next = await reader.read();
      truncated = !next.done;
    }
  } finally {
    // Release the response on every exit, including a rejected read. On a
    // clean EOF this is a harmless no-op; on an error it prevents the body and
    // its connection from being left open.
    await reader.cancel().catch(() => {});
  }

  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return { bytes, truncated };
}

/** Decode a bounded UTF-8 prefix and cancel anything beyond it. */
async function readTextAtMost(
  resp: Response,
  limit: number,
): Promise<{ text: string; truncated: boolean }> {
  const { bytes, truncated } = await readAtMost(resp, limit);
  return { text: new TextDecoder().decode(bytes), truncated };
}

/** Find the next SSE blank line without confusing a split CRLF for two lines. */
function sseBoundary(
  text: string,
): { index: number; length: number; suppressLeadingLf: boolean } | undefined {
  const endingAt = (
    index: number,
    trailingCrCompletesBoundary = false,
  ): { length: number; suppressLeadingLf: boolean } | undefined => {
    const char = text[index];
    if (char === '\n') return { length: 1, suppressLeadingLf: false };
    if (char !== '\r') return undefined;
    if (index + 1 === text.length) {
      return trailingCrCompletesBoundary ? { length: 1, suppressLeadingLf: true } : undefined;
    }
    return {
      length: text[index + 1] === '\n' ? 2 : 1,
      suppressLeadingLf: false,
    };
  };

  for (let index = 0; index < text.length; index++) {
    const first = endingAt(index);
    if (first === undefined) continue;
    const second = endingAt(index + first.length, true);
    if (second !== undefined) {
      return {
        index,
        length: first.length + second.length,
        suppressLeadingLf: second.suppressLeadingLf,
      };
    }
    index += first.length - 1;
  }
  return undefined;
}

function parseEvent(chunk: string): SSEEvent | undefined {
  let event = 'message';
  const data: string[] = [];
  for (const line of chunk.split(/\r\n|\n|\r/)) {
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) {
      // Exactly one space, which is what the spec strips. `trimStart()` took
      // every leading space and tab, and whitespace inside a data field is
      // payload — significant the moment an event carries text rather than the
      // JSON every event happens to carry today.
      const v = line.slice(5);
      data.push(v.startsWith(' ') ? v.slice(1) : v);
    }
  }
  if (!data.length) return undefined;
  const joined = data.join('\n');
  try {
    return { event, data: JSON.parse(joined) };
  } catch {
    return { event, data: joined };
  }
}

/**
 * One `name=value` pair out of a header's parameter list.
 *
 * The value has been resolved by the time it lands here: a quoted one has given
 * up its delimiters and its `quoted-pair` escapes, a token one has given up the
 * whitespace around it. What each spelling looked like is not kept, because
 * nothing downstream asks — a name is a name however it was written.
 */
type DispositionParam = { name: string; value: string };

/**
 * Split a `Content-Disposition` header into its parameters, per the grammar in
 * RFC 6266 §4.1 and RFC 7230 §3.2.6 rather than by regex.
 *
 * Two attempts at this shipped a worse bug than the one they fixed, and both
 * failed at the same place: deciding what a `"` means without tracking where in
 * the grammar the reader is. A `"` is only a delimiter where a value begins.
 * Anywhere else — `note=a"b` — it is an ordinary character of a token, and a
 * reader that toggles on every quote it meets turns the rest of the header into
 * one run and loses the real `filename` after it.
 *
 * Inside a quoted string, `\` escapes the next character (`quoted-pair`), so a
 * `\"` does NOT close the value. A reader that stops at the first `"` it sees
 * lets a trailing `\"` smuggle a `; filename=` out of a value the sender
 * controls and into the parameter list.
 *
 * An unterminated quoted value runs to the end of the header. That is the one
 * decision here that is a judgment rather than the grammar — see the comment on
 * `filenameFrom` — and it is what keeps such a value's contents from being read
 * as parameters at all.
 */
function dispositionParams(header: string): DispositionParam[] {
  const params: DispositionParam[] = [];
  // The disposition-type comes first and is a bare token; parameters begin at
  // the first `;`. A header with no `;` has no parameters and no filename.
  let i = header.indexOf(';');
  if (i === -1) return params;

  while (i < header.length) {
    i += 1; // past the ';' that begins this parameter
    while (i < header.length && /\s/.test(header[i] as string)) i += 1;

    const nameFrom = i;
    while (i < header.length && header[i] !== '=' && header[i] !== ';') i += 1;
    const name = header.slice(nameFrom, i).trim().toLowerCase();

    if (header[i] !== '=') {
      // A parameter with no `=` at all. Recorded so it cannot be mistaken for
      // the next one, and skipped.
      if (name) params.push({ name, value: '' });
      continue;
    }

    i += 1; // past the '='
    // BWS: RFC 7230 allows whitespace either side of the `=`, and a value that
    // begins after it is still that parameter's value.
    while (i < header.length && /[ \t]/.test(header[i] as string)) i += 1;

    let value = '';
    if (header[i] === '"') {
      i += 1;
      let out = '';
      for (; i < header.length; i += 1) {
        const ch = header[i] as string;
        if (ch === '\\' && i + 1 < header.length) {
          out += header[i + 1] as string;
          i += 1;
        } else if (ch === '"') {
          i += 1;
          break;
        } else out += ch;
      }
      value = out;
      // Anything between the closing quote and the next `;` is not part of the
      // value and is not a parameter either.
      while (i < header.length && header[i] !== ';') i += 1;
    } else {
      const from = i;
      while (i < header.length && header[i] !== ';') i += 1;
      // A token value carries no delimiters, so the whitespace around it is the
      // header's formatting rather than the name: `filename=real.txt ; x=1`
      // named a file with a trailing space on it.
      value = header.slice(from, i).trim();
    }
    if (name) params.push({ name, value });
  }
  return params;
}

/** The filename the platform put on a download, if it put one there. */
export function filenameFrom(disposition: string | null): string | undefined {
  if (!disposition) return undefined;
  // Parsed rather than matched. Every previous spelling of this read the header
  // with one regex, and each one in turn found a `filename=` that belonged to
  // some other parameter's value — `inline; x-filename=q.txt` through a missing
  // parameter boundary, then `note="a; filename=evil.txt"` through a `;` inside
  // a quoted string. What the sender controls should not be able to add a
  // parameter the sender did not send.
  //
  // The judgment call, stated because the grammar does not make it: an
  // unterminated quoted value consumes the rest of the header. It is what the
  // WHATWG "collect an HTTP quoted string" algorithm does, and it is the only
  // reading under which `note="a; filename=evil.txt\"` — where the `\"` escapes
  // the quote that would have closed the value — yields no filename at all. The
  // cost is that a sloppy sender's unterminated value swallows a real
  // `filename` after it; the benefit is that a hostile one cannot smuggle a
  // fake one out. `filename="report.pdf` still works, because there the
  // unterminated value IS the filename.
  const params = dispositionParams(disposition);

  // RFC 8187: charset, language, then the text, with the language ordinarily
  // empty. Any charset and any language, not only `UTF-8''` — matching the
  // empty spelling alone meant `ISO-8859-1''…` and `UTF-8'en'…` were read by
  // neither branch, and a download the platform had named came back unnamed.
  // The FIRST USABLE one of each name, not the first one. A repeated parameter
  // is malformed and the platform never sends one, but the regex this replaced
  // walked on from an occurrence it could not read — `[^";]+` cannot match an
  // empty value — and answered from the next. Stopping at the first occurrence
  // instead means `filename=""; filename=real.txt` loses a name that was there,
  // which is a regression on an already-invalid header rather than a defence:
  // every parameter in this list is one the sender genuinely wrote at the top
  // level, since a smuggled one never becomes a parameter at all.
  for (const p of params) {
    if (p.name !== 'filename*') continue;
    const ext = /^[^']*'[^']*'([\s\S]*)$/.exec(p.value);
    // An empty `filename*` names nothing, so keep looking — at another
    // `filename*`, and then at the plain `filename` beside it. Either beats
    // answering with the empty string.
    if (!ext?.[1]) continue;
    try {
      return decodeURIComponent(ext[1]);
    } catch {
      // A stray `%` in a guest filename is legal on disk and makes this throw.
      // Letting it out would turn a download whose bytes already arrived intact
      // into a failure, over the label on it.
      return ext[1];
    }
  }

  for (const p of params) if (p.name === 'filename' && p.value) return p.value;
  return undefined;
}

export type BoundedBytes = { bytes: Uint8Array; headers: Record<string, string> };
/** An abort releases the caller even if a peer ignores cancellation. Late headers are cancelled. */
function boundedWait<T>(
  work: Promise<T>,
  signal?: AbortSignal,
  late?: (value: T) => void,
): Promise<T> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const abort = () => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', abort);
      reject(new CancelledError('Retained operation cancelled; commitment may be unknown.'));
    };
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    work.then(
      (value) => {
        if (settled) {
          late?.(value);
          return;
        }
        settled = true;
        signal?.removeEventListener('abort', abort);
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', abort);
        reject(error);
      },
    );
  });
}
async function readComplete(
  resp: Response,
  limit: number,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  if (signal?.aborted) throw new CancelledError('Retained operation cancelled');
  if (!resp.body) return new Uint8Array();
  const reader = resp.body.getReader(),
    chunks: Uint8Array[] = [];
  let size = 0;
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    for (;;) {
      const next = await boundedWait(reader.read(), signal);
      if (signal?.aborted) throw new CancelledError('Retained operation cancelled');
      if (next.done) break;
      if (next.value.byteLength > limit - size)
        throw new MandalaError('Retained response exceeds limit');
      chunks.push(next.value.slice());
      size += next.value.byteLength;
    }
    const bytes = new Uint8Array(size);
    let at = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, at);
      at += chunk.length;
    }
    return bytes;
  } finally {
    signal?.removeEventListener('abort', cancel);
    cancel();
    reader.releaseLock();
  }
}
