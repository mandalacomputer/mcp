/**
 * A mirror of `V1_ROUTES` in the platform's `web/lib/surface.ts`.
 *
 * The platform allowlists routes server-side and 404s everything else. That
 * check lives there; this one exists because a server calling a route the
 * platform does not expose fails in a user's hands rather than here.
 *
 * Kept in step by hand, and checked by `npm run check:surface`, which parses
 * the real table out of the platform repo when it happens to be checked out
 * alongside this one. That script is the reason this file is data rather than
 * prose: a comment saying "keep this in step" is not a thing that fails.
 */
export type Route = { method: string; pattern: string };

const r = (method: string, pattern: string): Route => ({ method, pattern });

export const V1_ROUTES: Route[] = [
  // The credential gateway (OPL-6246): list_credential_gateway_bindings,
  // create_credential_gateway_binding, delete_credential_gateway_binding.
  r('GET', 'computers/:id/credential-gateway'),
  r('POST', 'computers/:id/credential-gateway'),
  r('DELETE', 'computers/:id/credential-gateway/:binding'),
  r('GET', 'computers/:id/guest-token'),
  r('PUT', 'computers/:id/guest-token'),
  r('GET', 'templates'),
  // The template document format (OPL-3568): the published JSON
  // Schema, and a check of a document against it that stores nothing.
  r('GET', 'templates/schema'),
  r('POST', 'templates/validate'),
  // The store (OPL-3789, OPL-3830): publish a document under a ref of
  // your own, read one back, retire one.
  r('POST', 'templates'),
  r('GET', 'templates/:namespace/:name'),
  r('DELETE', 'templates/:namespace/:name'),
  // Compiling a document into an image (OPL-3791, OPL-3794). The job,
  // its record, and the two halves of watching it — a poll and a stream.
  r('POST', 'builds'),
  r('GET', 'builds'),
  r('GET', 'builds/:id'),
  r('POST', 'builds/:id/cancel'),
  r('GET', 'builds/:id/progress'),
  r('GET', 'builds/:id/events'),
  r('GET', 'sizes'),
  r('GET', 'account'),
  r('GET', 'account/policy'),
  r('PATCH', 'account/policy'),
  r('GET', 'account/audit'),
  r('GET', 'account/audit/export'),
  r('GET', 'account/closure'),
  r('POST', 'account/closure/cancel'),

  r('GET', 'computers'),
  r('POST', 'computers'),
  r('GET', 'computers/:id'),
  r('PATCH', 'computers/:id'),
  r('PUT', 'computers/:id/workspace'),
  // Public URLs (platform OPL-3753).
  r('GET', 'computers/:id/public-urls'),
  r('POST', 'computers/:id/public-urls'),
  r('PATCH', 'computers/:id/public-urls/:urlId'),
  r('DELETE', 'computers/:id/public-urls/:urlId'),
  r('DELETE', 'computers/:id'),
  r('POST', 'computers/:id/start'),
  r('POST', 'computers/:id/stop'),
  r('POST', 'computers/:id/suspend'),
  r('POST', 'computers/:id/restart'),
  r('POST', 'computers/:id/clone'),

  // Taking up the offer a refused resize makes, and reading how it went
  // (OPL-3766). A collection rather than `computers/:id/move`, which is the
  // platform's decision and worth knowing when mirroring it: a per-computer read
  // could not tell a computer with no move from an id that does not exist.
  r('POST', 'computers/:id/move'),
  r('GET', 'moves'),

  // Computer use.
  r('GET', 'computers/:id/screenshot'),
  r('POST', 'computers/:id/input'),
  r('POST', 'computers/:id/exec'),
  r('POST', 'computers/:id/browser-connections'),
  r('DELETE', 'computers/:id/browser-connections/:connection'),
  r('POST', 'computers/:id/browser-connections/:connection/renew'),
  r('GET', 'computers/:id/exec/:pid'),
  r('DELETE', 'computers/:id/exec/:pid'),
  r('GET', 'computers/:id/executions/:executionId'),
  r('GET', 'computers/:id/executions/:executionId/output'),
  r('POST', 'computers/:id/executions/:executionId/retained-output'),
  r('GET', 'computers/:id/results'),
  r('GET', 'computers/:id/results/:resultId'),
  r('GET', 'computers/:id/results/:resultId/output'),
  r('DELETE', 'computers/:id/results/:resultId'),
  r('GET', 'computers/:id/artifacts'),
  r('POST', 'computers/:id/artifacts'),
  r('GET', 'computers/:id/artifacts/:artifactId'),
  r('GET', 'computers/:id/artifacts/:artifactId/download'),
  r('DELETE', 'computers/:id/artifacts/:artifactId'),
  r('GET', 'computers/:id/activities'),
  r('GET', 'computers/:id/activities/:activity'),
  r('GET', 'computers/:id/activities/:activity/results'),
  r('GET', 'computers/:id/signals'),
  r('GET', 'computers/:id/windows'),
  r('POST', 'computers/:id/windows/:window'),
  // The desktop's clipboard (OPL-3743, OPL-3768). Session-only for its
  // first month; on v1 since the shape settled by not moving.
  r('GET', 'computers/:id/clipboard'),
  r('PUT', 'computers/:id/clipboard'),

  // The platform's own agent loop, and the same engine behind an
  // OpenAI-shaped door.
  r('POST', 'computers/:id/agent'),
  r('POST', 'chat/completions'),
  // Agent threads: the conversations agent runs keep, continued by id.
  r('GET', 'agent/threads'),
  r('GET', 'agent/threads/:thread'),
  r('DELETE', 'agent/threads/:thread'),
  // Background agent runs: started, then read back or cancelled by id.
  r('POST', 'computers/:id/agent/runs'),
  r('GET', 'agent/runs'),
  r('GET', 'agent/runs/:run'),
  r('POST', 'agent/runs/:run/cancel'),
  // Agent schedules: background runs started on a timetable.
  r('POST', 'computers/:id/agent/schedules'),
  r('GET', 'agent/schedules'),
  r('GET', 'agent/schedules/:schedule'),
  r('PATCH', 'agent/schedules/:schedule'),
  r('DELETE', 'agent/schedules/:schedule'),

  // Files in and out of the guest.
  r('PUT', 'computers/:id/files'),
  r('GET', 'computers/:id/files'),
  r('GET', 'computers/:id/files/list'),
  r('PUT', 'computers/:id/files/uploads'),
  r('GET', 'computers/:id/files/uploads'),
  r('DELETE', 'computers/:id/files/uploads'),

  // Snapshots.
  r('GET', 'snapshots'),
  // What a computer holds — a count, a byte total, and the fingerprint that
  // names the set. Not a listing; that is GET /snapshots. Added to this table
  // in OPL-3636, having been on the dashboard's and the admin's and not this
  // one, which is the silent 404 the platform's own table warns about.
  r('GET', 'computers/:id/snapshots'),
  r('POST', 'computers/:id/snapshots'),
  r('POST', 'snapshots/:id/restore'),
  r('POST', 'snapshots/:id/clone'),
  r('DELETE', 'snapshots/:id'),
  r('GET', 'computers/:id/schedule'),
  r('PUT', 'computers/:id/schedule'),
  r('DELETE', 'computers/:id/schedule'),

  // What the account has used (OPL-3765). Account-scoped like `moves`, and for
  // a related reason: the figures include computers that have since been
  // deleted, which is precisely the line an unexplained invoice is about.
  r('GET', 'usage'),
  r('GET', 'credits'),
  // How long the automatic snapshots a schedule takes are kept. Account-scoped
  // like `usage` and `moves`, and read-only on every surface: the plan owns
  // retention.
  r('GET', 'retention'),

  // Account webhooks (OPL-4300; OPL-4306 here). The CRUD only: this
  // server never receives a webhook, so there is no route for that to mirror
  // and no `verify` beside these. Account-scoped like `usage` — a subscription
  // receives events from many computers — and answered from the control
  // plane's own tables, never forwarded to a daemon.
  r('GET', 'webhooks'),
  r('POST', 'webhooks'),
  r('GET', 'webhooks/:id'),
  r('PATCH', 'webhooks/:id'),
  r('DELETE', 'webhooks/:id'),
  r('POST', 'webhooks/:id/rotate'),
  r('POST', 'webhooks/:id/test'),
  r('GET', 'webhooks/:id/deliveries'),

  // SSH access: the caller's own public keys, which belong to the person rather
  // than the account, and whether SSH is on for one computer.
  r('GET', 'ssh-keys'),
  r('POST', 'ssh-keys'),
  r('POST', 'ssh-keys/challenge'),
  r('DELETE', 'ssh-keys/:id'),
  r('GET', 'computers/:id/ssh'),
  r('PUT', 'computers/:id/ssh'),

  // A computer's secret bindings: ids, revisions and env names, never a value.
  r('GET', 'computers/:id/secrets'),
  r('PUT', 'computers/:id/secrets'),

  // The account's secret store (OPL-4984).
  r('GET', 'secrets'),
  r('POST', 'secrets'),
  r('GET', 'secrets/:id'),
  r('PUT', 'secrets/:id'),
  r('DELETE', 'secrets/:id'),

  // The account's workspaces (OPL-5057), and their create, rename and delete
  // (OPL-5473).
  r('GET', 'workspaces'),
  r('POST', 'workspaces'),
  r('GET', 'workspaces/:id'),
  r('PATCH', 'workspaces/:id'),
  r('DELETE', 'workspaces/:id'),
  r('GET', 'workspaces/:id/members'),

  // Who the credential is, and the holder's own API keys (OPL-5053).
  r('GET', 'whoami'),
  r('GET', 'api-keys'),
  r('POST', 'api-keys'),
  r('DELETE', 'api-keys/:id'),

  // Lifecycle operations, read only (OPL-5055).
  r('GET', 'operations'),
  r('GET', 'operations/:id'),
];

