import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import {
  APIError,
  buildStoreNotEncrypted,
  clipboardWriteBusy,
  clipboardWriteBusyAdvice,
  codeAdvice,
  GatewayTimeoutError,
  isTransient,
  MAC_FULL_ADVICE,
  MandalaError,
  macFull,
  messageFromBody,
  NOT_PLATFORM_JSON_MESSAGE,
  OriginResponseError,
  OriginTLSError,
  OriginUnreachableError,
  outcomeUnknownOn503,
  pausedForUpdate,
  pausedForUpdateAdvice,
  platformSaid,
  RateLimitError,
  rateLimitAdvice,
  reasonAdvice,
  reasonKind,
  statusAdvice,
  trialUnavailable,
  trialUnavailableAdvice,
  UNCLASSIFIED_CONFLICT_ADVICE,
  UnavailableError,
  UnreadableBodyError,
  unclassifiedConflict,
  windowActionBusy,
  windowActionBusyAdvice,
} from './errors.js';

/** A plain text result. */
export const text = (s: string): CallToolResult => ({ content: [{ type: 'text', text: s }] });

/** A JSON result, pretty-printed — models read indented JSON more reliably than one line. */
export const json = (v: unknown): CallToolResult => text(JSON.stringify(v, null, 2));

/** A line of prose followed by the data it describes. */
export const said = (line: string, v?: unknown): CallToolResult =>
  text(v === undefined ? line : `${line}\n\n${JSON.stringify(v, null, 2)}`);

/**
 * A refusal this server decided on its own, rather than one the platform sent.
 *
 * The same thing as `failed`, for the cases that never reach the platform: an
 * argument combination that cannot mean anything, a payload that would write
 * corruption, a purge without the fingerprint that authorises it. Those are
 * failures too, and a caller that reads `isError` to decide whether a step
 * worked would otherwise see a refusal and a success as the same answer.
 */
export const refused = (line: string, v?: unknown): CallToolResult => ({
  ...said(line, v),
  isError: true,
});

/**
 * How many bytes of image this server will put into a model's context.
 *
 * Larger than the text cap because base64 of a screenshot is the one big thing
 * worth carrying, and because a picture is the whole point of this server — but
 * bounded, because an image cannot be truncated and one past this size is not a
 * large answer, it is the end of the conversation.
 *
 * Here rather than in one tool, because every path that produces image content
 * has to observe it: `read_file` did and `screenshot` did not, which left the
 * bound sitting on the smaller of the two.
 */
export const MAX_INLINE_IMAGE_BYTES = 8 * 1024 * 1024;

/**
 * Raster types that MCP image content can carry safely.
 *
 * `image/*` includes `image/svg+xml`, and a client that inlines that MIME as a
 * picture can execute script from it. SVG is XML; it goes through the text /
 * base64 path like any other non-raster file.
 *
 * Here, beside the size cap, for the reason written above it: every path that
 * produces image content has to observe this, and the two paths did not agree.
 * `read_file` checked the allowlist while `screenshot` checked only
 * `startsWith('image/')` — and the case screenshot's check exists for is a
 * proxy or captive portal answering in place of the capture, which is exactly
 * the situation where the bytes are chosen by somebody else.
 */
export const INLINE_IMAGE_TYPES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
]);

export function isInlineImage(contentType: string): boolean {
  return INLINE_IMAGE_TYPES.has(contentType);
}

/**
 * A screenshot, as image content.
 *
 * This is the whole reason this server is more than a CLI wrapper: the bytes go
 * into the model's context as a picture it can point at, rather than as a path
 * it would have to open with something else.
 */
