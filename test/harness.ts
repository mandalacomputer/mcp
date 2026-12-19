import { createHash } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { createServer, type ServerConfig } from '../src/server.js';

export const BASE = 'https://api.test/api/v1';

export type Recorded = {
  method: string;
  path: string;
  /** Exact concrete HTTP pathname, including the API base. */
  pathname?: string;
  body?: unknown;
  query: URLSearchParams;
  /** Lower-cased, because a header name is compared case-insensitively. */
  headers: Record<string, string>;
};

export const RETAINED_ID = 'res_0123456789abcdef0123456789abcdef';
export const ARTIFACT_ID = 'art_0123456789abcdef0123456789abcdef';
export const ARTIFACT_BYTES = Buffer.from([0, 128, 255]);
const retainedPrefix = {
  bytes: 0,
  sha256: createHash('sha256').digest('hex'),
  source_offset: 0,
  next_source_offset: 0,
  end_reason: 'observed_eof',
};
export const RETAINED_MANIFEST = {
  version: 1,
  result_id: RETAINED_ID,
  kind: 'background-output',
  state: 'ready',
  account_id: 'acc-1',
  computer_id: 'vm-1',
  workspace_id: null,
  execution_id: 'exec_0123456789abcdef0123456789abcdef',
  source: 'volatile_guest_files',
  capture_started_at: '2026-09-16T12:00:00Z',
  captured_at: '2026-09-16T12:00:01Z',
  expires_at: '2026-09-17T12:00:00Z',
  execution_observation: { status: 'exited', observed_at: '2026-09-16T12:00:00.9Z', exit_code: -1 },
  stdout: retainedPrefix,
  stderr: retainedPrefix,
  diagnostic: {
    bytes: 0,
    sha256: retainedPrefix.sha256,
    source: 'wrapper',
    diagnostic_truncated: false,
  },
};
export const ARTIFACT_MANIFEST = {
  artifact_id: ARTIFACT_ID,
  kind: 'artifact',
  state: 'ready',
  computer_id: 'vm-1',
  workspace_id: null,
  created_at: '2026-09-16T12:00:01Z',
  expires_at: '2026-09-17T12:00:00Z',
  size: ARTIFACT_BYTES.length,
  sha256: createHash('sha256').update(ARTIFACT_BYTES).digest('hex'),
  execution_association: {
    kind: 'caller_selected',
    execution_id: RETAINED_MANIFEST.execution_id,
    verified_at: '2026-09-16T12:00:00Z',
  },
};
const COMPUTER = {
  id: 'vm-1',
  name: 'desk',
  status: 'running',
  os: 'linux',
  template: 'base',
  cpu: 2,
  ram_mb: 2048,
  resolution: '1280x800x24',
  vnc: {
    url: 'wss://app.test/vnc?token=SECRET-CONTROL',
    view_url: 'wss://app.test/vnc?token=view-only',
    embed_url: 'https://app.test/embed/vm-1',
    // The event stream (OPL-3785). Carries the controlling credential
    // like `url` does, which is why `withoutCredentials` has to keep taking the
    // whole `vnc` object rather than a named list of keys.
    events_url: 'wss://app.test/api/v1/computers/vm-1/events?token=SECRET-CONTROL',
    // Present and false, the way the platform sends it (OPL-3870): a computer
    // whose QEMU has no vdagent channel, or whose image was never verified to
    // carry the agent. Absent would be a different fixture — this server reads
    // that as false too, and one that is never sent cannot show that the field
    // is read at all.
    clipboard: false,
  },
};

/**
 * The same computer with the clipboard bridge provisioned.
 *
 * A second fixture rather than a flag on the first, because `get_desktop_url`
 * answers two quite different paragraphs off this one boolean and only one of
 * them can be reached per response. The prose scan needs both: the branch this
 * fixture reaches is the shorter one, and the branch the default reaches names
 * five tools it must not get wrong.
 */
const BRIDGED_COMPUTER = {
  ...COMPUTER,
  id: 'vm-bridged',
  vnc: { ...COMPUTER.vnc, clipboard: true },
};

/**
 * A move, as the platform answers it (OPL-3766).
 *
 * Two of them, because the route and the poll answer different moments of the
 * same operation and a stub that returned one shape for both would let a tool
 * that reads `live` off the wrong response pass. The POST is the 202 — the move
 * as it stood when it was accepted — and the listing is where it ended up.
 */
const MOVE_STARTED = {
  computer_id: 'vm-1',
  state: 'moving',
  detail: '',
  live: true,
  ram_mb: 26000,
  started_at: '2026-08-23T02:00:12.699Z',
};
const MOVE_DONE = {
  ...MOVE_STARTED,
  state: 'done',
  live: false,
  finished_at: '2026-08-23T02:00:17.336Z',
};

const SNAPSHOT = { id: 'snap-1', computer_id: 'vm-1', name: 's', kind: 'disk', state: 'durable' };

/**
 * The same capture as the POST answers it: a 202 and a placeholder (OPL-4562).
 *
 * Two fixtures for one snapshot, for the reason the two moves above are two
 * fixtures. The route and the poll answer different moments of the same
 * operation, and a stub that returned the finished row for both would let a
 * tool that never polls at all pass — which is precisely the defect this
 * server had. The id is SNAPSHOT's, because the id allocated before the copy is
 * the one the finished snapshot keeps, and matching on it is the whole poll.
 */
const CAPTURING_SNAPSHOT = { ...SNAPSHOT, state: 'capturing' };

const HOLDINGS = { count: 2, size_bytes: 6_100_000_000, fingerprint: 'fp-abc123' };

/** The plan's retention window. Every tier non-zero, so a tool that drops one shows it. */
export const RETENTION = { daily: 7, weekly: 4, monthly: 12 };

/** One OpenSSH public key line, the shape add_ssh_key sends. */
export const SSH_PUBLIC_KEY =
  'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMxlN5MDRT9cXdHi871o7Ty3dKfNLt8mNmjSWtwv6DTw you@laptop';

/** One registered SSH key as the platform lists it: canonical, no comment. */
/** One API key as `GET api-keys` lists it (OPL-5053): never the raw key. */
export const API_KEY = {
  id: 'key-a1b2c3d4e5f6',
  name: 'ci',
  prefix: 'com_1a2b3c4d…',
  created_at: '2026-09-20T08:00:00.000Z',
  last_used_at: '2026-09-25T14:05:00.000Z',
  workspace_id: null,
  workspace_name: null,
  manage_keys: false,
  minted_by_key_id: null,
};

/** A finished lifecycle operation, as `GET operations/:id` answers it (OPL-5055). */
export const OPERATION = {
  id: 'op_0123456789abcdef01234567',
  kind: 'clone',
  computer_id: 'vm-2',
  state: 'succeeded',
  error: null,
  created_at: '2026-09-26T08:00:00.000Z',
  updated_at: '2026-09-26T08:01:10.000Z',
  finished_at: '2026-09-26T08:01:10.000Z',
};

/** One workspace, as `GET workspaces` lists it (OPL-5057). */
export const WORKSPACE = {
  id: 'wsp-0123456789ab',
  name: 'ci',
  created_at: '2026-09-01T00:00:00.000Z',
};

/** One person who reaches a workspace, as `GET workspaces/:id/members` lists them. */
export const WORKSPACE_MEMBER = {
  user_id: 'usr-0123456789abcdef',
  email: 'dana@example.com',
  name: 'Dana',
  role: 'owner',
  accepted_at: '2026-08-01T00:00:00.000Z',
  suspended: false,
  seat_suspended: false,
};

