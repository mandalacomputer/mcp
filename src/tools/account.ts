import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { APIError, RateLimitError } from '../errors.js';
import { failed, originWording, said, unavailableAdvice } from '../format.js';
import * as P from '../paths.js';
import { count, label, metadata, metadataCall } from './directory.js';
import { deleteAnnotations, readAnnotations } from './results.js';
import type { Registrar } from './types.js';

// Every object projects only its public fields; a malformed report never becomes zero usage.
const report = z
  .object({
    scope: z.literal('account'),
    advisory: z.literal(true),
    observed_at: z.iso.datetime(),
    plan: z.object({ id: label, label }),
    limits: z.object({
      max_computers: count,
      vcpu_pool: count,
      ram_pool_mb: count,
      disk_pool_gb: count,
      snapshot_storage_bytes: count,
    }),
    per_computer: z.object({ max_vcpu: count, max_ram_mb: count, max_disk_gb: count }),
    // `macos` is absent from platforms that predate macOS computers; it reads false there.
    capabilities: z.object({ windows: z.boolean(), macos: z.boolean().default(false) }),
    complete: z.object({ computers: z.boolean(), snapshots: z.boolean() }),
    usage: z.object({
      kept_computers: count.nullable(),
      configured_vcpu: count.nullable(),
      configured_disk_gb: count.nullable(),
      running_or_reserved_computers: count.nullable(),
      running_or_reserved_vcpu: count.nullable(),
      running_or_reserved_ram_mb: count.nullable(),
      snapshot_storage_bytes: count.nullable(),
      // Nominal GB of the template builds the account keeps. They share the disk
      // pool with configured_disk_gb, which leaves them out. Null while build
      // history is unread, independently of `complete`; absent from platforms
      // that predate it.
      kept_build_gb: count.nullable().optional(),
    }),
    remaining: z.object({
      kept_computers: count.nullable(),
      configured_vcpu: count.nullable(),
      configured_disk_gb: count.nullable(),
      running_or_reserved_ram_mb: count.nullable(),
      snapshot_storage_bytes: count.nullable(),
    }),
  })
  .refine((data) => {
    for (const group of [data.usage, data.remaining]) {
      for (const [field, value] of Object.entries(group)) {
        // Build history is read separately from the computer and snapshot groups.
        if (field === 'kept_build_gb') continue;
        const complete =
          field === 'snapshot_storage_bytes' ? data.complete.snapshots : data.complete.computers;
        if (complete !== (value !== null)) return false;
      }
    }
    if (data.complete.computers) {
      // Nullability was checked above. These are relationships within one observation,
      // independent of plan ceilings: a consistent account can still be over quota.
      const kept = data.usage.kept_computers!;
      const cpu = data.usage.configured_vcpu!;
      const disk = data.usage.configured_disk_gb!;
      const active = data.usage.running_or_reserved_computers!;
      const activeCPU = data.usage.running_or_reserved_vcpu!;
      const activeRAM = data.usage.running_or_reserved_ram_mb!;
      if (active > kept || activeCPU > cpu) return false;
      // Equal counts mean both CPU sums cover every kept computer.
      if (active === kept && activeCPU !== cpu) return false;
      if (kept === 0 && (cpu !== 0 || disk !== 0)) return false;
      if (active === 0 && (activeCPU !== 0 || activeRAM !== 0)) return false;
      // Each active computer contributes positive integer MB, but its CPU may be zero.
      if (activeRAM < active) return false;
    }
    const ceilings = {
      kept_computers: data.limits.max_computers,
      configured_vcpu: data.limits.vcpu_pool,
      configured_disk_gb: data.limits.disk_pool_gb,
      running_or_reserved_ram_mb: data.limits.ram_pool_mb,
      snapshot_storage_bytes: data.limits.snapshot_storage_bytes,
    };
    for (const field of Object.keys(ceilings) as (keyof typeof ceilings)[]) {
      const used = data.usage[field];
      if (used !== null && data.remaining[field] !== Math.max(0, ceilings[field] - used))
        return false;
    }
    return true;
  });