export function image(bytes: Uint8Array, mimeType: string, note?: string): CallToolResult {
  const content: CallToolResult['content'] = [
    { type: 'image', data: Buffer.from(bytes).toString('base64'), mimeType },
  ];
  if (note) content.unshift({ type: 'text', text: note });
  return { content };
}

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Only bounded diagnostic scalars enter a tool result; full evidence stays on APIError. */
export function errorMetadata(source: APIError | Record<string, unknown>): {
  fields: Record<string, string | number>;
  omitted: boolean;
} {
  const data =
    source instanceof APIError
      ? {
          status: source.status,
          // The platform's machine-readable code (OPL-5975), as every SDK
          // surface shows it: the one word a caller can switch on.
          code: source.code,
          reason: source.reason,
          request_id: source.requestId,
          allow: source.allow,
          www_authenticate: source.wwwAuthenticate,
          retry_after_ms: source.retryAfterMs,
          ...(source.code === 'INSUFFICIENT_BALANCE' && record(source.body)
            ? {
                projected_micros: source.body.projected_micros,
                required_micros: source.body.required_micros,
              }
            : {}),
        }
      : source;
  const fields: Record<string, string | number> = {};
  let omitted = false;
  for (const [name, limit] of Object.entries({
    code: 128,
    reason: 128,
    request_id: 256,
    allow: 512,
    www_authenticate: 512,
  })) {
    const value = data[name];
    if (typeof value !== 'string' || !value.trim()) continue;
    if (value.length > limit) {
      omitted = true;
      continue;
    }
    fields[name] = value.replace(/\b(?:com_|sk-)[A-Za-z0-9_-]+/g, '[redacted]');
  }
  for (const name of ['status', 'retry_after_ms']) {
    const value = data[name];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) fields[name] = value;
  }
  // Signed: what counts toward a start can be below zero.
  for (const name of ['projected_micros', 'required_micros']) {
    const value = data[name];
    if (Number.isSafeInteger(value)) fields[name] = value as number;
  }
  return { fields, omitted };
}

export function withErrorMetadata(
  result: CallToolResult,
  source: APIError | Record<string, unknown>,
): CallToolResult {
  const { fields, omitted } = errorMetadata(source);
  if (!Object.keys(fields).some((name) => name !== 'status') && !omitted) return result;
  return {
    ...result,
    content: [
      ...result.content,
      ...said(
        `Response metadata:${omitted ? ' Oversized diagnostic metadata was omitted.' : ''}`,
        fields,
      ).content,
    ],
  };
}

/**
 * The SDKs' wording for 521-523, 525 and 526, or `undefined` for anything else.
 *
 * These statuses always carry it, whatever the body says: a body behind an
 * origin that could not be reached or handshaken with is not the platform
 * speaking. The body stays on the error for diagnostics. Every tool that builds
 * its own refusal from the body asks this first.
 */
export function originWording(error: unknown): string | undefined {
  return error instanceof OriginTLSError || error instanceof OriginUnreachableError
    ? error.message
    : undefined;
}