/** `GET whoami` for an account-wide key that manages keys. */
export const WHOAMI = {
  user: { id: 'usr-1', email: 'dana@example.com', name: 'Dana' },
  account: { id: 'acc-1', name: 'Acme', plan: 'team', status: 'active' },
  role: 'owner',
  workspace: null,
  key: { ...API_KEY, id: 'key-000000000001', name: 'laptop', manage_keys: true },
};

export const SSH_KEY = {
  id: 'sshk-3c9a51d07be2f846',
  name: 'laptop',
  public_key: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMxlN5MDRT9cXdHi871o7Ty3dKfNLt8mNmjSWtwv6DTw',
  fingerprint: 'SHA256:+GiGZKWHEUZeM+kzujljZNiEU86lD9XvR2QBUw90/r8',
  key_type: 'ssh-ed25519',
  created_at: '2026-09-16T12:00:00Z',
  last_used_at: null,
  reach: 'everywhere',
};

/** A challenge to sign before adding an SSH key, as the platform issues it. */
export const SSH_KEY_CHALLENGE = {
  challenge: `sshkc-${'ab'.repeat(32)}`,
  namespace: 'ssh-key-registration@mandala.computer',
  expires_at: '2026-09-16T12:10:00Z',
  sign_command: `printf '%s' 'sshkc-${'ab'.repeat(32)}' | ssh-keygen -Y sign -n ssh-key-registration@mandala.computer -f ~/.ssh/id_ed25519`,
};

const RETAINED_USAGE = {
  computer: { objects: 2, bytes: 2051, max_objects: 256, max_bytes: 134217728 },
  account: { objects: 3, bytes: 4099, max_objects: 2000, max_bytes: 536870912 },
};
/** GET computers/:id/artifacts: what the computer holds, and both quotas. */
export const ARTIFACT_LISTING = {
  artifacts: [
    {
      artifact_id: ARTIFACT_ID,
      size: 3,
      workspace_id: null,
      execution_id: null,
      started_at: '2026-09-16T12:00:00.000Z',
      expires_at: '2026-09-17T12:00:00.000Z',
    },
  ],
  usage: RETAINED_USAGE,
};
/** GET computers/:id/results, the same way. */
export const RESULT_LISTING = {
  results: [
    {
      result_id: RETAINED_ID,
      kind: 'background-output',
      bytes: 2048,
      workspace_id: null,
      execution_id: 'exec_0123456789abcdef0123456789abcdef',
      started_at: '2026-09-16T12:00:00.000Z',
      expires_at: '2026-09-17T12:00:00.000Z',
    },
  ],
  usage: RETAINED_USAGE,
};

/** One computer's SSH setting, as a read and a write both answer it. */
export const SSH_SETTING = {
  computer: 'vm-1',
  enabled: true,
  available: true,
  pending: false,
  key_count: 1,
  keys_pushed: 1,
  error: null,
};

/** One computer's guest-token setting, as a read answers it. */
export const GUEST_TOKEN_SETTING = {
  enabled: true,
  active_tokens: 2,
  token_url: 'http://10.100.0.1:17842/identity/token',
};

/**
 * One computer's secret bindings, as a read answers them: ids only, never a
 * value. One as a variable and one as a file.
 */
export const SECRET_BINDINGS = {
  secrets: [
    {
      secret_id: 'csec-0123456789abcdef',
      revision_id: 'csr-0123456789abcdef01234567',
      env: 'OPENAI_API_KEY',
    },
    {
      secret_id: 'csec-0123456789abcde0',
      revision_id: 'csr-0123456789abcdef01234568',
      file: 'kubeconfig',
    },
  ],
  version: 3,
};

/**
 * One secret in the account's store, as every store route answers it: no
 * value, ever (OPL-4984).
 */
export const SECRET = {
  id: 'csec-0123456789abcdef',
  name: 'OPENAI_API_KEY',
  workspace_id: null,
  revision_id: 'csr-0123456789abcdef01234567',
  created_at: '2026-09-20T10:00:00Z',
  updated_at: '2026-09-21T10:00:00Z',
  last_used_at: null,
};

/** A scope's listing: the secrets, whether binding is on, and the limits. */
export const SECRET_LIST = {
  secrets: [SECRET],
  delivery: true,
  limits: {
    name_max_chars: 60,
    value_max_bytes: 4096,
    active_per_account: 100,
    created_per_account: 1000,
  },
};

/**
 * One webhook subscription as the platform lists it — never with a secret. The
 * health fields are all non-null, so a sentence that reads one shows it.
 */
export const WEBHOOK = {
  id: 'whk-9f3c1a7e5b2d4c80',
  url: 'https://ci.example.com/mandala',
  description: 'CI',
  events: ['process.exited', 'computer.ready'],
  computers: [],
  enabled: true,
  disabled_reason: null,
  disabled_at: null,
  last_success_at: '2026-09-01T12:00:05.000Z',
  last_failure_at: null,
  last_status: 200,
  created_at: '2026-09-01T11:00:00.000Z',
  updated_at: '2026-09-01T11:00:00.000Z',
};

/**
 * One public URL as the platform answers it (platform OPL-3753): public, on
 * port 3000, not turned off.
 */
export const PUBLIC_URL = {
  id: 'pu-0123456789abcdef',
  url: 'https://cool-thing.mandala.dev',
  hostname: 'cool-thing.mandala.dev',
  label: 'cool-thing',
  port: 3000,
  access: 'public',
  disabled: false,
  created_at: '2026-10-12T12:00:00.000Z',
  updated_at: '2026-10-12T12:00:00.000Z',
};

/**
 * One credential gateway binding as the platform answers it (OPL-6246). The
 * base URL is a stand-in: the tools read it from the answer, never write one.
 */
export const GATEWAY_BINDING = {
  id: 'cgw-0123456789abcdef01234567',
  computer_id: 'vm-1',
  secret_id: 'csec-0123456789abcdef',
  origin: 'https://api.example.com',
  path_prefix: '/v1',
  methods: ['GET'],
  created_at: '2026-10-29T12:00:00.000Z',
  base_url: 'http://gateway.invalid/cgw-0123456789abcdef01234567',
  placeholder: 'mandala-placeholder',
};

/** The same subscription as a create or a rotate answers it: with the secret. */
export const WEBHOOK_CREATED = {
  ...WEBHOOK,
  secret: 'whsec_bWFuZGFsYS13ZWJob29rLXRlc3QtdmVjdG9yLWtleSE=',
};

/** One delivery, accepted on the first attempt. */
export const WEBHOOK_DELIVERY = {
  id: 'whd-9f3c1a7e5b2d4c80',
  event_type: 'process.exited',
  computer: 'vm-1',
  cursor: 'mfc9z1k2x5ab.7:42',
  state: 'delivered',
  attempts: 1,
  next_at: null,
  attempted_at: '2026-09-01T12:00:04.000Z',
  last_status: 200,
  last_error: null,
  delivered_at: '2026-09-01T12:00:05.000Z',
  created_at: '2026-09-01T12:00:03.000Z',
};

/**
 * One usage report, complete: both shortfall flags false and the breakdown
 * present. The degraded shapes are built in the test that is about them.
 */
export const USAGE = {
  period: {
    start: '2026-08-04T00:00:00.000Z',
    end: '2026-09-04T00:00:00.000Z',
    source: 'subscription',
  },
  from: '2026-08-04T00:00:00.000Z',
  to: '2026-08-22T12:00:00.000Z',
  usage: {
    run_hours: 12.5,
    vcpu_hours: 25,
    ram_gb_hours: 50,
    snapshot_gb_hours: 96,
    snapshot_gb_months: 0.13,
    disk_gb_hours: 480,
    disk_gb_months: 0.66,
    computers: [{ id: 'vm-1', name: 'scratch', run_hours: 12.5, vcpu_hours: 25, ram_gb_hours: 50 }],
  },
  degraded: false,
  unmetered: false,
  reported_through: '2026-08-20',
};

