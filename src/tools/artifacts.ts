import { z } from 'zod';
import {
  artifactContent,
  artifactListing,
  artifactMetadata,
  artifactOptions,
} from '../artifacts.js';
import { refused, said } from '../format.js';
import * as P from '../paths.js';
import {
  beforeSending,
  PRESENTATION_DEFAULT,
  PRESENTATION_MAX,
  RETAINED_LISTING_MAX,
  requireValue,
  retainedCall,
  retainedListingLine,
  retainedListingPage,
  retainedListingPastEnd,
  scopeId,
} from '../results.js';
import {
  captureAnnotations,
  changeTarget,
  computerSchema,
  deleteAnnotations,
  listingOffsetSchema,
  readAnnotations,
} from './results.js';
import type { Registrar } from './types.js';

const identity = {
  computer_id: computerSchema,
  artifact_id: z
    .string()
    .length(36)
    .regex(/^art_[a-f0-9]{32}$/),
};
export const registerArtifacts: Registrar = (server, session) => {
  server.registerTool(
    'publish_artifact',
    {
      title: 'Publish a nominated immutable file version',
      description:
        'Explicitly capture a caller-nominated absolute Linux, Windows drive or UNC file path with expected_size and lowercase expected_sha256 already supplied. One guest file read, no preflight stat/list/hash/exec. Optional execution_id is verified caller-selected association, not proof of authorship. Default 8 MiB/max 64 MiB capture cap; default 86400s/max 604800s retention. New version per call; a lost response leaves publication unconfirmed, and list_artifacts shows what the computer holds. A full computer or account retained quota (shared with retained output) is refused with 409 result_quota_exhausted and nothing published. If a capture or publish just failed, or an object was just deleted, it still counts for a few seconds and no listing shows it: wait a few seconds and send the call again before deleting anything. Otherwise the quota clears only as objects expire or are deleted, so call list_artifacts and list_results and delete what is no longer needed. A full platform store or too many captures in progress is refused with 429 result_capacity, with nothing stored: send the same call again after its Retry-After (60 seconds), and if it is refused again delete retained objects this account no longer needs. expires_at is the latest it is kept: a full store can remove the oldest objects of an account over its share sooner.',
      inputSchema: {
        computer_id: computerSchema,
        path: z.string().min(1),
        expected_size: z
          .number()
          .int()
          .min(0)
          .max(64 * 1024 * 1024),
        expected_sha256: z
          .string()
          .length(64)
          .regex(/^[a-f0-9]{64}$/),
        execution_id: z
          .string()
          .length(37)
          .regex(/^exec_[a-f0-9]{32}$/)
          .optional(),
        max_bytes: z
          .number()
          .int()
          .min(1)
          .max(64 * 1024 * 1024)
          .optional(),
        retention_seconds: z.number().int().min(1).max(604800).optional(),
      },
      annotations: captureAnnotations,
    },
    ({ computer_id, ...args }, extra) =>
      retainedCall(extra.signal, 'capture', async (signal) => {
        const id = changeTarget(session, computer_id);
        const body = beforeSending(() =>
          artifactOptions(
            Object.fromEntries(Object.entries(args).filter(([, v]) => v !== undefined)),
          ),
        );
        const data = await session.api
          .with(signal)
          .boundedJson('POST', P.artifacts(id), 4096, 201, { body });
        return said(
          'Immutable nominated file version; association records caller selection.',
          artifactMetadata(data, id, undefined, body),
        );
      }),
  );
  server.registerTool(
    'list_artifacts',
    {
      title: 'List retained artifacts and quota usage',
      description:
        "The computer's published, unexpired artifacts, newest first, each with its artifact_id, size, workspace_id, execution_id, start and expiry, and how full the computer's and the account's retained quotas are (shared with retained output). How to find an artifact whose publication answer was lost, and what to delete when a publication is refused with result_quota_exhausted. No guest call, wake or capture. A workspace-scoped key sees only artifacts recorded in its workspace. At most 300 rows per call: offset skips that many of the newest, and a non-zero offset at or past the end is refused rather than answered as an empty listing.",
      inputSchema: { computer_id: computerSchema, offset: listingOffsetSchema },
      annotations: readAnnotations,
    },
    ({ computer_id, offset }, extra) =>
      retainedCall(extra.signal, false, async (signal) => {
        const id = session.resolve(computer_id);
        requireValue(scopeId(id));
        const listing = artifactListing(
          await session.api
            .with(signal)
            .boundedJson('GET', P.artifacts(id), RETAINED_LISTING_MAX, 200),
        );
        const { page, count } = retainedListingPage(listing.artifacts, offset);
        if (offset > 0 && offset >= count)
          return refused(retainedListingPastEnd('artifact', id, count, offset));
        return said(retainedListingLine('artifact', id, count, listing.usage, offset), {
          artifacts: page,
          usage: listing.usage,
        });
      }),
  );
  server.registerTool(
    'get_artifact',
    {
      title: 'Read immutable artifact metadata',
      description:
        'Passive finite metadata for one retained artifact. No guest file or execution lookup, resume, capture or fallback.',
      inputSchema: identity,
      annotations: readAnnotations,
    },
    ({ computer_id, artifact_id }, extra) =>
      retainedCall(extra.signal, false, async (signal) => {
        const id = session.resolve(computer_id);
        requireValue(scopeId(id));
        return said(
          'Immutable artifact metadata.',
          artifactMetadata(
            await session.api
              .with(signal)
              .boundedJson('GET', P.artifact(id, artifact_id), 4096, 200),
            id,
            artifact_id,
          ),
        );
      }),
  );
  server.registerTool(
    'read_artifact',
    {
      title: 'Read a complete verified small artifact',
      description:
        'Read metadata, then only if the complete artifact fits max_bytes (default 4096/max 16384), read the whole immutable object and verify size/SHA-256. Over cap returns metadata only, with zero content GETs. One 90s operation budget; no Range, prefix, assembly, file destination, guest fallback or image/HTML rendering. Lossless UTF-8/BOM or exact base64.',
      inputSchema: {
        ...identity,
        max_bytes: z.number().int().min(1).max(PRESENTATION_MAX).default(PRESENTATION_DEFAULT),
      },
      annotations: readAnnotations,
    },
    ({ computer_id, artifact_id, max_bytes }, extra) =>
      retainedCall(extra.signal, false, async (signal) => {
        const id = session.resolve(computer_id);
        requireValue(scopeId(id));
        const api = session.api.with(signal);
        const metadata = artifactMetadata(
          await api.boundedJson('GET', P.artifact(id, artifact_id), 4096, 200),
          id,
          artifact_id,
        );
        if (metadata.size > max_bytes)
          return refused(
            'Artifact exceeds the complete-content presentation cap. No content was downloaded or hash verified; use an SDK whole download with an adequate cap.',
            metadata,
          );
        if (signal.aborted) throw signal.reason;
        const response = await api.boundedBytes(
          'GET',
          P.artifactDownload(id, artifact_id),
          metadata.size,
          200,
        );
        return said(
          'Complete retained artifact verified against its immutable size and SHA-256.',
          artifactContent(response, metadata),
        );
      }),
  );
  server.registerTool(
    'delete_artifact',
    {
      title: 'Delete an immutable artifact version',
      description:
        'Delete exactly this retained artifact, without metadata preflight or guest file deletion. Same deletion effect on repeat; repeated 404 remains unavailable. No retry.',
      inputSchema: identity,
      annotations: deleteAnnotations,
    },
    ({ computer_id, artifact_id }, extra) =>
      retainedCall(extra.signal, true, async (signal) => {
        const id = changeTarget(session, computer_id);
        await session.api.with(signal).boundedBytes('DELETE', P.artifact(id, artifact_id), 0, 204);
        return said('Retained artifact deleted.', { artifact_id, deleted: true });
      }),
  );
};
