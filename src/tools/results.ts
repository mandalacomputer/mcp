import { z } from 'zod';
import { refused, said } from '../format.js';
import * as P from '../paths.js';
import {
  beforeSending,
  PRESENTATION_DEFAULT,
  PRESENTATION_MAX,
  RETAINED_LISTING_MAX,
  requireValue,
  resultListing,
  resultMetadata,
  resultPage,
  resultQuery,
  retainedCall,
  retainedListingLine,
  retainedListingPage,
  retainedListingPastEnd,
  retainOptions,
  scopeId,
} from '../results.js';
import type { Session } from '../session.js';
import type { Registrar } from './types.js';
export const retentionSchema = z.strictObject({
  max_bytes_per_stream: z
    .number()
    .int()
    .min(1)
    .max(4 * 1024 * 1024)
    .optional(),
  retention_seconds: z.number().int().min(1).max(604800).optional(),
});
export const computerSchema = z
  .string()
  .min(1)
  .max(100)
  .optional()
  .describe('Computer, or the current use_computer selection.');
/** Where a retained listing's page starts, counting from the newest row. */
export const listingOffsetSchema = z
  .number()
  .int()
  .nonnegative()
  .max(Number.MAX_SAFE_INTEGER)
  .default(0)
  .describe(
    'Rows to skip, counting from the newest (default 0). A page shows at most 300; when older rows exist the reply gives the offset to read on with.',
  );
export const readAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true };
export const captureAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
};
export const deleteAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
};
const identity = {
  computer_id: computerSchema,
  result_id: z
    .string()
    .length(36)
    .regex(/^res_[a-f0-9]{32}$/),
};
/** The computer a retained change is for, or a refusal that says nothing was sent. */
export const changeTarget = (session: Session, computerId?: string): string =>
  beforeSending(() => {
    const id = session.resolve(computerId);
    requireValue(scopeId(id), 'computer_id is not a valid computer id');
    return id;
  });