/**
 * An account whose AI credits cannot start a run (OPL-5866). The fake
 * platform's default, so a session without a model key has no run_agent unless
 * a test says the account is funded.
 */
export const CREDITS = {
  balance_micros: 0,
  available_micros: 0,
  held_micros: 0,
  debt_micros: 0,
  frozen: false,
  grant: null,
  lots: [],
  entries: [],
  next_before: null,
};

/** An account whose credits pay for a run: $4.50 available, past the $0.25 a first call needs. */
export const FUNDED_CREDITS = {
  balance_micros: 4_750_000,
  available_micros: 4_500_000,
  held_micros: 250_000,
  debt_micros: 0,
  frozen: false,
  grant: {
    period_start: '2026-10-01T00:00:00.000Z',
    period_end: '2026-11-01T00:00:00.000Z',
    granted_micros: 5_000_000,
    used_micros: 250_000,
  },
  lots: [
    {
      id: 'lot-plan-2026-10',
      kind: 'plan_grant',
      amount_micros: 5_000_000,
      remaining_micros: 4_750_000,
      expires_at: '2026-11-01T00:00:00.000Z',
      created_at: '2026-10-01T00:00:05.000Z',
    },
  ],
  entries: [
    {
      id: 8,
      lot_id: null,
      kind: 'debit',
      amount_micros: 250_000,
      debt_micros: 0,
      model: 'claude-sonnet-5-5',
      run_id: 'run-1',
      step: 1,
      created_at: '2026-10-09T12:00:00.000Z',
    },
  ],
  next_before: 8,
};

export const ACTIVITY_ID = 'act_0123456789abcdef0123456789abcdef';
export const ACTIVITY = {
  activity_id: ACTIVITY_ID,
  account_id: 'acc-1',
  computer_id: 'vm-1',
  workspace_id: null,
  channel: 'api',
  route: 'exec',
  action: 'exec',
  state: 'exited',
  received_at: '2026-09-16T12:00:00Z',
  observed_at: '2026-09-16T12:00:01Z',
  dispatched_at: '2026-09-16T12:00:00Z',
  elapsed_ms: 1000,
  revision: 3,
  has_results: true,
  http_status: 200,
  exit_code: -1,
  execution_id: RETAINED_MANIFEST.execution_id,
};
export const ACTIVITY_PAGE = {
  items: [ACTIVITY],
  next_cursor: null,
  changes_cursor: 'revision:3',
  gap: false,
  health: {
    recording_started_at: '2026-09-01T00:00:00Z',
    earliest_retained_at: ACTIVITY.received_at,
    count_truncated: false,
    age_truncated: true,
    capture: 'available',
    completeness: 'best-effort',
    gap_at: null,
    recovered_at: null,
  },
};
export const ACTIVITY_RESULTS = {
  activity_id: ACTIVITY_ID,
  revision: 3,
  more: true,
  items: [
    {
      id: ARTIFACT_ID,
      kind: 'artifact',
      association: 'caller_selected_artifact',
      availability: 'available',
      captured_at: ARTIFACT_MANIFEST.created_at,
      expires_at: ARTIFACT_MANIFEST.expires_at,
      bytes: 3,
    },
    {
      id: RETAINED_ID,
      kind: 'background-output',
      association: 'background_execution_output',
      availability: 'unavailable',
    },
  ],
};
export const SIGNAL_PAGE = {
  computer: 'vm-1',
  from: 'head:1',
  cursor: 'head:1',
  events: [],
  more: false,
  baseline: true,
  supported: [
    'process.exited',
    'computer.started',
    'computer.stopped',
    'computer.suspended',
    'computer.idle',
  ],
  retention: 'ephemeral',
};
export const CHAT_COMPLETION = {
  id: 'chatcmpl-fixture',
  object: 'chat.completion',
  created: 1789552800,
  model: 'mandala-agent',
  choices: [{ index: 0, message: { role: 'assistant', content: 'Done.' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 23, completion_tokens: 7, total_tokens: 30 },
  agent: { computer_id: 'vm-1', steps: 1, stop: 'end_turn' },
};

/** A background agent run (OPL-6085), as `GET agent/runs/:run` answers one that finished. */
export const RUN_ID = 'run_89abcdef0123456789abcdef';
export const THREAD_ID = 'thr_0123456789abcdef01234567';
export const SCHEDULE_ID = 'sch_0123456789abcdef01234567';
/** An agent schedule, as `GET agent/schedules/:schedule` answers it. */
export const AGENT_SCHEDULE = {
  id: SCHEDULE_ID,
  computer_id: 'vm-1',
  thread_id: null,
  name: null,
  cron: '0 9 * * *',
  timezone: 'UTC',
  prompt: 'check the build',
  model: 'claude-sonnet-5-5',
  max_steps: 20,
  max_cost_usd: 2,
  paused: false,
  paused_reason: null,
  next_fire_at: '2026-11-24T09:00:00.000Z',
  last_fire_at: null,
  last_run_id: null,
  created_at: '2026-11-22T09:00:00.000Z',
  updated_at: '2026-11-22T09:00:00.000Z',
  recent_fires: [],
};
export const AGENT_RUN = {
  id: RUN_ID,
  computer_id: 'vm-1',
  thread_id: THREAD_ID,
  status: 'completed',
  prompt: 'Download this month’s invoices into ~/invoices',
  model: 'claude-sonnet-5-5',
  max_steps: 20,
  steps: 2,
  result: {
    steps: 2,
    stop: 'end_turn',
    text: 'The invoices are in ~/invoices.',
    usage: { input_tokens: 10, output_tokens: 5, cache_read_tokens: 0, cache_write_tokens: 0 },
  },
  steps_taken: [
    { n: 1, tool: 'computer', action: 'screenshot', detail: 'took a screenshot' },
    { n: 2, tool: 'computer', action: 'left_click', detail: 'clicked (10, 20)' },
  ],
  created_at: '2026-10-18T09:00:00.000Z',
  updated_at: '2026-10-18T09:04:00.000Z',
  ended_at: '2026-10-18T09:04:00.000Z',
};
/** The same run as a create answers it: running, holding the computer, nothing done yet. */
export const AGENT_RUN_STARTED = {
  ...AGENT_RUN,
  thread_id: null,
  status: 'running',
  steps: 0,
  result: undefined,
  steps_taken: [],
  updated_at: '2026-10-18T09:00:00.000Z',
  ended_at: null,
};
/** One kept conversation (OPL-6085): a prompt and how its run answered. */
export const AGENT_THREAD = {
  id: THREAD_ID,
  computer_id: 'vm-1',
  title: 'Open Firefox and search for the weather in Lisbon',
  turns: 2,
  created_at: '2026-10-18T09:00:00.000Z',
  updated_at: '2026-10-18T09:04:00.000Z',
  messages: [
    {
      role: 'user',
      text: 'Open Firefox and search for the weather in Lisbon',
      created_at: '2026-10-18T09:00:00.000Z',
    },
    {
      role: 'assistant',
      text: 'It is 21°C and sunny in Lisbon.',
      stop: 'end_turn',
      steps: 4,
      created_at: '2026-10-18T09:04:00.000Z',
    },
  ],
};

const AGENT_STREAM =
  'event: step\ndata: {"n":1,"tool":"computer","action":"screenshot","detail":"took a screenshot"}\n\n' +
  'event: done\ndata: {"steps":1,"stop":"end_turn","text":"Done.","usage":{}}\n\n';

/**
 * A stand-in for the platform, recording what was asked of it.
 *
 * Answers the shape each route answers rather than one generic body, because
 * the tools read fields off these responses and a uniform `{}` would let a tool
 * that misreads its own route pass.
 */
export function installFakePlatform(): {
  calls: Recorded[];
  restore: () => void;
  /**
   * What `GET computers/:id` says this computer is doing.
   *
   * Mutable, because a computer changing state under an open stream is a fixture
   * rather than a fixed value: the event socket re-reads this record on every
   * reconnect, which is how a suspend reaches a websocket client at all.
   */
  state: { status: string; credits: unknown };
} {
  const calls: Recorded[] = [];
  // `credits` is what `GET /credits` answers, mutable for the same reason.
  const state: { status: string; credits: unknown } = { status: 'running', credits: CREDITS };
  // Snapshots a DELETE has been accepted for, so that `GET /snapshots` stops
  // listing them. A deletion is a 202 now and the row going is the only thing
  // that means it finished (OPL-4572), so a fixture whose row never
  // goes is one where a tool that waits for it hangs and a tool that does not
  // wait passes — the fixture bug OPL-4568 found on the capture side, in the
  // mirror. Per-instance, like `state`: installFakePlatform is called per test.
  const deleted = new Set<string>();
  const real = globalThis.fetch;

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input.toString());
    // Only the platform. The HTTP-transport tests stand a real server up on
    // localhost and talk to it with this same global; swallowing those made
    // every one of them pass against a stub of the wrong thing.
    if (url.host !== new URL(BASE).host) return real(input as never, init);
    const method = (init?.method ?? 'GET').toUpperCase();
    const path = url.pathname.replace(/^\/api\/v1/, '');
    let body: unknown;
    if (typeof init?.body === 'string') {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    } else if (init?.body) {
      body = '<raw bytes>';
    }
    const headers: Record<string, string> = {};
    new Headers(init?.headers ?? {}).forEach((v, k) => {
      headers[k.toLowerCase()] = v;
    });
    calls.push({ method, path, pathname: url.pathname, body, query: url.searchParams, headers });
    return respond(
      method,
      path,
      headers,
      state.status,
      deleted,
      url.searchParams,
      body,
      state.credits,
    );
  }) as typeof fetch;

  return {
    calls,
    state,
    restore: () => {
      globalThis.fetch = real;
    },
  };
}