/** Keep scalar error prose, without displaying a serialized response body as its message. */
export function apiErrorMessage(error: APIError): string {
  const origin = originWording(error);
  if (origin !== undefined) return origin;
  const named = platformSaid(error.body);
  if (named !== undefined) return named;
  // An unreadable or unclassified JSON envelope can leave a bounded JSON prefix
  // in message. It is diagnostic body content, not a whitelist of display fields.
  // Tailored transport warnings and ordinary text messages remain unchanged.
  if (error.body !== undefined && /^\s*[[{]/.test(error.message)) return `HTTP ${error.status}`;
  // A message that is a copy of a text body (an HTML page, a plain-text
  // answer) is the body, whoever built the error: never shown (OPL-7274).
  if (
    typeof error.body === 'string' &&
    error.message.trim() !== '' &&
    error.body.startsWith(error.message)
  ) {
    return NOT_PLATFORM_JSON_MESSAGE;
  }
  return error.message;
}

/**
 * The same error, with nothing in its message that the platform did not offer
 * as one (OPL-6761).
 *
 * For the operation waits, which repeat a failure into progress lines, log
 * lines and the answer they give. A message is kept when it is this server's
 * own wording (including the fixed sentence for a body that was not the
 * platform's JSON error, OPL-7274), or the sentence a JSON error envelope
 * carried as its message; anything else an error's message can hold is
 * replaced by the status alone. The status, request id and the other
 * response metadata stay on the error; its body is cut down to the fields the
 * advice for a refusal reads, so nothing else it carried is shown either.
 *
 * Scoped to those waits on purpose: {@link apiErrorMessage} keeps ordinary
 * text messages for every other tool.
 */
export function withoutBodyText(err: unknown): unknown {
  if (err instanceof UnreadableBodyError) return new MandalaError(err.message);
  if (!(err instanceof APIError)) return err;
  const said = messageFromBody(err.body);
  const kept =
    originWording(err) !== undefined ||
    (said !== undefined && err.message === said) ||
    err.message === `HTTP ${err.status}` ||
    err.message === NOT_PLATFORM_JSON_MESSAGE ||
    // The wording this server substitutes for a gateway's or an edge's answer
    // that named nothing; see errorForStatus.
    (said === undefined &&
      (err instanceof GatewayTimeoutError ||
        err instanceof OriginResponseError ||
        err.status === 502));
  // Always a copy, and always with the body cut down to the fields the advice
  // reads: anything else a body carries (a record of work kept, a usage
  // block, a field nobody documented) would otherwise be shown beside it.
  const plain = Object.create(Object.getPrototypeOf(err)) as APIError;
  Object.assign(plain, err);
  for (const [name, value] of [
    ['message', kept ? err.message : `HTTP ${err.status}`],
    ['body', errorFieldsOf(err.body)],
  ] as const) {
    Object.defineProperty(plain, name, { value, writable: true, configurable: true });
  }
  plain.stack = err.stack;
  return plain;
}

/**
 * The fields of an error body the advice for a refusal reads, and nothing
 * else: its sentence and code, its one-word reason, the operation it named,
 * and the figures an insufficient balance quotes. Only scalars are kept.
 */
function errorFieldsOf(body: unknown): Record<string, unknown> | undefined {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return undefined;
  const from = body as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const name of [
    'code',
    'reason',
    'operation_id',
    'detail',
    'title',
    'projected_micros',
    'required_micros',
  ]) {
    const v = from[name];
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') out[name] = v;
  }
  const e = from.error;
  if (typeof e === 'string') out.error = e;
  else if (e && typeof e === 'object' && !Array.isArray(e)) {
    const inner: Record<string, string> = {};
    for (const name of ['code', 'message', 'reason']) {
      const v = (e as Record<string, unknown>)[name];
      if (typeof v === 'string') inner[name] = v;
    }
    out.error = inner;
  }
  return out;
}

/**
 * One line about a failed request, for a wait that rides it out and says so in
 * its progress and in the answer it gives at its deadline.
 *
 * Through {@link withoutBodyText}, never `err.message`: a body this server
 * cannot read leaves raw text in the message, and a progress line or a log
 * line is no place to repeat it. The status and the request id are kept, being
 * what makes the failure traceable.
 */
export function errorLine(err: unknown): string {
  const safe = withoutBodyText(err);
  if (!(safe instanceof APIError)) return safe instanceof Error ? safe.message : String(safe);
  const message = apiErrorMessage(safe);
  const status = message === `HTTP ${safe.status}` ? message : `${message} (HTTP ${safe.status})`;
  // Bounded and redacted as in errorMetadata; one with a line break or other
  // control character is dropped, so it cannot add lines to a progress beat.
  const requestId = errorMetadata(safe).fields.request_id;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: refusing them is the point.
  return typeof requestId === 'string' && !/[\u0000-\u001f\u007f]/.test(requestId)
    ? `${status}, request ${requestId}`
    : status;
}

/**
 * What to tell a model about a `503`, or `undefined` for anything else.
 *
 * Two answers, told apart by the request's method, and the same split
 * isTransient makes: a GET or HEAD can be sent again shortly; any change may
 * already have happened, so the current state is read first.
 *
 * And a third, ahead of both: a start refused while the platform updates,
 * which started nothing and names its wait (OPL-6094); and a free trial's
 * create, start or resume refused before it was sent (`TRIAL_FULL`,
 * `TRIAL_UNAVAILABLE`), which did nothing either. And a clipboard write the
 * guest agent was too busy to take, which the platform documents as safe to
 * send again with the same text, and a window action the host was too busy to
 * send at all. And a create or clone on a full Mac, which created nothing. A
 * template build refused with `store_not_encrypted` is left to the code's own
 * advice: nothing was sent.
 */
export function unavailableAdvice(err: APIError): string | undefined {
  if (!(err instanceof UnavailableError)) return undefined;
  if (pausedForUpdate(err)) return pausedForUpdateAdvice(err.retryAfterMs);
  if (clipboardWriteBusy(err)) return clipboardWriteBusyAdvice(err.retryAfterMs);
  if (windowActionBusy(err)) return windowActionBusyAdvice(err.retryAfterMs);
  if (trialUnavailable(err)) return trialUnavailableAdvice(err);
  if (macFull(err)) return MAC_FULL_ADVICE;
  // The code's own advice, which knows nothing was sent: leave it to codeAdvice.
  if (buildStoreNotEncrypted(err)) return undefined;
  return outcomeUnknownOn503(err)
    ? 'something this depends on could not answer right now, and THIS CHANGE MAY OR MAY NOT HAVE HAPPENED: a failure after the request was sent is answered the same way. Read the current state before sending it again — repeating a create, a command, a clone or a snapshot blind can do it twice'
    : 'something this depends on could not answer right now; the same request can be sent again shortly';
}

/**
 * A model-visible refusal. A projected run failure must withhold reason-based replay advice.
 *
 * `override`, when given, replaces the status and reason advice below: an agent
 * run's 402 and 403 mean the model provider, not the plan or the role that
 * {@link statusAdvice} names for every other tool (see `agentRunAdvice`).
 *
 * `rateLimit` is the rate-limit sentence for a caller that rebuilt the error
 * before passing it here, computed from the original with `rateLimitAdvice`;
 * it is the last resort, said only when nothing above spoke.
 */
export function failed(
  err: unknown,
  includeReasonAdvice = true,
  override?: string,
  rateLimit?: string,
): CallToolResult {
  const message =
    err instanceof APIError
      ? apiErrorMessage(err)
      : err instanceof MandalaError || err instanceof Error
        ? err.message
        : String(err);
  const status = (err as { status?: number })?.status;
  const withStatus =
    status && message !== `HTTP ${status}` ? `${message} (HTTP ${status})` : message;
  // The platform's classification of the refusal, as the sentence it means
  // (OPL-3898). `reason` is one word beside `error`, put there for a program to
  // switch on — and the program on the other end of this tool is a model that
  // sees nothing but the text below. Without this, the only thing distinguishing
  // "something held the clipboard for an instant" from "the computer is stopped"
  // is prose the platform is free to reword, and the model that reads the two
  // the same way retries the second until its turn budget runs out.
  //
  // Appended rather than substituted: the sentence is what says WHICH computer
  // and which state, and the word says only what kind. An unclassified refusal —
  // most of them, and always will be — reads exactly as it did before.
  //
  // The status FIRST, where it has something to say, and only then the
  // platform's word. The three statuses `statusAdvice` answers are the three
  // where a retry is not merely useless but dangerous, and `reason` is a word
  // about a computer being busy — nothing constrains the two from arriving
  // together, and a 403 whose body also said `contention` was told "the same
  // call works once it finishes", which is exactly the replay this is here to
  // stop (Codex review). Every other status keeps the platform's word ahead of
  // anything generic, which is where it belongs: it is specific to one refusal.
  //
  // A 503 answered to a change is the one status whose advice outranks the
  // platform's word: the change may or may not have happened, and a reason
  // saying "worth sending again" would invite the blind replay of a create or a
  // command that the platform's own docs warn against (OPL-5026). The one 503
  // whose word does decide it is `draining`, a start refused before it began
  // while the platform updates, and unavailableAdvice reads it first (OPL-6094).
  //
  // A code the platform documents comes ahead of the status (OPL-5975): it is
  // the more specific answer, and the status's own sentence is wrong for some
  // of them — a 403 PUBLIC_URLS_BLOCKED is no role and no suspended account,
  // and a 404 PUBLIC_URLS_DISABLED is no missing computer.
  //
  // And a 409 nothing classifies says so, rather than saying nothing: the
  // platform documents an absent reason as no classification, and silence
  // left a model to its instinct, which is to retry.
  const reasonable =
    err instanceof APIError &&
    includeReasonAdvice &&
    ![404, 405].includes(err.status) &&
    (!err.body ||
      typeof err.body !== 'object' ||
      !('error' in err.body) ||
      typeof err.body.error !== 'object');
  const advice =
    err instanceof APIError
      ? (override ??
        unavailableAdvice(err) ??
        codeAdvice(err) ??
        statusAdvice(err.status, err.reason) ??
        (reasonable
          ? // A word that clears is said only where the retry predicate agrees:
            // on a 400 or a 409, at the top level. A 500 carrying `contention`
            // is not told "worth sending again" (Codex, round 3 on #213).
            ((reasonKind(err.reason) === 'clears' && !isTransient(err)
              ? undefined
              : reasonAdvice(err.reason)) ??
            (unclassifiedConflict(err) ? UNCLASSIFIED_CONFLICT_ADVICE : undefined))
          : undefined) ??
        // Last: a rate limit nothing above spoke for, including the edge's own
        // 429 with no Retry-After, no headers and no body. A helper that
        // rebuilds the error before it gets here passes `rateLimit`, read off
        // the original: the rebuilt one is a plain APIError with a record body.
        rateLimit ??
        (err instanceof RateLimitError ? rateLimitAdvice(err) : undefined))
      : undefined;
  const line = advice ? `${withStatus} — ${advice}` : withStatus;
  const kept = err instanceof APIError ? keptWork(err.body) : undefined;
  const result: CallToolResult = {
    isError: true,
    content: [{ type: 'text', text: kept ? `${line}\n\n${kept}` : line }],
  };
  return err instanceof APIError ? withErrorMetadata(result, err) : result;
}

/**
 * How much of a retained-work record goes into a model's context.
 *
 * Choosing three field names bounds nothing: a step's detail is text the guest
 * produced, and an error body is allowed a megabyte of it. One 900,000-character
 * entry became a 900,000-character tool result — which either buries the sentence
 * that says what to do, or is truncated by the client, and a record cut off by
 * somebody else is not one anything can be concluded from (Codex review).
 */
const MAX_KEPT_WORK_CHARS = 4_000;

/** Whether one retained field says anything — zero, empty and blank say nothing. */
function recordsSomething(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') return value.trim().length > 0;
  if (typeof value === 'object') return Object.keys(value).length > 0;
  return true;
}

/**
 * What a refusal reported having already recorded, where it reported anything.
 *
 * A refusal decided partway through a call is not necessarily a call that did
 * nothing: the platform reports whatever it had recorded in the error body, and
 * this read nothing but the message — so a run that drove the desktop for nine
 * steps and was then stopped surfaced as one bare sentence, with the steps and
 * what they billed nowhere a model could see them. A model reading that starts
 * again from the beginning and pays for the nine a second time.
 *
 * What it does NOT say is that the computer changed. These fields are a record
 * of what ran and what it cost; billed model work need not have touched anything,
 * and the one thing worse than hiding the record is a sentence asserting a
 * mutation that a caller then reports to a user as done (Codex review). So the
 * label is neutral and the check is named as the caller's own.
 *
 * Named fields rather than the whole body: most of what is in one is the sentence
 * already shown above it, and everything else stays out of the model's context.
 * Empty is not a record — an empty list of steps and a zero count say a call was
 * stopped before it did anything, which the sentence above already says better.
 */
function keptWork(body: unknown): string | undefined {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return undefined;
  const from = body as Record<string, unknown>;
  const kept: Record<string, unknown> = {};
  for (const field of ['steps_taken', 'steps', 'usage']) {
    const value = from[field];
    if (!recordsSomething(value)) continue;
    kept[field] = value;
  }
  if (!Object.keys(kept).length) return undefined;
  const record = JSON.stringify(kept, null, 2);
  const shown =
    record.length > MAX_KEPT_WORK_CHARS
      ? `${record.slice(0, MAX_KEPT_WORK_CHARS)}\n… shortened here; this record is incomplete and is not enough to establish what the call did.`
      : record;
  return (
    'This refusal came after the platform had already recorded work on this call. What it ' +
    'reported — a record of what ran and what it cost, NOT proof of what changed on the ' +
    `computer, which is yours to check before repeating anything:\n${shown}`
  );
}

/** Run a tool body, turning anything it throws into a result the model can read. */
export async function guarded(fn: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await fn();
  } catch (err) {
    return failed(err);
  }
}

