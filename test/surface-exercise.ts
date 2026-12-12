import type { ServerConfig } from '../src/server.js';
import {
  ACTIVITY_ID,
  ARTIFACT_ID,
  ARTIFACT_MANIFEST,
  BASE,
  connect,
  installFakePlatform,
  RETAINED_ID,
  type Recorded,
  RUN_ID,
  SCHEDULE_ID,
  SSH_KEY_CHALLENGE,
  SSH_PUBLIC_KEY,
  THREAD_ID,
} from './harness.js';

/**
 * Arguments good enough to make each tool do its request — a list per tool,
 * because a few of them reach a different route depending on what they are
 * given. snapshot_schedule is the clearest: no arguments reads the schedule,
 * `set` writes it, `clear` removes it, and those are three HTTP verbs.
 *
 * A tool with no entry here fails the first test rather than being quietly
 * skipped, which is the point: a tool nobody calls is a tool whose route nobody
 * is checking.
 */
export const EXERCISE: Record<string, Record<string, unknown>[]> = {
  retain_execution_output: [
    {
      execution_id: 'exec_0123456789abcdef0123456789abcdef',
      max_bytes_per_stream: 1048576,
      retention_seconds: 86400,
    },
  ],
  get_result: [{ result_id: RETAINED_ID }],
  read_result_output: [{ result_id: RETAINED_ID, stream: 'diagnostic', offset: 0, limit: 16 }],
  delete_result: [{ result_id: RETAINED_ID }],
  publish_artifact: [
    {
      path: '/tmp/nominated',
      expected_size: 3,
      expected_sha256: ARTIFACT_MANIFEST.sha256,
      execution_id: ARTIFACT_MANIFEST.execution_association.execution_id,
      max_bytes: 8,
      retention_seconds: 86400,
    },
  ],
  get_artifact: [{ artifact_id: ARTIFACT_ID }],
  read_artifact: [{ artifact_id: ARTIFACT_ID, max_bytes: 4096 }],
  delete_artifact: [{ artifact_id: ARTIFACT_ID }],
  list_artifacts: [{}],
  list_results: [{}],
  list_templates: [{}],
  // The document format, and the store on top of it (OPL-3568,
  // OPL-3789, OPL-3830). Both spellings of the ref tools, because `version` is a
  // parameter like any other and a call that never sends one is the gap the
  // parameter half of this test exists to see.
  get_template_schema: [{}],
  check_template: [{ document: 'apiVersion: mandala/v1' }],
  publish_template: [{ document: 'apiVersion: mandala/v1' }],
  get_template: [
    { namespace: 'acc-1', name: 'devbox' },
    { namespace: 'acc-1', name: 'devbox', version: '1.0.0' },
  ],
  retire_template: [
    { namespace: 'acc-1', name: 'devbox', version: '1.0.0', confirm: true },
    { namespace: 'acc-1', name: 'devbox', confirm: true },
  ],
  // Compiling one (OPL-3791, OPL-3794). `no_reuse` on one of the two,
  // for the same reason.
  build_template: [
    { document: 'apiVersion: mandala/v1' },
    { document: 'apiVersion: mandala/v1', no_reuse: true },
  ],
  // Both spellings, the way list_computers below is exercised: a build listing
  // fails closed on a degraded fleet like every other fan-out, and OPL-3840 is
  // what made the way out of it something a client can send.
  list_builds: [{}, { allow_partial: true }],
  get_build: [{ build_id: 'bld-1' }],
  cancel_build: [{ build_id: 'bld-1' }],
  watch_build: [{ build_id: 'bld-1' }],
  list_sizes: [{}],
  // The third shape is `state` (OPL-4554): a filter the control plane
  // reads off the listing, and one no other call would send.
  list_computers: [
    {},
    { allow_partial: true },
    { state: 'deleted' },
    // One workspace's computers, and the ones in none (OPL-5543).
    { workspace_id: 'wsp-0123456789ab' },
    { workspace_id: 'unassigned' },
  ],
  get_computer: [{}],
  use_computer: [{ computer_id: 'vm-1' }],
  // resume_only is the one parameter only start sends (OPL-5323).
  start_computer: [{}, { resume_only: true }],
  // The force is the whole of OPL-3748: without it this route is reachable and
  // a guest that will not shut down cleanly still has no second move.
  stop_computer: [{}, { force: true }],
  suspend_computer: [{}],
  restart_computer: [{}],
  // Two shapes, because a resize needs the computer stopped and a rename does
  // not, so the platform refuses them together.
  update_computer: [
    { name: 'renamed' },
    { cpu: 4, ram_mb: 4096, disk_gb: 40 },
    { idle_suspend_min: 30 },
    // A browser proxy, and the null that removes it (OPL-5144).
    { browser_proxy: { server: 'http://proxy.example.com:3128', bypass: ['<local>'] } },
    { browser_proxy: null },
    // An egress proxy with its credentials, and the null that removes it (OPL-5246).
    {
      egress_proxy: {
        server: 'https://proxy.example.com:3128',
        credentials_secret_id: 'csec-0123456789abcdef',
      },
    },
    { egress_proxy: null },
    // An end time, in both spellings, and the null that clears it.
    { ends_at: '2026-11-01T18:00:00Z' },
    { ends_in_hours: 2.5 },
    { ends_at: null },
  ],
  // All three sizing fields in one call, because the platform reads exactly
  // these three off a move and the parameter sweep below is what proves it. A
  // move is the sizing group and never a rename, so there is only one shape.
  move_computer_to_workspace: [
    { computer_id: 'vm-1', workspace_id: 'wsp-0123456789ab' },
    { computer_id: 'vm-1', workspace_id: null },
  ],
  move_computer: [{ ram_mb: 26000, cpu: 2, disk_gb: 40 }],
  list_moves: [{}],
  get_account: [{}],
  // The audit log (OPL-7140): a bare page, then every filter and paging
  // parameter it can send.
  list_audit_log: [
    {},
    {
      from: '2026-12-01T00:00:00Z',
      to: '2026-12-09',
      actor: 'dev@example.com',
      action: 'computer.*',
      target: 'vm-1',
      cursor: 'c1',
      limit: 10,
    },
  ],
  // Both bounds, because a call that names neither cannot show the parameter
  // sweep that this server can send either.
  get_usage: [{}, { from: '2026-08-01T00:00:00Z', to: '2026-08-22T00:00:00Z' }],
  // The AI credit ledger (OPL-5866), and one older page of its journal.
  get_credits: [{}, { before: 7, limit: 10 }],
  // No arguments to sweep: the window belongs to the account, so there is no id
  // and nothing to filter by.
  get_retention: [{}],
  // The webhooks CRUD (OPL-4306). Every body field on the create and on the
  // update, because the parameter sweep is what proves this server can send
  // them; the other five routes are bodyless or take only the id.
  list_webhooks: [{}],
  create_webhook: [
    { url: 'https://ci.example.com/mandala' },
    {
      url: 'https://ci.example.com/mandala',
      description: 'CI',
      events: ['process.exited'],
      computers: ['vm-1'],
      enabled: false,
    },
  ],
  get_webhook: [{ webhook_id: 'whk-9f3c1a7e5b2d4c80' }],
  update_webhook: [
    {
      webhook_id: 'whk-9f3c1a7e5b2d4c80',
      url: 'https://ci.example.com/mandala2',
      description: 'CI',
      events: ['process.exited'],
      computers: ['vm-1'],
      enabled: true,
    },
  ],
  rotate_webhook_secret: [{ webhook_id: 'whk-9f3c1a7e5b2d4c80' }],
  test_webhook: [{ webhook_id: 'whk-9f3c1a7e5b2d4c80' }],
  list_webhook_deliveries: [
    { webhook_id: 'whk-9f3c1a7e5b2d4c80' },
    {
      webhook_id: 'whk-9f3c1a7e5b2d4c80',
      state: 'exhausted',
      limit: 50,
      before: 'whd-0123456789abcdef',
    },
  ],
  delete_webhook: [{ webhook_id: 'whk-9f3c1a7e5b2d4c80', confirm: true }],
  // SSH: the caller's keys, and one computer's switch. The name is sent on one
  // of the two adds, because the parameter sweep is what proves it can be.
  list_ssh_keys: [{}],
  // Who the credential is, and the holder's keys (OPL-5053). No arguments.
  whoami: [{}],
  list_api_keys: [{}],
  // The account's workspaces (OPL-5057), and their writes (OPL-5473).
  list_workspaces: [{}],
  get_workspace: [{ workspace_id: 'wsp-0123456789ab' }],
  list_workspace_members: [{ workspace_id: 'wsp-0123456789ab' }],
  create_workspace: [{ name: 'customer-acme' }],
  rename_workspace: [{ workspace_id: 'wsp-0123456789ab', name: 'customer-acme-prod' }],
  delete_workspace: [{ workspace_id: 'wsp-0123456789ab', confirm: true }],
  // Lifecycle operations (OPL-5055): every listing parameter on one variant,
  // because the parameter sweep is what proves each can be sent.
  get_operation: [{ operation_id: 'op_0123456789abcdef01234567' }],
  list_operations: [
    {},
    { computer_id: 'vm-1', limit: 5, cursor: 'op_00000000000000000000000a' },
    { idempotency_key: 'create-7f3a' },
  ],
  wait_for_operation: [{ operation_id: 'op_0123456789abcdef01234567', timeout_s: 5 }],
  add_ssh_key: [
    { public_key: SSH_PUBLIC_KEY },
    { public_key: SSH_PUBLIC_KEY, name: 'laptop' },
    {
      public_key: SSH_PUBLIC_KEY,
      challenge: SSH_KEY_CHALLENGE.challenge,
      signature: '-----BEGIN SSH SIGNATURE-----\nU1NIU0lH\n-----END SSH SIGNATURE-----',
      replaces: null,
    },
  ],
  ssh_key_challenge: [{}],
  remove_ssh_key: [{ key_id: 'sshk-3c9a51d07be2f846', confirm: true }],
  get_computer_ssh: [{}],
  set_computer_ssh: [{ enabled: true }, { enabled: false }],
  get_guest_token_setting: [{}],
  set_guest_token_setting: [{ enabled: false }, { enabled: true }],
  // Public URLs (platform OPL-3753). Every body field on the create and the
  // update is sent by one call or another, so the parameter half sees them.
  list_public_urls: [{}],
  create_public_url: [{ port: 3000 }, { port: 3000, label: 'cool-thing', access: 'private' }],
  update_public_url: [
    { url_id: 'pu-0123456789abcdef', port: 8000 },
    { url_id: 'pu-0123456789abcdef', access: 'public' },
  ],
  delete_public_url: [{ url_id: 'pu-0123456789abcdef', confirm: true }],
  // The credential gateway (OPL-6246). The create sends every body field.
  list_credential_gateway_bindings: [{}],
  create_credential_gateway_binding: [
    {
      secret_id: 'csec-0123456789abcdef',
      origin: 'https://api.example.com',
      path_prefix: '/v1',
      methods: ['GET', 'POST'],
      auth_header: 'x-api-key',
    },
  ],
  delete_credential_gateway_binding: [
    { binding_id: 'cgw-0123456789abcdef01234567', confirm: true },
  ],
  // Secret bindings. `version` is sent on one of the two sets, because the
  // parameter sweep is what proves it can be.
  get_computer_secrets: [{}],
  set_computer_secrets: [
    { secrets: [{ secret_id: 'csec-0123456789abcdef', env: 'OPENAI_API_KEY' }] },
    { secrets: [{ secret_id: 'csec-0123456789abcde0', file: 'kubeconfig' }], version: 3 },
    { secrets: [], version: 4 },
  ],
  // The account's secret store (OPL-4984, tools in OPL-5026). workspace_id is
  // sent on one variant of each, because the parameter sweep is what proves it
  // can be.
  list_secrets: [{}, { workspace_id: 'ws-1' }],
  get_secret: [
    { secret_id: 'csec-0123456789abcdef' },
    { secret_id: 'csec-0123456789abcdef', workspace_id: 'ws-1' },
  ],
  create_secret: [
    { name: 'OPENAI_API_KEY', value: 'sk-fixture-value-0001' },
    { name: 'DEPLOY_TOKEN', value: 'tok-fixture-value-0002', workspace_id: 'ws-1' },
  ],
  // The upsert by name: a read of the scope, then the create or replace it picks.
  set_secret: [
    { name: 'OPENAI_API_KEY', value: 'sk-fixture-value-0005' },
    { name: 'DEPLOY_TOKEN', value: 'tok-fixture-value-0006', workspace_id: 'ws-1' },
  ],
  replace_secret: [
    {
      secret_id: 'csec-0123456789abcdef',
      value: 'sk-fixture-value-0003',
      revision_id: 'csr-0123456789abcdef01234567',
    },
    {
      secret_id: 'csec-0123456789abcdef',
      value: 'sk-fixture-value-0004',
      revision_id: 'csr-0123456789abcdef01234567',
      workspace_id: 'ws-1',
    },
  ],
  delete_secret: [
    {
      secret_id: 'csec-0123456789abcdef',
      revision_id: 'csr-0123456789abcdef01234567',
      confirm: true,
    },
    {
      secret_id: 'csec-0123456789abcdef',
      revision_id: 'csr-0123456789abcdef01234567',
      workspace_id: 'ws-1',
      confirm: true,
    },
  ],
  wait_for_computer: [{ until: 'guest' }],
  get_desktop_url: [{}],
  // A named size and an explicit shape are alternatives, never both.
  create_computer: [
    {
      template: 'base',
      template_transfer: 'prepare-token',
      name: 'made',
      cpu: 2,
      ram_mb: 2048,
      disk_gb: 20,
      resolution: '1280x800',
    },
    { size: 'small' },
    // Secrets bound at create, one as a variable and one as a file.
    {
      template: 'base',
      secrets: [
        { secret_id: 'csec-0123456789abcdef', env: 'API_TOKEN' },
        { secret_id: 'csec-0123456789abcde0', file: 'kubeconfig' },
      ],
    },
    // A browser proxy at create (OPL-5144).
    { template: 'base', browser_proxy: { server: 'socks5://127.0.0.1:1080' } },
    // An egress proxy at create (OPL-5246).
    { template: 'base', egress_proxy: { server: 'socks5://proxy.example.com:1080' } },
    // Into a workspace, by an account-wide key (OPL-5543).
    { template: 'base', workspace_id: 'wsp-0123456789ab' },
    // An end time, in both spellings.
    { template: 'base', ends_at: '2026-11-01T18:00:00Z' },
    { template: 'base', ends_in_hours: 8 },
  ],
  clone_computer: [{ name: 'copy' }],
  delete_computer: [
    { computer_id: 'vm-2', confirm: true },
    { computer_id: 'vm-2', confirm: true, delete_snapshots: true, expect: 'fp-abc123' },
  ],

  screenshot: [
    {},
    { width: 800, fresh: true },
    { capture: '0123456789abcdef', region: { x: 0, y: 0, width: 1, height: 1 } },
    {
      region: { x: 0, y: 0, width: 640, height: 400 },
      scale: 0.5,
      format: 'jpeg',
      quality: 60,
    },
  ],
  click: [
    { x: 10, y: 20 },
    { x: 10, y: 20, count: 4, context: true },
    // The screen after the action (OPL-7285): every option, sent as a batch of
    // one, and the click's `button` with it.
    {
      x: 10,
      y: 20,
      screenshot: true,
      settle_ms: 300,
      screenshot_scale: 0.5,
      screenshot_format: 'jpeg',
      screenshot_quality: 60,
    },
    { x: 10, y: 20, screenshot: true, screenshot_width: 800 },
  ],
  type_text: [{ text: 'hi' }, { text: 'hi', screenshot: true }],
  // Both spellings, so the held key the paste sends is exercised (OPL-5323).
  paste_text: [{ text: 'hi' }, { text: 'hi', shortcut: 'ctrl+shift+v' }],
  press_key: [{ keys: ['ctrl', 'c'] }],
  scroll: [{ direction: 'down' }, { direction: 'down', x: 5, y: 6, screenshot: true }],
  drag: [
    { to_x: 5, to_y: 6, from_x: 1, from_y: 2, modifiers: ['shift'] },
    { to_x: 5, to_y: 6, from_x: 1, from_y: 2, screenshot: true },
  ],
  move_mouse: [{ x: 3, y: 4 }],
  mouse_button: [{ state: 'down', x: 1, y: 1 }],
  cursor_position: [{}],
  wait: [{ seconds: 1 }],

  // The env is the whole of OPL-3746: without an argument that reaches the
  // body, this route is reachable and a variable still has to be written into
  // the command line as `FOO=bar cmd`.
  exec: [
    { command: 'true', retain_output: true },
    { command: 'true' },
    {
      command: 'sleep 1',
      background: true,
      cwd: '/tmp',
      desktop: true,
      env: { NODE_ENV: 'production' },
    },
  ],
  get_execution: [{ execution_id: 'exec_0123456789abcdef0123456789abcdef' }],
  read_execution_output: [
    {
      execution_id: 'exec_0123456789abcdef0123456789abcdef',
      stdout_offset: 0,
      stderr_offset: 0,
      limit: 1024,
    },
  ],
  exec_poll: [{ pid: 4242 }],
  exec_kill: [{ pid: 4242 }],
  open_url: [{ url: 'https://example.com' }],
  list_windows: [{}, { include_all: true }],
  window_action: [
    { window_id: '0x2600003', action: 'focus' },
    { window_id: '0x2600003', action: 'move', x: 10, y: 20 },
    { window_id: '0x2600003', action: 'resize', width: 640, height: 480 },
  ],
  // The event stream (OPL-3926). Both land on `GET computers/:id`, which is
  // where `events_url` lives — the socket itself is not a route on this table
  // and never can be, for the reason the platform keeps it beside `V1_ROUTES`
  // rather than on it: the catch-all that serves the table cannot hold one open.
  // The fixture's opening frame says the desktop is already up, so the wait ends
  // on a synthesized computer.ready rather than on its timeout.
  wait_for_event: [{ types: ['computer.ready'], timeout_s: 1 }],
  poll_events: [{}],
  // A watch is a connection parameter, so this one reopens the socket before it
  // can answer — which is a second `GET computers/:id` on the same route, and
  // nothing new for the mirror. The fixture reports the tree armed in its
  // opening frame, so the call reaches its wait and times out saying nothing
  // changed, which is an answer rather than an error.
  wait_for_file_change: [{ path: '/home/user/project', timeout_s: 1 }],
  read_clipboard: [{}],
  write_clipboard: [{ text: 'on the clipboard' }],
  write_file: [
    { path: '/home/user/a.txt', content: 'hello' },
    // Create-only, which is what sends query:overwrite (OPL-4994).
    { path: '/home/user/b.txt', content: 'hello', overwrite: false },
    // Refuse rather than resume a computer that is not running (OPL-5026).
    { path: '/home/user/c.txt', content: 'hello', no_wake: true },
  ],
  // The offset is the parameter, and it is the whole of OPL-3740: without an
  // argument that turns into a Range this route is reachable and a file over
  // 64 MiB still is not.
  read_file: [
    { path: '/home/user/a.txt' },
    { path: '/home/user/a.txt', offset: 2 },
    { path: '/home/user/a.txt', no_wake: true },
  ],

  list_snapshots: [{}, { allow_partial: true, include_unfinished: true }],
  snapshot_holdings: [{}],
  // The name is the whole of OPL-3747: without an argument that reaches the
  // body, this route is reachable and every snapshot it takes is still
  // anonymous.
  create_snapshot: [{}, { memory: true, name: 'before-upgrade' }],
  restore_snapshot: [{ snapshot_id: 'snap-1', confirm: true }],
  clone_snapshot: [
    { snapshot_id: 'snap-1' },
    { snapshot_id: 'snap-1', name: 'copy' },
    { snapshot_id: 'snap-1', memory: false, inherit_secrets: true },
  ],
  snapshot_schedule: [
    {},
    { set: { enabled: true, hour: 4, minute: 30, tz: 'UTC' } },
    { clear: true },
  ],
  delete_snapshot: [{ snapshot_id: 'snap-1', confirm: true }],

  list_directory: [{ path: '/home/user/é files' }],
  write_file_chunk: [
    {
      path: '/tmp/large',
      upload_id: 'a'.repeat(32),
      content_base64: 'YWJj',
      offset: 0,
      size: 3,
      overwrite: false,
      no_wake: true,
    },
  ],
  get_file_upload: [{ path: '/tmp/large', upload_id: 'a'.repeat(32), no_wake: true }],
  cancel_file_upload: [{ path: '/tmp/large', upload_id: 'a'.repeat(32), no_wake: true }],
  list_activities: [{}, { cursor: 'older:2 /+' }, { cursor: 'changes:3 /+', changes: true }],
  get_activity: [{ activity_id: ACTIVITY_ID }],
  get_activity_results: [{ activity_id: ACTIVITY_ID }],
  read_signals: [{}, { since: '', limit: 1 }, { since: 'signal:3 /+', limit: 17 }],
  run_agent_chat: [
    { messages: [{ role: 'user', content: 'open firefox' }] },
    {
      messages: [
        { role: 'system', content: 'be brief' },
        { role: 'user', content: [{ type: 'text', text: 'open firefox' }] },
      ],
      provider: 'anthropic',
      model: 'claude-test',
      max_steps: 3,
    },
    // Continuing a thread, and keeping nothing (OPL-6085).
    { messages: [{ role: 'user', content: 'now close it' }], thread_id: THREAD_ID },
    { messages: [{ role: 'user', content: 'open firefox' }], store: false },
  ],
  run_agent: [
    { prompt: 'open firefox' },
    {
      prompt: 'open firefox',
      system: 'be brief',
      max_steps: 3,
      provider: 'anthropic',
      model: 'claude-test',
    },
    // Continuing a thread, and keeping nothing (OPL-6085).
    { prompt: 'now close it', thread_id: THREAD_ID },
    { prompt: 'open firefox', store: false },
  ],
  // Background runs (OPL-6085): every body field the keyed create can send on
  // one variant, and every listing parameter on another.
  start_agent_run: [
    { prompt: 'download the invoices' },
    {
      prompt: 'download the invoices',
      system: 'be brief',
      max_steps: 3,
      provider: 'anthropic',
      model: 'claude-test',
      thread_id: THREAD_ID,
    },
  ],
  get_agent_run: [{ run_id: RUN_ID }],
  list_agent_runs: [{}, { computer_id: 'vm-1', status: 'running', limit: 5, before: RUN_ID }],
  cancel_agent_run: [{ run_id: RUN_ID }],
  // Agent schedules: every body field on the create and on the change, and
  // every listing parameter.
  create_agent_schedule: [
    { cron: '0 9 * * *', prompt: 'check the build' },
    {
      computer_id: 'vm-1',
      cron: '0 9 * * MON-FRI',
      prompt: 'check the build',
      timezone: 'UTC',
      model: 'claude-sonnet-5-5',
      provider: 'anthropic',
      max_steps: 3,
      max_cost_usd: 1,
      thread_id: THREAD_ID,
      name: 'nightly',
      paused: true,
    },
  ],
  update_agent_schedule: [
    {
      schedule_id: SCHEDULE_ID,
      cron: '0 10 * * *',
      prompt: 'check it again',
      timezone: 'Europe/London',
      model: 'claude-opus-5-5',
      provider: 'anthropic',
      max_steps: 4,
      max_cost_usd: 2,
      thread_id: null,
      name: null,
    },
  ],
  list_agent_schedules: [{}, { computer_id: 'vm-1', limit: 5, before: SCHEDULE_ID }],
  get_agent_schedule: [{ schedule_id: SCHEDULE_ID }],
  pause_agent_schedule: [{ schedule_id: SCHEDULE_ID }],
  resume_agent_schedule: [{ schedule_id: SCHEDULE_ID }],
  delete_agent_schedule: [{ schedule_id: SCHEDULE_ID, confirm: true }],
  // Kept conversations (OPL-6085).
  list_agent_threads: [{}, { computer_id: 'vm-1', limit: 5, before: THREAD_ID }],
  get_agent_thread: [{ thread_id: THREAD_ID }],
  delete_agent_thread: [{ thread_id: THREAD_ID, confirm: true }],
};