// Who the credential is, and the holder's keys (platform OPL-5053). Both
// projected to the public fields only; the raw key is never on either answer.
const apiKey = z.object({
  id: label,
  name: z.string().nullable(),
  prefix: z.string(),
  created_at: z.string(),
  last_used_at: z.string().nullable(),
  workspace_id: z.string().nullable(),
  workspace_name: z.string().nullable(),
  manage_keys: z.boolean(),
  // The key that minted this one over the API, or null for a key minted from
  // the dashboard (OPL-5261). Kept after that key is revoked.
  minted_by_key_id: z.string().nullable(),
  // When the key stops working (null: never), and the computers it is limited
  // to (null: every computer its scope reaches). Optional so a platform that
  // predates them still lists keys.
  expires_at: z.string().nullable().optional(),
  computer_ids: z.array(z.string()).nullable().optional(),
});
// email and plan are null, and both names too, when the key is confined to a
// workspace: the platform does not tell a key that may be in an end customer's
// hands who the operator's people are, or what the account is on.
const whoami = z.object({
  user: z.object({ id: label, email: z.string().nullable(), name: z.string().nullable() }),
  account: z.object({
    id: label,
    name: z.string().nullable(),
    plan: z.string().nullable(),
    status: z.string(),
  }),
  role: label,
  workspace: z.object({ id: label, name: z.string(), created_at: z.string() }).nullable(),
  key: apiKey.nullable(),
});

// The account's workspaces and who reaches them (platform OPL-5057), and
// their create, rename and delete (OPL-5473), projected to the public fields.
const workspace = z.object({ id: label, name: z.string(), created_at: z.string() });
const workspaceMember = z.object({
  user_id: label,
  email: z.string(),
  name: z.string().nullable(),
  role: label,
  accepted_at: z.string(),
  suspended: z.boolean(),
  // Waiting for a seat on this account, and unable to act on it until one is
  // restored (platform OPL-5919). Independent of `suspended`, which is a
  // sign-in suspension. Optional, as the SDKs read it, so a platform that
  // predates it still lists members; one sent as anything but a boolean fails
  // the listing rather than reading as false.
  seat_suspended: z.boolean().optional(),
});

/** The platform's page bounds for the audit log. */
const AUDIT_PAGE_MAX = 200;
/**
 * How many recorded gaps the platform lists at most: the ones that ended most
 * recently (plus, at most, one for entries still waiting to be written). A page
 * carrying this many may have others outside them.
 */
const AUDIT_GAPS_LISTED = 20;

/**
 * One page of the account's audit log, projected to its public fields. The
 * open sets (action, result, actor type and via, gap reason) stay strings: a
 * value added later is a value, not a malformed answer. Strict on `complete`,
 * because a page relayed as whole when the platform said otherwise would let
 * a model read a known hole as "nothing happened".
 */
const auditPage = z.object({
  entries: z.array(
    z.object({
      id: label,
      time: z.iso.datetime(),
      action: label,
      target: z.string().nullable(),
      result: label,
      actor: z.object({
        type: label,
        id: label,
        email: z.string().nullable(),
        role: z.string().nullable(),
        via: label,
        key_id: z.string().nullable(),
        operator: z.string().nullable(),
        ip: z.string().nullable(),
      }),
      detail: z.string().nullable(),
    }),
  ),
  next_cursor: label.nullable(),
  complete: z.boolean(),
  gaps: z.array(
    z.object({
      from: z.iso.datetime(),
      to: z.iso.datetime(),
      lost: count.nullable(),
      reason: label,
    }),
  ),
  retention_days: z.number().int().positive(),
});

/** A bound of the audit window: an RFC 3339 time with a zone, or a calendar date. */
const auditTimeArg = z
  .string()
  .refine(
    (v) =>
      z.iso.date().safeParse(v).success || z.iso.datetime({ offset: true }).safeParse(v).success,
    'Use an RFC 3339 time with a zone (2026-12-01T00:00:00Z) or a date (2026-12-01).',
  );

/** `actor`, `action` and `target`: 1 to 254 printable characters, as the platform takes them. */
const auditFilterArg = z
  .string()
  .min(1)
  .max(254)
  .refine(
    (v) => ![...v].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f),
    'No control characters.',
  );

// What a workspace delete answers: the ack, and how many keys went with it.
const workspaceDeleted = z.object({ ok: z.literal(true), revoked_keys: count });

const workspaceNameArg = z
  .string()
  .min(1)
  .max(200)
  .refine((v) => v.trim().length > 0, 'A workspace name cannot be blank.')
  .describe(
    'The name: 1 to 40 characters once trimmed, no control characters, unique within the account.',
  );