export const registerResults: Registrar = (server, session) => {
  server.registerTool(
    'retain_execution_output',
    {
      title: 'Retain an explicit execution output version',
      description:
        'Capture one immutable prefix version from volatile guest output by stable execution_id. Explicit guest I/O; never resumes, retries or replays a command. Each call creates a separate version. Capture may commit even if its response is lost. Default 1 MiB per stream/max 4 MiB and default 86400s/max 604800s retention; diagnostics separately capped 64 KiB. A full computer or account retained quota (shared with artifacts) is refused with 409 result_quota_exhausted and nothing captured. If a capture or publish just failed, or an object was just deleted, it still counts for a few seconds and no listing shows it: wait a few seconds and send the call again before deleting anything. Otherwise the quota clears only as objects expire or are deleted, so call list_results and list_artifacts and delete what is no longer needed. A full platform store or too many captures in progress is refused with 429 result_capacity, with nothing stored: send the same call again after its Retry-After (60 seconds), and if it is refused again delete retained objects this account no longer needs. expires_at is the latest it is kept: a full store can remove the oldest objects of an account over its share sooner.',
      inputSchema: {
        computer_id: computerSchema,
        execution_id: z
          .string()
          .length(37)
          .regex(/^exec_[a-f0-9]{32}$/),
        ...retentionSchema.shape,
      },
      annotations: captureAnnotations,
    },
    ({ computer_id, execution_id, max_bytes_per_stream, retention_seconds }, extra) =>
      retainedCall(extra.signal, 'capture', async (signal) => {
        const id = changeTarget(session, computer_id);
        const body = beforeSending(() =>
          retainOptions({
            ...(max_bytes_per_stream === undefined ? {} : { max_bytes_per_stream }),
            ...(retention_seconds === undefined ? {} : { retention_seconds }),
          }),
        );
        const data = await session.api
          .with(signal)
          .boundedJson('POST', P.retainedOutput(id, execution_id), 8192, 201, { body });
        return said(
          'Immutable retained version; readiness does not establish command success or complete guest output.',
          resultMetadata(data, id, undefined, execution_id, body),
        );
      }),
  );
  server.registerTool(
    'list_results',
    {
      title: 'List retained output versions and quota usage',
      description:
        "The computer's published, unexpired retained results, newest first, each with its result_id, kind, bytes charged, workspace_id, execution_id, start and expiry, and how full the computer's and the account's retained quotas are (shared with artifacts). How to find a result whose id was lost, and what to delete when a capture is refused with result_quota_exhausted. No guest call, wake or capture. A workspace-scoped key sees only results recorded in its workspace. At most 300 rows per call: offset skips that many of the newest, and a non-zero offset at or past the end is refused rather than answered as an empty listing.",
      inputSchema: { computer_id: computerSchema, offset: listingOffsetSchema },
      annotations: readAnnotations,
    },
    ({ computer_id, offset }, extra) =>
      retainedCall(extra.signal, false, async (signal) => {
        const id = session.resolve(computer_id);
        requireValue(scopeId(id));
        const listing = resultListing(
          await session.api
            .with(signal)
            .boundedJson('GET', P.results(id), RETAINED_LISTING_MAX, 200),
        );
        const { page, count } = retainedListingPage(listing.results, offset);
        if (offset > 0 && offset >= count)
          return refused(retainedListingPastEnd('result', id, count, offset));
        return said(retainedListingLine('result', id, count, listing.usage, offset), {
          results: page,
          usage: listing.usage,
        });
      }),
  );
  server.registerTool(
    'get_result',
    {
      title: 'Read retained result metadata',
      description:
        'Read one immutable result manifest without guest output/files, resume, capture or command replay. Expiry, current scope or storage availability can make a version unavailable.',
      inputSchema: identity,
      annotations: readAnnotations,
    },
    ({ computer_id, result_id }, extra) =>
      retainedCall(extra.signal, false, async (signal) => {
        const id = session.resolve(computer_id);
        requireValue(scopeId(id));
        return said(
          'Immutable retained metadata; retained and upstream truncation are separate.',
          resultMetadata(
            await session.api.with(signal).boundedJson('GET', P.result(id, result_id), 8192, 200),
            id,
            result_id,
          ),
        );
      }),
  );
  server.registerTool(
    'read_result_output',
    {
      title: 'Read an independent retained byte page',
      description:
        'Read one passive retained stdout, stderr or diagnostic page at an explicit offset. Default 4096/max 16384 bytes. EOF concerns this immutable prefix, not task completion. Lossless UTF-8/BOM or exact base64; no guest read, shared cursor, implicit capture, iteration or replay.',
      inputSchema: {
        ...identity,
        stream: z.enum(['stdout', 'stderr', 'diagnostic']),
        offset: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
        limit: z.number().int().min(1).max(PRESENTATION_MAX).default(PRESENTATION_DEFAULT),
      },
      annotations: readAnnotations,
    },
    ({ computer_id, result_id, stream, offset, limit }, extra) =>
      retainedCall(extra.signal, false, async (signal) => {
        const id = session.resolve(computer_id);
        requireValue(scopeId(id));
        const query = resultQuery(stream, offset, limit);
        const response = await session.api
          .with(signal)
          .boundedBytes('GET', P.resultOutput(id, result_id), limit, 200, { query });
        return said(
          'One independent immutable byte page; no full-stream hash claim.',
          resultPage(response, result_id, query),
        );
      }),
  );
  server.registerTool(
    'delete_result',
    {
      title: 'Delete a retained output version',
      description:
        'Delete exactly this immutable result version. No metadata preflight or guest mutation. Same deletion effect on repeat, but a repeated 404 remains unavailable; no automatic retry.',
      inputSchema: identity,
      annotations: deleteAnnotations,
    },
    ({ computer_id, result_id }, extra) =>
      retainedCall(extra.signal, true, async (signal) => {
        const id = changeTarget(session, computer_id);
        await session.api.with(signal).boundedBytes('DELETE', P.result(id, result_id), 0, 204);
        return said('Retained result deleted.', { result_id, deleted: true });
      }),
  );
};