// --- shapes ---------------------------------------------------------------

export type Computer = {
  id?: string;
  name?: string;
  status?: string;
  /**
   * The platform's own record of whether the machine exists (platform
   * OPL-4554): `live | unreachable | deleting | deleted | lost`.
   *
   * A different axis from `status`, which is what the machine's host says the
   * guest is doing. `unreachable` is the only one of the five that is per
   * request — it says this listing could not reach the host — and it is exactly
   * the case where `status` is absent, because there was nobody to ask.
   *
   * On listing rows only. A single computer is served by its host, so anything
   * that answers is live and carries no state at all.
   */
  state?: string;
  /** `linux`, `windows` or `macos`; an open set. */
  os?: string;
  template?: string;
  cpu?: number;
  ram_mb?: number;
  disk_gb?: number;
  resolution?: string;
  workspace_id?: string;
  created_at?: string;
  build?: { started?: string; source?: string; failed?: boolean };
  suspended?: { at?: string };
  idle_suspend_min?: number;
  /** When its host stops it by itself (RFC 3339 UTC); absent when no end time is set. */
  ends_at?: string;
  snapshot_schedule?: unknown;
  unreachable?: boolean;
  /** RFC 3339, present once the record has said `deleted` or `lost` respectively. */
  deleted_at?: string;
  lost_at?: string;
  start_error?: string;
  /**
   * The lifecycle operation this answer started (platform OPL-5055), on a
   * create, a clone or a resize only — never on a read. `wait_for_operation`
   * follows it to its end.
   */
  operation_id?: string;
  /**
   * Guest RAM the platform is holding for this computer against the account's
   * running pool (platform OPL-4630).
   *
   * The field that says whether a start is on its way, which `status` cannot:
   * `status` is read from the guest process, and a start that has been ADMITTED
   * has no process yet. Through the whole of that window the machine reports
   * what it WAS — `stopped` for a cold boot, `suspended` for a resume, whose
   * session record is spent only on the way out of a start that worked.
   *
   * Charged from admission rather than from boot, so a zero is the platform
   * saying it is holding nothing. Absent is a host that did not say: one too
   * old to report it, one that could not be reached, or a response the platform
   * wrote before reading the computer back. See `nothingAdmitted`.
   */
  running_ram_mb?: number;
  /**
   * The secrets bound to this computer, as references (secret id, the revision
   * last delivered, and exactly one of `env` or `file`). Never a value. The
   * whole `secrets*` group is absent on a computer that holds none.
   */
  secrets?: unknown[];
  /**
   * Whether the desktop is missing a change to its secrets that a restart would
   * deliver. Three answers: `true` (a restart delivers it), `false` (nothing
   * pending), and `null` — the platform could not check, which is not `false`.
   * Only ever true of a running or suspended computer.
   */
  secrets_pending?: boolean | null;
  /** Why the last delivering start was stopped, in one fixed sentence. Never a value. */
  secrets_error?: string;
  /**
   * Whether values are on their way into the desktop right now: true from a
   * delivering start until they are applied, so a computer reads `running`
   * with this still true for a few seconds. Absent where nothing is bound, or
   * from a platform that predates it.
   */
  secrets_delivering?: boolean;
  secrets_generation?: number;
  secrets_applied?: unknown;
  /**
   * The proxy this computer's browsers are sent through (platform OPL-5056):
   * the server URL, the hosts they reach directly, and the id of the secret
   * holding its `user:password` when it asks for one. Absent when none is set.
   */
  browser_proxy?: { server?: string; bypass?: string[]; credentials_secret_id?: string };
  /**
   * `true` while a running computer's guest does not have its browser proxy
   * yet, or still holds the files of one just removed. Absent otherwise, and
   * never present on a computer that is not running.
   */
  browser_proxy_pending?: boolean;
  /**
   * The proxy ALL of this computer's outbound TCP is sent through: the server
   * URL, and the id of the secret holding its `user:password` when it asks for
   * one. Absent when none is set.
   */
  egress_proxy?: { server?: string; credentials_secret_id?: string };
  /**
   * `true` while a running computer's egress proxy names credentials its host
   * does not hold yet; every connection is closed meanwhile. Absent otherwise.
   */
  egress_proxy_pending?: boolean;
  /**
   * Present only while a `running` computer is held paused by its host to
   * recover disk space (`disk_low`, `disk_emergency`, `disk_full` or
   * `disk_recovery`); its status stays `running`.
   */
  host_paused?: { reason?: string; since?: string } | null;
  /**
   * Whether its disk is on encrypted storage, as its host verified. Absent
   * when the host could not be asked, or on an older platform.
   */
  disk_encrypted?: boolean;
  /**
   * Present only on a `stopped` computer whose last run ended because it ran
   * out of memory on its host: `memory_limit` (it used more than it is
   * allowed) or `host_memory` (the host as a whole ran out). Its disk is
   * intact; whatever was only in memory is lost. It goes on the next start.
   */
  out_of_memory?: { reason?: string; at?: string } | null;
  vnc?: Record<string, unknown>;
};

