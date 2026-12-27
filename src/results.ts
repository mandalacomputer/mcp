import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { BoundedBytes } from './api.js';
import { APIError, CancelledError, codeAdvice, neverSent, reasonKind } from './errors.js';
import { apiErrorMessage, refused, withErrorMetadata } from './format.js';
export const RETAINED_OPERATION_MS = 90000;
export const PRESENTATION_DEFAULT = 4096,
  PRESENTATION_MAX = 16384,
  RETAINED_RESULT_MAX = 256 * 1024;
export class RetainedValueError extends Error {
  constructor(message = 'Invalid or unsupported retained response or request.') {
    super(message);
  }
}
/** A mutation that failed before its request was sent, so it cannot have committed. */
class NotSentError extends Error {}
/**
 * Resolve and check what a publish, capture or delete is about to send. Whatever
 * `prepare` throws is reported as not sent; anything thrown outside it keeps the
 * unconfirmed wording, so never put the request itself in here.
 */
export function beforeSending<T>(prepare: () => T): T {
  try {
    return prepare();
  } catch (error) {
    throw new NotSentError(error instanceof Error ? error.message : String(error));
  }
}
export const record = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);
export const integer = (v: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): v is number =>
  Number.isSafeInteger(v) && (v as number) >= min && (v as number) <= max;
export function requireValue(condition: unknown, message?: string): asserts condition {
  if (!condition) throw new RetainedValueError(message);
}
export const resultId = (v: unknown): v is string =>
  typeof v === 'string' && v.length === 36 && /^res_[a-f0-9]{32}$/.test(v);
export const executionId = (v: unknown): v is string =>
  typeof v === 'string' && v.length === 37 && /^exec_[a-f0-9]{32}$/.test(v);
export const scopeId = (v: unknown): v is string =>
  typeof v === 'string' && v.match(/^[A-Za-z0-9_-]{1,100}$/)?.[0] === v;
export const digest = (v: unknown): v is string =>
  typeof v === 'string' && v.length === 64 && /^[a-f0-9]{64}$/.test(v);