/**
 * One published template, in the platform's own spelling (OPL-3789).
 *
 * `document` as an OBJECT, not the canonical string the store keeps: the
 * platform parses it back on the way out, so a fixture holding the string would
 * let a tool that forgot to expect an object pass.
 */
const PUBLISHED_TEMPLATE = {
  ref: 'acc-1/devbox@1.0.0',
  doc_digest: 'sha256:aaaa',
  document: { apiVersion: 'mandala/v1', kind: 'Template' },
  template: { name: 'devbox', label: 'My desktop', os: 'linux', cpu: 2, ram_mb: 4096, disk_gb: 30 },
  versions: ['1.0.0'],
  published_at: '2026-08-26T12:00:00.000Z',
};

/**
 * What a retire took away (OPL-3830).
 *
 * `templates` and `refs_claimed` deliberately differ: a retired ref still
 * counts, and a fixture where the two agreed would let a tool that read one
 * field for both pass.
 */
const RETIRED_TEMPLATES = {
  retired: ['acc-1/devbox@1.0.0'],
  retired_at: '2026-08-26T13:00:00.000Z',
  versions: [],
  templates: 0,
  refs_claimed: 1,
};

const TEMPLATE_CHECK = {
  valid: true,
  ref: 'acc-1/devbox@1.0.0',
  doc_digest: 'sha256:aaaa',
  build_digest: 'sha256:bbbb',
};

const TEMPLATE_BUILD = {
  id: 'bld-1',
  ref: 'acc-1/devbox@1.0.0',
  status: 'running',
  started_at: '2026-08-26T12:00:00.000Z',
};

const BUILD_PROGRESS = {
  id: 'bld-1',
  status: 'succeeded',
  done: true,
  phase: 'published',
  step: 2,
  of: 2,
  steps: [
    { n: 1, kind: 'apt', label: 'ripgrep', status: 'done' },
    { n: 2, kind: 'finish', label: 'cleanup', status: 'done' },
  ],
  note: '',
  error: '',
  updated_at: '2026-08-26T12:15:00.000Z',
};

/** A build's event stream: one `progress` that is news, then the `done`. */
const BUILD_STREAM =
  `event: progress\ndata: ${JSON.stringify({ ...BUILD_PROGRESS, done: false, status: 'running', phase: 'copying' })}\n\n` +
  `event: done\ndata: ${JSON.stringify(BUILD_PROGRESS)}\n\n`;

/** Exec output, encoded the way the platform encodes it. */
export const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');

/**
 * What the platform reports as held against the running pool for a given status
 * (platform OPL-4630), so a fixture that says `suspended` says the whole of what
 * a suspended computer looks like.
 *
 * The real rule is a reservation OR a live process, and a reservation is taken
 * before the process exists — so a computer mid-start reads `stopped` or
 * `suspended` with a NON-zero value here. That case is not the default because
 * it is not the common one; a test that wants it overrides the field, and
 * `running_ram_mb: 0` on a stopped fixture is the fixture saying "and nobody is
 * starting it", which is what the waits key on.
 */
const runningRamFor = (status: string): number => (status === 'running' ? COMPUTER.ram_mb : 0);