/**
 * Whether the platform has said, in as many words, that nothing is coming up.
 *
 * Two waits in this server used to read `stopped` and `suspended` as "nobody is
 * starting this" and answer accordingly — one refusing the wait, one ending an
 * event subscription for good. Both are right about an idle computer and wrong
 * about one that is mid-start, and the difference was not visible until the
 * platform published `running_ram_mb`.
 *
 * Three states, not two, and the third is why this is a function rather than
 * `!c.running_ram_mb`: ABSENT is a host that did not answer the question.
 * Reading that as a zero would refuse on a sentence nobody uttered, and the
 * cost of waiting instead is a timeout rather than a machine. The two SDKs make
 * the same distinction the same way (OPL-4628, OPL-4629).
 */
export function nothingAdmitted(c: Computer): boolean {
  return (
    typeof c.running_ram_mb === 'number' &&
    Number.isFinite(c.running_ram_mb) &&
    c.running_ram_mb === 0
  );
}

/**
 * Whether a running computer's secrets are still on their way into its desktop.
 *
 * `secrets_delivering` answers it where the platform reports the field. Where
 * it does not (a platform that predates it), the receipt does: it names the
 * delivering start it is for, so a receipt behind `secrets_generation` is a
 * delivery still under way — the fallback both SDKs' waits use. Nothing bound
 * is nothing coming.
 */