export function time(v: unknown): bigint {
  requireValue(
    typeof v === 'string' &&
      v.endsWith('Z') &&
      /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(v),
  );
  const parsed = Date.parse(v);
  requireValue(
    Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 19) === v.slice(0, 19),
  );
  return (
    BigInt(Math.floor(parsed / 1000)) * 1000000000n +
    BigInt((v.split('.')[1]?.slice(0, -1) ?? '').padEnd(9, '0'))
  );
}
export type RetainOptions = { max_bytes_per_stream?: number; retention_seconds?: number };
export function retainOptions(v: unknown): RetainOptions {
  requireValue(
    record(v) &&
      Object.keys(v).every((k) => k === 'max_bytes_per_stream' || k === 'retention_seconds'),
  );
  const out: RetainOptions = {};
  if ('max_bytes_per_stream' in v) {
    requireValue(integer(v.max_bytes_per_stream, 1, 4 * 1024 * 1024));
    out.max_bytes_per_stream = v.max_bytes_per_stream;
  }
  if ('retention_seconds' in v) {
    requireValue(integer(v.retention_seconds, 1, 604800));
    out.retention_seconds = v.retention_seconds;
  }
  return out;
}
export function retainIntent(v: unknown, background: boolean): true | RetainOptions | undefined {
  if (v === undefined || v === false) return undefined;
  requireValue(!background);
  return v === true ? true : retainOptions(v);
}
export function resultMetadata(
  v: unknown,
  computer: string,
  id?: string,
  execution?: string,
  options?: RetainOptions,
) {
  requireValue(
    record(v) &&
      v.version === 1 &&
      resultId(v.result_id) &&
      (!id || v.result_id === id) &&
      v.computer_id === computer &&
      scopeId(v.computer_id) &&
      scopeId(v.account_id) &&
      (v.workspace_id === null || scopeId(v.workspace_id)) &&
      v.state === 'ready',
  );
  const sync = v.kind === 'synchronous-output';
  requireValue(sync || v.kind === 'background-output');
  requireValue(
    sync
      ? v.execution_id === null && v.source === 'exec_response'
      : executionId(v.execution_id) && v.source === 'volatile_guest_files',
  );
  if (execution) requireValue(!sync && v.execution_id === execution);
  const start = time(v.capture_started_at),
    end = time(v.captured_at),
    expires = time(v.expires_at);
  requireValue(end >= start && expires > end && expires - start <= 604800000000000n);
  const o = v.execution_observation;
  requireValue(record(o));
  const observed = time(o.observed_at);
  requireValue(observed >= start && observed <= end);
  requireValue(
    o.status === 'exited'
      ? integer(o.exit_code, -2147483648, 2147483647)
      : !sync && o.status === 'running' && !('exit_code' in o),
  );
  const observation = {
    status: o.status,
    observed_at: o.observed_at,
    ...(o.status === 'exited' ? { exit_code: o.exit_code } : {}),
  };
  const prefix = (p: unknown) => {
    requireValue(
      record(p) &&
        integer(p.bytes, 0, 4 * 1024 * 1024) &&
        digest(p.sha256) &&
        p.source_offset === 0 &&
        p.next_source_offset === p.bytes,
    );
    if (sync)
      requireValue(
        integer(p.source_response_bytes, p.bytes, 16 * 1024 * 1024) &&
          typeof p.upstream_truncated === 'boolean' &&
          p.end_reason === (p.bytes === p.source_response_bytes ? 'response_end' : 'byte_limit'),
      );
    else requireValue(p.end_reason === 'observed_eof' || p.end_reason === 'byte_limit');
    return {
      bytes: p.bytes,
      sha256: p.sha256,
      source_offset: 0,
      next_source_offset: p.bytes,
      end_reason: p.end_reason,
      ...(sync
        ? {
            source_response_bytes: p.source_response_bytes,
            upstream_truncated: p.upstream_truncated,
          }
        : {}),
    };
  };
  let diagnostic = null;
  if (sync) requireValue(v.diagnostic === null);
  else {
    const d = v.diagnostic;
    requireValue(
      record(d) &&
        integer(d.bytes, 0, 65536) &&
        digest(d.sha256) &&
        d.source === 'wrapper' &&
        typeof d.diagnostic_truncated === 'boolean',
    );
    diagnostic = {
      bytes: d.bytes,
      sha256: d.sha256,
      source: 'wrapper',
      diagnostic_truncated: d.diagnostic_truncated,
    };
  }
  if (options) {
    requireValue(
      record(v.stdout) &&
        record(v.stderr) &&
        integer(v.stdout.bytes, 0, options.max_bytes_per_stream ?? 1048576) &&
        integer(v.stderr.bytes, 0, options.max_bytes_per_stream ?? 1048576) &&
        expires - start <= BigInt(options.retention_seconds ?? 86400) * 1000000000n,
    );
  }
  return {
    version: 1,
    result_id: v.result_id,
    kind: v.kind,
    state: 'ready',
    account_id: v.account_id,
    computer_id: v.computer_id,
    workspace_id: v.workspace_id,
    execution_id: v.execution_id,
    source: v.source,
    capture_started_at: v.capture_started_at,
    captured_at: v.captured_at,
    expires_at: v.expires_at,
    execution_observation: observation,
    stdout: prefix(v.stdout),
    stderr: prefix(v.stderr),
    diagnostic,
  };
}
export type ResultStream = 'stdout' | 'stderr' | 'diagnostic';
export function resultQuery(
  stream: unknown,
  offset: unknown,
  limit: unknown = PRESENTATION_DEFAULT,
) {
  requireValue(
    ['stdout', 'stderr', 'diagnostic'].includes(stream as string) &&
      integer(offset) &&
      integer(limit, 1, PRESENTATION_MAX) &&
      Number.isSafeInteger(offset + limit),
  );
  return { stream: stream as ResultStream, offset, limit };
}
export function binaryContent(bytes: Uint8Array): { text: string } | { base64: string } {
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    if (
      !bytes.some(
        (byte) => byte === 127 || (byte < 32 && byte !== 9 && byte !== 10 && byte !== 13),
      ) &&
      Buffer.from(text, 'utf8').equals(Buffer.from(bytes))
    )
      return { text };
  } catch {
    /* exact binary follows */
  }
  return { base64: Buffer.from(bytes).toString('base64') };
}
export function resultPage(
  response: BoundedBytes,
  id: string,
  query: ReturnType<typeof resultQuery>,
) {
  const h = response.headers,
    bytes = response.bytes;
  const number = (name: string) => {
    const raw = h[name];
    requireValue(
      typeof raw === 'string' &&
        /^(0|[1-9][0-9]*)$/.test(raw) &&
        String(Number(raw)) === raw &&
        integer(Number(raw)),
    );
    return Number(raw);
  };
  requireValue(
    h['content-type']?.split(';')[0].trim().toLowerCase() === 'application/octet-stream',
  );
  requireValue(
    number('content-length') === bytes.length &&
      number('x-result-offset') === query.offset &&
      number('x-result-next-offset') === query.offset + bytes.length &&
      bytes.length <= query.limit,
  );
  requireValue(h['x-result-eof'] === 'true' || h['x-result-eof'] === 'false');
  const eof = h['x-result-eof'] === 'true';
  requireValue(eof || bytes.length === query.limit);
  return {
    result_id: id,
    stream: query.stream,
    offset: query.offset,
    next_offset: query.offset + bytes.length,
    eof,
    bytes: bytes.length,
    ...binaryContent(bytes),
  };
}
/**
 * The next step after a capture or publish the platform refused by name, or
 * `undefined` for a failure that leaves its outcome open. Each of these is
 * answered before anything is published, so none may be told it "may have
 * committed". Keyed on status and code together: anything else stays open.
 */