export type ExerciseEvidence = { tool: string; requests: Recorded[] };

/** A strict inventory check cannot be satisfied by a registered but uncalled tool. */
export function checkInventory(names: string[], exercise: typeof EXERCISE): void {
  const missing = names.filter((name) => !Object.hasOwn(exercise, name));
  const extra = Object.keys(exercise).filter((name) => !names.includes(name));
  if (missing.length || extra.length)
    throw new Error(
      `Exercise inventory mismatch: missing tools [${missing.join(', ')}]; unregistered tools [${extra.join(', ')}]`,
    );
}

/**
 * Variants for a session whose run_agent the account's AI credits pay for
 * (OPL-5866): no model key, and the tool takes `max_cost_usd`, which the keyed
 * one does not. Run on a session of their own, and counted under the same tool.
 */
export const FUNDED_EXERCISE: Record<string, Record<string, unknown>[]> = {
  run_agent: [
    { prompt: 'open firefox', model: 'claude-opus-5-5', max_steps: 3, max_cost_usd: 1.5 },
  ],
  start_agent_run: [
    {
      prompt: 'download the invoices',
      model: 'claude-opus-5-5',
      max_steps: 3,
      max_cost_usd: 1.5,
      thread_id: THREAD_ID,
    },
  ],
};

/** Fresh in-process sessions prevent cached event reads from masking zero-request tools. */
export async function collectExercises(
  exercise = EXERCISE,
  connectTools = connect,
  funded = FUNDED_EXERCISE,
): Promise<ExerciseEvidence[]> {
  const platform = installFakePlatform();
  const config: Partial<ServerConfig> = {
    baseUrl: BASE,
    apiKey: 'com_fixture',
    modelKey: 'sk-ant-fixture',
    computerId: 'vm-1',
    tags: [],
    readOnly: false,
    lifecycle: true,
  };
  const evidence: ExerciseEvidence[] = [];
  /** Every variant must succeed and reach the platform; what each reached is kept. */
  const run = async (
    cfg: Partial<ServerConfig>,
    name: string,
    variants: Record<string, unknown>[],
    label = '',
  ): Promise<Recorded[]> => {
    const connection = await connectTools(cfg);
    const requests: Recorded[] = [];
    try {
      for (const [index, args] of variants.entries()) {
        const before = platform.calls.length;
        let result: Awaited<ReturnType<typeof connection.call>>;
        try {
          result = await connection.call(name, args);
        } catch {
          throw new Error(
            `Tool ${name}${label} variant ${index + 1} failed at the MCP protocol boundary`,
          );
        }
        if (result.isError)
          throw new Error(`Tool ${name}${label} variant ${index + 1} returned an error`);
        const observed = platform.calls.slice(before);
        if (!observed.length)
          throw new Error(`Zero request coverage for tool ${name}${label} variant ${index + 1}`);
        requests.push(...observed);
      }
      return requests;
    } finally {
      await connection.close();
    }
  };
  try {
    const inventory = await connectTools(config);
    try {
      checkInventory(
        (await inventory.client.listTools()).tools.map((tool) => tool.name),
        exercise,
      );
    } finally {
      await inventory.close();
    }
    for (const [name, variants] of Object.entries(exercise)) {
      const requests = await run(config, name, variants);
      if (funded[name])
        requests.push(
          ...(await run(
            { ...config, modelKey: undefined, funded: true },
            name,
            funded[name],
            ' (funded)',
          )),
        );
      if (!requests.length) throw new Error(`Zero request coverage for tool ${name}`);
      evidence.push({ tool: name, requests });
    }
    return evidence;
  } finally {
    platform.restore();
  }
}

/** Use captured HTTP pathnames, independent of mirror normalization or route tables. */
export function operationEvidence(evidence: ExerciseEvidence[]) {
  return evidence.map(({ tool, requests }) => ({
    tool,
    requests: requests.map((request) => {
      if (!request.pathname) throw new Error(`Missing concrete HTTP pathname for tool ${tool}`);
      return { method: request.method, path: request.pathname };
    }),
  }));
}