export function secretsOnTheirWay(c: Computer): boolean {
  if (typeof c.secrets_delivering === 'boolean') return c.secrets_delivering;
  if (!Array.isArray(c.secrets) || c.secrets.length === 0) return false;
  const generation = c.secrets_generation;
  if (typeof generation !== 'number' || !Number.isFinite(generation) || generation <= 0)
    return false;
  const receipt = c.secrets_applied;
  const applied =
    receipt !== null &&
    typeof receipt === 'object' &&
    typeof (receipt as { generation?: unknown }).generation === 'number'
      ? (receipt as { generation: number }).generation
      : -1;
  return applied < generation;
}

/**
 * A create or a clone can answer `{computer, start_error}` rather than a bare
 * computer: the guest was made and then would not boot, so the machine exists
 * and consumes resources and the caller needs its id. Flattened here, as the SDK
 * flattens it, so every reader of a computer sees the same shape and the
 * failure travels beside the fields rather than wrapping them.
 */
/**
 * The `operation_id` a lifecycle answer carried, or `undefined` for none
 * (platform OPL-5055). Absent is ordinary: the platform leaves it out, with the
 * call still done, when it could not record the operation. Anything that is not
 * a non-empty string reads as absent for the same reason.
 */
export function operationIdOf(body: unknown): string | undefined {
  if (!body || typeof body !== 'object') return undefined;
  const v = (body as Record<string, unknown>).operation_id;
  return typeof v === 'string' && v ? v : undefined;
}