function respond(
  method: string,
  path: string,
  headers: Record<string, string>,
  status = 'running',
  deleted: Set<string> = new Set(),
  query: URLSearchParams = new URLSearchParams(),
  body?: unknown,
  credits: unknown = CREDITS,
): Response {
  const json = (v: unknown, status = 200) =>
    new Response(JSON.stringify(v), { status, headers: { 'Content-Type': 'application/json' } });

  const computerID = path.split('/')[2];
  // Background agent runs and threads (OPL-6085). A create answers the run
  // running on the computer in its path, and a cancel the run cancelled, so a
  // tool that reads the wrong computer or the wrong status is caught.
  // Agent schedules: a create answers the schedule on the computer in its path.
  const schedules = /^\/computers\/([^/]+)\/agent\/schedules$/.exec(path);
  if (schedules && method === 'POST')
    return json({ ...AGENT_SCHEDULE, computer_id: decodeURIComponent(schedules[1]) }, 201);
  if (path === '/agent/schedules' && method === 'GET')
    return json({ schedules: [AGENT_SCHEDULE], has_more: false });
  const schedule = /^\/agent\/schedules\/([^/]+)$/.exec(path);
  if (schedule && method === 'DELETE') return json({ ok: true });
  if (schedule && (method === 'GET' || method === 'PATCH'))
    return json({ ...AGENT_SCHEDULE, id: schedule[1] });
  const runs = /^\/computers\/([^/]+)\/agent\/runs$/.exec(path);
  if (runs && method === 'POST')
    return json({ ...AGENT_RUN_STARTED, computer_id: decodeURIComponent(runs[1]) }, 202);
  if (path === '/agent/runs' && method === 'GET')
    return json({ runs: [{ ...AGENT_RUN, steps_taken: [] }], has_more: false });
  const run = /^\/agent\/runs\/([^/]+)(\/cancel)?$/.exec(path);
  if (run && method === (run[2] ? 'POST' : 'GET'))
    return json(
      run[2]
        ? {
            ...AGENT_RUN,
            id: run[1],
            status: 'cancelled',
            result: undefined,
            steps: 1,
            steps_taken: AGENT_RUN.steps_taken.slice(0, 1),
          }
        : { ...AGENT_RUN, id: run[1] },
    );
  if (path === '/agent/threads' && method === 'GET') {
    const { messages: _turns, ...summary } = AGENT_THREAD;
    return json({ threads: [summary], has_more: false });
  }
  const thread = /^\/agent\/threads\/([^/]+)$/.exec(path);
  if (thread && method === 'DELETE') return json({ ok: true });
  if (thread && method === 'GET') return json({ ...AGENT_THREAD, id: thread[1] });
  if (path === '/chat/completions' && method === 'POST')
    return json({
      ...CHAT_COMPLETION,
      agent: {
        ...CHAT_COMPLETION.agent,
        computer_id: (body as { computer_id?: string })?.computer_id ?? 'vm-1',
      },
    });
  if (path.endsWith('/files/uploads'))
    return json(
      method === 'DELETE'
        ? { ok: true }
        : {
            path: query.get('path'),
            upload_id: query.get('upload_id'),
            offset: Number(query.get('size') ?? 3),
            size: Number(query.get('size') ?? 3),
            complete: true,
          },
    );
  if (path.endsWith('/files/list') && method === 'GET')
    return json({
      path: query.get('path'),
      entries: [
        { name: 'résumé final.txt', type: 'file', size_bytes: 12 },
        { name: 'link', type: 'symlink' },
      ],
      truncated: false,
      skipped: 0,
    });
  if (/^\/computers\/[^/]+\/activities$/.test(path) && method === 'GET')
    return json({ ...ACTIVITY_PAGE, items: [{ ...ACTIVITY, computer_id: computerID }] });
  if (/^\/computers\/[^/]+\/activities\/act_[a-f0-9]{32}\/results$/.test(path) && method === 'GET')
    return json({ ...ACTIVITY_RESULTS, activity_id: path.split('/')[4] });
  if (/^\/computers\/[^/]+\/activities\/act_[a-f0-9]{32}$/.test(path) && method === 'GET')
    return json({ ...ACTIVITY, computer_id: computerID, activity_id: path.split('/')[4] });
  if (path.endsWith('/signals') && method === 'GET')
    return json({
      ...SIGNAL_PAGE,
      computer: computerID,
      from: query.get('since') || SIGNAL_PAGE.cursor,
      baseline: !query.get('since'),
    });
  if (path.endsWith('/screenshot')) {
    // A one-pixel PNG, so the image content the tool builds is a real image.
    return new Response(Buffer.from(PNG_1PX, 'base64'), {
      headers: {
        'Content-Type': 'image/png',
        ...(query.has('capture')
          ? { 'X-GC-Capture': query.get('capture')!, 'X-GC-Capture-Size': '1x1' }
          : {}),
      },
    });
  }
  if (path.endsWith('/agent')) {
    return new Response(AGENT_STREAM, { headers: { 'Content-Type': 'text/event-stream' } });
  }
  if (path.endsWith('/files')) {
    if (method === 'PUT') return json({ path: '/home/user/a.txt', bytes: 5 });
    // Served as the platform serves it — a window, with the headers that say
    // which one. A stub that answered 200 with the whole body whatever the
    // Range said would let every paging bug through, since read_file's own
    // reading of a response is the thing under test.
    return download('hello', headers.range);
  }
  // Output as base64, the way the platform now sends it (OPL-4542). A fixture
  // still holding plain `stdout` would let a server that never decodes pass —
  // and against a current daemon that server reads every command as empty.
  const executionId = 'exec_0123456789abcdef0123456789abcdef';
  if (path.endsWith(`/executions/${executionId}/retained-output`))
    return json(RETAINED_MANIFEST, 201);
  if (path.endsWith(`/results/${RETAINED_ID}`))
    return method === 'DELETE' ? new Response(null, { status: 204 }) : json(RETAINED_MANIFEST);
  if (path.endsWith(`/results/${RETAINED_ID}/output`)) {
    const offset = query.get('offset') ?? '0';
    return new Response(null, {
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Length': '0',
        'X-Result-Offset': offset,
        'X-Result-Next-Offset': offset,
        'X-Result-EOF': 'true',
      },
    });
  }
  if (path.endsWith('/artifacts') && method === 'POST') return json(ARTIFACT_MANIFEST, 201);
  if (path.endsWith('/artifacts') && method === 'GET') return json(ARTIFACT_LISTING);
  if (/^\/computers\/[^/]+\/results$/.test(path) && method === 'GET') return json(RESULT_LISTING);
  if (path.endsWith(`/artifacts/${ARTIFACT_ID}`))
    return method === 'DELETE' ? new Response(null, { status: 204 }) : json(ARTIFACT_MANIFEST);
  if (path.endsWith(`/artifacts/${ARTIFACT_ID}/download`))
    return new Response(ARTIFACT_BYTES, {
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(ARTIFACT_BYTES.length),
      },
    });
  if (path.endsWith(`/executions/${executionId}/output`))
    return json({
      execution_id: executionId,
      stdout_b64: '',
      stderr_b64: '',
      stdout_offset: Number(query.get('stdout_offset')),
      stderr_offset: Number(query.get('stderr_offset')),
      stdout_more: false,
      stderr_more: false,
      diagnostic_b64: '',
      diagnostic_truncated: false,
    });
  if (path.endsWith(`/executions/${executionId}`))
    return json({
      execution_id: executionId,
      computer_id: 'vm-1',
      pid: 4242,
      status: 'running',
      started_at: '2026-09-15T12:00:00Z',
      output_source: 'volatile_guest_files',
    });
  if (path.endsWith('/exec')) {
    return json({
      exit_code: 0,
      stdout_b64: b64('ok\n'),
      stderr_b64: '',
      timed_out: false,
      pid: 4242,
    });
  }
  if (/\/exec\/\d+$/.test(path)) {
    return json({
      pid: 4242,
      running: false,
      exited: true,
      exit_code: 0,
      stdout_b64: b64('done\n'),
      stdout_offset: 5,
    });
  }
  // A batch that asked for the screen after it (OPL-7285) gets the platform's
  // batch answer with a one-pixel PNG, and its capture, in the answer.
  if (path.endsWith('/input') && query.get('screenshot') === '1') {
    return json({
      ok: true,
      completed: 1,
      results: [{ ok: true }],
      screenshot: {
        media_type: query.get('format') === 'jpeg' ? 'image/jpeg' : 'image/png',
        data: PNG_1PX,
        capture: '0123456789abcdef',
        capture_size: '1x1',
      },
    });
  }
  // An input call that asked for the desktop afterwards (OPL-5472) gets it, in
  // the platform's shape; one that did not gets the plain ack.
  if (path.endsWith('/input') && query.get('context') === '1') {
    const window = {
      id: '0x2600003',
      title: 'T',
      class: 'Xfce4-terminal',
      focused: true,
      visible: true,
    };
    return json({ ok: true, context: { windows: [window], focused: window } });
  }
  if (path.endsWith('/input')) return json({ ok: true, x: 1, y: 2, known: true });
  // Both verbs on one path, told apart by the method: the read answers text and
  // the write answers an ack, and a stub giving both one shape would let a tool
  // that reads the wrong field pass.
  if (path.endsWith('/clipboard')) {
    return json(method === 'GET' ? { text: 'on the clipboard' } : { ok: true });
  }
  if (path.endsWith('/windows')) {
    return json({ windows: [{ id: '0x2600003', title: 'T', class: 'Xfce4-terminal' }] });
  }
  if (/\/windows\/[^/]+$/.test(path))
    return json({ ok: true, window: { id: '0x2600003', x: 305 } });
  if (path.endsWith('/schedule')) return json({ enabled: true, hour: 4, minute: 0, tz: 'UTC' });
  // The account's policy, every switch off: snapshot_schedule reads it beside an
  // enabled schedule.
  if (path === '/account/policy' && method === 'GET')
    return json({
      disable_agent: false,
      disable_snapshot_schedules: false,
      require_mfa: false,
      locked_by_operator: [],
      pending: {},
    });
  if (path === '/templates/schema') return json({ $id: `${BASE}/templates/schema` });
  if (path === '/templates/validate') return json(TEMPLATE_CHECK);
  if (path === '/builds/bld-1/events') {
    return new Response(BUILD_STREAM, { headers: { 'Content-Type': 'text/event-stream' } });
  }
  if (path.endsWith('/progress')) return json(BUILD_PROGRESS);
  if (path === '/builds')
    return json(method === 'GET' ? [TEMPLATE_BUILD] : TEMPLATE_BUILD, method === 'GET' ? 200 : 202);
  if (/^\/builds\/[^/]+$/.test(path)) return json(TEMPLATE_BUILD);
  if (/^\/builds\/[^/]+\/cancel$/.test(path) && method === 'POST')
    return json({ ...TEMPLATE_BUILD, status: 'running' }, 202);
  // The store's ref route is THREE segments and is therefore not `/templates`.
  // DELETE and GET answer different shapes, which is the point: a retire has no
  // document left to hand back.
  if (/^\/templates\/[^/]+\/[^/]+$/.test(path)) {
    return json(method === 'DELETE' ? RETIRED_TEMPLATES : PUBLISHED_TEMPLATE);
  }
  // A publish is a POST to the collection and answers with the one template it
  // stored, the same way the snapshot POST below does.
  if (path.endsWith('/templates')) {
    return method === 'GET'
      ? json([{ name: 'base', os: 'linux', cpu: 2 }])
      : json(PUBLISHED_TEMPLATE, 201);
  }
  if (path.endsWith('/sizes'))
    return json([
      {
        id: 'small',
        label: 'Small',
        template: 'base',
        cpu: 2,
        ram_mb: 2048,
        disk_gb: 20,
        allowed: true,
        cheapest_plan: 'solo',
      },
    ]);
  // Three different answers behind one suffix, and they are worth keeping
  // apart. GET /snapshots is the account's list; GET computers/:id/snapshots is
  // that computer's HOLDINGS — a count, a total and a fingerprint, never the
  // snapshots themselves; POST there captures one. A stub that answered all
  // three alike would let a tool reading the wrong shape pass.
  // Before the computer routes, and `/moves` before `/move` would be a clash if
  // either were a prefix of the other — they are not, and the two are kept
  // adjacent so that stays visible.
  if (path === '/account' && method === 'GET') return json(ACCOUNT_QUOTA);
  if (path === '/account/audit' && method === 'GET') return json(AUDIT_LOG_PAGE);
  if (path === '/usage') return json(USAGE);
  if (path === '/credits' && method === 'GET') return json(credits);
  if (path === '/retention') return json(RETENTION);
  // The webhooks resource (OPL-4306). The two answers that carry the secret
  // are the create and the rotate, and only those; the test is a 202 with a
  // queued delivery, the way the platform answers it.
  if (path === '/webhooks')
    return json(method === 'GET' ? [WEBHOOK] : WEBHOOK_CREATED, method === 'GET' ? 200 : 201);
  if (path.startsWith('/webhooks/')) {
    if (path.endsWith('/rotate')) return json(WEBHOOK_CREATED);
    if (path.endsWith('/test'))
      return json(
        {
          ...WEBHOOK_DELIVERY,
          event_type: 'webhook.test',
          computer: '',
          state: 'pending',
          attempts: 0,
          last_status: null,
          delivered_at: null,
        },
        202,
      );
    if (path.endsWith('/deliveries')) return json([WEBHOOK_DELIVERY]);
    return json(method === 'DELETE' ? { ok: true } : WEBHOOK);
  }
  // SSH: the caller's keys (201 on an add, an ack on a remove), and one
  // computer's setting, which a read and a write both answer in full.
  if (path === '/operations') return json({ operations: [OPERATION], next_cursor: null });
  if (path.startsWith('/operations/')) return json(OPERATION);
  if (path === '/whoami') return json(WHOAMI);
  if (path === '/api-keys') return json([API_KEY]);
  // A create is a 201 and the workspace; a delete is the ack with the count of
  // keys it revoked (OPL-5473).
  if (path === '/workspaces')
    return json(method === 'GET' ? [WORKSPACE] : WORKSPACE, method === 'GET' ? 200 : 201);
  if (/^\/workspaces\/[^/]+\/members$/.test(path)) return json([WORKSPACE_MEMBER]);
  if (/^\/workspaces\/[^/]+$/.test(path))
    return json(method === 'DELETE' ? { ok: true, revoked_keys: 2 } : WORKSPACE);
  if (path === '/ssh-keys')
    return json(method === 'GET' ? [SSH_KEY] : SSH_KEY, method === 'GET' ? 200 : 201);
  if (path === '/ssh-keys/challenge' && method === 'POST') return json(SSH_KEY_CHALLENGE, 201);
  if (path.startsWith('/ssh-keys/')) return json({ ok: true });
  // The computer is the one in the path and a write answers what it was sent,
  // so a tool that ignored either would be caught rather than echoed a fixture.
  // A PUT that did not send a boolean `enabled` gets an answer no tool may
  // accept as a setting, so dropping the body fails whichever way it was asked.
  const ssh = /^\/computers\/([^/]+)\/ssh$/.exec(path);
  if (ssh) {
    const sent = (body as { enabled?: unknown } | undefined)?.enabled;
    if (method === 'PUT' && typeof sent !== 'boolean')
      return json({ error: 'enabled must be true or false' });
    return json({
      ...SSH_SETTING,
      computer: decodeURIComponent(ssh[1]),
      enabled: method === 'PUT' ? sent : SSH_SETTING.enabled,
    });
  }
  // The guest-token switch (OPL-6715). A PUT answers what it was sent, and
  // turning it off revokes what the computer held; a PUT without a boolean
  // `enabled` gets the platform's 400.
  if (/^\/computers\/[^/]+\/guest-token$/.test(path)) {
    if (method === 'GET') return json(GUEST_TOKEN_SETTING);
    const sent = (body as { enabled?: unknown } | undefined)?.enabled;
    if (typeof sent !== 'boolean') return json({ error: 'enabled must be a boolean' }, 400);
    return json({
      ...GUEST_TOKEN_SETTING,
      enabled: sent,
      active_tokens: sent ? GUEST_TOKEN_SETTING.active_tokens : 0,
      revoked: sent ? 0 : GUEST_TOKEN_SETTING.active_tokens,
    });
  }
  // Public URLs (platform OPL-3753). A create or an update answers what it was
  // sent, so a tool that dropped a field would be caught rather than echoed a
  // fixture; a delete is the ack.
  const publicUrls = /^\/computers\/[^/]+\/public-urls(?:\/([^/]+))?$/.exec(path);
  if (publicUrls) {
    const sent = (body ?? {}) as { port?: number; label?: string; access?: string };
    if (!publicUrls[1] && method === 'GET')
      return json({
        enabled: true,
        base_domain: 'mandala.dev',
        limit: 2,
        public_urls: [PUBLIC_URL],
      });
    if (method === 'DELETE') return json({ ok: true });
    const label = sent.label ?? PUBLIC_URL.label;
    return json(
      {
        ...PUBLIC_URL,
        ...(publicUrls[1] ? { id: decodeURIComponent(publicUrls[1]) } : {}),
        label,
        hostname: `${label}.mandala.dev`,
        url: `https://${label}.mandala.dev`,
        port: sent.port ?? PUBLIC_URL.port,
        access: sent.access ?? PUBLIC_URL.access,
      },
      method === 'POST' ? 201 : 200,
    );
  }
  // The credential gateway (OPL-6246). A create answers what it was sent, so
  // a tool that dropped or changed a field is caught; a delete is the ack.
  const gateway = /^\/computers\/([^/]+)\/credential-gateway(?:\/([^/]+))?$/.exec(path);
  if (gateway) {
    if (!gateway[2] && method === 'GET') return json({ bindings: [GATEWAY_BINDING] });
    if (method === 'DELETE') return json({ ok: true });
    const sent = (body ?? {}) as Record<string, unknown>;
    return json({ ...GATEWAY_BINDING, computer_id: decodeURIComponent(gateway[1]!), ...sent }, 201);
  }
  // The account's secret store. A create answers the name it was sent and a
  // replace a moved revision; neither ever carries the value it was sent, and a
  // workspace named on the request is the workspace answered.
  if (path === '/secrets' || /^\/secrets\/[^/]+$/.test(path)) {
    const sent = (body ?? {}) as { name?: unknown; workspace_id?: unknown };
    const workspace =
      (typeof sent.workspace_id === 'string' ? sent.workspace_id : null) ??
      query.get('workspace_id');
    const id = path === '/secrets' ? SECRET.id : decodeURIComponent(path.slice('/secrets/'.length));
    if (path === '/secrets' && method === 'GET')
      return json({ ...SECRET_LIST, secrets: [{ ...SECRET, workspace_id: workspace }] });
    if (path === '/secrets')
      return json(
        {
          ...SECRET,
          name: typeof sent.name === 'string' ? sent.name : SECRET.name,
          workspace_id: workspace,
        },
        201,
      );
    if (method === 'DELETE') return json({ ok: true });
    if (method === 'PUT')
      return json({
        ...SECRET,
        id,
        workspace_id: workspace,
        revision_id: 'csr-0123456789abcdef01234599',
        updated_at: '2026-09-24T10:00:00Z',
      });
    return json({ ...SECRET, id, workspace_id: workspace });
  }
  // Secret bindings. A write answers what it was sent, pinned at a revision
  // (the one it named, or a fixed "latest"), one version on from the read; a
  // PUT without a `secrets` list gets an answer no tool may read as bindings.
  if (/^\/computers\/[^/]+\/secrets$/.test(path)) {
    if (method !== 'PUT') return json(SECRET_BINDINGS);
    const sent = (body as { secrets?: unknown } | undefined)?.secrets;
    if (!Array.isArray(sent)) return json({ error: '`secrets` is required' });
    return json({
      secrets: sent.map(
        (b: { secret_id: string; env?: string; file?: string; revision_id?: string }) => ({
          secret_id: b.secret_id,
          ...(b.env === undefined ? {} : { env: b.env }),
          ...(b.file === undefined ? {} : { file: b.file }),
          revision_id: b.revision_id ?? 'csr-latest000000000000000000',
        }),
      ),
      version: SECRET_BINDINGS.version + 1,
    });
  }
  if (path === '/moves') return json({ moves: [MOVE_DONE] });
  if (path.endsWith('/move')) return json(MOVE_STARTED, 202);
  // A deletion is accepted, not done: 202 with the row that goes when the work
  // finishes, and the listing stops carrying it from then on. Two segments
  // exactly, so `/snapshots/:id/restore` and `/snapshots/:id/clone` are not this.
  if (method === 'DELETE' && /^\/snapshots\/[^/]+$/.test(path)) {
    const id = path.slice('/snapshots/'.length);
    deleted.add(decodeURIComponent(id));
    return json({ ...SNAPSHOT, id: decodeURIComponent(id) }, 202);
  }
  if (path === '/snapshots') return json(deleted.has(SNAPSHOT.id) ? [] : [SNAPSHOT]);
  if (path.endsWith('/snapshots')) {
    return method === 'GET' ? json(HOLDINGS) : json(CAPTURING_SNAPSHOT, 202);
  }
  if (path.endsWith('/computers'))
    return json(
      method === 'GET'
        ? [{ ...COMPUTER, status, running_ram_mb: runningRamFor(status) }]
        : { ...COMPUTER, running_ram_mb: runningRamFor(COMPUTER.status), ...endTimeFor(body) },
    );
  // The four power actions answer the platform's Ack and not a computer record
  // (the API reference documents an Ack response for each). The catch-all below answered a
  // record for them, so the server's formatting of the real answer — a
  // computer with no name, id or status — was never seen here (OPL-3914).
  if (/\/computers\/[^/]+\/(start|stop|suspend|restart)$/.test(path)) return json({ ok: true });
  // Before the catch-all, which answers COMPUTER for every id there is.
  if (method === 'PUT' && /^\/computers\/[^/]+\/workspace$/.test(path)) {
    return json({
      computer: {
        ...COMPUTER,
        id: computerID,
        workspace_id: (body as { workspace_id: string | null }).workspace_id,
      },
    });
  }
  if (path === '/computers/vm-bridged') return json(BRIDGED_COMPUTER);
  // A delete answers the platform's DeleteResult, not a computer record: a
  // plain delete `{ok, snapshots_deleted}`, and a purge says `computer_deleted`
  // and what the purge did. A tool that reads deletion off any 2xx would pass
  // against a record; it must not against this (OPL-5975).
  if (method === 'DELETE' && /^\/computers\/[^/]+$/.test(path)) {
    return json(
      query.get('snapshots') === 'delete'
        ? {
            ok: true,
            computer_deleted: true,
            snapshots_deleted: 2,
            purge: {
              selected: 2,
              confirmed: 2,
              queued: 0,
              failed: 0,
              unknown: 0,
              remaining: 0,
              unselected: 0,
              complete: true,
            },
          }
        : { ok: true, snapshots_deleted: 0 },
    );
  }
  return json({
    ...COMPUTER,
    status,
    running_ram_mb: runningRamFor(status),
    ...(method === 'PATCH' ? endTimeFor(body) : {}),
  });
}