/**
 * Every query parameter, header and body field the platform documents, by route.
 *
 * The second mirror, and the one the first turned out to need. V1_ROUTES proves
 * this server can reach every route; it cannot say whether a call carries the
 * arguments that make the route worth reaching. `Range` on `GET
 * computers/:id/files` is the case that proved it: the platform shipped it in
 * OPL-3727 naming this server as the caller it was for, `check:surface` went on
 * reporting "in step with the platform (N routes)", and read_file went on
 * telling models it could not page — because a header is a parameter of a route
 * that already existed, and a route table has nowhere to put one.
 *
 * Mirrored from the DOCS table in `web/lib/apidoc.ts` in the platform repo, and
 * compared by `scripts/check-surface.mjs`. That table is the published contract
 * — it is what generates the OpenAPI document and the docs site — so a
 * parameter absent from it is one no caller has been told about, and a
 * parameter here that is absent from it is one this server is sending into a
 * handler that ignores it.
 *
 * Kept in the wire spelling, not this server's: `ram_mb` and not `ramMb`, and
 * `body:timeout_s` for a tool argument that happens to share the name, so the
 * comparison is against what the platform actually reads.
 */
export const PARAMETERS: ReadonlyMap<string, readonly string[]> = new Map([
  ['GET computers/:id/credential-gateway', []],
  ['GET computers/:id/guest-token', []],
  ['PUT computers/:id/guest-token', ['body:enabled']],
  ['DELETE computers/:id/credential-gateway/:binding', []],
  [
    'POST computers/:id/credential-gateway',
    ['body:auth_header', 'body:methods', 'body:origin', 'body:path_prefix', 'body:secret_id'],
  ],
  [
    'POST computers/:id/browser-connections',
    ['body:lifecycle_version', 'body:lease_seconds', 'body:max_duration_seconds'],
  ],
  ['POST computers/:id/browser-connections/:connection/renew', []],
  ['DELETE computers/:id/browser-connections/:connection', []],
  ['GET templates', []],
  // Neither takes a query parameter or a header. The validate route's body is
  // the document itself, raw rather than a JSON envelope with named fields, so
  // it contributes nothing here.
  ['GET templates/schema', []],
  ['POST templates/validate', []],
  // The publish and the build take their document the same way, raw, so they
  // contribute no body fields either.
  ['POST templates', []],
  // `version` on both halves of the ref route, and the two mean different things
  // by omission: the newest on a read, every version on a retire. An EMPTY one
  // is refused by this server before it is sent — see paths.templateVersionQuery,
  // and the platform defect it exists to be on the right side of.
  ['GET templates/:namespace/:name', ['query:version']],
  ['DELETE templates/:namespace/:name', ['query:version']],
  ['POST builds', ['query:no_reuse']],
  // The third fan-out listing, and the last to be able to say so: the platform
  // has answered 503 on this route since it started merging across the fleet,
  // and only documented the way out of it in OPL-3840.
  ['GET builds', ['query:allow_partial']],
  ['GET builds/:id', []],
  ['POST builds/:id/cancel', []],
  ['GET builds/:id/progress', []],
  ['GET builds/:id/events', []],
  ['GET sizes', []],
  ['GET account', []],
  ['GET account/policy', []],
  [
    'PATCH account/policy',
    ['body:disable_agent', 'body:disable_snapshot_schedules', 'body:require_mfa'],
  ],
  [
    'GET account/audit',
    [
      'query:action',
      'query:actor',
      'query:cursor',
      'query:from',
      'query:limit',
      'query:target',
      'query:to',
    ],
  ],
  [
    'GET account/audit/export',
    [
      'query:action',
      'query:actor',
      'query:cursor',
      'query:format',
      'query:from',
      'query:target',
      'query:to',
    ],
  ],
  ['GET account/closure', []],
  ['POST account/closure/cancel', []],

  // `state` narrows the listing to the control plane's own record of a machine
  // — live, unreachable, deleting, deleted, lost (OPL-4554). Read
  // where the listing is assembled and never forwarded to a host.
  ['GET computers', ['query:allow_partial', 'query:state', 'query:workspace_id']],
  [
    'POST computers',
    [
      'body:name',
      'body:size',
      'body:template',
      'body:template_transfer',
      'body:cpu',
      'body:ram_mb',
      'body:disk_gb',
      'body:resolution',
      'body:start',
      'body:secrets',
      'body:browser_proxy',
      'body:egress_proxy',
      'body:workspace_id',
      'body:ends_at',
      'body:ends_in_hours',
      // Every lifecycle call carries one (platform OPL-5127).
      'header:Idempotency-Key',
    ],
  ],
  ['GET computers/:id', []],
  ['PUT computers/:id/workspace', ['body:workspace_id']],
  ['POST computers/:id/public-urls', ['body:port', 'body:label', 'body:access']],
  ['PATCH computers/:id/public-urls/:urlId', ['body:port', 'body:access']],
  [
    'PATCH computers/:id',
    [
      'body:name',
      'body:cpu',
      'body:ram_mb',
      'body:disk_gb',
      'body:idle_suspend_min',
      'body:browser_proxy',
      'body:egress_proxy',
      'body:ends_at',
      'body:ends_in_hours',
      'header:Idempotency-Key',
    ],
  ],
  ['DELETE computers/:id', ['query:snapshots', 'query:expect', 'header:Idempotency-Key']],
  ['POST computers/:id/start', ['query:resume_only', 'header:Idempotency-Key']],
  ['POST computers/:id/stop', ['query:force', 'header:Idempotency-Key']],
  ['POST computers/:id/suspend', ['header:Idempotency-Key']],
  ['POST computers/:id/restart', ['header:Idempotency-Key']],
  ['POST computers/:id/clone', ['body:name', 'header:Idempotency-Key']],
  // The same sizing group PATCH takes, minus the two fields a move cannot
  // deliver: the platform reads only these three off the body and ignores the
  // rest, so a rename sent here would be dropped without a word.
  [
    'POST computers/:id/move',
    ['body:cpu', 'body:ram_mb', 'body:disk_gb', 'header:Idempotency-Key'],
  ],
  ['GET moves', []],

  // Computer use.
  [
    'GET computers/:id/screenshot',
    [
      'query:w',
      'query:fresh',
      'query:format',
      'query:quality',
      'query:region',
      'query:scale',
      'query:capture',
    ],
  ],
  [
    'POST computers/:id/input',
    [
      'body:type',
      'body:path',
      'body:scroll_x',
      'body:scroll_y',
      'body:action',
      'body:x',
      'body:y',
      'body:coordinate',
      'body:start_coordinate',
      'body:text',
      'body:key',
      'body:keys',
      'body:button',
      'body:scroll_direction',
      'body:amount',
      'body:scroll_amount',
      'body:duration',
      // A click's repeat count and the post-action window context (OPL-5472).
      'body:count',
      'query:context',
      // The screen after a batch, in its answer (OPL-7059).
      'query:screenshot',
      'query:settle_ms',
      'query:w',
      'query:scale',
      'query:format',
      'query:quality',
    ],
  ],
  [
    'POST computers/:id/exec',
    [
      'body:command',
      'body:session',
      'body:timeout_s',
      'body:background',
      'body:cwd',
      'body:env',
      'body:retain_output',
    ],
  ],
  ['GET computers/:id/exec/:pid', []],
  ['DELETE computers/:id/exec/:pid', []],
  ['GET computers/:id/executions/:executionId', []],
  ['GET computers/:id/activities', ['query:cursor', 'query:changes']],
  ['GET computers/:id/activities/:activity', []],
  ['GET computers/:id/activities/:activity/results', []],
  ['GET computers/:id/signals', ['query:since', 'query:limit']],
  [
    'GET computers/:id/executions/:executionId/output',
    ['query:stdout_offset', 'query:stderr_offset', 'query:limit'],
  ],
  [
    'POST computers/:id/executions/:executionId/retained-output',
    ['body:max_bytes_per_stream', 'body:retention_seconds'],
  ],
  ['GET computers/:id/results', []],
  ['GET computers/:id/results/:resultId', []],
  ['GET computers/:id/results/:resultId/output', ['query:stream', 'query:offset', 'query:limit']],
  ['DELETE computers/:id/results/:resultId', []],
  ['GET computers/:id/artifacts', []],
  [
    'POST computers/:id/artifacts',
    [
      'body:path',
      'body:expected_size',
      'body:expected_sha256',
      'body:execution_id',
      'body:max_bytes',
      'body:retention_seconds',
    ],
  ],
  ['GET computers/:id/artifacts/:artifactId', []],
  ['GET computers/:id/artifacts/:artifactId/download', []],
  ['DELETE computers/:id/artifacts/:artifactId', []],
  ['GET computers/:id/windows', ['query:include']],
  [
    'POST computers/:id/windows/:window',
    ['body:action', 'body:x', 'body:y', 'body:width', 'body:height'],
  ],
  ['GET computers/:id/clipboard', []],
  ['PUT computers/:id/clipboard', ['body:text']],

  [
    'POST computers/:id/agent',
    [
      'body:max_cost_usd',
      'header:X-Model-Key',
      'body:prompt',
      'body:system',
      'body:max_steps',
      'body:model',
      'body:provider',
      'body:stream',
      'body:thread_id',
      'body:store',
      'body:messages',
    ],
  ],
  [
    'POST chat/completions',
    [
      'header:X-Model-Key',
      'body:computer_id',
      'body:messages',
      'body:model',
      'body:provider',
      'body:max_steps',
      'body:stream',
      'body:thread_id',
      'body:store',
    ],
  ],
  ['GET agent/threads', ['query:computer_id', 'query:limit', 'query:before']],
  ['GET agent/threads/:thread', []],
  ['DELETE agent/threads/:thread', []],
  [
    'POST computers/:id/agent/runs',
    [
      'header:X-Model-Key',
      'body:prompt',
      'body:system',
      'body:max_cost_usd',
      'body:max_steps',
      'body:model',
      'body:provider',
      'body:thread_id',
      'body:store',
      'body:messages',
    ],
  ],
  ['GET agent/runs', ['query:computer_id', 'query:status', 'query:limit', 'query:before']],
  ['GET agent/runs/:run', []],
  ['POST agent/runs/:run/cancel', []],
  [
    'POST computers/:id/agent/schedules',
    [
      'body:cron',
      'body:max_cost_usd',
      'body:max_steps',
      'body:model',
      'body:name',
      'body:paused',
      'body:prompt',
      'body:provider',
      'body:thread_id',
      'body:timezone',
    ],
  ],
  ['GET agent/schedules', ['query:before', 'query:computer_id', 'query:limit']],
  ['GET agent/schedules/:schedule', []],
  [
    'PATCH agent/schedules/:schedule',
    [
      'body:cron',
      'body:max_cost_usd',
      'body:max_steps',
      'body:model',
      'body:name',
      'body:paused',
      'body:prompt',
      'body:provider',
      'body:thread_id',
      'body:timezone',
    ],
  ],
  ['DELETE agent/schedules/:schedule', []],

  // The upload's body is the file, raw — there are no named fields to mirror.
  ['PUT computers/:id/files', ['query:path', 'query:no_wake', 'query:overwrite']],
  // And the download's answer is the file. `Range` is the one header a caller
  // sends that reaches the daemon, and read_file's whole ability to page
  // through a file larger than one request moves is this line.
  ['GET computers/:id/files', ['query:path', 'query:no_wake', 'header:Range']],
  ['GET computers/:id/files/list', ['query:path']],
  [
    'PUT computers/:id/files/uploads',
    [
      'query:no_wake',
      'query:offset',
      'query:overwrite',
      'query:path',
      'query:size',
      'query:upload_id',
    ],
  ],
  ['GET computers/:id/files/uploads', ['query:no_wake', 'query:path', 'query:upload_id']],
  ['DELETE computers/:id/files/uploads', ['query:no_wake', 'query:path', 'query:upload_id']],

  ['GET snapshots', ['query:allow_partial', 'query:include']],
  ['GET computers/:id/snapshots', []],
  ['POST computers/:id/snapshots', ['body:name', 'body:memory']],
  ['POST snapshots/:id/restore', ['header:Idempotency-Key', 'header:Prefer']],
  [
    'POST snapshots/:id/clone',
    ['body:name', 'body:memory', 'body:inherit_secrets', 'header:Idempotency-Key'],
  ],
  ['DELETE snapshots/:id', []],
  ['GET computers/:id/schedule', []],
  ['PUT computers/:id/schedule', ['body:enabled', 'body:hour', 'body:minute', 'body:tz']],
  ['DELETE computers/:id/schedule', []],

  // Both bounds, and both optional: with neither, the platform answers over the
  // account's current billing period.
  ['GET usage', ['query:from', 'query:to']],
  ['GET credits', ['query:before', 'query:limit']],

  ['GET retention', []],

  ['GET webhooks', []],
  // The same five fields on create and on PATCH; only `url` is required on the
  // create, and that is a fact about the schema rather than about the mirror.
  [
    'POST webhooks',
    ['body:url', 'body:description', 'body:events', 'body:computers', 'body:enabled'],
  ],
  ['GET webhooks/:id', []],
  [
    'PATCH webhooks/:id',
    ['body:url', 'body:description', 'body:events', 'body:computers', 'body:enabled'],
  ],
  ['DELETE webhooks/:id', []],
  // Bodyless, all three: a rotate and a test act on the subscription named in
  // the path, and the deliveries read takes no filter — it is the newest
  // hundred, always.
  ['POST webhooks/:id/rotate', []],
  ['POST webhooks/:id/test', []],
  ['GET webhooks/:id/deliveries', ['query:before', 'query:limit', 'query:state']],

  // A key is one OpenSSH public key line; `name` is optional.
  ['GET ssh-keys', []],
  [
    'POST ssh-keys',
    ['body:public_key', 'body:name', 'body:challenge', 'body:signature', 'body:replaces'],
  ],
  ['POST ssh-keys/challenge', []],
  ['DELETE ssh-keys/:id', []],
  ['GET computers/:id/ssh', []],
  ['PUT computers/:id/ssh', ['body:enabled']],

  // The PUT replaces the whole list; `version` is optional and makes it
  // conditional on the list a read answered.
  ['GET computers/:id/secrets', []],
  ['PUT computers/:id/secrets', ['body:secrets', 'body:version']],

  // The account's secret store (OPL-4984).
  ['GET secrets', ['query:workspace_id']],
  ['POST secrets', ['body:name', 'body:value', 'body:workspace_id']],
  ['GET secrets/:id', ['query:workspace_id']],
  ['PUT secrets/:id', ['body:revision_id', 'body:value', 'body:workspace_id']],
  ['DELETE secrets/:id', ['query:revision_id', 'query:workspace_id']],

  // The account's workspaces (OPL-5057). The reads take no parameter; the
  // create and the rename take a name (OPL-5473).
  ['GET workspaces', []],
  ['POST workspaces', ['body:name']],
  ['GET workspaces/:id', []],
  ['PATCH workspaces/:id', ['body:name']],
  ['DELETE workspaces/:id', []],
  ['GET workspaces/:id/members', []],

  // Who the credential is, and the holder's own API keys (OPL-5053).
  ['GET whoami', []],
  ['GET api-keys', []],
  [
    'POST api-keys',
    [
      'body:computer_ids',
      'body:expires_at',
      'body:expires_in_hours',
      'body:manage_keys',
      'body:name',
      'body:workspace_id',
    ],
  ],
  ['DELETE api-keys/:id', []],

  // Lifecycle operations, read only (OPL-5055).
  ['GET operations', ['query:computer_id', 'query:cursor', 'query:limit', 'query:idempotency_key']],
  ['GET operations/:id', []],
]);