/**
 * The operation an answer carried, as the clause a tool's sentence ends with:
 * `` (operation op_…)`` or nothing.
 */
export const operationClause = (body: unknown): string => {
  const id = operationIdOf(body);
  return id ? ` (operation ${id})` : '';
};

export function unwrapComputer(body: unknown): Computer {
  if (!body || typeof body !== 'object') return {};
  const v = body as Record<string, unknown>;
  const inner = v.computer;
  if (inner && typeof inner === 'object') {
    // The outer value wins, but only when there is one. Writing it
    // unconditionally would take a `start_error` the platform had nested with
    // the computer and replace it with nothing — discarding the reason a
    // machine did not boot, in the function that exists to surface it.
    const nested = inner as Computer;
    // `operation_id` the same way (platform OPL-5055): on a create that would
    // not boot it is on the envelope, beside `start_error`.
    const operation = operationIdOf(v) ?? nested.operation_id;
    return {
      ...nested,
      start_error: (v.start_error as string | undefined) ?? nested.start_error,
      ...(operation === undefined ? {} : { operation_id: operation }),
    };
  }
  return v as Computer;
}

/**
 * A computer without its desktop credentials.
 *
 * `vnc` carries a token that is root-equivalent on the machine, and a tool
 * result is a thing that lands in a model's context and from there in whatever
 * captured it. The platform makes the same call one level down — it keeps the
 * credential off list responses so that it is not in every log line that ever
 * held one — and there is no reason for this tier to be looser. `get_desktop_url`
 * hands it over when somebody asks for it, watch-only unless they say otherwise.
 */
export function withoutCredentials(c: Computer): Computer {
  const { vnc: _vnc, ...rest } = c;
  return rest;
}

/**
 * The warning that belongs on a listing the platform said was short.
 *
 * Said in prose and said first, because the reader is a model that will
 * otherwise diff this array against its own idea of the world. A short list is
 * not a smaller truth — it reads exactly like the missing things were deleted,
 * and the obvious next thing to do with something that has disappeared is to
 * tidy up after it.
 */
export function incompleteWarning(noun: string, incomplete: number | null): string {
  if (incomplete === null) return '';
  const missing =
    incomplete > 0
      ? `${incomplete} of your ${noun} are on a hypervisor that cannot be reached`
      : `a hypervisor cannot be reached, so an unknown number of ${noun} are missing`;
  return (
    `INCOMPLETE: ${missing}. This list is short. Do not treat anything absent from it ` +
    `as deleted — retry in a moment for a complete answer.\n\n`
  );
}