/**
 * The end time a create or update asked for, as the platform answers it: an
 * `ends_at` once one is set, and none when it was cleared or never asked for.
 */
function endTimeFor(body: unknown): { ends_at?: string } {
  const b = (body ?? {}) as { ends_at?: unknown; ends_in_hours?: unknown };
  if (typeof b.ends_at === 'string') return { ends_at: b.ends_at };
  if (typeof b.ends_in_hours === 'number')
    return {
      ends_at: new Date(Math.floor((Date.now() + b.ends_in_hours * 3_600_000) / 1000) * 1000)
        .toISOString()
        .replace('.000Z', 'Z'),
    };
  return {};
}

/**
 * A file download, answering a `Range` the way the platform's does.
 *
 * 206 with a `Content-Range` for a range that names a byte the file has, 416
 * with `bytes *\/<size>` for one that does not, 200 for a request without a
 * range. The window is trimmed rather than refused when it runs past the end,
 * because that is the behaviour a caller has to be able to survive — see
 * the platform's own guest-file path resolution.
 */
export function download(content: string | Uint8Array, range?: string): Response {
  const body = typeof content === 'string' ? Buffer.from(content) : Buffer.from(content);
  const headers: Record<string, string> = {
    'Content-Type': 'text/plain',
    'Content-Disposition': 'attachment; filename="a.txt"',
    'Accept-Ranges': 'bytes',
  };
  const m = range ? /^bytes=(\d+)-(\d*)$/.exec(range.trim()) : null;
  if (!m) {
    return new Response(body, {
      headers: { ...headers, 'Content-Length': String(body.length) },
    });
  }
  const start = Number(m[1]);
  if (start >= body.length) {
    return new Response(
      JSON.stringify({ error: `that range is outside the file, which is ${body.length} bytes` }),
      {
        status: 416,
        headers: {
          'Content-Type': 'application/json',
          'Accept-Ranges': 'bytes',
          'Content-Range': `bytes */${body.length}`,
        },
      },
    );
  }
  const asked = m[2] === '' ? body.length - 1 : Number(m[2]);
  const end = Math.min(asked, body.length - 1);
  const window = body.subarray(start, end + 1);
  return new Response(window, {
    status: 206,
    headers: {
      ...headers,
      'Content-Length': String(window.length),
      'Content-Range': `bytes ${start}-${end}/${body.length}`,
    },
  });
}