/**
 * Parameters the platform documents that this server does not send.
 *
 * Two kinds in one set, and each entry says which it is. A DECISION is an
 * alternate spelling of something this server does send: the input route
 * accepts Anthropic's computer-use vocabulary alongside this API's own, so a
 * model's `tool_use.input` block can be forwarded without translation, which
 * leaves several fields with two names apiece. Picking one and sending it
 * consistently is the point; sending both would be two ways for one call to
 * mean different things. A GAP is a parameter no tool can currently reach —
 * work to do, listed here so that it is somebody's to close rather than
 * nobody's to notice.
 *
 * One set rather than two because what the test needs is the union: the
 * question it asks is "is every documented parameter either sent or accounted
 * for", and which kind of account it is belongs on the line, not in the shape
 * of the file.
 *
 * Parameters of a route in UNIMPLEMENTED are not listed — a route nobody calls
 * sends none of its parameters, and repeating all six of chat/completions'
 * would say nothing that route's own line does not.
 */
export const UNIMPLEMENTED_PARAMETERS: ReadonlySet<string> = new Set([
  // DECISION (OPL-4396). Raw OpenAI dialect; typed helpers retain their action vocabulary.
  'POST computers/:id/input  body:type',
  'POST computers/:id/input  body:path',
  'POST computers/:id/input  body:scroll_x',
  'POST computers/:id/input  body:scroll_y',

  // DECISION. `keys: ['ctrl', 'c']` is sent instead, as both SDKs send it. The
  // chord-as-one-string form cannot express a key whose own name contains the
  // separator.
  'POST computers/:id/input  body:key',
  // DECISION. `scroll_direction` is sent instead — `button` is the flat
  // vocabulary's name for it, and on a route that also accepts a real mouse
  // button that is a word worth not overloading.
  'POST computers/:id/input  body:button',
  // DECISION. `amount` is sent instead. Same value, two names.
  'POST computers/:id/input  body:scroll_amount',

  // DECISION (OPL-7059). The screen after a batch, answered in the batch's own
  // response. The platform takes these on a batch only, and this server sends
  // no batches (OPL-5905, UNSENT_BODY_FORMS below): each input tool answers one
  // action, and the screenshot tool is how a model looks after it.
  'POST computers/:id/input  query:screenshot',
  'POST computers/:id/input  query:settle_ms',
  'POST computers/:id/input  query:w',
  'POST computers/:id/input  query:scale',
  'POST computers/:id/input  query:format',
  'POST computers/:id/input  query:quality',

  // DECISION (OPL-6085). A history the caller keeps itself. The model calling
  // these tools holds its conversation in its own context, and the place to
  // hand the loop what it needs from it is the prompt; a kept thread, named by
  // `thread_id`, is how an earlier run's own turns are carried, and the
  // platform refuses the two together. A second channel for the same context,
  // with that rule to learn, buys a model nothing.
  'POST computers/:id/agent  body:messages',
  'POST computers/:id/agent/runs  body:messages',
  // DECISION (OPL-6085). A background run is kept so it can be read back: the
  // platform refuses `store: false` on it, and `true` is the default, so there
  // is nothing worth sending.
  'POST computers/:id/agent/runs  body:store',
]);