function captureRefusalStep(error: APIError): string | undefined {
  switch (`${error.status} ${error.code}`) {
    case '409 artifact_mismatch':
      return "The file is not the size or SHA-256 given: read both again and send the file's current ones.";
    case '409 artifact_source_unavailable':
    case '409 output_unavailable':
      if (reasonKind(error.reason) === 'clears')
        return 'The computer was busy with something else: send the same call again shortly.';
      if (error.reason === 'unavailable')
        // As reasonAdvice words it: an admitted start is refused with this too.
        return 'The computer is not running. If nothing is starting it, start_computer first; if a start is already under way, wait_for_computer. Then send the same call again.';
      return 'The platform did not say this clears, so do not send it again in a loop.';
    case '413 artifact_too_large':
      return 'Raise max_bytes (at most 64 MiB) or publish a smaller file.';
    case '404 artifact_unavailable':
      return 'Check the computer_id and the path.';
    case '404 execution_unavailable':
      return 'Check the execution_id; it may have expired. Do not run the command again to recover its output.';
    case '502 capture_source_invalid':
      return 'The transfer from the computer failed or was too slow: the same call may be sent again after a pause of about a minute.';
    default:
      return undefined;
  }
}
/**
 * One deadline for the whole callback, including metadata, bytes and presentation.
 * `mutation` is `'capture'` for the calls that publish a new version, whose
 * named refusals {@link captureRefusalStep} knows, and `true` for a delete.
 */