const PNG_1PX =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

/**
 * A stand-in for the platform's event socket (OPL-3785).
 *
 * The one part of this server that is not `fetch`, so it is the one part
 * `installFakePlatform` cannot answer for: a websocket is not a request, and
 * replacing the global would not see it. Frames are pushed by the test rather
 * than scripted here, because what these tests are about is what the server
 * does BETWEEN frames — the order they arrive in is the fixture.
 */
export class FakeSocket {
  readonly url: string;
  closed = false;
  /**
   * Whether this connection has sent its opening frame.
   *
   * Exposed because a nomination REOPENS the socket, so a test that drives
   * frames onto "the newest socket" has to know that the newest one has
   * greeted — otherwise it races the factory's own `setTimeout` and delivers
   * an event to a connection the server has not been introduced to yet.
   */
  greeted = false;
  readonly #listeners = new Map<string, Set<(ev?: unknown) => void>>();

  constructor(url: string) {
    this.url = url;
  }

  /** The `since` this connection asked to resume from, if any. */
  get since(): string | null {
    return new URL(this.url).searchParams.get('since');
  }

  /** The trees this connection nominated, in the order it wrote them. */
  get watches(): string[] {
    return new URL(this.url).searchParams.getAll('watch');
  }

  // The overloads the server's structural `EventSocket` asks for, over one
  // implementation. Without them this class is not assignable to it, and the
  // seam the whole file exists to fill does not typecheck.
  addEventListener(type: 'open', fn: () => void): void;
  addEventListener(type: 'message', fn: (ev: { data: unknown }) => void): void;
  addEventListener(type: 'error', fn: () => void): void;
  addEventListener(type: 'close', fn: () => void): void;
  addEventListener(type: string, fn: (ev: never) => void): void {
    const set = this.#listeners.get(type) ?? new Set();
    set.add(fn as (ev?: unknown) => void);
    this.#listeners.set(type, set);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.#fire('close');
  }