/**
 * Body forms a route accepts that this server deliberately never sends.
 *
 * Not parameters: a top-level JSON array has no field names, so neither table
 * above can hold one, and a comment alone is not a thing that fails. The
 * surface test holds every exercised call to this.
 */
export const UNSENT_BODY_FORMS: ReadonlyMap<string, 'array'> = new Map([
  // DECISION (OPL-5905). The OpenAI batch: a top-level JSON array of OpenAI
  // computer actions, run as one batch and answered once. The input tools
  // speak the Anthropic action vocabulary, one action per call, so a model
  // sees each answer before it chooses the next action; a batch would act on
  // a screen nobody has looked at since its first action. That excludes the
  // batch `wait_for` check too, which exists only inside a batch: wait_for_event,
  // wait_for_computer and a screenshot are how a model waits here.
  ['POST computers/:id/input', 'array'],
]);

export const key = (route: Route) => `${route.method} ${route.pattern}`;
export const ALLOWED = new Set(V1_ROUTES.map(key));

/**
 * Mirrored operations no tool reaches yet. Every other mirrored operation must
 * be exercised; parameter exceptions stay separate.
 */
export const UNIMPLEMENTED = new Set<string>([
  // The account's policy switches, new on the platform. Not offered as tools:
  // an owner decides them in the dashboard, and a model should not be the one
  // switching an account's own restrictions on or off.
  'GET account/policy',
  'PATCH account/policy',
  // The audit log's export (platform OPL-7136): CSV or JSON Lines for a file,
  // not a model's context. list_audit_log reads the same entries a page at a
  // time; a person exports from the dashboard or an SDK.
  'GET account/audit/export',
  // A pending account closure: whether one is scheduled, and its
  // cancellation. Not offered as tools, on purpose (OPL-7187): whether an
  // account is closed is an owner's decision, made in the dashboard after
  // proving who they are, and a model has no reason to read it or reverse it.
  // The two SDKs and their CLIs wrap both for a person.
  'GET account/closure',
  'POST account/closure/cancel',
  // Guest identity tokens (OPL-6715) left this list in OPL-7035, reached by
  // get_guest_token_setting and set_guest_token_setting. The token itself is
  // fetched from inside a computer, which a tool here never is.
  // The credential gateway left this list in OPL-6246, reached by
  // list_credential_gateway_bindings, create_credential_gateway_binding and
  // delete_credential_gateway_binding.
  // DECISION (OPL-5878, OPL-5880). A browser connection answers a raw
  // capability to drive the guest's browser, and a model's context is the
  // wrong place for one: the SDKs' browser drivers create, renew and revoke it
  // and keep it to themselves. No tool here reaches these three routes.
  'POST computers/:id/browser-connections',
  'DELETE computers/:id/browser-connections/:connection',
  'POST computers/:id/browser-connections/:connection/renew',
  // The account's secret store left this list in OPL-5026, reached by
  // list_secrets, get_secret, create_secret, replace_secret and delete_secret.
  // An operation left out on purpose goes here with its reason.
  // DECISION (OPL-5053). Minting answers a raw API key once, and a model's
  // context is the worst place for a long-lived credential; revoking is
  // irreversible and can cut off the person's CI or this session. People do
  // both from the dashboard or the mandala CLI. list_api_keys and whoami are
  // offered: neither ever carries a raw key.
  'POST api-keys',
  'DELETE api-keys/:id',
  // Agent threads and background runs left this list in OPL-6085, reached by
  // list_agent_threads, get_agent_thread, delete_agent_thread,
  // start_agent_run, get_agent_run, list_agent_runs and cancel_agent_run.

  // The retained listings, the SSH key challenge and the build cancel left
  // this list once tools reached them: list_artifacts, list_results,
  // ssh_key_challenge and cancel_build.
]);