export async function retainedCall(
  parent: AbortSignal,
  mutation: boolean | 'capture',
  fn: (signal: AbortSignal) => Promise<CallToolResult>,
): Promise<CallToolResult> {
  const controller = new AbortController(),
    abort = () => controller.abort(parent.reason);
  parent.addEventListener('abort', abort, { once: true });
  if (parent.aborted) abort();
  const timer = setTimeout(() => controller.abort(), RETAINED_OPERATION_MS),
    signal = controller.signal,
    end = performance.now() + RETAINED_OPERATION_MS;
  try {
    if (signal.aborted) throw new NotSentError('the call was cancelled');
    const result = await fn(signal);
    if (signal.aborted || performance.now() >= end) throw new CancelledError('cancelled');
    requireValue(Buffer.byteLength(JSON.stringify(result)) <= RETAINED_RESULT_MAX);
    if (signal.aborted || performance.now() >= end) throw new CancelledError('cancelled');
    return result;
  } catch (error) {
    if (mutation && (error instanceof NotSentError || (error instanceof Error && neverSent(error))))
      return refused(
        `Retained operation not sent: ${error.message.replace(/\.$/, '')}. Nothing was ${mutation === 'capture' ? 'published' : 'deleted'}.`,
      );
    const suffix = mutation
      ? ' Publication or deletion may have committed; its response is unconfirmed. Do not repeat a capture or command to recover this answer.'
      : ' No fallback or command replay was attempted.';
    if (signal.aborted || error instanceof CancelledError)
      return refused(`Retained operation cancelled.${suffix}`);
    // A full retained quota is a refusal before anything was reserved, and it
    // clears only by deleting or expiry (a failed capture's or a deleted
    // object's charge within seconds), so the generic "may have committed"
    // sentence would send a model looking for a capture that never happened.
    const quota =
      error instanceof APIError && error.code === 'result_quota_exhausted'
        ? codeAdvice(error)
        : undefined;
    if (quota && error instanceof APIError)
      return withErrorMetadata(refused(`Retained operation refused (HTTP 409): ${quota}.`), error);
    // A full store or too many captures in progress is a 429 with nothing
    // stored. Told "may have committed", a model would look for a capture that
    // never happened and give up on one that may succeed a minute later.
    const capacity =
      error instanceof APIError && error.code === 'result_capacity' ? codeAdvice(error) : undefined;
    if (capacity && error instanceof APIError)
      return withErrorMetadata(
        refused(`Retained operation refused (HTTP 429): ${capacity}.`),
        error,
      );
    const step =
      mutation === 'capture' && error instanceof APIError ? captureRefusalStep(error) : undefined;
    if (step && error instanceof APIError)
      return withErrorMetadata(
        refused(
          `Retained operation refused (HTTP ${error.status}): ${apiErrorMessage(error).replace(/\.$/, '')}. Nothing was published. ${step}`,
        ),
        error,
      );
    if (error instanceof APIError)
      return withErrorMetadata(
        refused(
          `Retained operation failed (HTTP ${error.status}). Current authorization, availability or server support could not be confirmed.${suffix}`,
        ),
        error,
      );
    return refused(`Retained operation could not be completed or validated.${suffix}`);
  } finally {
    clearTimeout(timer);
    parent.removeEventListener('abort', abort);
    controller.abort();
  }
}
/** Optional metadata must never change an already executed command's interpretation. */
export function synchronousResultId(v: unknown, status: number): string | undefined {
  if (
    !record(v) ||
    status !== 200 ||
    !resultId(v.result_id) ||
    v.timed_out !== false ||
    !integer(v.exit_code, -2147483648, 2147483647) ||
    typeof v.out_truncated !== 'boolean' ||
    typeof v.err_truncated !== 'boolean'
  )
    return undefined;
  for (const key of ['stdout_b64', 'stderr_b64']) {
    const data = v[key];
    if (typeof data !== 'string' || data.length > 22369624 || data.length % 4) return undefined;
    // Validate canonical padding without allocating the decoded large stream.
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/',
      pad = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
    for (let i = 0; i < data.length - pad; i++) {
      const c = data.charCodeAt(i);
      if (
        !(
          (c >= 65 && c <= 90) ||
          (c >= 97 && c <= 122) ||
          (c >= 48 && c <= 57) ||
          c === 43 ||
          c === 47
        )
      )
        return undefined;
    }
    if (
      pad &&
      (data.length < 4 || alphabet.indexOf(data[data.length - pad - 1]) & (pad === 2 ? 15 : 3))
    )
      return undefined;
    if ((data.length / 4) * 3 - pad > 16 * 1024 * 1024) return undefined;
  }
  return v.result_id;
}

/** Bytes a retained listing may answer with: the account's whole store fits well inside. */
export const RETAINED_LISTING_MAX = 1024 * 1024;
/** Rows a listing shows; the rest are counted, never silently dropped. */
export const RETAINED_LISTING_SHOWN = 300;

export type RetainedQuota = {
  objects: number;
  bytes: number;
  max_objects: number;
  max_bytes: number;
};
export type RetainedUsage = { computer: RetainedQuota; account: RetainedQuota };

function retainedQuota(v: unknown): RetainedQuota {
  requireValue(
    record(v) &&
      integer(v.objects) &&
      integer(v.bytes) &&
      integer(v.max_objects, 1) &&
      integer(v.max_bytes, 1),
  );
  return {
    objects: v.objects as number,
    bytes: v.bytes as number,
    max_objects: v.max_objects as number,
    max_bytes: v.max_bytes as number,
  };
}

/** The quota block of a retained listing, strictly: a quota that cannot be read is never room. */
export function retainedUsage(v: unknown): RetainedUsage {
  requireValue(record(v));
  return { computer: retainedQuota(v.computer), account: retainedQuota(v.account) };
}