/** Said on each workspace write: who may make it, and why a scoped key may not. */
const OWNER_ACCOUNT_WIDE =
  "Needs an owner's key that is not confined to a workspace: a member, a viewer, or any key confined to a workspace is refused with 403 — relay that rather than retrying.";

const workspaceIdArg = z
  .string()
  .min(1)
  .describe("The workspace id (wsp-…), from list_workspaces or a computer's workspace_id.");

/**
 * Minting and revoking keys are deliberately NOT tools (OPL-5053), though the
 * platform has both routes:
 *
 * - A mint answers the raw key, once. Handed to a model it lands in the
 *   conversation, the client's logs and whatever the transcript is shared
 *   with — the worst place a long-lived credential can be, and one nobody can
 *   take it back from.
 * - A revoke is irreversible and can cut off the person's CI, another agent,
 *   or this very session, on a model's reading of a list.
 *
 * Listing is safe to offer: it never carries a raw key. People mint and revoke
 * from the dashboard or the `mandala api-keys` CLI.
 */
export const registerAccount: Registrar = (server, session) => {
  server.registerTool(
    'whoami',
    {
      title: 'Who this credential is',
      description:
        'Who the API key this server runs with belongs to: the person (id, email, name), the account it acts on (id, name, plan, status: active or suspended), the role it acts with now (owner, member or viewer), the workspace it is confined to (null for the whole account), and the key itself (id, name, prefix, manage_keys: whether it may manage API keys, expires_at: when it stops working, null for never, and computer_ids: the only computers it may reach, null for every computer its scope reaches). An expired key is refused with 401 API key expired; a person mints a new one. For a key confined to a workspace the email, both names and the plan are null: the platform withholds them from a key that may be in the hands of an end customer. Needs no permission and any role; a suspended account can call it. No arguments.',
      inputSchema: z.strictObject({}),
      annotations: readAnnotations,
    },
    (_args, extra) =>
      metadataCall(async () => {
        const data = metadata(
          whoami,
          await session.api.json('GET', P.WHOAMI, { signal: extra.signal }),
        );
        const scope = data.workspace
          ? `confined to workspace ${data.workspace.name} (${data.workspace.id})`
          : 'acting on the whole account';
        return said(
          `${data.user.email ?? data.user.id} as ${data.role} on ${data.account.name ?? data.account.id} (${data.account.status}), ${scope}.` +
            (data.account.status === 'suspended'
              ? ' The account is SUSPENDED: other calls will be refused until it is reinstated.'
              : ''),
          data,
        );
      }),
  );

  server.registerTool(
    'list_api_keys',
    {
      title: 'List your API keys',
      description:
        "The API keys of the person this server's key belongs to, on the account it acts on, newest first: id, name, prefix (display only), scope, when last used, manage_keys, expires_at (null for never), computer_ids (null for every computer its scope reaches), and minted_by_key_id: the key that minted this one (null for a key minted from the dashboard); revoking a key does not revoke the keys it minted. Never a raw key. Needs this server's key to be allowed to manage keys, which only a person can turn on in the dashboard (Settings → Credentials → API keys → the key's menu → Allow managing keys); without it the answer is a 403 that says so — relay it rather than retrying. A key confined to a workspace sees only keys confined to that workspace. Minting and revoking keys are deliberately not tools here, so a raw key never lands in this transcript and a model never revokes one on its own reading of this list: a person does both in the dashboard or with the mandala CLI (mandala api-keys create / revoke).",
      inputSchema: z.strictObject({}),
      annotations: readAnnotations,
    },
    (_args, extra) =>
      metadataCall(async () => {
        const data = metadata(
          z.array(apiKey),
          await session.api.json('GET', P.API_KEYS, { signal: extra.signal }),
        );
        return said(
          data.length
            ? `${data.length} API key${data.length === 1 ? '' : 's'} this key can reach, newest first. None of them is shown in full; revoking one is done by a person, in the dashboard or with the mandala CLI.`
            : 'No API keys this key can reach.',
          data,
        );
      }),
  );

  server.registerTool(
    'list_workspaces',
    {
      title: 'List workspaces',
      description:
        "The account's workspaces, oldest first: id, name and created_at. A workspace partitions the account's computers: a key confined to one reaches that workspace's computers only, and a computer's workspace_id names the one it is in. A key confined to a workspace lists only that one. create_workspace, rename_workspace and delete_workspace change them. No arguments.",
      inputSchema: z.strictObject({}),
      annotations: readAnnotations,
    },
    (_args, extra) =>
      metadataCall(async () => {
        const data = metadata(
          z.array(workspace),
          await session.api.json('GET', P.WORKSPACES, { signal: extra.signal }),
        );
        return said(
          data.length
            ? `${data.length} workspace${data.length === 1 ? '' : 's'}, oldest first.`
            : 'No workspaces.',
          data,
        );
      }),
  );

  server.registerTool(
    'get_workspace',
    {
      title: 'Read a workspace',
      description:
        "One workspace: id, name and created_at. An id this key cannot see is not found, the same as one that does not exist — another account's, any workspace but its own for a key confined to one, and a deleted workspace a computer's workspace_id can still name.",
      inputSchema: z.strictObject({ workspace_id: workspaceIdArg }),
      annotations: readAnnotations,
    },
    ({ workspace_id }, extra) =>
      metadataCall(async () => {
        const data = metadata(
          workspace,
          await session.api.json('GET', P.workspace(workspace_id), { signal: extra.signal }),
        );
        return said(`Workspace ${data.name} (${data.id}).`, data);
      }),
  );

  server.registerTool(
    'list_workspace_members',
    {
      title: "List a workspace's members",
      description:
        "The people who reach a workspace, oldest member first: user_id, email, name (null when unset), role, accepted_at, suspended (a sign-in suspension: they cannot sign in anywhere) and seat_suspended (true while they wait for a seat on this account and cannot act on it; it returns to false when their seat is restored). Either flag, or both, can be true. Workspaces do not divide people — everybody on the account reaches every workspace at their account role — so this is the account's accepted members; invitations not yet accepted are left out. A key confined to a workspace is refused with 403, because the list is the whole account's: relay that rather than retrying, and use an account-wide key.",
      inputSchema: z.strictObject({ workspace_id: workspaceIdArg }),
      annotations: readAnnotations,
    },
    ({ workspace_id }, extra) =>
      metadataCall(async () => {
        const data = metadata(
          z.array(workspaceMember),
          await session.api.json('GET', P.workspaceMembers(workspace_id), {
            signal: extra.signal,
          }),
        );
        const waiting = data.filter((m) => m.seat_suspended === true).length;
        return said(
          data.length
            ? `${data.length} member${data.length === 1 ? '' : 's'} reach this workspace, oldest first.${waiting ? ` ${waiting} of them ${waiting === 1 ? 'is' : 'are'} waiting for a seat (seat_suspended) and cannot act on the account until one is restored.` : ''}`
            : 'No members reach this workspace.',
          data,
        );
      }),
  );

  // metadataCall was built for reads, and rebuilds every APIError as a plain
  // one: a 503 would lose its UnavailableError class and its method, and with
  // them the "THIS CHANGE MAY OR MAY NOT HAVE HAPPENED" warning every other
  // mutation tool gives. A write's 503 is answered from the original error; any
  // other failure keeps metadataCall's handling.
  const writeCall = (work: () => Promise<CallToolResult>) =>
    metadataCall(async () => {
      try {
        return await work();
      } catch (error) {
        if (error instanceof APIError && unavailableAdvice(error) !== undefined)
          return failed(error);
        throw error;
      }
    });

  // The workspace writes (OPL-5473). Create and rename are ordinary owner
  // writes. Delete is behind `confirm: true`, as delete_secret is, because it
  // REVOKES every key confined to the workspace — a person's CI or another
  // agent may be standing in it — and says so in its description. It can never
  // revoke the key this server runs with: a key confined to a workspace is
  // refused all three, and an account-wide key is confined to none.
  server.registerTool(
    'create_workspace',
    {
      title: 'Create a workspace',
      description: `Make a workspace on this account: a partition of its computers, which API keys can be confined to. Answers its id, name and created_at. A name the account already uses, a blank or over-long one, or an account already holding 500 workspaces is refused with 400. ${OWNER_ACCOUNT_WIDE} NOT safe to repeat blind: if the answer is lost, list_workspaces before creating again, since it may exist.`,
      inputSchema: z.strictObject({ name: workspaceNameArg }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    ({ name }, extra) =>
      writeCall(async () => {
        const data = metadata(
          workspace,
          await session.api.json('POST', P.WORKSPACES, { body: { name }, signal: extra.signal }),
        );
        return said(`Created workspace ${data.name} (${data.id}).`, data);
      }),
  );

  server.registerTool(
    'rename_workspace',
    {
      title: 'Rename a workspace',
      description: `Rename a workspace. Its id does not change, so the API keys confined to it and the computers in it are untouched. The name follows create_workspace's rules; a name the account already uses is refused with 400, and an id this key cannot see is not found. ${OWNER_ACCOUNT_WIDE}`,
      inputSchema: z.strictObject({ workspace_id: workspaceIdArg, name: workspaceNameArg }),
      // Not destructiveHint: false: the old name is replaced, as update_computer's is.
      annotations: { readOnlyHint: false, idempotentHint: true },
    },
    ({ workspace_id, name }, extra) =>
      writeCall(async () => {
        const data = metadata(
          workspace,
          await session.api.json('PATCH', P.workspace(workspace_id), {
            body: { name },
            signal: extra.signal,
          }),
        );
        return said(`Workspace ${data.id} is now named ${data.name}.`, data);
      }),
  );

  server.registerTool(
    'delete_workspace',
    {
      title: 'Delete a workspace',
      description: `Permanently delete a workspace. It REVOKES every API key confined to it, whoever holds it, in the same step: anything using one of those keys — a person's CI, another agent — is refused from its next request, and this cannot be undone. The answer says how many were revoked. Webhook subscriptions confined to the workspace (those created with a key scoped to it) are deleted with it in the same step, with every delivery record they hold, pending ones included, as delete_webhook does; the answer does not count them, and account-wide subscriptions are not affected. Only an empty workspace can be deleted: one that still holds computers (counting one an unfinished workspace change is moving into it) or active secrets is refused with 409, saying how many, and nothing is deleted or revoked. To empty it, move its computers to another workspace with move_computer_to_workspace (or in the dashboard) or delete them, and delete its secrets with delete_secret, giving their workspace_id and current revision_id; then send this again. Say what is in it before moving or deleting anything to empty it. A 503 means the platform could not confirm it is empty: nothing was deleted, and it can be sent again shortly. Snapshots taken in it remain, and an account-wide key can still clone them. Needs confirm: true. ${OWNER_ACCOUNT_WIDE}`,
      inputSchema: z.strictObject({
        workspace_id: workspaceIdArg,
        confirm: z
          .literal(true)
          .describe('Must be true. Every API key confined to this workspace is revoked with it.'),
      }),
      annotations: deleteAnnotations,
    },
    ({ workspace_id }, extra) =>
      writeCall(async () => {
        const data = metadata(
          workspaceDeleted,
          await session.api.json('DELETE', P.workspace(workspace_id), { signal: extra.signal }),
        );
        const n = data.revoked_keys;
        return said(
          `Deleted workspace ${workspace_id}; ${n} API key${n === 1 ? '' : 's'} confined to it ${n === 1 ? 'was' : 'were'} revoked.`,
          data,
        );
      }),
  );

  server.registerTool(
    'get_account',
    {
      title: 'Read current account quota',
      description:
        "Read account-wide plan ceilings, per-computer maxima, capabilities (capabilities.windows: this account may create Windows computers, granted per account by an administrator, and no plan includes it; capabilities.macos: this account may create macOS computers, available on request and never part of a plan; the account's Mac holds at most two computers, stopped and suspended ones included, which remaining.kept_computers does not take into account, so when it is full another macOS create or clone is refused until one of them is deleted, and stopping or suspending one makes no room), current consumption and advisory remaining quota. Kept template builds share the disk pool: usage.kept_build_gb is their nominal GB, remaining.configured_disk_gb leaves them out, and the room a create or disk resize has is at most remaining.configured_disk_gb minus usage.kept_build_gb. A null kept_build_gb means build history is unread, so that room is unknown and a create or disk growth can be refused with 503 until it is read. Viewer or stronger; workspace-scoped keys receive aggregates without resource identities. No arguments, selected computer or model key. Incomplete computer/snapshot groups have null consumption and remaining values, meaning unknown. Snapshot headroom covers indexed stored bytes, excludes in-flight capture reservations and cannot promise that a capture will fit. This observation reserves nothing; later mutations still enforce quota, and also count what it leaves out even when complete: creates and clones whose outcome was never heard, reservations for fast launches of the account's own templates, and computers in the middle of a move or whose move ended unknown. So a 402 can name more than this shows.",
      inputSchema: z.strictObject({}),
      annotations: readAnnotations,
    },
    (_args, extra) =>
      metadataCall(async () => {
        let raw: unknown;
        try {
          raw = await session.api.json('GET', P.ACCOUNT, { signal: extra.signal });
        } catch (error) {
          if (error instanceof APIError) {
            // 521-523, 525 and 526 keep their class, so the shared refusal
            // gives the SDKs' wording rather than the body's.
            if (originWording(error) !== undefined) throw error;
            // A rate limit keeps its class too, so the shared refusal still
            // carries the back-off advice the rebuilt error would lose.
            if (error instanceof RateLimitError) throw error;
            const refusal = z.object({ error: label.optional() }).safeParse(error.body);
            throw new APIError(
              refusal.success && refusal.data.error
                ? refusal.data.error
                : 'Account quota request failed',
              error.status,
              error.body,
              error.retryAfterMs,
              error,
            );
          }
          // JSON decoding failures can carry raw response text. Never print that text here.
          throw new Error(
            extra.signal.aborted
              ? 'Account quota read cancelled; no report was established.'
              : 'Account quota could not be read; consumption and remaining quota are unknown.',
          );
        }
        const data = metadata(report, raw);
        const builds = data.usage.kept_build_gb;
        const free = data.remaining.configured_disk_gb;
        const diskRoom =
          builds === undefined
            ? ''
            : builds === null
              ? 'UNKNOWN disk room for a create or disk resize: kept template build storage is unread (null), and a create or disk growth can be refused with 503 until it is read. '
              : free === null
                ? `Kept template builds take ${builds} GB of the disk pool. `
                : `Disk room for a create or disk resize: at most ${Math.max(0, free - builds)} GB (remaining.configured_disk_gb ${free} minus ${builds} GB of kept template builds, which share the pool). `;
        const unknown = [
          ...(!data.complete.computers ? ['computer'] : []),
          ...(!data.complete.snapshots ? ['snapshot'] : []),
        ];
        return said(
          (unknown.length
            ? `UNKNOWN ${unknown.join(' and ')} consumption and remaining quota: null is not zero. `
            : '') +
            'ADVISORY account observation; this reserves nothing and does not guarantee a later request will fit. ' +
            'Snapshot headroom is against indexed stored bytes only; in-flight capture reservations are not included. ' +
            'Configured CPU/disk cover kept computers; running or reserved RAM includes current reservations. ' +
            diskRoom +
            'Units are CPU, MB, GB and snapshot bytes as named. Use get_usage for historical metered consumption.',
          data,
        );
      }),
  );

  server.registerTool(
    'list_audit_log',
    {
      title: "Read the account's audit log",
      description:
        "The account's audit log, newest first, a page at a time: what was done on the account, and by whom. Sign-ins, password and two-factor changes (password.*, two_factor.*), members invited, joined, removed and re-roled, API keys and OAuth apps, SSH keys, desktop credentials reissued after a leak (desktop_credentials.rotated), secrets, workspaces, webhooks, public URLs, computers created, deleted, started, stopped, resized, moved and cloned, snapshots, schedules, plan changes, account policy changes, an account closure being requested, cancelled or started (account.closure_requested, account.closure_cancelled, account.closure_started), artifacts and retained results the platform removed early from a full store (result.evicted), what the platform did on its own, and every action Mandala staff take on the account. LOOK HERE WHEN A COMPUTER STOPPED, WAS SUSPENDED OR DISAPPEARED AND NOBODY SAYS THEY DID IT: the platform writes computer.suspended_over_plan and computer.stopped_over_plan (account over its plan), computer.stopped_no_plan, computer.suspended_out_of_credit (also when it was stopped instead), computer.deletion_warned (one per warning for the whole account, target the account id), computer.deleted_out_of_credit, template.deleted_out_of_credit, computer.suspended_trial_ended, computer.stopped_trial_ended, computer.deleted_trial_ended, computer.started_after_host_restart and computer.start_failed_after_host_restart, and also member.seat_suspended, member.seat_restored, webhook.disabled and webhook.enabled. On one of its stops or suspends a result of unknown means the host did not answer, so the computer may have stopped; on computer.start_failed_after_host_restart it means the computer may be running. Each entry has time, action (object.verb, such as computer.start or member.role_changed), target (what it was done to: an id, an address, or the name of the switch for policy.changed; for most entries about the whole account, such as plan.changed, account.closure_requested and computer.deletion_warned, the account's own id, acc-…; null when the entry names no one thing, such as result.evicted, session.signed_in or a create that made nothing), result (ok; refused: the platform said no; failed; unknown: the answer was lost, so it may or may not have happened), detail, and actor: type (user; operator for Mandala staff; system for the platform acting on its own, which names no person, so email is null), id, email at the time, role, via (session, api-key, oauth, support-session for staff signed in as a person, operator-console, system), key_id, operator (the staff member's op_ label) and ip (null when not known, for staff and the platform, and on an account other than the one the person was working in). Entries never hold content: no command, typed text, file or secret value; what a computer was asked to do interactively is in list_activities. READ complete BEFORE SAYING SOMETHING DID NOT HAPPEN: when it is false, entries are known to be missing and gaps lists known holes, newest-ending first: at most the 20 that ended most recently (plus one for entries still waiting to be written). When 20 are listed there may be others, so the listed gaps are not every hole. To check a particular period, ask again with a narrower from/to around it; even that cannot promise a complete list. A gap's reason is store-unavailable (entries could not be written when they happened; ones still waiting are written later and the gap goes away, so a gap that stays means they will never appear), row-limit-refused (the oldest refused entries were removed because the account passed its row ceiling; refused entries go first), row-limit-sign-ins or row-limit-switches (no refused entry was left to remove, so the oldest sign-ins, session.signed_in, or account switches, session.switched_in, were removed; the two are removed together, oldest first) or row-limit (none of these was left either, so the oldest other entries were removed; a row-limit gap recorded before row-limit-sign-ins existed can include sign-ins), an open set. Pass next_cursor back as cursor, with the SAME filters, for the next, older page; it is null on the last. Kept for retention_days (90). OWNERS ONLY, with a key that is not confined to a workspace or to computers: anything else is refused with 403 — relay that rather than retrying. A 503 means the log cannot be read right now; it is never answered as an empty log.",
      inputSchema: z.strictObject({
        from: auditTimeArg.optional().describe('Only entries at or after this time.'),
        to: auditTimeArg.optional().describe('Only entries before this time.'),
        actor: auditFilterArg
          .optional()
          .describe(
            "Who acted: a user id, an email address, an API key id, or a staff member's op_ label.",
          ),
        action: auditFilterArg
          .optional()
          .describe(
            'An exact action such as computer.start, or a prefix ending in .* such as computer.*.',
          ),
        target: auditFilterArg.optional().describe('An exact target, such as a computer id.'),
        cursor: z
          .string()
          .min(1)
          .optional()
          .describe('The next_cursor of the page before; send the same filters with it.'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(AUDIT_PAGE_MAX)
          .optional()
          .describe(`Entries per page, 1 to ${AUDIT_PAGE_MAX}; the platform defaults to 50.`),
      }),
      annotations: readAnnotations,
    },
    ({ from, to, actor, action, target, cursor, limit }, extra) =>
      metadataCall(async () => {
        const data = metadata(
          auditPage,
          await session.api.json('GET', P.ACCOUNT_AUDIT, {
            query: { from, to, actor, action, target, cursor, limit },
            signal: extra.signal,
          }),
        );
        const n = data.entries.length;
        return said(
          (data.complete
            ? ''
            : `INCOMPLETE: entries are known to be missing in this window (${data.gaps.length} gap${data.gaps.length === 1 ? '' : 's'} below${data.gaps.length >= AUDIT_GAPS_LISTED ? `; at most ${AUDIT_GAPS_LISTED} recorded gaps are listed, so other holes may exist outside them — narrow from/to to look` : ''}); an absence here is not evidence that something did not happen. `) +
            (n ? `${n} entr${n === 1 ? 'y' : 'ies'}, newest first.` : 'No entries match.') +
            (data.next_cursor
              ? ` More: pass cursor=${data.next_cursor} with the same filters for the next, older page.`
              : ''),
          data,
        );
      }),
  );
};