  /** The handshake completing, which is not the opening frame. */
  open(): void {
    this.#fire('open');
  }

  /** One text frame, as the platform writes them. */
  send(frame: unknown): void {
    this.#fire('message', { data: JSON.stringify(frame) });
  }

  /** A refused upgrade: an error with nothing readable on it, then a close. */
  fail(): void {
    this.#fire('error');
    this.close();
  }

  #fire(type: string, ev?: unknown): void {
    for (const fn of this.#listeners.get(type) ?? []) fn(ev);
  }
}

/** The opening frame a computer with a working guest watcher sends. */
export const HELLO = {
  type: 'hello',
  computer: 'vm-1',
  cursor: 'cur-0',
  ready: true,
  events: [
    'window.opened',
    'window.closed',
    'window.focused',
    'window.blurred',
    'clipboard.changed',
    // On every Linux computer with a terminal channel, including the images too
    // old to carry the X bindings the desktop watcher needs — which is the
    // third case in the platform's capability list (OPL-3927). The default
    // fixture is a fully capable computer, so it has both halves.
    'file.changed',
    'process.exited',
    'computer.ready',
    'computer.idle',
    'computer.started',
    'computer.stopped',
    'computer.suspended',
  ],
  windows: [],
};

/**
 * A socket factory that hands back sockets the test can drive.
 *
 * `hello` is sent on a turn of the event loop rather than inside the factory,
 * because the server attaches its listeners after the factory returns — a frame
 * delivered synchronously would arrive before anything was listening, which is
 * a race no real socket can produce and every test would then be written around.
 */
export function fakeEvents(
  hello: Record<string, unknown> | null = {},
  /**
   * Whether a nominated tree comes back already armed.
   *
   * `true` by default because that is the shape most tests are not about — a
   * tree somebody has watched before, which the host reports as live in the
   * opening frame with no event to follow. The arming path is its own fixture:
   * pass `false` and drive `{watch, armed: true}` onto the socket by hand,
   * which is what the guest actually does.
   */
  armed = true,
) {
  const sockets: FakeSocket[] = [];
  const factory = (url: string) => {
    const socket = new FakeSocket(url);
    sockets.push(socket);
    if (hello !== null) {
      setTimeout(() => {
        if (socket.closed) return;
        socket.open();
        // Echoed back the way the host echoes it: `watching` is ABSENT when
        // nothing was nominated, and present as `{path, armed}` when something
        // was. A fake that always sent the field would hide the case this
        // server has to tell apart — a host that ignored the nomination.
        const watches = socket.watches;
        const watching = watches.length
          ? { watching: watches.map((path) => ({ path, armed })) }
          : {};
        socket.send({ ...HELLO, ...watching, ...hello });
        socket.greeted = true;
      }, 0);
    }
    return socket;
  };
  return {
    factory,
    sockets,
    /** The connection now open — the newest, since each replaces the last. */
    last: () => sockets[sockets.length - 1],
  };
}

/** A connected client and server pair over an in-memory transport. */
export async function connect(cfg: Partial<ServerConfig> = {}) {
  const server = createServer({
    apiKey: 'com_test',
    baseUrl: BASE,
    computerId: 'vm-1',
    ...cfg,
    // After the spread, not before it: `{webSocket: undefined}` is what a
    // caller who did not mention sockets passes, and it would otherwise
    // overwrite this with nothing and send every test at undici.
    webSocket: cfg.webSocket ?? fakeEvents().factory,
  });
  const client = new Client({ name: 'test', version: '0' });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  return {
    client,
    server,
    call: (name: string, args: Record<string, unknown> = {}) =>
      client.callTool({ name, arguments: args }) as Promise<CallToolResult>,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

/** One page of `GET /account/audit`, as the platform answers it. */
export const AUDIT_LOG_PAGE = {
  entries: [
    {
      id: 'aud_1042',
      time: '2026-12-08T14:03:11.204Z',
      action: 'computer.start',
      target: 'vm-3f9a1c2e',
      result: 'ok',
      actor: {
        type: 'user',
        id: 'usr-6b1e0c4d8a2f9e73',
        email: 'dev@example.com',
        role: 'member',
        via: 'api-key',
        key_id: 'key-8c2d4e6f0a1b',
        operator: null,
        ip: '203.0.113.24',
      },
      detail: null,
    },
  ],
  next_cursor: null,
  complete: true,
  gaps: [],
  retention_days: 90,
};

/** Synthetic public account quota report; partial variants are tested separately. */
export const ACCOUNT_QUOTA = {
  scope: 'account',
  advisory: true,
  observed_at: '2026-09-16T12:00:00.000Z',
  plan: { id: 'starter', label: 'Starter' },
  limits: {
    max_computers: 5,
    vcpu_pool: 16,
    ram_pool_mb: 32768,
    disk_pool_gb: 200,
    snapshot_storage_bytes: 107374182400,
  },
  per_computer: { max_vcpu: 8, max_ram_mb: 16384, max_disk_gb: 100 },
  capabilities: { windows: false, macos: false },
  complete: { computers: true, snapshots: true },
  usage: {
    kept_computers: 2,
    configured_vcpu: 6,
    configured_disk_gb: 60,
    running_or_reserved_computers: 1,
    running_or_reserved_vcpu: 2,
    running_or_reserved_ram_mb: 4096,
    snapshot_storage_bytes: 1073741825,
  },
  remaining: {
    kept_computers: 3,
    configured_vcpu: 10,
    configured_disk_gb: 140,
    running_or_reserved_ram_mb: 28672,
    snapshot_storage_bytes: 106300440575,
  },
};