/** The one-line version, for lists and for confirmations. */
export function describe(c: Computer): string {
  // `status` is the guest's, `state` is the record's, and a row served from the
  // record has only the second — which is why a deleting, deleted or lost
  // computer used to read as `unknown` here, the one word that says nothing.
  //
  // Both when there are both: a computer can be running and being deleted at
  // the same time, and neither half of that is the answer on its own. `live`
  // is dropped, being what every ordinary row says and so worth no column.
  const state = c.state === 'live' ? undefined : c.state;
  const bits = [c.name ?? '(unnamed)', c.id ?? '(no id)', c.status ?? state ?? 'unknown'];
  if (c.status && state) bits.push(state);
  if (c.resolution) bits.push(c.resolution);
  if (c.suspended?.at) bits.push(`suspended ${c.suspended.at}`);
  if (typeof c.ends_at === 'string' && c.ends_at) bits.push(`stops by itself at ${c.ends_at}`);
  if (c.unreachable) bits.push('UNREACHABLE — its hypervisor could not be reached');
  // Only when it is: `false` on every row of an ordinary fleet says nothing a
  // model can act on, and the structured result carries the field either way.
  if (c.disk_encrypted === true) bits.push('disk encrypted at rest');
  // Held paused by its host to recover disk space: status stays `running`, and
  // without this a model reads stalled input as a fault and stops it, which
  // discards the session the host would have resumed.
  const paused = c.host_paused;
  if (paused && typeof paused === 'object') {
    const reason = typeof paused.reason === 'string' && paused.reason ? ` (${paused.reason}` : '';
    const since =
      typeof paused.since === 'string' && paused.since
        ? `${reason ? ', ' : ' ('}since ${paused.since}`
        : '';
    bits.push(
      `PAUSED BY ITS HOST to recover disk space${reason}${since}${reason || since ? ')' : ''}: screenshots, input and commands stall or fail meanwhile, and it resumes by itself once the host has space. Do not stop or restart it: a stop discards the paused session, and a start is refused (503) while the host is still low on disk`,
    );
  }
  // Stopped for running out of memory: without this a model reads `stopped`
  // as somebody's choice, or starts it into the same workload blind.
  const oom = c.out_of_memory;
  if (oom && typeof oom === 'object') {
    const why =
      oom.reason === 'memory_limit'
        ? ' (it used more memory than it is allowed)'
        : oom.reason === 'host_memory'
          ? ' (its host ran out of memory)'
          : typeof oom.reason === 'string' && oom.reason
            ? ` (${oom.reason})`
            : '';
    const at = typeof oom.at === 'string' && oom.at ? ` at ${oom.at}` : '';
    bits.push(
      `STOPPED OUT OF MEMORY${at}${why}: its disk is intact but anything only in its memory, such as unsaved work, is lost; it can be started again at once`,
    );
  }
  // Secrets, only where there is something to say: `false` and absent say
  // nothing, and `null` is the platform saying it could not check — not that
  // nothing is pending.
  if (c.secrets_delivering === true) bits.push('its secrets are still on their way in');
  if (c.secrets_pending === true)
    bits.push(
      'a change to its secrets is pending until it restarts (on macOS, until it is stopped and started)',
    );
  else if (c.secrets_pending === null)
    bits.push(
      'whether its secrets are current is unknown until it restarts (on macOS, until it is stopped and started)',
    );
  if (typeof c.secrets_error === 'string' && c.secrets_error.trim())
    bits.push(`secrets not delivered: ${c.secrets_error.trim()}`);
  // The proxy by its server, and its credentials secret when it has one: the
  // bypass list rides in the structured result, and a line naming sixty hosts
  // says nothing a model can act on. The id is said because a change that
  // leaves it out removes the credentials.
  const proxy = c.browser_proxy?.server;
  const creds = c.browser_proxy?.credentials_secret_id;
  if (typeof proxy === 'string' && proxy)
    bits.push(
      typeof creds === 'string' && creds
        ? `browsers via ${proxy} (with credentials ${creds})`
        : `browsers via ${proxy}`,
    );
  if (c.browser_proxy_pending === true) bits.push('its browser proxy is still being applied');
  const egress = c.egress_proxy?.server;
  const egressCreds = c.egress_proxy?.credentials_secret_id;
  if (typeof egress === 'string' && egress)
    bits.push(
      typeof egressCreds === 'string' && egressCreds
        ? `all outbound traffic via ${egress} (with credentials ${egressCreds})`
        : `all outbound traffic via ${egress}`,
    );
  if (c.egress_proxy_pending === true)
    bits.push(
      'its egress proxy is waiting for credentials; connections are closed until they arrive',
    );
  return bits.join(' · ');
}