/**
 * Reduce a concrete path to its route pattern, exactly as `patternFor` in the
 * platform's surface.ts does — by position and by parent, never by a regex over
 * the raw path, so an id can never be mistaken for a route segment.
 */
export function patternFor(path: string): string {
  const parts = path
    .replace(/^\/+|\/+$/g, '')
    .split('/')
    .filter(Boolean);
  return parts
    .map((seg, i) => {
      const parent = parts[i - 1];
      // `webhooks` joined the list with the platform's own (OPL-4300), for the
      // reason `builds` did: without it `webhooks/:id` was in both tables and
      // `webhooks/whk-1` was in neither. `ssh-keys` joined for the same reason.
      if (
        parent === 'computers' ||
        parent === 'snapshots' ||
        parent === 'builds' ||
        parent === 'webhooks' ||
        // `challenge` is a literal after `ssh-keys` (platform OPL-6531); no
        // key id is one, since every key id starts `sshk-`.
        (parent === 'ssh-keys' && seg !== 'challenge') ||
        parent === 'api-keys' ||
        // The secret store (OPL-4984), pinned to the second segment as the
        // platform pins it: `computers/:id/secrets` has no child to reduce.
        (i === 1 && parent === 'secrets') ||
        // A workspace (OPL-5057) and an operation (OPL-5055), second segment
        // only, as the platform pins them.
        (i === 1 && parent === 'workspaces') ||
        (i === 1 && parent === 'operations')
      )
        return ':id';
      if (i === 3 && parts[0] === 'computers' && parts[2] === 'activities') return ':activity';
      if (i === 3 && parts[0] === 'computers' && parts[2] === 'windows') return ':window';
      if (i === 3 && parts[0] === 'computers' && parts[2] === 'exec') return ':pid';
      if (i === 3 && parts[0] === 'computers' && parts[2] === 'browser-connections')
        return ':connection';
      if (i === 3 && parts[0] === 'computers' && parts[2] === 'executions') return ':executionId';
      if (i === 3 && parts[0] === 'computers' && parts[2] === 'results') return ':resultId';
      if (i === 3 && parts[0] === 'computers' && parts[2] === 'artifacts') return ':artifactId';
      if (i === 3 && parts[0] === 'computers' && parts[2] === 'credential-gateway')
        return ':binding';
      if (i === 3 && parts[0] === 'computers' && parts[2] === 'public-urls') return ':urlId';
      // An agent thread's and a background run's id, second segment under
      // `agent` only, as the platform pins them.
      if (i === 2 && parts[0] === 'agent' && parts[1] === 'threads') return ':thread';
      if (i === 2 && parts[0] === 'agent' && parts[1] === 'runs') return ':run';
      if (i === 2 && parts[0] === 'agent' && parts[1] === 'schedules') return ':schedule';
      // A template ref's two halves, pinned to a THREE-segment path under
      // `templates` — which is what keeps the two-segment literals,
      // `templates/schema` and `templates/validate`, reducing to themselves. The
      // platform pins them the same way; a mirror that reduced them differently
      // would compare two tables and call them equal. Two placeholders and not
      // one, because a namespace is an account id and a name is not.
      // Written as two branches on the exact index, not `i === 1 ? … : …`,
      // which also fires at i === 0 and reduced the literal `templates` itself
      // to `:name`.
      if (parts[0] === 'templates' && parts.length === 3 && i === 1) return ':namespace';
      if (parts[0] === 'templates' && parts.length === 3 && i === 2) return ':name';
      return seg;
    })
    .join('/');
}