const quotaLine = (q: RetainedQuota) =>
  `${q.objects} of ${q.max_objects} objects, ${q.bytes} of ${q.max_bytes} bytes`;

/**
 * One page of a retained listing. The platform answers every row oldest
 * first; a page counts from the newest, so the default one holds the rows a
 * lost capture answer is most likely to be among.
 */
export function retainedListingPage<T>(rows: readonly T[], offset = 0) {
  requireValue(integer(offset));
  const page = rows
    .slice()
    .reverse()
    .slice(offset, offset + RETAINED_LISTING_SHOWN);
  return { page, count: rows.length };
}

/** What a page past the end of a listing says, instead of an empty page that reads as "nothing held". */
export function retainedListingPastEnd(
  noun: 'artifact' | 'result',
  computer: string,
  count: number,
  offset: number,
): string {
  const tool = noun === 'artifact' ? 'list_artifacts' : 'list_results';
  return (
    `offset ${offset} is past the end of the listing: ${computer} holds ${count} retained ${noun}${count === 1 ? '' : 's'}, ` +
    `so offset must be ${count ? `below ${count} (call ${tool} without offset for the newest ${Math.min(count, RETAINED_LISTING_SHOWN)})` : '0'}.`
  );
}

/**
 * The sentence in front of a retained listing: how many, which of them this
 * page shows and how to reach the rest, how full each quota is, and what the
 * usage counts that the rows do not.
 */
export function retainedListingLine(
  noun: 'artifact' | 'result',
  computer: string,
  count: number,
  usage: RetainedUsage,
  offset = 0,
): string {
  const full = (q: RetainedQuota) => q.objects >= q.max_objects || q.bytes >= q.max_bytes;
  const list = noun === 'artifact' ? 'list_artifacts' : 'list_results';
  const end = Math.min(count, offset + RETAINED_LISTING_SHOWN),
    older = count - end;
  let shown = '';
  if (offset > 0 || older > 0) {
    shown = ` Shown here: ${offset + 1} to ${end}, counting from the newest.`;
    if (offset > 0)
      shown += ` The ${offset} newer one${offset === 1 ? ' is' : 's are'} not shown (${list} with a lower offset).`;
    if (older > 0)
      shown += ` ${older} older one${older === 1 ? ' is' : 's are'} not shown: call ${list} with offset: ${end} to read on.`;
  }
  const tool = noun === 'artifact' ? 'delete_artifact' : 'delete_result';
  return (
    `${count} retained ${noun}${count === 1 ? '' : 's'} on ${computer}, newest first.${shown} ` +
    `Computer quota: ${quotaLine(usage.computer)}${full(usage.computer) ? ' (FULL)' : ''}. ` +
    `Account quota: ${quotaLine(usage.account)}${full(usage.account) ? ' (FULL)' : ''}. ` +
    'Artifacts and retained output share these quotas, and usage also counts captures in progress, and failed captures and publishes and deleted objects not yet cleaned up (usually a few seconds), which are not listed. ' +
    `If one just failed or was just deleted, wait a few seconds and list again before deleting anything; otherwise a full quota clears only as objects expire or are deleted (${tool}). ` +
    "A row whose workspace_id differs from the computer's current workspace was recorded before a workspace move: nobody can read it, and only an account owner on an account-wide key can delete it."
  );
}

/** GET computers/:id/results, checked row by row. */
export function resultListing(v: unknown) {
  requireValue(record(v) && Array.isArray(v.results));
  const rows = v.results.map((r: unknown) => {
    requireValue(
      record(r) &&
        resultId(r.result_id) &&
        (r.kind === 'background-output' || r.kind === 'synchronous-output') &&
        integer(r.bytes) &&
        (r.workspace_id === null || scopeId(r.workspace_id)) &&
        (r.execution_id === null || executionId(r.execution_id)),
    );
    requireValue(time(r.expires_at) > time(r.started_at));
    return {
      result_id: r.result_id,
      kind: r.kind,
      bytes: r.bytes,
      workspace_id: r.workspace_id,
      execution_id: r.execution_id,
      started_at: r.started_at,
      expires_at: r.expires_at,
    };
  });
  return { results: rows, usage: retainedUsage(v.usage) };
}
