import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { idempotencyHeaders, idempotencyKeyFor } from '../api.js';
import {
  APIError,
  CancelledError,
  ConflictError,
  isTransientForPoll,
  MoveRequiredError,
  NotFoundError,
  suspendNotStarted,
} from '../errors.js';
import {
  type Computer,
  describe,
  errorLine,
  failed,
  guarded,
  incompleteWarning,
  json,
  nothingAdmitted,
  operationClause,
  operationIdOf,
  refused,
  said,
  secretsOnTheirWay,
  unwrapComputer,
  withErrorMetadata,
  withoutCredentials,
} from '../format.js';
import { EXPIRING_KEY_NO_DESKTOP, keyExpires } from '../key-expiry.js';
import * as P from '../paths.js';
import { heartbeat, POLL_MS, pollDelay, rampDelay, sleep } from '../poll.js';
import {
  buildIdempotencyKeyArg,
  idempotencyKeyArg,
  keyedFailure,
  restartIdempotencyKeyArg,
} from './operations.js';
import { profileDefault, scopeDefault } from './scope.js';
import { FILES_DIR, MACOS_FILES_DIR, secretBindingsSchema } from './secrets.js';
import type { Registrar } from './types.js';

/**
 * A workspace id a create or a listing names (platform OPL-5543): refused
 * here when the platform would refuse it, empty or with spaces around it.
 */
const workspaceIdString = z
  .string()
  .refine(
    (v) => v !== '' && v.trim() === v,
    'workspace_id must not be empty or have spaces around it',
  );

const idArg = {
  computer_id: z
    .string()
    .optional()
    .describe('Which computer. Defaults to the one selected with use_computer.'),
};

/**
 * A browser proxy as the tools take it: checked for shape only. Which schemes,
 * hosts and bypass entries are accepted is the platform's rule and is growing,
 * so a value it refuses comes back as its own 400 sentence rather than a copy
 * of the rule here that would refuse what it has since learned to accept.
 * Strict, as a secret binding is: a misspelt `bypass` dropped would send the
 * browsers through the proxy for every host the caller meant to exempt. The
 * credentials id is checked here because its form is an id's, not a rule that
 * grows, and because a setting replaced whole without it loses the credentials.
 */
const browserProxySchema = z.strictObject({
  server: z
    .string()
    .refine((v) => v.trim().length > 0, 'server must not be blank')
    .describe(
      'The proxy URL, e.g. "http://proxy.example.com:3128" or "socks5://127.0.0.1:1080". The platform says which schemes and hosts it accepts, and refuses anything else with a sentence naming why.',
    ),
  bypass: z
    .array(z.string().refine((v) => v.trim().length > 0, 'a bypass entry must not be blank'))
    .optional()
    .describe(
      'Hosts the browsers reach directly: "example.com", "*.example.com", an address or a range such as "192.0.2.0/24", or "<local>" for names with no dot.',
    ),
  credentials_secret_id: z
    .string()
    .regex(/^csec-[0-9a-f]{16}$/, 'credentials_secret_id must be a secret id: csec- and 16 hex')
    .nullable()
    .optional()
    .describe(
      'For a proxy that asks for a username and password: the id (csec-…, from list_secrets) of a secret whose value is "user:password". The secret must be bound to the computer as a FILE ({secret_id, file} in its secrets, at create or with set_computer_secrets), or the platform refuses the setting; a computer\'s first secrets are bound while it is stopped, and while the proxy names the secret a rebind that drops that binding is refused. Only with an http:// proxy for now. The secret\'s user:password is sent to the proxy named in server, on every request the browsers make. Leaving it out (or null) means no credentials.',
    ),
});

const BROWSER_PROXY_ABOUT =
  "Sends the computer's browsers (Chromium, Chrome, Firefox) through a proxy; nothing else on it uses the proxy, so exec and a terminal go out directly. Linux only.";

/**
 * An egress proxy as the tools take it, checked for shape only, as the browser
 * proxy is. Strict: `bypass` copied over from a browser proxy has no meaning
 * here, and a proxy that silently covered the hosts a caller meant to leave out
 * is worse than a refusal naming the key.
 */
const egressProxySchema = z.strictObject({
  server: z
    .string()
    .refine((v) => v.trim().length > 0, 'server must not be blank')
    .describe(
      'The proxy URL with an explicit port: "http://host:port" (a proxy that takes CONNECT), "https://host:port" (the same, spoken to over TLS) or "socks5://host:port". Never a username or password in it — name a secret in credentials_secret_id instead. The platform says which hosts it accepts, and refuses anything else with a sentence naming why.',
    ),
  credentials_secret_id: z
    .string()
    .regex(/^csec-[0-9a-f]{16}$/, 'credentials_secret_id must be a secret id: csec- and 16 hex')
    .nullable()
    .optional()
    .describe(
      'For a proxy that asks for a username and password: the id (csec-…, from list_secrets) of a secret whose value is "user:password". It is NOT bound to the computer and the computer never receives it — do not add it to the computer\'s secrets: the computer\'s host holds the value and signs in to the proxy for it. With http:// and socks5:// the credentials cross the network in clear text, so prefer https:// when naming them. Leaving it out (or null) means no credentials.',
    ),
});

const EGRESS_PROXY_ABOUT =
  "Sends ALL of the computer's outbound TCP through a proxy — exec, terminals, package managers and browsers alike — taken on its host, so nothing inside the computer can opt out. There is no bypass list. It FAILS CLOSED: when the proxy is down or refuses, or its credentials have not reached the host yet (get_computer then says its egress proxy is waiting for credentials), the connection fails and nothing is sent directly. UDP to the internet and ICMP are dropped (QUIC falls back to TCP; NTP and other UDP stop working). DNS lookups are NOT proxied; they go to the platform's resolver. Connections open through the proxy are closed when the setting changes. A host that cannot take it yet — or cannot take an https:// one, or one naming credentials — answers 409 with reason unsupported; one that cannot put it into effect now answers 503, and nothing is changed unless that error says the new setting was stored.";

/**
 * An end time (platform: a one-shot stop at a set time). Checked here for shape
 * only; how near and how far it may be are the platform's rules.
 */
const endsAtArg = z
  .string()
  .refine(
    (v) => v.trim().length > 0 && !Number.isNaN(Date.parse(v)),
    'ends_at must be an RFC 3339 time, e.g. 2026-11-01T18:00:00Z',
  );
const endsInHoursArg = z.number().positive();

const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/i;
const HOUR_MS = 3_600_000;

/**
 * When a request carrying an end time was sent and answered, for checking a
 * relative one. `sentAt` and `answeredAt` are this machine's wall clock;
 * `durationMs` is the same span from a monotonic clock; `serverDate` is the
 * answer's `Date` header, the platform's own now, when it sent a usable one.
 */
export type EndTimeTiming = {
  sentAt: number;
  answeredAt: number;
  durationMs: number;
  serverDate?: number;
  replayed?: boolean;
};

const MINUTE_MS = 60_000;

/**
 * What is wrong with the end time an answer carries, given what was asked, or
 * undefined when it is the one asked for. Checked by VALUE, not presence: a
 * platform that ignored the field may still carry an earlier end time, and
 * that is as unapplied as none.
 *
 * - `ends_at`: the answer must name the same instant, to the second (the
 *   platform keeps whole seconds), within a second either way.
 * - `ends_in_hours`: the platform counts from its own clock, between the
 *   request's arrival and the `Date` it stamps on the answer, in whole
 *   seconds. With that header the window is [Date + hours − request duration
 *   − 2 s, Date + hours + 2 s]; this machine's clock does not enter into it.
 *   Without one, this machine's send and answer times bound it, widened by
 *   ten minutes either way for a clock that is off — too wide to confirm it,
 *   which the caller reports.
 *   A replayed answer (same idempotency key, answered from the platform's
 *   store) was counted from the first request, so only the upper bound is
 *   checked for it; an absolute `ends_at` is checked exactly either way.
 * - `null` (clear): the answer must carry none.
 */
export function endTimeProblem(
  asked: { ends_at?: string | null; ends_in_hours?: number | null },
  returned: unknown,
  timing: EndTimeTiming,
): string | undefined {
  const clearing =
    asked.ends_at === null || (asked.ends_at === undefined && asked.ends_in_hours === null);
  const present = returned !== undefined && returned !== null && returned !== '';
  if (clearing) return present ? `the answer still carries ends_at ${String(returned)}` : undefined;
  if (!present) return 'the answer carries no ends_at';
  const at = typeof returned === 'string' && RFC3339.test(returned) ? Date.parse(returned) : NaN;
  if (Number.isNaN(at))
    return `the answer's ends_at ${JSON.stringify(returned)} is not a valid time`;
  if (typeof asked.ends_at === 'string') {
    const want = Math.floor(Date.parse(asked.ends_at) / 1000) * 1000;
    if (Math.abs(at - want) > 1000)
      return `the answer's ends_at ${returned} is not the ${asked.ends_at} asked for`;
    return undefined;
  }
  if (typeof asked.ends_in_hours === 'number') {
    const span = asked.ends_in_hours * HOUR_MS;
    const { serverDate } = timing;
    const [lower, upper] =
      serverDate !== undefined
        ? [serverDate + span - Math.max(0, timing.durationMs) - 2000, serverDate + span + 2000]
        : [
            timing.sentAt + span - 1000 - 10 * MINUTE_MS,
            timing.answeredAt + span + 70_000 + 10 * MINUTE_MS,
          ];
    // A replayed answer is the first request's, counted from when THAT one was
    // handled — some time before this one — so only the upper bound holds.
    if ((!timing.replayed && at < lower) || at > upper)
      return `the answer's ends_at ${returned} is not ${asked.ends_in_hours} hours from the request`;
  }
  return undefined;
}

/**
 * The end-time check for one answer: a problem (a tool error), or a note that
 * it could not be confirmed (a success that says so), or neither.
 *
 * A relative end time is unconfirmed on a replay — the stored answer was
 * counted from a request sent at some earlier time this server does not know,
 * so only its upper bound can be checked — and on an answer with no `Date`
 * header, whose window this machine's clock widens too far to tell.
 */
function checkEndTime(
  asked: { ends_at?: string | null; ends_in_hours?: number | null },
  returned: unknown,
  timing: EndTimeTiming,
): { problem?: string; unconfirmed?: string } {
  const problem = endTimeProblem(asked, returned, timing);
  if (problem || typeof asked.ends_in_hours !== 'number') return { problem };
  if (timing.replayed)
    return {
      unconfirmed: `END TIME UNCONFIRMED: this answer was a replay of an earlier request with the same idempotency_key, and its ends_at ${String(returned)} could only be checked to be no later than asked for, not against when that request was sent, so it may be an earlier end time left unchanged. Call get_computer and check ends_at before relying on it.`,
    };
  if (timing.serverDate === undefined)
    return {
      unconfirmed: `END TIME UNCONFIRMED: the answer carried no Date header, so its ends_at ${String(returned)} could only be checked against this machine's clock, within ten minutes either way. Call get_computer and check ends_at before relying on it.`,
    };
  return {};
}

const END_TIME_ABOUT =
  "When the computer stops by itself: at that time its host stops it, as stop_computer would, and its disk is kept; get_computer's ends_at says when, and is gone once it has fired or been cleared. It fires once. A host that cannot keep an end time answers 409 with reason unsupported.";

/**
 * The answer to a wait the caller ended.
 *
 * `refused`, not `said`: the wait never reached what it was told to wait for,
 * and a caller reading `isError` to decide whether the step worked would
 * otherwise be unable to tell a cancellation from a computer that came up.
 */
const cancelled = (id: string, last: string) =>
  refused(`Cancelled after waiting for ${id}; it was last seen ${last}. Nothing was changed.`);

/**
 * What a move looks like on the wire (OPL-3766).
 *
 * Mirrors the platform's `Move` schema, which mirrors its own move view
 * — deliberately not the whole row: `from_host` and `to_host` are recorded there
 * and never sent, because which machine a computer is on is the platform's
 * business and not a tenant's.
 */
type Move = {
  computer_id: string;
  state: string;
  detail?: string;
  /**
   * Whether the move is still running — `undefined` for a row that did not say.
   *
   * Optional because the rows are not validated field by field: `movesOf` keeps
   * any row with an id, so `live` is whatever arrived. Declared `boolean` it read
   * as a guarantee, and both readers were written against that guarantee — one of
   * them is a listing that painted a row with no flag as a move that had
   * finished.
   */
  live?: boolean;
  cpu?: number;
  ram_mb?: number;
  disk_gb?: number;
  started_at?: string;
  finished_at?: string;
  /**
   * The move's lifecycle operation (platform OPL-5055), on the 202 that
   * accepted it only — never on a row of GET /moves. Carried onto every answer
   * move_computer gives, so get_operation can read the outcome later.
   */
  operation_id?: string;
};

/**
 * The moves table, or `undefined` when the platform did not send one.
 *
 * An envelope without a `moves` array is not an account with no moves in it,
 * and that difference is the whole reason this returns `undefined` rather than
 * `[]`. Both callers below read emptiness as a fact about the account: one
 * reports a quiet account, the other concludes the computer was deleted and
 * stops watching a move that is still running. An unreadable body establishes
 * neither.
 */
const movesOf = (body: unknown): { moves: Move[]; dropped: number } | undefined => {
  const list = (body as { moves?: unknown } | null)?.moves;
  if (!Array.isArray(list)) return undefined;
  // Rows shape-checked, as list_computers and list_snapshots check theirs. Both
  // callers reach straight into a row — `m.computer_id`, and moveLine's field
  // reads — so a `null` in the array threw a TypeError. In the poll that throw
  // landed OUTSIDE the try/catch that exists to say "THE MOVE IS STILL
  // RUNNING", replacing the one sentence that stops a caller concluding a
  // multi-minute disk copy had failed.
  //
  // The COUNT comes back with them, and that is the half a bare filter would
  // get wrong. Both callers read an empty result as a fact about the account —
  // one reports a quiet account, the other concludes the computer was deleted
  // and stops watching a move that is still running — and a row this function
  // could not read establishes neither. Silently dropping it would trade a
  // TypeError for a confident wrong answer, which is the worse of the two.
  // An unreadable ENVELOPE is still `undefined`: a different fact, a different
  // answer, and the one the callers already handle.
  const moves = list.filter(
    (row): row is Move =>
      row !== null &&
      typeof row === 'object' &&
      !Array.isArray(row) &&
      typeof (row as { computer_id?: unknown }).computer_id === 'string' &&
      Boolean((row as { computer_id: string }).computer_id.trim()),
  );
  return { moves, dropped: list.length - moves.length };
};

/**
 * What arrived where a list was expected, for a refusal that names it.
 *
 * A list is called a list. `typeof []` is `'object'`, and the usage refusal is
 * reached BY an array — its guard rejects one explicitly — so without this it
 * reports a body that arrived as an "object where the totals object goes",
 * which is a contradiction in the sentence a model has to act on.
 */
const shapeOf = (v: unknown): string =>
  v === undefined ? 'no body at all' : v === null ? 'null' : Array.isArray(v) ? 'a list' : typeof v;

/**
 * The resize refusal that is an OFFER, turned into a next step (OPL-3775).
 *
 * The platform's own sentence first, because it is the one that says what will
 * not fit and what moving costs — written for whoever has to agree to it. What
 * this adds is the two things that sentence cannot know: that retrying is
 * pointless, and the name of the tool that takes the offer up.
 *
 * Both halves matter. Without the first, a model reads 409, reads "worth
 * retrying" in every other refusal it has met, and loops. Without the second it
 * has been told a way out exists and has nothing to call — which is the whole
 * defect this closes, and which is worse for a model than for a person, since a
 * person can go and look at the dashboard.
 */
const moveOffered = (id: string, err: MoveRequiredError) =>
  refused(
    err.movePossible
      ? `${err.message}\n\nThis does not clear by itself: retrying the same resize gets the same answer for ` +
          `as long as ${id} is on that host. move_computer applies exactly this size and moves the computer ` +
          `to a host in the region that can run it. Say what that costs before you call it — the computer's ` +
          `disk is copied to different hardware, and it has to be stopped first.`
      : `${err.message}\n\nThis does not clear by itself, and there is nothing to move to: no host in this ` +
          `region can run that size at all. Ask for less RAM.`,
  );

/** The size a move is applying, for a line a person can read. */
const moveShape = (m: Move) =>
  [m.cpu && `${m.cpu} vCPU`, m.ram_mb && `${m.ram_mb} MB RAM`, m.disk_gb && `${m.disk_gb} GB disk`]
    .filter(Boolean)
    .join(' · ') || 'no change';

/**
 * One row of list_moves, and the three things `live` can say rather than two.
 *
 * `live` is the flag this tool's own description tells a model to poll on, so
 * the one answer it must never give is a confident "not running" about a row
 * that did not say. A truthy test gave exactly that: a row whose flag was absent
 * or was not a boolean read as finished, and a caller polling for the move to end
 * stops there — while a disk is still being copied between two hosts, and while
 * the platform goes on refusing the next move on this account because this one
 * has not finished. The watch loop already treats an unreadable flag as a poll it
 * could not get an answer to; this is the same fact, said in a listing.
 */
const moveLine = (m: Move) => {
  const liveness =
    m.live === true
      ? ' (running)'
      : m.live === false
        ? ''
        : ' (LIVENESS UNKNOWN — this row did not say whether the move is still running, so do not read it as finished)';
  return `${m.computer_id}: ${m.state}${liveness} — ${moveShape(m)}${m.detail ? ` — ${m.detail}` : ''}`;
};

type Usage = {
  from?: string;
  to?: string;
  usage?: {
    run_hours?: number;
    vcpu_hours?: number;
    ram_gb_hours?: number;
    disk_gb_months?: number;
    snapshot_gb_months?: number;
  };
  degraded?: boolean;
  unmetered?: boolean;
};

/**
 * The sentence in front of a usage report, and the reason this tool does not
 * simply hand back the JSON the way list_sizes does.
 *
 * Two of these fields are caveats on every number beside them, and a model
 * reading a body top to bottom will act on `vcpu_hours` long before it reaches
 * `degraded`. Every figure is a sum across the hypervisors the account's
 * computers are on, so a host that did not contribute leaves a total that is
 * quietly too small rather than an obviously missing row — the one failure mode
 * a usage report must never present as fact. Saying it first is the difference
 * between a caveat that is present and a caveat that is read.
 *
 * The two are kept apart because their causes differ, and neither is certain to
 * clear: `degraded` is history that could not be read, which a later read may
 * recover, or that was written off, which stays missing; `unmetered` is a host
 * running a daemon older than the meter, which waiting never fixes.
 *
 * Keep cores, memory, disk and snapshots visible in the sentence rather than
 * only in the JSON. These are resource-use measurements, not invoice charges.
 * The storage hours/months pairs are the same integral in different units;
 * print one unit per dimension to avoid duplicating the line.
 *
 * Zeroes are printed rather than omitted, like every other figure here: an
 * account that ran nothing weighted by memory metered zero, and a clause that
 * disappears makes that indistinguishable from a platform that did not send the
 * figure at all — the distinction `get_usage` already refuses a missing totals
 * object in order to keep.
 */
const usageLine = (u: Usage): string => {
  const t = u.usage ?? {};
  const window = u.from && u.to ? `${u.from} to ${u.to}` : 'this billing period';
  const head =
    `${t.vcpu_hours ?? 0} vCPU-hours, ${t.ram_gb_hours ?? 0} GB-hours of RAM, ` +
    `${t.run_hours ?? 0} running hours, ${t.disk_gb_months ?? 0} GB-months of disk ` +
    `and ${t.snapshot_gb_months ?? 0} GB-months of snapshots over ${window}.`;
  const short = [
    u.degraded &&
      'some usage history could not be read or was written off (one retry may recover it; if this still says so, take the totals as short and do not keep retrying)',
    u.unmetered &&
      'a hypervisor is running a daemon older than the meter (waiting will not fix it)',
  ].filter(Boolean);
  if (!short.length) return head;
  return (
    `THESE TOTALS MAY BE TOO LOW: ${short.join(', and ')}. Every figure is a sum across the fleet, so ` +
    `history that is missing leaves a short total rather than a missing row — do not treat ` +
    `this as complete usage while it says so.\n\n${head}`
  );
};

/**
 * A move that has stopped, read as the four different things it can be.
 *
 * The states are not four flavours of the same outcome and reading them that way
 * is the mistake worth designing against, because the recovery differs and two
 * of them are not failures at all:
 *
 *   done    the computer is on the new host at the new size. Success.
 *   moved   the computer IS on another host, at its OLD size. The move landed
 *           and the resize did not. Not "the move failed" — saying so would send
 *           a caller looking for a machine that is no longer where it was — and
 *           recoverable with an ordinary update_computer, because it is now on a
 *           host that can run the size.
 *   failed  nothing happened. The computer is where it was, untouched.
 *   lost    we stopped watching. It may well have completed; go and look.
 *
 * `moved`, `failed` and `lost` are refusals so that a caller reading `isError`
 * to decide whether its resize happened gets the right answer — and `moved`
 * carries the loudest instruction of the three, because it is the one where the
 * computer has genuinely changed and the caller might not notice.
 */
const finishedMove = (id: string, m: Move) => {
  const detail = m.detail ? ` ${m.detail}` : '';
  if (m.state === 'done') return said(`${id} moved and is now ${moveShape(m)}.`, m);
  if (m.state === 'moved') {
    return refused(
      `${id} MOVED to another host but was NOT resized — it is still at its old size.${detail} The move ` +
        `itself is done and does not need repeating; it is now on a host that can run the size, so ` +
        `update_computer resizes it where it is.`,
      m,
    );
  }
  if (m.state === 'failed') {
    return refused(
      `${id} was not moved and was not resized — it is where it was, untouched.${detail}`,
      m,
    );
  }
  return refused(
    `The move of ${id} stopped being watched, so we cannot say whether it finished.${detail} Read ` +
      `get_computer to see which size it is at now before doing anything else.`,
    m,
  );
};

/**
 * Whether nothing is bringing a stopped or suspended computer up.
 *
 * A Mac reads `building` while it boots and never reports the reservation
 * {@link nothingAdmitted} reads, so its `stopped` or `suspended` already says
 * so: nothing is starting it, or its boot failed.
 */
const idle = (c: Computer): boolean => c.os === 'macos' || nothingAdmitted(c);

/**
 * What follows an acknowledged power action, where anything does. A start is
 * the one whose "ok" is furthest from "usable": the VM is booting or resuming
 * and the desktop inside it answers later, which is the gap the second line of
 * the server instructions exists for.
 */
const POWER_NEXT: Record<string, string> = {
  start: ' wait_for_computer with until="guest" is what says when the desktop is answering.',
  restart:
    ' wait_for_computer with until="guest" is what says when the desktop is back — and, on a computer with secrets bound, when they have been delivered again, where the platform reports that redelivery. Where it does not, the wait can return a few seconds before they land, so a command that finds a secret unset just after a restart is worth retrying.',
};

/** What to do while a move this server stopped watching goes on. */
const LEAVE_STOPPED =
  'Leave the computer stopped until list_moves shows the move is no longer live.';

const POWER_DESCRIPTIONS: Record<string, string> = {
  start:
    "Boot a computer, or resume a suspended one — a resume restores the saved session, same processes and windows, in about a second. A resumed guest's clock is set to the current time within a few seconds, best effort through its guest agent (one whose agent does not answer keeps the old time until NTP corrects it), and the desktop panel's clock can show the old time for up to a minute after that.",
  stop: 'Shut a computer down: the guest is asked, and given up to 45 seconds to do it; a guest still up after that is forced off by the platform, so a stop that has asked the guest ends stopped and can take about 83 seconds to answer. If another operation (a screenshot or a capture, for example) is still holding the computer about 10 seconds after the stop began, the guest is never asked and the stop is refused with 409 reason contention: nothing was stopped and the computer is still running, so send it again shortly, or use `force` to power it off. Configure the MCP caller to allow at least 95 seconds; caller cancellation is still honored. On a suspended computer this discards the saved session, and the next start is a fresh boot. The disk is kept. `force` skips the asking and the 45-second wait and pulls the power at once, and is not refused that way.',
  suspend:
    "Write the guest's RAM to disk and give the host its memory back. A pause, not a stop: start_computer resumes the same session. A Linux computer that holds secrets suspends only on a host that seals saved sessions (its memory is encrypted on the way to disk); elsewhere, and while its secrets are still being delivered, it is refused with 409. Only a 409 with reason contention clears by waiting. On Linux, reason unsupported clears only with a stop and a start (or support repairing the host), and a 409 with no reason is unclassified — the guest did not say whether its secrets reached the boot it is running — so do not loop on either. After a change to its secret bindings that dropped a secret or moved one to another revision while it ran, it cannot be suspended until it restarts, since its memory may still hold the old value. A macOS computer with any secret bound cannot be suspended at all: 409 with code secrets_bound and reason unsupported, and a stop and a start does not change that while a secret is bound. Use stop_computer instead if ending its session is acceptable, or remove every binding (set_computer_secrets with secrets: []) and then stop and start it, which also ends the session; one whose binding was removed or renamed while it ran is refused the same way until it boots again. A 503 can also mean the host lacks the disk space to save this computer's memory right now. On a macOS computer that is a 507 with code insufficient_storage: nothing was paused or saved and it is still running, so try later with a new idempotency_key (or none), or stop it if ending its session is acceptable. A macOS computer can also answer 503 with code suspend_failed and suspend_outcome: not_started when the guest or the service that runs it did not answer: nothing was paused or saved and it is still running, so try later with a new idempotency_key (or none). A refusal (400, 409 or 503) that says suspend_outcome: not_started means this attempt was refused before it began pausing or saving, so the same call can be sent again, with the same idempotency_key unless it is one of those two macOS refusals (507 insufficient_storage, 503 suspend_failed) or names an operation_id, which spend the key; it says nothing about the computer's current state, which may be stopped or still paused from an earlier attempt (for example held for disk-space recovery, where stop_computer discards the paused session), so read get_computer for it. A refusal WITHOUT it may already have saved the session: call get_computer before any other lifecycle action, because stop_computer discards a saved session.",
  restart:
    'Reset the computer, like the reset button — not a fresh boot, so a change that needs a new machine shape (a resize) needs a stop and a start instead. A suspended computer is refused with 409: start it to resume, or stop it to discard the session. A stopped computer with no secrets bound is started instead; one with secrets bound is refused with 409 while stopped (start it, which delivers them) or while its secrets are being delivered, on macOS always, running or stopped (reason unsupported: use stop_computer then start_computer, which delivers them), and otherwise gets its secrets again as it comes back up, a few seconds after it reads running: wait_for_computer with until="guest" waits for them where the platform reports that redelivery, and where it does not, a command run in those seconds can see them unset. A restart issues new desktop credentials and closes open desktop connections, so a get_desktop_url link from before it stops working.',
};

/**
 * Everything that issues new desktop credentials, and so ends a desktop link.
 * Not only the computer's own lifecycle: the platform replaces them on every
 * computer of an account when someone on it loses access or authority, or is
 * held by required two-factor authentication.
 */
const DESKTOP_LINK_ENDS =
  'A link works until the platform issues new desktop credentials: when the computer restarts (restart_computer); when it is moved to another workspace (move_computer_to_workspace), which replaces its share credentials too; when anyone on the account is removed or demoted (both links, on every computer of the account); when a seat is suspended (on every computer of the account: both links when a member or owner loses their seat, only the watch-only view and embed link when only viewers do); when an account owner transferred during an MFA reset has their seat suspended (both links, on every computer of the account); when required two-factor authentication is turned on for the account while anyone on it has not set it up, or when someone on an account that requires it turns theirs off or has it removed (both links, on every computer of the account); when the platform rotates credentials it found leaked; and when the account is suspended. A stop and a start leave it working. For a current link, call get_desktop_url again.';

/** How many people can have a desktop open at once. Not true of a macOS computer. */
const DESKTOP_LINK_LIMITS =
  "At most 16 desktop connections can be open to one computer at once, and at most 12 of them may be watch-only (the view and embed links) or through a share link. Across all of the owning account's computers on the same server the limits are 48 and 40, and a busy server can allow fewer. A connection past a limit is refused (409), and retrying does not help until an open one closes, so do not put one link in front of a larger audience.";

/**
 * A suspend refusal says whether saving began, and the model needs to hear
 * which (`suspend_outcome`). With `not_started` only this attempt is known not
 * to have begun: the computer may be running, stopped, or still paused from an
 * earlier attempt. Without it, a session may already be on disk. Either way the
 * model is pointed at get_computer, since the stop it reaches for next would
 * throw a saved or paused session away.
 */
function withSuspendOutcome(result: CallToolResult, err: unknown): CallToolResult {
  if (!(err instanceof APIError) || ![400, 409, 503].includes(err.status)) return result;
  const [first, ...rest] = result.content;
  if (first?.type !== 'text') return result;
  const note = suspendNotStarted(err)
    ? "suspend_outcome: not_started — this suspend attempt was refused before it began pausing or saving, so the same call can be sent again with the same idempotency_key. It says nothing about the computer's current state: it may be stopped, or still paused from an earlier suspend attempt (for example held for disk-space recovery, where stop_computer discards the paused session). Call get_computer for its state before any other lifecycle action."
    : 'This refusal does not say suspend_outcome: not_started, so this suspend may already have saved the session: call get_computer before any other lifecycle action, because stop_computer discards a saved session.';
  return { ...result, content: [{ ...first, text: `${first.text}\n\n${note}` }, ...rest] };
}

/**
 * A suspend refused before anything was paused or saved, whose key is spent all
 * the same, or `undefined` for any other failure: a Mac without the disk space
 * to save the session, a Mac whose guest did not answer, and any other
 * `not_started` 503 that names an operation. Its own answer rather than
 * {@link keyedFailure}'s: that one calls a 5xx an unknown outcome, and
 * {@link withSuspendOutcome} would offer the same key again.
 *
 * A `suspend_failed` without `suspend_outcome: not_started` is not one of them:
 * its outcome is unknown.
 */
function suspendRefusedKeySpent(err: unknown): CallToolResult | undefined {
  if (!(err instanceof APIError)) return undefined;
  let note: string;
  let advice: string | undefined;
  if (err.status === 507 && err.code === 'insufficient_storage') {
    note =
      'Nothing was paused or saved and the computer is still running: its Mac lacks the disk space to save the session right now. Try later with a new idempotency_key (or none), or stop_computer if ending the session is acceptable.';
  } else if (err.status === 503 && suspendNotStarted(err)) {
    if (err.code === 'suspend_failed') {
      note =
        'Nothing was paused or saved and the computer is still running: the guest, or the service that runs it, did not answer. This refusal spent its idempotency_key. Try later with a new idempotency_key (or none), or stop_computer if ending the session is acceptable.';
    } else if (operationIdOf(err.body)) {
      note =
        'This suspend attempt was refused before it began pausing or saving, but its idempotency_key is spent: send it again later with a new idempotency_key (or none). Call get_computer for its state first.';
    } else return undefined;
    // In place of a 503's read-the-state-first sentence, which says the change
    // may have happened.
    advice = 'this suspend did not begin';
  } else return undefined;
  const result = failed(err, true, advice);
  const [first, ...rest] = result.content;
  if (first?.type !== 'text') return result;
  return { ...result, content: [{ ...first, text: `${first.text}\n\n${note}` }, ...rest] };
}

/**
 * The key on suspend_computer: the shared rule, and the two 5xx it is wrong
 * for. See {@link suspendRefusedKeySpent}.
 */
const suspendIdempotencyKeyArg = idempotencyKeyArg.describe(
  `${idempotencyKeyArg.description} Two exceptions, both on a macOS computer: after a 507 with code insufficient_storage, or a 503 with code suspend_failed and suspend_outcome: not_started, nothing was paused or saved and the key is spent, so send the call later with a new key, or none.`,
);

export const registerComputers: Registrar = (server, session, opts) => {
  server.registerTool(
    'list_templates',
    {
      title: 'List templates',
      description:
        'The base images a computer can be created from — name, OS, the default CPU and RAM each one implies, and its minimum disk (a smaller disk_gb is raised to it and counted against storage limits). For the templates the platform publishes, `name` is what a create takes as `template`; for one you published yourself, pass its `ref` (namespace/name@version) — a short name is not resolved to your own templates. A short name that is none of the published templates falls back to base, except while this list is INCOMPLETE (a host did not answer): then the create is refused with a retryable 503 that changed nothing, so send it again shortly with the same idempotency_key, or pass a ref to avoid the guess.',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    (_args, extra) =>
      guarded(async () => {
        const { items, incomplete } = await session.api.with(extra.signal).listing(P.TEMPLATES);
        if (items === undefined || items === null) {
          return refused('The platform did not return a template catalogue. Retry list_templates.');
        }
        return incomplete === null
          ? json(items)
          : said(incompleteWarning('templates', incomplete).trimEnd(), items);
      }),
  );

  server.registerTool(
    'list_sizes',
    {
      title: 'List sizes',
      description:
        `The named sizes a computer can be launched at — each a template plus a CPU/RAM/disk shape. These are the shapes the platform keeps pre-booted, so ${opts.lifecycle ? 'create_computer with a `size`' : 'a create naming a `size`'} is typically answered in about a second where a custom shape boots cold. ` +
        '`allowed` says whether this account’s plan admits a row; when false, `cheapest_plan` names the plan that would.',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    (_args, extra) =>
      guarded(async () => json(await session.api.with(extra.signal).json('GET', P.SIZES))),
  );

  // A left-out workspace_id under a saved profile's default (OPL-5644).
  const listScopeDefault = scopeDefault(
    session,
    'every computer this key can see',
    'every computer this key can see is listed',
  );
  server.registerTool(
    'list_computers',
    {
      title: 'List computers',
      description:
        "Every computer on this account that exists or may exist. Desktop credentials are deliberately not included — use get_desktop_url for those. Read `state` before acting on a row: it is the platform's record of whether the machine exists, which is a different question from `status`, what its host says the guest is doing. A row reading `deleting` is on its way out and is not one to bind, start or wait for, and one reading `unreachable` is a row served from the record because the host did not answer — the computer is most likely fine, but nothing only its host knows is on it, `status` included. The two terminal states are not here at all: `deleted` and `lost` come back only when asked for with `state`." +
        listScopeDefault,
      inputSchema: {
        allow_partial: z
          .boolean()
          .optional()
          .describe(
            'Accept a short list when a hypervisor cannot be reached, instead of the 503 the platform answers by default. The answer then says it is short — a short list reads exactly like the missing computers were deleted.',
          ),
        // The control plane's own record, not the guest's (OPL-4554).
        // Read where the listing is assembled and never forwarded to a host, so
        // a filtered listing is as complete as an unfiltered one.
        //
        // Said in the description rather than assumed: omitting this is NOT
        // "every computer". `deleted` and `lost` are terminal and withheld from
        // an unfiltered listing, so this parameter is the only way a caller ever
        // sees one — which is the question somebody asks when a computer they
        // remember is not in the list.
        state: z
          .enum(['live', 'unreachable', 'deleting', 'deleted', 'lost'])
          .optional()
          .describe(
            "Only computers the platform's own record puts in this state — a different question from what the machine is doing, which is `status`. 'live': its host lists it. 'unreachable': its host did not answer THIS request, so the row is the identity on record and not what the machine says; the computer is most likely fine. 'deleting': a delete was sent and not answered yet. 'deleted' and 'lost' are terminal, and asking here is the ONLY way to see one — an unfiltered listing is live, unreachable and deleting, so a computer missing from it may still have a record.",
          ),
        workspace_id: workspaceIdString
          .optional()
          .describe(
            "Only the computers in this workspace (an id from list_workspaces), or 'unassigned' for the computers in no workspace. Combines with `state`. A workspace this key cannot reach — another account's, one that does not exist, or any but its own for a key confined to a workspace — is not found, and so is 'unassigned' from a confined key. Left out: every computer this key can see." +
              listScopeDefault,
          ),
      },
      annotations: { readOnlyHint: true },
    },
    ({ allow_partial, state, workspace_id: named }, extra) =>
      guarded(async () => {
        // A read, so an unreadable defaults.json does not refuse it: the
        // listing goes on unfiltered, as `mandala computers list` does.
        const { scoped, byDefault } = profileDefault(session);
        const workspace_id = scoped(named);
        const chosen = byDefault(named);
        // listing, not json: with allow_partial the platform will hand over an
        // inventory it knows is short, and says so in X-GC-Incomplete. Reading
        // the body and dropping the header turns "here is part of the fleet"
        // into "here is the fleet".
        const { items, incomplete } = await session.api
          .with(extra.signal)
          .listing<unknown[]>(P.COMPUTERS, {
            query: { allow_partial: allow_partial ? 1 : undefined, state, workspace_id },
          });
        // Checked rather than asserted. `listing<unknown[]>` is a claim about
        // what the platform sends, not a guarantee — a proxy or a future
        // paginated envelope answers with an object, and `.length` on that is
        // `undefined`, which reads as an empty account: the duplicate-create the
        // rest of this handler goes to some length to prevent, arrived at from
        // the other side.
        //
        // An absent body is the same mistake in its quietest form. `listing`
        // returns `undefined` for a 204 or a zero-length 200 — a gateway
        // answering with nothing at all — and `items ?? []` would turn that
        // silence into the very sentence below about an account with no
        // computers in it. The platform sending no inventory is not the
        // platform sending an empty one, and only one of the two is an
        // invitation to create.
        if (!Array.isArray(items)) {
          const got =
            items === undefined ? 'no body at all' : items === null ? 'null' : typeof items;
          return refused(
            `GET /computers answered with ${got}, not a list of computers. This is not an empty account — do not create a computer on the strength of it.`,
            // Not the body: a computer, or an envelope of them, can carry
            // desktop credentials, which a refusal does not redact.
          );
        }
        // Strict (OPL-6081), as the SDKs decode a listing: a row that is not
        // an object, or has no id, fails the call rather than being dropped
        // with a warning. A dropped row is a computer that exists and is
        // using running capacity, left out of the answer a caller reads to find out.
        const list = items.filter(
          (item): item is Computer =>
            item !== null &&
            typeof item === 'object' &&
            !Array.isArray(item) &&
            typeof (item as { id?: unknown }).id === 'string' &&
            (item as { id: string }).id.trim() !== '',
        );
        const malformed = items.length - list.length;
        if (malformed) {
          return refused(
            `GET /computers answered with ${malformed} malformed entr${malformed === 1 ? 'y' : 'ies'} (not an object, or without an id), so this listing cannot be read. This is not an empty account — do not create a computer on the strength of it.`,
            // Not the rows: a computer row can carry desktop credentials, and a
            // refusal does not pass through the redaction the listing does.
          );
        }
        const warning = incompleteWarning('computers', incomplete);
        if (!list.length) {
          // Two different empty answers, and telling them apart is the whole
          // point of reading the header. A workspace-scoped key gets no
          // unreachable placeholder rows at all — the platform withholds them
          // rather than name computers in other workspaces — so header-present
          // with nothing in the array is the ORDINARY shape of an outage for
          // such a key, not a rare one.
          //
          // Saying "no computers yet, create one" there is the duplicate-create
          // this warning exists to prevent: the model is told in one sentence
          // that an unknown number are missing and in the next that the account
          // is empty, and only one of those suggests an action.
          if (incomplete !== null) {
            return said(
              `${warning}No computers came back from the part of the fleet that answered. This is NOT an empty account — do not create a computer on the strength of it. Retry in a moment.`,
            );
          }
          // A filtered listing that came back empty is a fact about the FILTER,
          // and the sentence below is a fact about the account. Saying the
          // account is empty because nothing is `deleted` is the same
          // duplicate-create the incomplete branch above guards against,
          // arrived at from a third direction — and this one is silent, since
          // the platform answers a filter that matches nothing exactly as it
          // answers an account with nothing in it.
          if (state || workspace_id !== undefined) {
            const which = [
              state ? `are ${state}` : '',
              workspace_id === undefined
                ? ''
                : workspace_id === 'unassigned'
                  ? 'are in no workspace'
                  : `are in workspace ${workspace_id}${chosen}`,
            ]
              .filter(Boolean)
              .join(' and ');
            const without = [
              state ? '`state`' : '',
              workspace_id === undefined ? '' : '`workspace_id`',
            ]
              .filter(Boolean)
              .join(' or ');
            // Leaving workspace_id out again would pick the same default, so
            // the way to the rest of the account is named instead.
            const elsewhere = chosen
              ? ` This server applies that default whenever workspace_id is left out: pass another workspace_id, or 'unassigned', to look elsewhere${state ? ', or leave out `state`' : ''}.`
              : ` Call list_computers without ${without} to see the account.`;
            return said(
              `${warning}No computers on this account ${which}. Other computers may exist — this listing asked only for that.${elsewhere}`,
            );
          }
          // Named only when it is there to call. Under MANDALA_NO_LIFECYCLE
          // create_computer is not registered, and this is the one place the
          // name reached the model at RUN time rather than in a description —
          // an invitation, in a sentence, to call a tool that does not exist.
          return said(
            opts.lifecycle
              ? 'No computers on this account yet. create_computer makes one; list_templates says what from.'
              : 'No computers on this account yet. This server cannot make one — it was started with the lifecycle tools withheld — so one has to be created elsewhere before there is anything here to drive.',
          );
        }
        const lines = list.map((c) => `- ${describe(c as never)}`).join('\n');
        const where = chosen ? ` in workspace ${workspace_id}${chosen}` : '';
        return said(
          `${warning}${list.length} computer(s)${where}:\n${lines}`,
          list.map((c) => withoutCredentials(c as never)),
        );
      }),
  );

  server.registerTool(
    'get_computer',
    {
      title: 'Get a computer',
      description:
        "Everything the platform knows about one computer: status, size and its recorded screen resolution. Click coordinates are the capture size a screenshot returns, which can differ from the record's resolution.",
      inputSchema: { ...idArg },
      annotations: { readOnlyHint: true },
    },
    ({ computer_id }, extra) =>
      guarded(async () => {
        const id = session.resolve(computer_id);
        const c = unwrapComputer(await session.api.with(extra.signal).json('GET', P.computer(id)));
        session.noteResolution(id, c.resolution);
        return said(describe(c), withoutCredentials(c));
      }),
  );

  server.registerTool(
    'use_computer',
    {
      title: 'Select a computer',
      description:
        'Bind a computer to this session, so every later call can leave computer_id out. Answers with its status and screen resolution.',
      inputSchema: {
        computer_id: z.string().describe('The id from list_computers.'),
      },
      // No readOnlyHint — this is not a pure read, so the hint would overclaim —
      // but destructiveHint set, because the spec defaults it to TRUE once
      // readOnlyHint is absent and this destroys nothing (OPL-4516). Without it,
      // waiting for a machine to finish booting asks the operator whether
      // destructive updates may be performed.
      //
      // Idempotent: asking again gives the same answer, and a host gating
      // retry-of-a-timed-out-call on this flag should not refuse.
      annotations: { destructiveHint: false, idempotentHint: true },
    },
    ({ computer_id }, extra) =>
      guarded(async () => {
        const selectionVersion = session.beginSelection(computer_id);
        try {
          // Read it before binding. Binding an id the platform does not recognise
          // would send every subsequent call to a 404 with no clue why, and the
          // read costs one round trip against a session that will make hundreds.
          const c = unwrapComputer(
            await session.api.with(extra.signal).json('GET', P.computer(computer_id)),
          );
          // The id the platform echoed back, not the one that was typed. They can
          // differ — `P.segment` trims before the call, so " vm-1 " reaches the
          // API as vm-1 — and `unbind` and `noteResolution` compare with `===`,
          // so binding the untrimmed form leaves a later delete_computer("vm-1")
          // unable to clear the selection it just destroyed. The other two bind
          // sites already use `c.id`.
          if (!session.bindIfCurrent(c.id ?? computer_id, c.resolution, selectionVersion)) {
            return refused(
              `${c.id ?? computer_id} was deleted while it was being selected. The session selection was not changed.`,
            );
          }
          // The advice has to know what the two waits know, or it sends a model
          // to start a computer that is already starting — the whole of
          // OPL-4631, in the one place a model acts on the sentence soonest.
          //
          // STATUS FIRST, THEN THE POOL, and that order is the correction: the
          // first cut asked only about the pool, so it told a caller to start a
          // build-failed computer, a half-removed one and a build still running
          // — three machines the platform refuses to start at all. A
          // reservation is only ever the difference between "start it" and
          // "wait for it" on a machine that COULD be started.
          const advice = () => {
            const status = c.status ?? 'not running';
            if (status === 'running') return '';
            // Terminal, and each with the remedy that actually applies.
            if (status === 'build-failed') {
              return `\n\nIts disk was never finished — delete_computer and build it again. Nothing else clears this.`;
            }
            if (status === 'half-removed') {
              return `\n\nIts files were partly removed: it cannot be started or used again. delete_computer is what clears it.`;
            }
            // A disk copy in progress cannot be started either, and a memory
            // fork resumes itself at the end of one — so both wait, and only
            // the reason differs.
            if (status === 'building') {
              // A Mac reads `building` while it boots, not only while a disk
              // is copied, and nothing on the record tells the two apart.
              if (c.os === 'macos') {
                return `\n\nIt is starting, which can take about five minutes. wait_for_computer with timeout_s 300; no second start is needed. (A clone whose disk is still being copied lands stopped instead, and start_computer boots it then.)`;
              }
              return c.running_ram_mb
                ? `\n\nIt is still building, and its RAM is already reserved — it will come up on its own when the copy finishes. wait_for_computer.`
                : `\n\nIt is still building — wait_for_computer, then start_computer once the copy has finished.`;
            }
            // Stopped or suspended: the one place a start is the right advice,
            // and only when the platform says it is holding nothing.
            if (idle(c)) {
              return `\n\nIt is ${status} — start_computer before driving it.`;
            }
            if (c.running_ram_mb !== undefined) {
              return `\n\nIt is ${status}, and its start has already been admitted — wait_for_computer, not start_computer.`;
            }
            // The pool was not reported, so neither answer is established. Say
            // that, rather than prescribing one of them as though it were.
            return `\n\nIt is ${status}, and this host did not say whether a start is under way — wait_for_computer, which starts nothing, says which it is.`;
          };
          return said(
            `Selected ${describe(c)}. Later calls need no computer_id.${advice()}`,
            withoutCredentials(c),
          );
        } finally {
          session.endSelection(computer_id);
        }
      }),
  );

  // Power. Not behind the lifecycle gate: a server that may only attach to
  // computers somebody else made still has to be able to bring one up, and a
  // stopped computer refuses every other tool here.
  //
  // Four tools around one request, with start and stop registered on their
  // own: each has a second argument to take (resume_only, force), and folding
  // an optional one into the loop would leave the others advertising a
  // parameter their route does not read.
  const power = (
    action: string,
    computer_id: string | undefined,
    extra: { signal?: AbortSignal },
    opts: { query?: Record<string, string | undefined>; note?: string; key?: string } = {},
  ) =>
    guarded(async () => {
      const id = session.resolve(computer_id);
      // Made once, before the request: the key this call is known by if its
      // answer is lost (OPL-5127).
      const key = idempotencyKeyFor(opts.key);
      let body: unknown;
      try {
        body = await session.api.with(extra.signal).json('POST', P.computerAction(id, action), {
          query: opts.query,
          headers: idempotencyHeaders(key),
        });
      } catch (err) {
        const refusal = action === 'suspend' ? suspendRefusedKeySpent(err) : undefined;
        if (refusal) return refusal;
        const result = keyedFailure(err, `${action}_computer`, action, key);
        return action === 'suspend' ? withSuspendOutcome(result, err) : result;
      }
      const c = unwrapComputer(body);
      // What the platform documents for all four is an Ack — `{ok: true}` and
      // nothing else — and that is what it sends. Formatting it as a computer
      // record answered `suspend: (unnamed) · (no id) · unknown`, which the
      // first agent to dogfood the skill (OPL-3914) read as a suspend that had
      // not worked. The id is the one we sent, so say that; a record, should
      // the platform ever start returning one, is described as before.
      //
      // Stripped of credentials on this branch too, and not only on the record
      // one: the test for "is this an Ack" is the absence of an id, and a body
      // with no id is not thereby a body with no `vnc`.
      if (!c.id) {
        return said(
          `${action}: ok — ${id}${operationClause(body)}.${POWER_NEXT[action] ?? ''}${opts.note ?? ''}`,
          withoutCredentials(c),
        );
      }
      session.noteResolution(id, c.resolution);
      return said(
        `${action}: ${describe(c)}${operationClause(body)}${opts.note ?? ''}`,
        withoutCredentials(c),
      );
    });

  server.registerTool(
    'start_computer',
    {
      title: 'Start a computer',
      description: POWER_DESCRIPTIONS.start,
      inputSchema: {
        ...idArg,
        resume_only: z
          .boolean()
          .optional()
          .describe(
            'Resume a saved session only, never boot. On a suspended computer it resumes as usual; on a stopped computer with no saved session it SUCCEEDS WITHOUT BOOTING anything, so read get_computer afterwards to see which happened.',
          ),
        idempotency_key: idempotencyKeyArg,
      },
    },
    ({ computer_id, resume_only, idempotency_key }, extra) =>
      power('start', computer_id, extra, {
        key: idempotency_key,
        // `enum: ['true']` on the platform, as stop's `force` is: omitted
        // rather than sent as false.
        query: { resume_only: resume_only ? 'true' : undefined },
        note: resume_only
          ? '\n\nresume_only: a stopped computer with no saved session is answered the same way without being booted, so this does not say it is running — get_computer or wait_for_computer says which it is.'
          : undefined,
      }),
  );

  for (const action of ['suspend', 'restart'] as const) {
    server.registerTool(
      `${action}_computer`,
      {
        title: `${action[0].toUpperCase()}${action.slice(1)} a computer`,
        description: POWER_DESCRIPTIONS[action],
        inputSchema: {
          ...idArg,
          // A restart reads running before and after, so its spent-key route
          // is not "read get_computer" (see resendAfterSpentKey).
          idempotency_key:
            action === 'restart' ? restartIdempotencyKeyArg : suspendIdempotencyKeyArg,
        },
      },
      ({ computer_id, idempotency_key }, extra) =>
        power(action, computer_id, extra, { key: idempotency_key }),
    );
  }

  server.registerTool(
    'stop_computer',
    {
      title: 'Stop a computer',
      description: POWER_DESCRIPTIONS.stop,
      inputSchema: {
        ...idArg,
        force: z
          .boolean()
          .optional()
          .describe(
            'Pull the power at once instead of asking, the way holding the button in does. Anything the guest had not written to disk is lost. It is rarely needed: an ordinary stop already forces the computer off if the guest has not shut down within 45 seconds. Use it to skip those 45 seconds, or when an ordinary stop was refused with 409 reason contention because another operation was holding the computer and sending it again has not helped. It takes from the guest the chance to write its data first. Leave it out unless the user wants the computer off immediately.',
          ),
        idempotency_key: idempotencyKeyArg,
      },
    },
    ({ computer_id, force, idempotency_key }, extra) =>
      power('stop', computer_id, extra, {
        key: idempotency_key,
        // The platform's schema for this one is `enum: ['true']` — a string,
        // with no false in it — so an unforced stop omits the parameter rather
        // than sending `force=false`, the way `allow_partial` and
        // `snapshots=delete` are omitted here already.
        query: { force: force ? 'true' : undefined },
        // Said in the answer and not only in the schema, because the two stops
        // are indistinguishable afterwards: both leave a stopped computer with
        // its disk, and only one of them threw away what was in RAM. A
        // transcript that does not say which happened is a transcript nobody
        // can debug the missing work from.
        note: force
          ? '\n\nThe power was pulled rather than asked for: whatever the guest had not written to disk is gone.'
          : undefined,
      }),
  );

  server.registerTool(
    'update_computer',
    {
      title: 'Rename or resize a computer',
      description:
        "Change a computer's name, its size, its idle window, its browser proxy, its egress proxy, or its end time. Not available on a macOS computer, which refuses every one of these changes, a rename included, running or stopped (409, reason unsupported_on_macos); retrying does not clear it. The platform refuses these in combination on purpose — a resize needs the computer stopped and the others do not, so one request cannot honour both without applying half of it. A SUSPENDED computer counts as stopped for a resize, and its saved desktop cannot survive one: the vCPU count and the memory size are part of the saved state, so it is discarded and the next start is a cold boot. Resume it and finish what is open before resizing, or say so before you do it.",
      inputSchema: {
        ...idArg,
        name: z.string().optional(),
        cpu: z.number().int().min(1).optional().describe('Needs the computer stopped.'),
        ram_mb: z.number().int().min(512).optional().describe('Needs the computer stopped.'),
        disk_gb: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe('Needs the computer stopped. Disks grow only.'),
        idle_suspend_min: z
          .number()
          .int()
          .min(0)
          .max(10080)
          .nullable()
          .optional()
          .describe(
            "Minutes untouched before the host suspends it, at most 10080 (a week). 0 disables idle suspend and pressure eviction, up to the plan's limit on computers that never suspend (a 402 beyond it). null returns it to the host's own window. Send this on its own.",
          ),
        browser_proxy: browserProxySchema
          .nullable()
          .optional()
          .describe(
            `${BROWSER_PROXY_ABOUT} Replaces the setting whole; null removes it. To change the bypass of the same proxy, start from get_computer's browser_proxy and copy its credentials_secret_id to keep it: leaving it out removes the credentials, and the proxy then refuses the browsers. Do not carry credentials_secret_id to a different server: those credentials belong to the proxy they were set for; send a new server without it unless the user says those credentials are for that server. Send this on its own. A running computer has it within seconds — wait_for_computer with until="guest" before opening a browser that must use it — and a stopped or suspended one is given it as it starts. A browser already open picks it up at its next start.`,
          ),
        egress_proxy: egressProxySchema
          .nullable()
          .optional()
          .describe(
            `${EGRESS_PROXY_ABOUT} Replaces the setting whole; null removes it and the computer's traffic goes directly again. To change the server of the same proxy, start from the egress proxy get_computer returns and copy its credentials_secret_id to keep it: leaving it out removes the credentials, and the proxy then refuses every connection. Do not carry credentials_secret_id to a different server unless the user says those credentials are for that server. Send this ON ITS OWN — never beside name, a resize, idle_suspend_min or browser_proxy. A running computer has it when the answer arrives; a stopped or suspended one is given it before it starts. After any other 5xx that names no operation_id, send the setting again with the SAME idempotency_key (not a new one or none): the platform most likely refused it before sending it anywhere. After a 5xx that names an operation_id, or no answer, it may or may not have taken effect: call get_computer, and if it does not show the setting you sent, or its egress proxy names credentials and is still waiting for them after a few seconds, send the setting again — with a new idempotency_key, or none, after a 5xx that names an operation_id; with the key the answer named after no answer at all.`,
          ),
        ends_at: endsAtArg
          .nullable()
          .optional()
          .describe(
            `${END_TIME_ABOUT} An RFC 3339 time in the future, replacing any end time it has; null clears it. Send this ON ITS OWN, and not beside ends_in_hours. Refused with a 409 and reason contention while the computer is being stopped for its current end time: that one clears, so set a new end time once it has stopped.`,
          ),
        ends_in_hours: endsInHoursArg
          .nullable()
          .optional()
          .describe(
            `${END_TIME_ABOUT} Hours from now, fractions allowed, replacing any end time it has; null clears it. Send this ON ITS OWN, and not beside ends_at.`,
          ),
        idempotency_key: idempotencyKeyArg,
      },
    },
    ({ computer_id, idempotency_key, ...fields }, extra) =>
      guarded(async () => {
        const id = session.resolve(computer_id);
        // `null` is meaningful for idle_suspend_min, browser_proxy,
        // egress_proxy, ends_at and ends_in_hours and must survive the filter; every other absent field is
        // dropped so the platform leaves it alone.
        const body: Record<string, unknown> = Object.fromEntries(
          Object.entries(fields).filter(([, v]) => v !== undefined),
        );
        if (fields.egress_proxy) body.egress_proxy = P.egressProxyBody(fields.egress_proxy);
        if (!Object.keys(body).length) {
          return refused(
            'Nothing to change — give at least one of name, cpu, ram_mb, disk_gb, idle_suspend_min, browser_proxy, egress_proxy, ends_at, ends_in_hours.',
          );
        }
        // An end time travels alone too, and as one of its two spellings.
        const endFields = Object.keys(body).filter((k) => k === 'ends_at' || k === 'ends_in_hours');
        if (endFields.length > 1) {
          return refused('Give ends_at or ends_in_hours, not both. Nothing was changed.');
        }
        if (endFields.length && Object.keys(body).length > 1) {
          const beside = Object.keys(body).filter((k) => k !== endFields[0]);
          return refused(
            `${endFields[0]} must be sent on its own, not beside ${beside.join(', ')}. Send it in an update_computer call of its own. Nothing was changed.`,
          );
        }
        // The platform refuses it beside anything else; said here, before a
        // request, since nothing about it depends on the computer's state.
        if ('egress_proxy' in body && Object.keys(body).length > 1) {
          const beside = Object.keys(body).filter((k) => k !== 'egress_proxy');
          return refused(
            `egress_proxy must be sent on its own, not beside ${beside.join(', ')}. Send it in an update_computer call of its own. Nothing was changed.`,
          );
        }
        const key = idempotencyKeyFor(idempotency_key);
        const sentAt = Date.now();
        const started = performance.now();
        let c: Computer;
        let replayed = false;
        let serverDate: number | undefined;
        try {
          const answer = await session.api
            .with(extra.signal)
            .jsonReplayed('PATCH', P.computer(id), { body, headers: idempotencyHeaders(key) });
          ({ replayed, serverDate } = answer);
          c = unwrapComputer(answer.value);
        } catch (err) {
          // The one refusal on this route that is an offer rather than an end
          // (OPL-3775). Caught here and nowhere else because this is the only
          // route that produces it, and because the next step names a tool —
          // which the error class, shared with every embedder, has no business
          // knowing about.
          if (err instanceof MoveRequiredError) return moveOffered(id, err);
          return keyedFailure(err, 'update_computer', 'change', key);
        }
        const answeredAt = Date.now();
        const durationMs = performance.now() - started;
        session.noteResolution(id, c.resolution);
        let unconfirmedNote = '';
        // Fail closed on an end time the answer does not confirm: a platform
        // that predates end times ignores the field and answers 200 all the
        // same. The computer is left exactly as it is.
        if ('ends_at' in body || 'ends_in_hours' in body) {
          const asked = body as { ends_at?: string | null; ends_in_hours?: number | null };
          const { problem, unconfirmed } = checkEndTime(asked, c.ends_at, {
            sentAt,
            answeredAt,
            durationMs,
            serverDate,
            replayed,
          });
          if (unconfirmed) unconfirmedNote = `\n\n${unconfirmed}`;
          if (problem) {
            const clearing = asked.ends_at === null || asked.ends_in_hours === null;
            return refused(
              clearing
                ? `The end time of computer ${id} was NOT cleared: ${problem}, so it may still stop by itself. Nothing else about it was changed. ${describe(c)}`
                : `The end time of computer ${id} was NOT applied as asked: ${problem}, so do not rely on it stopping by itself then. Nothing else about it was changed. ${describe(c)}`,
              withoutCredentials(c),
            );
          }
        }
        // A resize is recorded as an operation and its answer carries the id;
        // a rename or a setting change carries none, and the clause is empty.
        return said(`${describe(c)}${operationClause(c)}${unconfirmedNote}`, withoutCredentials(c));
      }),
  );

  server.registerTool(
    'move_computer_to_workspace',
    {
      title: 'Move a computer to a workspace',
      description:
        'Change which workspace a computer belongs to, within the same account. This changes who can access it. Requires an account-wide member or owner credential; workspace-scoped credentials are refused, even for a no-op. Supply computer_id explicitly and workspace_id as a wsp- ID, or null to make it unassigned. Neither the selected computer nor the default workspace is used. The computer must be stopped, with no saved session, snapshots or snapshot history copies, secret bindings, or proxy credentials. The platform checks these conditions; a fleet that cannot prove safety can refuse. Do not stop the computer, discard its session, delete snapshots, or remove bindings automatically to overcome a refusal. This changes workspace membership, not hardware or size. Once moved, keys confined to the old workspace lose it, its events and webhooks follow it, and its desktop and share credentials are replaced, so a get_desktop_url link from before stops working. If the outcome cannot be confirmed, read get_computer before deciding whether to retry; repeating the same call reconciles a change whose outcome was uncertain.',
      inputSchema: {
        computer_id: z.string().trim().min(1).describe('The explicit computer ID to move.'),
        workspace_id: z
          .string()
          .length(16)
          .regex(/^wsp-[0-9a-f]{12}$/)
          .nullable()
          .describe('Destination workspace ID, or explicit null for unassigned.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    async ({ computer_id, workspace_id }, extra) =>
      guarded(async () => {
        const { status, value: body } = await session.api
          .with(extra.signal)
          .jsonWithStatus<unknown>('PUT', P.computerWorkspace(computer_id), {
            body: { workspace_id },
          });
        const c =
          body && typeof body === 'object' && !Array.isArray(body) && 'computer' in body
            ? body.computer
            : undefined;
        if (
          status !== 200 ||
          !c ||
          typeof c !== 'object' ||
          Array.isArray(c) ||
          !('id' in c) ||
          c.id !== computer_id ||
          !(
            ('workspace_id' in c ? c.workspace_id : undefined) === workspace_id ||
            (workspace_id === null &&
              (!('workspace_id' in c) || c.workspace_id == null || c.workspace_id === ''))
          )
        ) {
          return refused(
            'The workspace change could not be confirmed from the response. Read get_computer for this computer before deciding whether to retry; the change may have happened.',
          );
        }
        // Return only the confirmed membership. Computer records can carry
        // connection credentials that this mutation does not need to expose.
        return said(
          workspace_id === null
            ? `Computer ${computer_id} is now unassigned.`
            : `Computer ${computer_id} is now in workspace ${workspace_id}.`,
          { computer_id, workspace_id },
        );
      }),
  );

  server.registerTool(
    'move_computer',
    {
      title: 'Move a computer to a host that can run a bigger size',
      description:
        'Grow a computer past what its current host can run, by moving it to another host in the same region first. Only call this after update_computer has refused a resize and said a move is possible: it is the second half of that refusal and nothing else. THIS MOVES THE MACHINE TO DIFFERENT HARDWARE and copies its disk to get there — say so before you call it. The computer must be STOPPED (suspended is not stopped here: a saved desktop only loads on the host that wrote it, so resume and stop it, or discard the session). Leave it stopped until the move ends: if it is started before the disk copy begins, the move ends failed with nothing moved. One move runs per account at a time. Everything is decided again when this runs, so it can still refuse. Waits for the outcome and reports it, reporting progress while it waits so a client that sends a progressToken and sets resetTimeoutOnProgress can hold the request open; list_moves reads the outcome if the wait runs out, and is the answer for a client that cannot.',
      inputSchema: {
        ...idArg,
        // Required, unlike every other field here, and unlike the same argument
        // on update_computer. A move exists to escape a RAM ceiling: the
        // platform fills an omitted ram_mb from the computer's current size and
        // then refuses the move for not needing one, so a call without it can
        // only ever be refused. Requiring it here turns a guaranteed 409 into a
        // schema the model cannot get wrong.
        ram_mb: z
          .number()
          .int()
          .min(512)
          .describe('The size that did not fit. Must be MORE than the computer has now.'),
        cpu: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe('Applied with the move. Omit to leave alone.'),
        disk_gb: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe('Applied with the move, after the copy. Disks grow only.'),
        timeout_s: z
          .number()
          .int()
          .min(5)
          .max(900)
          .default(300)
          .describe(
            'How long to wait for the move to finish before handing back and letting you poll.',
          ),
        idempotency_key: idempotencyKeyArg,
      },
    },
    ({ computer_id, ram_mb, cpu, disk_gb, timeout_s, idempotency_key }, extra) =>
      guarded(async () => {
        const id = session.resolve(computer_id);
        const body = {
          ram_mb,
          ...(cpu !== undefined && { cpu }),
          ...(disk_gb !== undefined && { disk_gb }),
        };

        // One deadline for the whole call, armed before the POST rather than
        // after it, for the reason wait_for_computer gives: timeout_s is a
        // promise about when this comes back, and a per-poll timer bounds how
        // often it asks instead.
        const untilDeadline = AbortSignal.timeout(timeout_s * 1000);
        const signal = extra.signal
          ? AbortSignal.any([extra.signal, untilDeadline])
          : untilDeadline;
        const api = session.api.with(signal);

        // The 202. Its body is the move as it stood the moment it was accepted,
        // and it is kept because it is the only description of this move that
        // does not depend on a later read succeeding.
        const key = idempotencyKeyFor(idempotency_key);
        let started: Move;
        try {
          started = (await api.json('POST', P.computerAction(id, 'move'), {
            body,
            headers: idempotencyHeaders(key),
          })) as Move;
        } catch (err) {
          return keyedFailure(err, 'move_computer', 'move', key);
        }
        // The rows of GET /moves never carry the operation, so it is carried
        // onto each one this wait reports.
        const operation = operationIdOf(started);
        const tagged = (m: Move): Move => (operation ? { ...m, operation_id: operation } : m);
        // The anchor. The platform keeps ONE move row per computer and writes a
        // move with INSERT OR REPLACE, so once this move finishes another caller
        // can start a second move of the same computer and replace its row.
        // Matching by computer id alone then reports the second move's outcome
        // as this one's; matching the 202's own started_at, the same stored
        // string the row carries, cannot. A 202 without one keeps the old
        // id-only match, since there is nothing to anchor to.
        const startedAt = (started as { started_at?: unknown } | null)?.started_at;
        const anchor = typeof startedAt === 'string' && startedAt !== '' ? startedAt : undefined;

        // The keepalive. A disk crossing between two hosts is minutes, and a
        // tool that says nothing for minutes is one a client cancels — see
        // heartbeat, and OPL-4579 for the wait that proved it.
        const beat = heartbeat(extra, server.server);
        try {
          await beat(`Moving ${id} — the platform has accepted it.`);

          let last: Move = started;
          let blocked: string | undefined;
          while (!untilDeadline.aborted) {
            if (extra.signal?.aborted) {
              return refused(
                `Cancelled while waiting for ${id} to move. THE MOVE IS STILL RUNNING — nothing was stopped, ` +
                  `because a disk crossing between two hosts cannot be called back. ${LEAVE_STOPPED}`,
                last,
              );
            }
            let table: { moves: Move[]; dropped: number } | undefined;
            let raw: unknown;
            try {
              raw = await api.json('GET', P.MOVES);
              table = movesOf(raw);
            } catch (err) {
              if (extra.signal?.aborted) continue;
              if (err instanceof CancelledError) {
                if (untilDeadline.aborted) break;
                blocked = err.message;
                await beat(`Moving ${id} — the platform could not be asked: ${blocked}`);
                await sleep(POLL_MS, signal);
                continue;
              }
              // The poll reads the control plane's own table, so the statuses
              // worth riding out are the ones that mean "ask again" — exactly
              // wait_for_computer's list. Anything else is a real failure, and
              // the move is still running behind it, which a thrown error's
              // handler has no way to say. So it is said here.
              if (!isTransientForPoll(err)) {
                return refused(
                  `${errorLine(err)}\n\nTHE MOVE IS STILL RUNNING — this ` +
                    `was the poll failing, not the move. ${LEAVE_STOPPED}`,
                  last,
                );
              }
              blocked = errorLine(err);
              await beat(`Moving ${id} — the platform could not be asked: ${blocked}`);
              await sleep(pollDelay(err), signal);
              continue;
            }
            // A table that is not a list is the platform failing to answer, not
            // an answer that the move is gone. It rides out the same way a poll
            // that threw does, so the deadline's sentence says the platform could
            // not be asked rather than claiming a deletion nothing established.
            if (!table) {
              blocked = `GET /moves answered with ${shapeOf((raw as { moves?: unknown } | null)?.moves)}, not a list of moves`;
              await beat(`Moving ${id} — the platform could not be asked: ${blocked}`);
              await sleep(POLL_MS, signal);
              continue;
            }
            blocked = undefined;
            const ours = table.moves.filter((m) => m.computer_id === id);
            const mine = anchor === undefined ? ours[0] : ours.find((m) => m.started_at === anchor);
            // A row for this computer that is NOT this move: another move took
            // the row over, and this move's outcome is no longer recorded
            // anywhere. Refused at once rather than polled, because that does not
            // un-happen — and before the unreadable-rows check below, because
            // with this computer's one row readable, this move cannot be hiding
            // among the rows that were not.
            if (!mine && anchor !== undefined && ours.length > 0) {
              const other = ours
                .map((m) => (typeof m.started_at === 'string' && m.started_at) || '(none)')
                .join(', ');
              return refused(
                `A newer move of ${id} (started ${other}) replaced this one's row; this move's outcome ` +
                  `is no longer recorded. list_moves shows the newer move.`,
                last,
              );
            }
            // A move that is no longer listed is one the platform reaped, and it
            // reaps for one reason: the computer was deleted. Not a state to keep
            // polling for.
            //
            // Unless a row could not be READ, in which case absence is not
            // established: the move may be sitting in the row this poll had to
            // drop. That is a poll that could not be answered rather than an
            // answer, so it rides out exactly as a transient failure does, and
            // the deadline's sentence says the platform could not be asked
            // instead of claiming a deletion nothing showed.
            if (!mine && table.dropped) {
              blocked = `GET /moves answered with ${table.dropped} unreadable row(s), so this move may be among them`;
              await beat(`Moving ${id} — the platform could not be asked: ${blocked}`);
              await sleep(POLL_MS, signal);
              continue;
            }
            if (!mine) {
              return refused(
                `The move of ${id} is no longer listed. That happens when the computer is deleted — check ` +
                  `list_computers.`,
                last,
              );
            }
            if (typeof mine.live !== 'boolean') {
              blocked = `GET /moves answered with an unreadable live flag for ${id}`;
              await beat(`Moving ${id} — the platform could not be asked: ${blocked}`);
              await sleep(POLL_MS, signal);
              continue;
            }
            last = tagged(mine);
            if (!mine.live) return finishedMove(id, last);
            await beat(`Moving ${id} — ${mine.state}${mine.detail ? `: ${mine.detail}` : ''}`);
            await sleep(POLL_MS, signal);
          }
          return refused(
            blocked
              ? `Gave up watching after ${timeout_s}s; the platform could not be asked — the last attempt said: ` +
                  `${blocked}. THE MOVE IS STILL RUNNING. ${LEAVE_STOPPED}`
              : `Still moving after ${timeout_s}s, which a large disk takes. THE MOVE IS STILL RUNNING and ` +
                  `nothing was changed by giving up on the wait. ${LEAVE_STOPPED}`,
            last,
          );
        } finally {
          await beat.stop();
        }
      }),
  );

  server.registerTool(
    'list_moves',
    {
      title: 'List moves in progress and their outcomes',
      description:
        'Every move on this account that this key can see — a key confined to a workspace sees only the moves of computers in that workspace: the ones running and the ones that finished in the last day. Read this after move_computer if the wait ran out, and read it when a move is refused because another computer on the account is already being moved — only one runs at a time, and this says which one and how far along. `live` is the flag to poll on.',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    (_args, extra) =>
      guarded(async () => {
        const body = await session.api.with(extra.signal).json('GET', P.MOVES);
        const moves = movesOf(body);
        if (!moves) {
          return refused(
            `GET /moves answered with ${shapeOf((body as { moves?: unknown } | null)?.moves)}, not a list of moves. This is not an account with no moves on it — a move you started may still be running.`,
            body,
          );
        }
        // Said the way list_computers and list_snapshots say it: a dropped row
        // is reported, and a listing left with nothing but dropped rows is a
        // refusal rather than an empty account. "No moves on this account" is
        // an affirmative claim, and it is the one the refusal above exists to
        // avoid making from an unreadable answer.
        const warning = moves.dropped
          ? `WARNING: ignored ${moves.dropped} malformed move entr${moves.dropped === 1 ? 'y' : 'ies'} from the platform.\n\n`
          : '';
        if (!moves.moves.length && moves.dropped) {
          return refused(
            `${warning}No readable moves remained. This is not an account with no moves on it — a move you started may still be running.`,
            body,
          );
        }
        if (!moves.moves.length) return said('No moves on this account.', []);
        return said(`${warning}${moves.moves.map(moveLine).join('\n')}`, moves.moves);
      }),
  );

  server.registerTool(
    'get_usage',
    {
      title: 'Read what this account has used',
      description:
        'What this account has used: running hours weighted by cores and memory, the storage it holds, and the per-computer breakdown behind the totals. Read it before and after a batch to monitor resource use. These measurements do not add a runtime charge to a monthly subscription, and AI-credit usage is separate; on pay as you go compute and disk are priced from them, get_credits is the record of what was charged, and the two need not match. Defaults to the current billing period (on pay as you go, the calendar month). READ THE FIRST LINE OF THE ANSWER: usage history that is missing makes the totals too LOW rather than absent, and that line is where the answer says so. macOS computers are never in these figures: their hours, disk and snapshots are left out of every total and of the per-computer list, and nothing in the answer flags it. Where a Mac is charged for on pay as you go, it is by the UTC day, as a `compute` entry in get_credits.',
      inputSchema: {
        from: z
          .string()
          .optional()
          .describe(
            'Start of the window, RFC 3339 with a time zone — "2026-08-01T00:00:00Z". Omit for the start of the billing period, and send it WITH `to` when you are asking about a period that has closed — `to` on its own is measured from the current period and is refused. A timestamp without a zone is refused rather than guessed at. Records go back 399 days.',
          ),
        to: z
          .string()
          .optional()
          .describe(
            'End of the window, same format. Omit for now. A time in the future is answered as now, and the answer says which instant it used. The window itself may be at most 62 days — every hypervisor replays its ledger a day at a time to answer — so read an older period by naming both bounds rather than by widening this one.',
          ),
      },
      annotations: { readOnlyHint: true },
    },
    ({ from, to }, extra) =>
      guarded(async () => {
        const body = (await session.api
          .with(extra.signal)
          .json('GET', P.USAGE, { query: P.usageQuery(from, to) })) as Usage;
        // `0 vCPU-hours` is a usage total, and a missing totals object is not one. The
        // fields inside it still default — a meter that sent no `disk_gb_months`
        // is saying zero — but the object holding them has to have arrived, or
        // this answers with a figure nobody metered in the shape of one somebody
        // did, on the one call whose output is used to compare resource use.
        const totals = body?.usage;
        if (totals === null || typeof totals !== 'object' || Array.isArray(totals)) {
          return refused(
            `GET /usage answered with ${shapeOf(totals)} where the totals object goes, so there are no figures to report. This is NOT an account that used nothing.`,
            body,
          );
        }
        return said(usageLine(body), body);
      }),
  );

  server.registerTool(
    'wait_for_computer',
    {
      title: 'Wait for a computer to be ready',
      description:
        'Poll until the computer is running, or until the software inside it answers. Use "guest" before exec, files or windows, and before expecting a screenshot to show a desktop rather than a boot screen; on Linux "guest" also waits until the desktop session is logged in, so exec with desktop: true is not refused as having no desktop session; on a computer with secrets bound, "guest" also waits until they have reached the desktop, so a command run next sees them, on one whose browser proxy is being set or removed it waits until its browsers have the change, and on one whose egress proxy is waiting for its credentials it waits until they arrive, since every connection the computer opens meanwhile is closed. Reports progress while it waits, so a client that sends a progressToken and sets resetTimeoutOnProgress can hold the request open; a client that cannot should lower timeout_s and call again rather than watch its own default timeout cancel the wait.',
      inputSchema: {
        ...idArg,
        until: z
          .enum(['running', 'guest'])
          .default('guest')
          .describe(
            '"running" is the hypervisor reporting the VM up. "guest" is the software inside it answering, which is what exec and a painted desktop actually need — its desktop session logged in on Linux, and, on a computer with secrets bound, its secrets delivered, on one with a browser proxy, its browsers holding it, and on one with an egress proxy that names credentials, its host holding them. So "guest" here waits for more than waitForGuest in the SDKs, which returns once the guest agent answers.',
          ),
        timeout_s: z
          .number()
          .int()
          .min(5)
          .max(900)
          .default(180)
          .describe(
            'How long to wait, in seconds, before handing back. Allow 300 for a macOS computer that is booting: it can take about five minutes. Giving up changes nothing.',
          ),
      },
      // No readOnlyHint — this is not a pure read, so the hint would overclaim —
      // but destructiveHint set, because the spec defaults it to TRUE once
      // readOnlyHint is absent and this destroys nothing (OPL-4516). Without it,
      // waiting for a machine to finish booting asks the operator whether
      // destructive updates may be performed.
      //
      // Idempotent: asking again gives the same answer, and a host gating
      // retry-of-a-timed-out-call on this flag should not refuse.
      annotations: { destructiveHint: false, idempotentHint: true },
    },
    ({ computer_id, until, timeout_s }, extra) =>
      guarded(async () => {
        const id = session.resolve(computer_id);
        // timeout_s used to gate only the top of the loop, which bounds how
        // often this asks and not how long any one ask may take. Node's fetch
        // has no response deadline of its own beyond undici's five-minute
        // header timeout, so a single stalled poll could hold a wait told to
        // give up in thirty seconds for minutes past its word — and the tool's
        // whole contract is that it comes back when it said it would.
        //
        // One signal for the whole wait rather than one per poll: the deadline
        // is a property of the wait, and arming a fresh timer on every turn
        // would leave hundreds of them live across a fifteen-minute window.
        const untilDeadline = AbortSignal.timeout(timeout_s * 1000);
        const signal = extra.signal
          ? AbortSignal.any([extra.signal, untilDeadline])
          : untilDeadline;
        const api = session.api.with(signal);
        const beat = heartbeat(extra, server.server);
        try {
          let last = 'unknown';
          // Open the progress channel before the first status read. That read
          // has the same network and response deadlines as every later poll,
          // so it can be the whole wait rather than a quick prelude to it.
          await beat(`Waiting for ${id} — asking the platform for its status.`);
          // Kept so the give-up message can name it. A hypervisor that was
          // unreachable for the whole window is the single most useful thing to
          // report, and swallowing every transient would end the wait saying only
          // that the status was never seen.
          let blocked: string | undefined;
          // Which proxy flag, if any, held the last status read, so the give-up
          // can name it. Only the last read counts, so a wait that ran out on
          // egress_proxy_pending may have met an ordinary delivery: the give-up
          // invites another wait first, and names what clears a flag that
          // persists (a deleted credentials secret, an update whose answer was
          // lost) as the fallback. browser_proxy_pending is named too, so a
          // wait held on it does not
          // end saying only "last seen running".
          let heldOn: 'egress' | 'browser' | 'desktop' | undefined;
          // Turns on which a running computer answered "not yet" (secrets on
          // their way, a proxy pending, no desktop session), which ramp the
          // sleep: see rampDelay. Every other turn keeps POLL_MS or pollDelay.
          let notYet = 0;
          while (!untilDeadline.aborted) {
            // The caller giving up ends the wait. The signal aborts the request
            // in flight, but nothing about an aborted request stops the next
            // iteration from starting one — so a cancelled call would go on
            // polling the platform for the rest of its timeout_s, up to fifteen
            // minutes of traffic on behalf of nobody.
            if (extra.signal?.aborted) return cancelled(id, last);
            // The status read is exactly as transient-prone as the guest probe
            // below it — a hypervisor that cannot be reached answers 503, which
            // is the ordinary weather of a machine still coming up. Letting that
            // out would abort the one tool whose entire job is to keep asking.
            let c: Computer;
            try {
              c = unwrapComputer(await api.json('GET', P.computer(id)));
            } catch (err) {
              // The caller's own signal is checked first, and by identity rather
              // than by reading the error: the request is now bound to two
              // deadlines, and only one of them means anybody stopped caring.
              if (extra.signal?.aborted) return cancelled(id, last);
              // A body stream can also fail without either signal firing (an
              // undici idle timeout is an AbortError). That is a transport
              // failure, not a cancellation, and is retried below as transient.
              // Only the deadline signal proves the wait's own timer arrived.
              if (err instanceof CancelledError) {
                if (untilDeadline.aborted) {
                  blocked = `the status read was still in flight when the ${timeout_s}s deadline arrived`;
                  break;
                }
                blocked = err.message;
                await beat(`Waiting for ${id} — the platform could not be asked: ${blocked}`);
                await sleep(POLL_MS, signal);
                continue;
              }
              if (!isTransientForPoll(err)) throw err;
              blocked = errorLine(err);
              await beat(`Waiting for ${id} — the platform could not be asked: ${blocked}`);
              await sleep(pollDelay(err), signal);
              continue;
            }
            blocked = undefined;
            heldOn = undefined;
            session.noteResolution(id, c.resolution);
            last = c.status ?? 'unknown';
            // ONE beat per turn, and this is not it when a guest probe is about to
            // run. Beating here and again in the probe's failure branch sent two
            // notifications per poll — and because the two lines DIFFER, each read
            // as news to the throttle and neither was ever held, so the steady
            // state of the commonest long wait was twice the per-poll rate the
            // interval exists to avoid (/code-review).
            //
            // Fixed by making the two say the SAME thing rather than by silencing
            // this one, which was the first attempt and dropped the wrong half of
            // the pair (/code-review again). The probe below is the longest call
            // in the loop — an undici header timeout or a proxy 524 can hold it
            // for minutes — so the beat that must survive is the one IN FRONT of
            // it. The 409 branch repeats this line and the throttle holds it; a
            // probe that fails some other way says so, which is news and goes out.
            await beat(
              until === 'guest' && last === 'running'
                ? `Waiting for ${id} — running; asking the guest.`
                : `Waiting for ${id} — ${last}.`,
            );
            if (last === 'build-failed') {
              // `refused`, for the reason `cancelled` is: the wait never reached
              // what it was told to wait for, and this one never will. A caller
              // reading `isError` to decide whether to go on would otherwise see
              // a build that failed and a guest that answered as the same result.
              //
              // `build.source` is what the machine was built *from*, not why the
              // build failed — printed bare after "Build failed:" it reads as the
              // reason and names an image instead of a cause. `start_error` is
              // the field that carries a diagnostic, so prefer it and label the
              // source as the source when that is all there is.
              const why = c.start_error
                ? `: ${c.start_error}`
                : c.build?.source
                  ? ` (built from ${c.build.source}) — the platform gave no reason`
                  : ' — the platform gave no reason';
              return refused(
                `Build failed${why}. This does not resolve on its own.`,
                withoutCredentials(c),
              );
            }
            // Its files were partly removed and its disk is gone: the platform
            // refuses to start or use it, and only deleting it again clears it.
            // Waiting spent the whole budget and then reported "last seen
            // half-removed", which is the state the caller passed in (Codex
            // review). Not qualified by the pool: nothing can be admitted for a
            // machine with no disk.
            if (last === 'half-removed') {
              return refused(
                `${id} is half-removed: its files were partly removed, it cannot be started or used again, and delete_computer is what clears it.`,
                withoutCredentials(c),
              );
            }
            // Neither of the next two resolves on its own, so spinning on either
            // burns the whole timeout waiting for something nobody is going to do.
            //
            // Unless somebody is. `status` is read from the guest process, so a
            // start that has been ADMITTED reads as `stopped` while it boots and
            // as `suspended` while it resumes — the session record is spent only
            // on the way out of a start that worked. Refusing there tells a model
            // to call start_computer on a computer that is already starting, and
            // the obvious next thing it does is start it a second time.
            //
            // nothingAdmitted is the platform's own word for idle, and it is
            // absent-aware: a host that did not answer has not said nothing is
            // coming, so the wait goes on rather than refusing (OPL-4631).
            // A Mac reports no reservation and needs none: see `idle`.
            if (last === 'suspended' && idle(c)) {
              return refused(
                c.os === 'macos'
                  ? `${id} is suspended, and that state does not clear by itself. If it was just started, resuming it failed. start_computer resumes the saved session, or tries again.`
                  : `${id} is suspended, and that state does not clear by itself. start_computer resumes the saved session in about a second.`,
                withoutCredentials(c),
              );
            }
            if (last === 'stopped' && idle(c)) {
              const why =
                typeof c.secrets_error === 'string' && c.secrets_error.trim()
                  ? ` Its secrets were not delivered, so the platform stopped it: ${c.secrets_error.trim()}.`
                  : '';
              return refused(
                c.os === 'macos'
                  ? `${id} is stopped, and that state does not clear by itself.${why} If it was just started, its boot failed. start_computer boots it, or tries again.`
                  : `${id} is stopped.${why} start_computer boots it.`,
                withoutCredentials(c),
              );
            }
            if (last === 'running') {
              if (until === 'running')
                return said(`Running: ${describe(c)}`, withoutCredentials(c));
              // A bound computer runs, and its guest answers, a few seconds
              // before its secrets land — and a command run in between sees
              // them unset. "guest" is what a caller waits on before exec, so
              // it waits for those too. A delivery that fails stops the
              // computer, which the stopped refusal below then reports. On a
              // platform without secrets_delivering, the receipt says instead.
              if (secretsOnTheirWay(c)) {
                await beat(`Waiting for ${id} — running; its secrets are still on their way.`);
                await sleep(rampDelay(notYet++), signal);
                continue;
              }
              // The same gap for a browser proxy: the guest answers before the
              // policy is on disk, and a browser opened in between goes out
              // directly. Never pending on a computer that is not running, so
              // this is the only place it can be waited on.
              if (c.browser_proxy_pending === true) {
                heldOn = 'browser';
                await beat(
                  `Waiting for ${id} — running; its browser proxy is still being applied.`,
                );
                await sleep(rampDelay(notYet++), signal);
                continue;
              }
              // And for an egress proxy whose credentials have not reached the
              // host: the guest answers, but every connection it opens is
              // closed until they do, so a command run next cannot reach out.
              if (c.egress_proxy_pending === true) {
                heldOn = 'egress';
                await beat(
                  `Waiting for ${id} — running; waiting for the egress proxy's credentials (egress_proxy_pending), which usually arrive within seconds.`,
                );
                await sleep(rampDelay(notYet++), signal);
                continue;
              }
              // "The guest is up" is not a status the platform reports, so it is
              // asked rather than waited for: a trivial exec either answers, or
              // refuses with the 409 that says the agent is not up yet.
              try {
                await api.send('POST', P.computerAction(id, 'exec'), {
                  body: P.execBody({ command: 'true', timeout_s: 5 }),
                });
              } catch (err) {
                // The same two deadlines as the status read above, and for the
                // same reason: this catch used to judge the error alone, so a
                // cancellation during the guest probe left the wait throwing what
                // read as a platform outage instead of saying the caller had
                // hung up. Half the loop knew to check the signal and half did
                // not, which is the worse of the two ways to be inconsistent.
                if (extra.signal?.aborted) return cancelled(id, last);
                if (err instanceof CancelledError) {
                  if (untilDeadline.aborted) {
                    blocked = `the guest probe was still in flight when the ${timeout_s}s deadline arrived`;
                    break;
                  }
                  blocked = err.message;
                  await beat(
                    `Waiting for ${id} — running; the platform could not be asked: ${blocked}`,
                  );
                  await sleep(POLL_MS, signal);
                  continue;
                }
                // `starting` is the agent not up yet and polls; `unavailable` polls too,
                // because the status read on the next turn names a stop itself. A 409 with
                // no word is not this route's settling state (only a desktop exec has one),
                // so it, and every other permanent word, ends the wait (OPL-6081).
                if (!isTransientForPoll(err, { unavailable: true })) throw err;
                // What actually refused, rather than one sentence for every
                // failure. A 409 IS the guest not being up yet — that is the
                // probe working, and it repeats the line beat in front of the
                // probe so the throttle holds it. A 503 is a hypervisor nobody
                // can reach and a transport abort is neither: saying "the guest
                // is not answering" over those tells the person watching the log
                // the one thing this channel exists to get right.
                //
                // And it SETS `blocked`, which it never did — not before this
                // change and not after the first version of it. A wait that spent
                // its whole window failing the probe on 503s gave up saying "was
                // last seen running" and named nothing, while the progress
                // channel had been reporting the hypervisor the entire time: the
                // same contradiction this comment set out to remove, pointed the
                // other way (/code-review). Deliberately not for the 409, where
                // the platform did answer and `blocked` would be a lie about it.
                if (!(err instanceof ConflictError)) {
                  blocked = errorLine(err);
                }
                await beat(
                  err instanceof ConflictError
                    ? `Waiting for ${id} — running; asking the guest.`
                    : `Waiting for ${id} — running; the platform could not be asked: ${blocked}`,
                );
                // The guest probe's own failure decides this turn's interval, for
                // pollDelay's reason. The ordinary path below keeps POLL_MS.
                await sleep(pollDelay(err), signal);
                continue;
              }
              // The guest agent answers a few seconds before the desktop user is
              // logged in, and a desktop exec sent in between is refused with a
              // 409 carrying no `reason` — deliberately, since the same sentence
              // describes a guest where nobody will ever log in, so only a
              // caller that knows it has just booted can wait it out. Linux
              // only; an absent `desktop` is X11 and is waited on, an explicit
              // empty one is not.
              const desktop = (c as { desktop?: unknown }).desktop;
              if (c.os !== 'linux' || desktop === '') {
                return said(`Guest is answering: ${describe(c)}`, withoutCredentials(c));
              }
              let probe: { timed_out?: unknown; exit_code?: unknown } | undefined;
              try {
                probe = await api.send<{ timed_out?: unknown; exit_code?: unknown }>(
                  'POST',
                  P.computerAction(id, 'exec'),
                  { body: P.execBody({ command: 'true', timeout_s: 5, desktop: true }) },
                );
              } catch (err) {
                // The guest probe's rules, in the same order.
                if (extra.signal?.aborted) return cancelled(id, last);
                if (err instanceof CancelledError) {
                  if (untilDeadline.aborted) {
                    blocked = `the desktop probe was still in flight when the ${timeout_s}s deadline arrived`;
                    break;
                  }
                  blocked = err.message;
                  await beat(
                    `Waiting for ${id} — running; the platform could not be asked: ${blocked}`,
                  );
                  await sleep(POLL_MS, signal);
                  continue;
                }
                // A computer that stopped answers 409 `unavailable`, which polls through
                // here: the status read on the next turn names it. A 409 with no word is
                // the route's documented answer for a desktop session not up yet.
                if (!isTransientForPoll(err, { unavailable: true, reasonless409: true })) throw err;
                if (err instanceof ConflictError) {
                  heldOn = 'desktop';
                } else {
                  blocked = errorLine(err);
                }
                await beat(
                  err instanceof ConflictError
                    ? `Waiting for ${id} — running; the guest answers, and its desktop session is not active yet.`
                    : `Waiting for ${id} — running; the platform could not be asked: ${blocked}`,
                );
                // A 409 is the session not logged in yet, the ordinary answer
                // here, so it ramps; anything else is a failed poll.
                await sleep(
                  err instanceof ConflictError ? rampDelay(notYet++) : pollDelay(err),
                  signal,
                );
                continue;
              }
              // Only a `true` that FINISHED with 0 is evidence of a session. The
              // platform refuses a missing session only once its in-guest lookup
              // completes: a lookup still running at the probe's five seconds
              // answers 200 with `timed_out` set, which says nothing either way,
              // and neither does an empty or non-zero answer. Polled through.
              if (probe?.timed_out !== true && probe?.exit_code === 0) {
                return said(`Guest is answering: ${describe(c)}`, withoutCredentials(c));
              }
              heldOn = 'desktop';
              await beat(
                `Waiting for ${id} — running; the guest answers, and its desktop session is not active yet.`,
              );
              await sleep(rampDelay(notYet++), signal);
              continue;
            }
            await sleep(POLL_MS, signal);
          }
          // Also a refusal: the deadline passed without the condition being met,
          // which is the same shape of answer as a cancellation and not the same
          // as success. The message still says to call again, because the state
          // it was waiting on may yet arrive.
          //
          // Behind an egress proxy still waiting for its credentials, the
          // answer names that state. It still says to call again first: the
          // flag is read afresh on every poll, so a wait that ran out on it may
          // have met an ordinary delivery a few seconds long. Only a flag that
          // persists across waits points at something the caller has to fix,
          // and even then removing the proxy is the user's call, not a fix: it
          // sends every connection directly.
          return refused(
            blocked
              ? `Gave up after ${timeout_s}s; the platform could not be asked about ${id} for the whole wait — the last attempt said: ${blocked}. Nothing was changed — call again to keep waiting.`
              : heldOn === 'egress'
                ? `Gave up after ${timeout_s}s; ${id} is running, but its egress proxy's credentials have not reached its host yet (egress_proxy_pending), so every connection it opens is closed until they do. Nothing was changed — call again to keep waiting. If it persists across waits, the secret its egress_proxy.credentials_secret_id names may have been deleted, or an earlier update_computer egress_proxy change may have got a 5xx or no answer: send the egress_proxy setting again with update_computer, naming a secret that exists (list_secrets). Removing the proxy with null is for the user to decide, not a fix: it sends all of the computer's traffic directly.`
                : heldOn === 'browser'
                  ? `Gave up after ${timeout_s}s; ${id} is running, but its browser proxy was still being applied in the guest (browser_proxy_pending), so a browser opened now may not use it. Nothing was changed — call again to keep waiting; if it persists, send the browser_proxy setting again with update_computer.`
                  : heldOn === 'desktop'
                    ? `Gave up after ${timeout_s}s; ${id} is running and its guest answers, but its desktop session is not active yet — the desktop user may still be logging in, or nobody is logged in — so exec with desktop: true is refused until it is. Nothing was changed — call again to keep waiting.`
                    : `Gave up after ${timeout_s}s; ${id} was last seen ${last}. Nothing was changed — call again to keep waiting.`,
          );
        } finally {
          await beat.stop();
        }
      }),
  );

  server.registerTool(
    'get_desktop_url',
    {
      title: 'Get a link to watch the desktop',
      description: `A URL that opens this computer's live desktop in a browser. Watch-only by default. These are credentials in a link: anyone holding one has that desktop. ${DESKTOP_LINK_ENDS} ${DESKTOP_LINK_LIMITS} These limits do not apply to a macOS computer.`,
      inputSchema: {
        ...idArg,
        control: z
          .boolean()
          .default(false)
          .describe(
            'Return the full-control URL instead of the watch-only one. It carries a token that is root-equivalent on that machine — the watch-only socket has input dropped by the platform, not merely hidden by the client.',
          ),
      },
      // NO readOnlyHint, for a reason distinct from both the ones already in
      // this codebase: the SPEND rule (OPL-4499 — cursor_position and read_file
      // resume a suspended computer) and the CONSUMING-READ rule (exec_poll,
      // poll_events and wait_for_event advance a cursor no later call can
      // re-read, and wait_for_file_change also configures). This is a fourth,
      // decided in OPL-4505 and written here so it is not re-litigated.
      //
      // `GET /computers/:id` modifies nothing and spends nothing, so under the
      // rule as first written the hint was accurate. What the rule was missing
      // is that the annotation does not only describe the route: clients treat
      // it as licence to call without asking, which is the reading input.ts
      // already states beside `cursor_position`. This call hands back a
      // credential — with `control: true`, one that is root-equivalent on the
      // machine — so under a host that auto-approves read-only tools, a model
      // could pass out control of a desktop with nobody asked. The description
      // says "these are credentials in a link", but a description is not a gate.
      //
      // So, added to the list: the hint is withheld from a tool that returns a
      // CREDENTIAL-EQUIVALENT. This is the only one today; the next tool that
      // hands back a token, a signed URL or a key belongs here with it rather
      // than in an argument about whether a read is a read.
      //
      // Credential-equivalent, and deliberately not "sensitive". A screenshot
      // of a desktop with a password on it is sensitive, and it is not
      // something this call revealed the keys to — a rule drawn that wide would
      // take the hint off every read there is, which is why `screenshot`,
      // `read_clipboard` and `list_windows` keep theirs.
      //
      // The other two flags are set rather than left to default, for the reason
      // `cursor_position` sets them: the spec defaults destructiveHint to TRUE
      // and idempotentHint to FALSE once readOnlyHint is gone, so leaving them
      // out would have a host asking whether it may perform destructive updates
      // in order to read a URL, and refusing to retry a call that is safe to
      // retry.
      annotations: { destructiveHint: false, idempotentHint: true },
    },
    ({ computer_id, control }, extra) =>
      guarded(async () => {
        const id = session.resolve(computer_id);
        const c = unwrapComputer(await session.api.with(extra.signal).json('GET', P.computer(id)));
        const vnc = c.vnc as Record<string, unknown> | undefined;
        if (!vnc) {
          // `refused`: the caller asked for a URL and there is none. Said as a
          // success, an orchestrator reading `isError` cannot tell a link from
          // the absence of one, and hands the next step a sentence where it
          // expected an address.
          const expires = await keyExpires(session.api, extra.signal);
          return refused(
            expires
              ? `No desktop credentials on ${id}: ${EXPIRING_KEY_NO_DESKTOP}`
              : `No desktop credentials on ${id} right now. The platform omits them when the computer is not running, when its hypervisor could not be reached, or from an API key that expires — a URL built over nothing looks exactly like a working one until it is used.`,
          );
        }
        // A `vnc` object that is missing the requested key is the same answer as
        // no `vnc` at all, and has to read like it. `JSON.stringify` drops an
        // undefined value rather than recording it, so handing the object
        // straight over would print `{}` underneath a sentence promising full
        // control of the machine — the reader is told a link was given and
        // shown nothing to reconcile that against.
        // Read as strings rather than trusted as them. `vnc` carries a boolean
        // now (`clipboard`, below), so the object is no longer one type — and a
        // number or an object arriving where a URL goes has to read as an absent
        // link rather than be handed on as one, which is what the check below
        // decides.
        const link = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
        const links = control
          ? { url: link(vnc.url) }
          : { view_url: link(vnc.view_url), embed_url: link(vnc.embed_url) };
        if (!Object.values(links).some(Boolean)) {
          return refused(
            `The platform is holding desktop credentials for ${id} but sent no ${control ? 'control' : 'watch-only'} URL among them. ${control ? 'Ask without control: true for the watch-only link.' : 'Try again in a moment, or ask with control: true.'}`,
          );
        }
        // Whether the CLIPBOARD crosses this socket, which the platform now
        // answers (OPL-3870). Three terms this server cannot see — the vdagent
        // channel QEMU was given at its last cold boot, whether the image the
        // computer was built from was verified to carry the agent, and the
        // guest's OS — resolved into one boolean on the same body the links
        // came from, so it costs no second call and no cache.
        //
        // Absent reads as false, deliberately, and not as "unknown": the two
        // ways to be wrong are not symmetric. A false about a working bridge
        // costs the model nothing, since read_clipboard and write_clipboard work
        // there too, while a true about an absent one is the silently dropped
        // paste the field exists to end. mandala-computer-python's `VncConnect`
        // defaults it the same way and for the same reason.
        const bridged = vnc.clipboard === true;
        const mac = c.os === 'macos';
        const socket = bridged
          ? 'THE CLIPBOARD CROSSES THIS SOCKET on this computer — the platform says so, so a noVNC ' +
            'client that negotiates the extended cut text pseudo-encoding copies and pastes over this ' +
            'link on its own and nothing here has to be called. That is the transport being OPEN ' +
            'rather than a paste being guaranteed: the FIRST paste of a session is often dropped, ' +
            'because the guest PULLS the text and the agent inside it may not own the selection yet — ' +
            "send it again — and a browser will not hand the guest's clipboard back without focus and " +
            'permission. It is also what was PROVISIONED rather than a live check. Somebody with root ' +
            'in that guest can stop or remove the agent afterwards and this answer does not move, so ' +
            'treat it as stale after anything that modified the guest, and fall back to read_clipboard ' +
            'and write_clipboard — which work there too, and do not fight over the selection, because ' +
            'they write the same one the agent then offers onward.'
          : 'THE CLIPBOARD DOES NOT CROSS THIS SOCKET on this computer — the platform says so. Text ' +
            'pasted into it reaches QEMU and stops, silently, with nothing to catch, so do not ask a ' +
            'person to paste into this desktop. read_clipboard and write_clipboard are the answer and ' +
            'need none of the hardware. If you want the socket half anyway, it has two halves and they ' +
            'are acquired separately. The CHANNEL comes from a COLD start — stop_computer then ' +
            'start_computer, or restart_computer on a computer that is already stopped, which starts ' +
            'it; restart_computer on a RUNNING one does NOT do it, because that resets the guest ' +
            'rather than rebuilding the machine QEMU was given, and a resumed or snapshot-restored ' +
            'session keeps the topology of the capture it came from. The AGENT comes from the IMAGE ' +
            'the computer was created from, and nothing moves an existing computer onto a newer one: ' +
            'installing spice-vdagent in the guest may make a paste work but does not change this ' +
            'answer, an image the platform has not verified reads the same way even where the agent is ' +
            'present, and a Windows guest never has it whatever the hardware says. So if you cold-start ' +
            'for this, the order is stop_computer, start_computer, wait_for_computer until the guest is ' +
            'up, then get_desktop_url again to read the new answer — and test with a sentinel string ' +
            'rather than with text you cannot afford to lose. This link keeps working across that: a ' +
            'stop and a start do NOT reissue the credentials. restart_computer does, and so does a move ' +
            'to another workspace (move_computer_to_workspace), so use restart_computer on a stopped ' +
            'computer when you want the cold boot AND a fresh credential. It is refused while a session is suspended, and a computer starting ' +
            'for the FIRST time may load the boot capture it was created from instead, which carries ' +
            'that capture topology.';
        return control
          ? said(
              'Full control — keyboard and pointer. Treat this link as a password for that ' +
                `desktop. ${DESKTOP_LINK_ENDS} A restart is what revokes one that has leaked.\n\n` +
                (mac ? '' : `${DESKTOP_LINK_LIMITS}\n\n`) +
                (mac
                  ? 'This is a macOS computer: read_clipboard, write_clipboard and paste_text are ' +
                    'refused there, and no restart changes that. Enter text with type_text (ASCII ' +
                    'only) or work through exec.'
                  : 'TO MOVE TEXT, use read_clipboard and write_clipboard. They need nothing of the ' +
                    "hardware, but on Linux they require a desktop image with its desktop's clipboard tool " +
                    'installed: xclip on X11, wl-clipboard (wl-paste/wl-copy) on Wayland images such as ' +
                    'Omarchy. An image without that tool gets a 400 from both tools that names it, which ' +
                    'retrying or restarting does not clear: install that package in the guest with exec ' +
                    '(it runs as root). Where it is present, prefer the ' +
                    'tools, and do not start by asking a person to paste into the desktop. ' +
                    'They also work on Windows, through the signed-in desktop session. Do NOT reach for xclip through exec instead: exec runs a login shell, so ' +
                    "the guest user's profile prints onto the same output your command does, ahead of it, " +
                    'which corrupts a read you are trying to parse; and a write through exec has to leave ' +
                    'xclip resident, redirect its output, travel base64 to survive an apostrophe, and then ' +
                    'be polled for, because being granted an X selection is asynchronous and a detached ' +
                    'xclip gives up its exit status. write_clipboard does all of that in one call and ' +
                    'confirms the selection was taken before it answers.\n\n' +
                    socket),
              links,
            )
          : said(
              'Watch-only. The platform drops input on this socket, so it is safe to hand to ' +
                "somebody. The guest's clipboard does not come back over it either, and that is " +
                'enforced rather than asked for: the daemon takes the clipboard capability out of the ' +
                'connection as it is negotiated, so a patched client gains nothing by asking. What the ' +
                'person at the desktop COPIES does not reach whoever holds this link — though the ' +
                'screen still does, so a password visible on it is not protected by this. The ' +
                "platform's own clipboard answer for a watch-only link is therefore always no, " +
                'whatever the computer itself can do: it describes the socket you were handed rather ' +
                'than the machine, so ask with control: true before concluding anything about the ' +
                'computer.' +
                (mac ? '' : `\n\n${DESKTOP_LINK_LIMITS}`),
              links,
            );
      }),
  );

  // Making and destroying machines. Registered by default — a one-line install
  // that cannot produce a desktop is not much of a demo — and absent rather
  // than present-and-refusing when an operator turns them off, because a tool a
  // model can see is a tool it will try. See ToolOptions.lifecycle.
  if (!opts.lifecycle) return;

  // A left-out workspace_id under a saved profile's default (OPL-5644).
  const createScopeDefault = scopeDefault(
    session,
    "this key's workspace, or none",
    'create_computer refuses a call without workspace_id',
  );
  server.registerTool(
    'create_computer',
    {
      title: 'Create a computer',
      description:
        'Build a new cloud desktop and select it for this session. Creating a computer consumes storage; running it consumes running capacity on this account. Continue an image preparation refusal only as its result instructs, retaining all original create arguments, including template, and adding the returned preparation token as an argument. This token is not a create idempotency key. Stop after success; never automatically replay after a lost or ambiguous response without the idempotency_key that response names — with it, the same call answers the first one\'s result instead of building a second computer. A macOS computer is made on the one Mac assigned to the account, which holds at most two, counting stopped, suspended and building ones, and keeps each one\'s memory aside until it is deleted. When a create from a macOS template is refused with 503 code host_full, or with a message that begins "No hypervisor can take a new computer right now" or "No hypervisor has room for that computer right now", check list_computers before sending it again: if the Mac is full, waiting, stopping or suspending does not help. Ask the user which macOS computer to delete, or, with fewer than two, ask for less ram_mb.' +
        createScopeDefault,
      inputSchema: {
        name: z.string().optional().describe('A label. The platform picks one if you do not.'),
        size: z
          .string()
          .optional()
          .describe(
            'A named size from list_sizes, e.g. "large" — the fast path, since these are the shapes the platform keeps pre-booted. It sets template, cpu, ram_mb and disk_gb together, so send it alone or the explicit fields alone, never both.',
          ),
        template: z
          .string()
          .optional()
          .describe(
            'From list_templates: the short name of a template the platform publishes, e.g. "base" for Linux/Xfce, or a pinned ref (namespace/name@version) — which a template you published must be named by. A short name that is none of the published templates falls back to base — except while list_templates is INCOMPLETE (a host did not answer), when the create is refused with a retryable 503 that changed nothing; send it again shortly with the same idempotency_key, or pass a ref to avoid the guess. A ref that names nothing is refused. Defaults to base.',
          ),
        template_transfer: z
          .string()
          .refine((value) => value.trim().length > 0, 'template_transfer must not be blank')
          .optional()
          .describe(
            'Nonblank opaque token from an image preparation refusal; preserve it exactly. When the result permits continuation, keep all original create arguments including template, add this token, and wait for the supplied delay. Requires template and cannot be combined with size. Not a create idempotency key: stop after success and never automatically replay after a lost or ambiguous response.',
          ),
        cpu: z.number().int().min(1).optional(),
        ram_mb: z.number().int().min(512).optional(),
        disk_gb: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe(
            "The template's own disk is a FLOOR, not a default — read it from list_templates. A smaller number is raised to it silently and the raised figure counts against storage limits, so asking for less than the template needs spends more of the plan's disk pool than the number here suggests and can be refused outright. On a macOS template it is also the only size offered: a larger number is refused with a 422, so leave this out.",
          ),
        resolution: z
          .string()
          .optional()
          .describe(
            'WIDTHxHEIGHT or WIDTHxHEIGHTxDEPTH, 640x480 to 3840x2160, even numbers, depth 16, 24 or 32 (24 when left out); anything else is refused. Create-time only — the display is a QEMU property and there is no route that changes it later. Defaults to 1280x800x24. On a macOS template the screen size is fixed, so leave this out: a plain WIDTHxHEIGHT is ignored, and one with a depth is refused with a 400.',
          ),
        start: z.boolean().optional().describe('Boot it immediately. True by default.'),
        secrets: secretBindingsSchema(false)
          .optional()
          .describe(
            `Secrets from the account to deliver into the desktop session each time the computer starts, each as an environment variable (\`env\`) or as a file (\`file\`, under ${FILES_DIR} on Linux). Only ids and names are sent — never a value. Secret ids come from list_secrets (create_secret stores a new one). Linux and macOS only (a Windows computer is refused), and only on a template whose image can receive them; any other is refused with 400 before anything is created. On macOS the values arrive once the desktop is up: env bindings are set in every new zsh (Terminal and exec), and file bindings appear under ${MACOS_FILES_DIR}/ instead of the Linux directory above; a binding removed while it runs is removed at once, but a value replaced later, or a binding added, waits for its next start. On Linux a value replaced later reaches the running computer live when bound as a file, and as a variable on an image that supports it reaches new shells and every exec, plain or with desktop: true. get_computer_secrets and set_computer_secrets read and change the bindings later.`,
          ),
        browser_proxy: browserProxySchema
          .nullable()
          .optional()
          .describe(
            `${BROWSER_PROXY_ABOUT} A create carrying one is always a cold boot. A credentials_secret_id must name a secret bound as a file in this create's secrets. A template you published may carry a default browser proxy, which the computer inherits when this is left out; send another proxy to use that instead, or null to create the computer with none. wait_for_computer with until="guest" waits until its browsers have it; update_computer changes or removes it later.`,
          ),
        egress_proxy: egressProxySchema
          .optional()
          .describe(
            `${EGRESS_PROXY_ABOUT} It is in effect from the first packet the computer sends: until a proxy's credentials reach its host, connections are closed, not sent directly (wait_for_computer with until="guest" waits for them). A create carrying one is never answered from the warm pool, and a clone does not inherit it. A credentials_secret_id naming no secret, or one whose value is not user:password, is refused with 400 before anything is created. update_computer changes or removes it later.`,
          ),
        workspace_id: workspaceIdString
          .optional()
          .describe(
            "The workspace to create the computer in, an id from list_workspaces. Its secrets and an egress proxy's credentials_secret_id are then named from that workspace's scope: its own secrets and the account-wide ones. Left out, the computer goes in this key's workspace, or in none for an account-wide key. A workspace this key cannot reach — another account's, one that does not exist, or any but its own for a key confined to a workspace — is not found, and nothing is created." +
              createScopeDefault,
          ),
        ends_at: endsAtArg
          .optional()
          .describe(
            `${END_TIME_ABOUT} An RFC 3339 time at least 10 minutes and at most 366 days from now, e.g. "2026-11-01T18:00:00Z". Give this or ends_in_hours, not both.`,
          ),
        ends_in_hours: endsInHoursArg
          .optional()
          .describe(
            `${END_TIME_ABOUT} Hours from now, fractions allowed (0.5 is half an hour); the platform turns it into ends_at. Give this or ends_at, not both.`,
          ),
        idempotency_key: buildIdempotencyKeyArg,
      },
      annotations: { destructiveHint: false, openWorldHint: true },
    },
    ({ idempotency_key, workspace_id: named, ...rest }, extra) =>
      guarded(async () => {
        // A write: an unreadable defaults.json refuses it with nothing sent,
        // rather than create the computer in no workspace, as
        // `mandala computers create` does.
        const { scoped, unknownDefault, byDefault } = profileDefault(session);
        const unknown = unknownDefault(named);
        if (unknown) return unknown;
        const workspace_id = scoped(named);
        const args = { ...rest, workspace_id };
        const key = idempotencyKeyFor(idempotency_key);
        let data: unknown;
        let replayed = false;
        let serverDate: number | undefined;
        const sentAt = Date.now();
        const started = performance.now();
        try {
          ({
            value: data,
            replayed,
            serverDate,
          } = await session.api.with(extra.signal).jsonReplayed('POST', P.COMPUTERS, {
            body: P.createBody(args),
            headers: idempotencyHeaders(key),
          }));
        } catch (error) {
          const body =
            error instanceof ConflictError
              ? (error.body as
                  | {
                      code?: unknown;
                      template_transfer?: unknown;
                      error?: unknown;
                      preparation?: unknown;
                    }
                  | undefined)
              : undefined;
          if (body?.code === 'template_image_preparing' && error instanceof ConflictError) {
            const preparation = body.preparation;
            const state =
              preparation && typeof preparation === 'object'
                ? (preparation as { state?: unknown }).state
                : undefined;
            const tokenPresent =
              typeof body.template_transfer === 'string' &&
              body.template_transfer.trim().length > 0;
            const originalSupportsContinuation =
              typeof args.template === 'string' &&
              args.template.trim().length > 0 &&
              args.size === undefined;
            const canContinue =
              originalSupportsContinuation &&
              tokenPresent &&
              typeof state === 'string' &&
              ['preparing', 'copying', 'ready'].includes(state) &&
              error.retryAfterMs !== undefined;
            const advice =
              state === 'failed'
                ? 'Image preparation failed. Inspect preparation.error before deciding what to do next; do not automatically wait or retry.'
                : canContinue
                  ? `Wait ${error.retryAfterMs} milliseconds, then repeat create_computer with all original identical arguments, including template, and this template_transfer token. Stop after success.`
                  : !originalSupportsContinuation
                    ? 'The original create must include a nonblank template and omit size to continue with this token. Inspect the original request and preparation details; do not automatically wait or retry.'
                    : 'The response does not supply a known continuation state, usable token, and valid delay. Inspect the preparation details; do not automatically wait or retry.';
            const refusal = withErrorMetadata(
              refused(
                `${typeof body.error === 'string' ? body.error : 'The template image is not available for this create.'} No computer has been created. ${advice} The token is not a create idempotency key. Never automatically replay after a lost or ambiguous response.`,
              ),
              error,
            );
            return {
              ...refusal,
              content: [
                ...refusal.content,
                ...said('Template preparation:', {
                  code: body.code,
                  template_transfer: body.template_transfer,
                  preparation,
                  retry_after_ms: error.retryAfterMs,
                }).content,
              ],
            };
          }
          return keyedFailure(error, 'create_computer', 'computer', key);
        }
        const answeredAt = Date.now();
        const durationMs = performance.now() - started;
        const c = unwrapComputer(data);
        // Selection and the sentence claiming it are the same decision. Bound
        // conditionally and reported unconditionally, a create that came back
        // without an id left this session pointing at whatever it held before
        // while telling the model the new machine was selected — so the next
        // call drove the old computer, or none.
        if (!c.id) {
          return refused(
            `Created ${describe(c)}, but the platform sent no id back, so nothing was selected and this session is still bound to whatever it was before. The machine may exist and consume resources — list_computers will say.`,
            withoutCredentials(c),
          );
        }
        session.bind(c.id, c.resolution);
        // Fail closed on an end time the answer does not carry: a platform
        // that predates end times ignores the field it does not know, and the
        // computer would then run until someone stops it while the model
        // believes it stops by itself. The computer is left exactly as it is.
        const { problem: endProblem, unconfirmed } =
          args.ends_at !== undefined || args.ends_in_hours !== undefined
            ? checkEndTime(args, c.ends_at, {
                sentAt,
                answeredAt,
                durationMs,
                serverDate,
                replayed,
              })
            : {};
        if (endProblem) {
          return refused(
            `Created and selected ${describe(c)}${operationClause(c)}, but its END TIME WAS NOT APPLIED as asked: ${endProblem} for computer ${c.id}, so do not rely on it stopping by itself. It was not stopped or deleted, and it counts against the plan; do not create another.${c.start_error ? ` It also did not start: ${c.start_error}` : ''} Tell the user, and stop or delete it when the work is done.`,
            withoutCredentials(c),
          );
        }
        // A create whose guest was made and then would not boot is not an
        // error: the machine exists and consumes resources, so it comes back stopped
        // with the reason on it. Saying so plainly is the difference between a
        // model retrying the start and a model creating a second computer.
        const chosen = byDefault(named);
        const where = chosen ? ` in workspace ${workspace_id}${chosen}` : '';
        const note = c.start_error
          ? `Created ${describe(c)}${where}${operationClause(c)}, but it did not start: ${c.start_error}\nThe computer exists, is stopped, is selected and counts against the plan; do not create another. Read the reason above before calling start_computer: a start refused for lack of disk space or capacity on its host answers the same way until space there is freed, so wait rather than retrying it in a loop, and say so.`
          : `Created and selected ${describe(c)}${where}${operationClause(c)}.`;
        return said(
          (args.template_transfer === undefined
            ? note
            : `${note} Stop retrying this create; the template_transfer token is not a create idempotency key.`) +
            (unconfirmed ? `\n\n${unconfirmed}` : ''),
          withoutCredentials(c),
        );
      }),
  );

  server.registerTool(
    'clone_computer',
    {
      title: 'Clone a computer',
      description:
        "Copy a computer's current disk to a new computer — the fork half of snapshot-and-fork. The source is untouched and must be stopped or suspended: a running source is refused with 409. A macOS source must be stopped with no saved session: a suspended one is refused with 409 reason unsupported, so stop it (which discards the session) or resume it and then stop it. The answer arrives as soon as the copy exists, reading status \"building\" while its disk is copied — wait for that to finish before starting it. The copy keeps the source's size and resolution (its disk carries a desktop laid out at that size), lands stopped, and has no secrets bound. A clone on a Mac needs a free place there (at most two macOS computers, stopped and suspended ones included) and as much free memory as its source has; when the Mac is full it is refused with 503 code host_full, which only deleting a macOS computer clears. The copy does not take the source's other settings either: idle_suspend_min (a never-suspend 0 included), the snapshot schedule, the end time, browser_proxy and egress_proxy are all unset on the copy. So no automatic snapshots are taken of it until you set a schedule with snapshot_schedule (not available on macOS computers), and its traffic goes out directly until you set a proxy. Set what it needs with update_computer once it is built and before you start it, and tell the user what was not carried over.",
      inputSchema: {
        ...idArg,
        name: z.string().optional().describe('A name for the copy.'),
        idempotency_key: buildIdempotencyKeyArg,
      },
    },
    ({ computer_id, name, idempotency_key }, extra) =>
      guarded(async () => {
        const id = session.resolve(computer_id);
        const key = idempotencyKeyFor(idempotency_key);
        let answer: unknown;
        try {
          answer = await session.api
            .with(extra.signal)
            .json('POST', P.computerAction(id, 'clone'), {
              body: name === undefined ? {} : { name },
              headers: idempotencyHeaders(key),
            });
        } catch (err) {
          return keyedFailure(err, 'clone_computer', 'copy', key);
        }
        const c = unwrapComputer(answer);
        if (!c.id) {
          return refused(
            `The platform accepted the clone of ${id} but sent no id back, so the copy cannot be identified. It may exist and consume resources — list_computers will say. The original stays selected.`,
            withoutCredentials(c),
          );
        }
        return said(
          `Cloned ${id} to ${describe(c)}${operationClause(c)}. The original stays selected; use_computer to switch.` +
            (c.operation_id
              ? ` wait_for_operation with ${c.operation_id} answers when its disk has been copied.`
              : ''),
          withoutCredentials(c),
        );
      }),
  );

  server.registerTool(
    'delete_computer',
    {
      title: 'Delete a computer',
      description:
        'Destroy a computer and its disk. Irreversible. Its snapshots are kept by default and become orphans, which can still be cloned but not restored. To destroy those too, read snapshot_holdings first and pass its fingerprint as `expect`.',
      inputSchema: {
        computer_id: z
          .string()
          .describe(
            'Required in full, even when one is selected — a delete is not a call to infer a target for.',
          ),
        confirm: z
          .literal(true)
          .describe('Must be true. This destroys the disk and everything on it.'),
        delete_snapshots: z
          .boolean()
          .default(false)
          .describe(
            'Also destroy every snapshot of this computer. Requires `expect`. Opt-in because the wrong answer here is unrecoverable: a snapshot kept by mistake costs storage, one destroyed by mistake costs the disk it was the last copy of.',
          ),
        expect: z
          .string()
          .optional()
          .describe(
            'The fingerprint from snapshot_holdings. The purge is refused unless it still names the same set, so a capture that finished after you looked cannot be swept up in a decision that was never about it.',
          ),
        idempotency_key: idempotencyKeyArg,
      },
      annotations: { destructiveHint: true, idempotentHint: true },
    },
    ({ computer_id, delete_snapshots, expect, idempotency_key }, extra) =>
      guarded(async () => {
        // The platform makes `expect` optional, for callers that cannot read the
        // holdings and so were never shown a set to be held to. An MCP caller
        // can read them — snapshot_holdings is right there — so here it is
        // required, and the refusal names the tool that produces it.
        //
        // Not fetched on the caller's behalf, which was the tempting shortcut
        // and is the wrong one. A fingerprint read a millisecond before the
        // delete binds the purge to whatever the set is now, not to what anyone
        // agreed to — and the race the expectation exists for is exactly that:
        // a capture that finishes between the decision and the click, then gets
        // destroyed by a confirmation that predates it.
        const fingerprint = expect?.trim() || undefined;
        if (delete_snapshots && !fingerprint) {
          return refused(
            'Refusing to purge snapshots without a fingerprint. Call snapshot_holdings on this computer, ' +
              'check that the count and size are what you meant to destroy, and pass its fingerprint as `expect`. ' +
              'Nothing has been deleted.',
          );
        }
        const key = idempotencyKeyFor(idempotency_key);
        let res: DeleteAnswer | undefined;
        try {
          res = await session.api
            .with(extra.signal)
            .send<DeleteAnswer>('DELETE', P.computer(computer_id), {
              query: {
                snapshots: delete_snapshots ? 'delete' : undefined,
                expect: delete_snapshots ? fingerprint : undefined,
              },
              headers: idempotencyHeaders(key),
            });
        } catch (err) {
          // A 404 means the computer is not there, which is the state this call
          // was asking for. The platform answers it for an id it cannot scope,
          // and this tool is annotated `idempotentHint`, so the retry after a
          // lost 2xx is one a client is invited to make — and it was the one
          // path that reached `send`, threw, and skipped `unbind` entirely,
          // leaving the session driving a machine that no longer exists. That
          // ghost is the whole reason unbind exists.
          //
          // Unbound BEFORE the rethrow-or-report decision, because it is true
          // either way: whatever this answers, the caller must not be left
          // selected on a computer the platform says is gone.
          if (!(err instanceof NotFoundError)) {
            // The VM is destroyed before snapshots are purged, so a failed
            // DELETE does not establish whether it survived. Ask once, with
            // the same account/workspace scope, and preserve the primary error
            // even if this read fails. Neither error prose nor a lost or
            // unreachable record proves deletion. The short deadline includes
            // reading the body; reconciliation must not hold the error hostage
            // to the transport's much longer foreground-exec allowance.
            if (!extra.signal.aborted) {
              const signal = AbortSignal.any([extra.signal, AbortSignal.timeout(5_000)]);
              let absent = false;
              try {
                const c = unwrapComputer(
                  await session.api.with(signal).json('GET', P.computer(computer_id)),
                );
                absent =
                  c.id === computer_id.trim() && c.state === 'deleted' && c.unreachable !== true;
              } catch (readError) {
                absent = readError instanceof NotFoundError;
              }
              // unbind also drops events and invalidates pending selections
              // of this id, while preserving a different selected computer.
              if (absent && !signal.aborted) session.unbind(computer_id);
            }
            return keyedFailure(err, 'delete_computer', 'delete', key);
          }
          session.unbind(computer_id);
          // Reported as a success rather than an error, and deliberately not as
          // a plain "Deleted": a caller retrying cannot be told its snapshots
          // were purged when this call is not what purged them, and the count
          // is a thing only the response that actually did the work carries.
          //
          // It does not claim a deletion happened, either. A 404 is equally the
          // platform's answer for an id that was never on this account — a typo,
          // or a computer belonging to somebody else — and "deleted" said over
          // a mistyped id leaves a caller believing a machine is gone while the
          // real one keeps running and consuming resources. Both readings are named, and the
          // one call that settles which is the one to make next.
          return said(
            `Nothing was deleted: the platform has no computer with the id ${computer_id} on this account. ` +
              'Either it was already destroyed — if this is a retry, the first call is the one that did it, and ' +
              'whatever that call did with the snapshots is what happened to them — or the id is not one on this ' +
              'account, in which case NO computer of yours has been touched and a real one may still be running ' +
              'under the id you meant. list_computers says which of the two this is. The session is no longer ' +
              'bound to that id either way.',
          );
        }
        // A 2xx is not, by itself, a deletion (OPL-5975). The platform answers a
        // purge whose computer delete was not confirmed with a 2xx carrying
        // `{error, computer_deleted: false}` and no `ok`, and `computer_deleted:
        // null` where whether it is gone is unknown. So the computer is called
        // deleted only on the platform's word: `computer_deleted: true`, or —
        // for a plain delete, which carries no `computer_deleted` — `ok: true`
        // with no `error`. A purge always says `computer_deleted`, so one that
        // does not is not confirmed by its `ok` (Codex, round 3 on #213).
        // Anything else is reported as unconfirmed, and the session stays
        // bound: the computer may well still be there.
        const answer = isPlainRecord(res) ? res : undefined;
        const confirmed =
          answer !== undefined &&
          (answer.computer_deleted === true ||
            (!delete_snapshots &&
              answer.computer_deleted === undefined &&
              answer.ok === true &&
              answer.error === undefined));
        if (!confirmed) {
          const why =
            typeof answer?.error === 'string' && answer.error.trim()
              ? answer.error.trim()
              : undefined;
          const op = operationIdOf(res);
          return refused(
            `The platform answered the delete of ${computer_id}${operationClause(res)} without confirming that the computer is gone${why ? `: "${why}"` : ''}. ` +
              `Do NOT report it as deleted. Read get_computer for ${computer_id} (list_computers if that is refused) to see whether it still exists before doing anything else` +
              (delete_snapshots
                ? `, and read snapshot_holdings for ${computer_id} before retrying any purge: unless the answer below says otherwise, its snapshot copies were kept.`
                : '.') +
              ' The session is still bound to it.',
            {
              computer_id,
              ...(op ? { operation_id: op } : {}),
              ...(answer && 'ok' in answer ? { ok: answer.ok } : {}),
              ...(answer && 'computer_deleted' in answer
                ? { computer_deleted: answer.computer_deleted }
                : {}),
              ...(answer?.snapshots_deleted === undefined
                ? {}
                : { snapshots_deleted: answer.snapshots_deleted }),
              ...(answer?.purge !== undefined ? { purge: answer.purge } : {}),
              ...(why ? { error: why } : {}),
            },
          );
        }
        session.unbind(computer_id);
        // A count only when the platform sent one. `?? 0` here would turn "it
        // did not say" into the affirmative claim that nothing was destroyed —
        // a false statement about an irreversible act, in the tool that goes to
        // the most trouble of any here not to misrepresent one.
        const purged =
          res?.snapshots_deleted === undefined
            ? 'its snapshots'
            : `${res.snapshots_deleted} of its snapshot(s)`;
        // The delete's operation (kind `delete`), where the platform recorded
        // one, said like every other lifecycle tool's and kept in the
        // structured answer so a caller can read it back with get_operation.
        const op = operationIdOf(res);
        const done = `Deleted ${computer_id}${operationClause(res)}`;
        // A purge the platform could not finish in the call (OPL-5437): it
        // answers 202 with ok:false, the computer deleted, and a count of the
        // copies still queued, refused or unknown. Reported as done-and-
        // incomplete, never as a clean purge, and kept whole in the answer.
        if (delete_snapshots && res?.ok === false) {
          const purge = isPlainRecord(res.purge) ? res.purge : {};
          const counts = ['queued', 'failed', 'unknown', 'remaining']
            .filter((k) => typeof purge[k] === 'number')
            .map((k) => `${k} ${purge[k]}`)
            .join(', ');
          const why =
            typeof res.error === 'string' && res.error.trim() ? res.error.trim() : undefined;
          return said(
            `${done}, but the snapshot purge is INCOMPLETE${counts ? ` (${counts})` : ''}${why ? `: "${why}"` : ''}. ` +
              `The computer is deleted; some of its snapshot copies may still exist. Read snapshot_holdings for ${computer_id} before retrying anything.`,
            {
              computer_id,
              ok: false,
              ...(op ? { operation_id: op } : {}),
              ...(res.computer_deleted !== undefined
                ? { computer_deleted: res.computer_deleted }
                : {}),
              ...(res.snapshots_deleted === undefined
                ? {}
                : { snapshots_deleted: res.snapshots_deleted }),
              ...(res.purge !== undefined ? { purge: res.purge } : {}),
              ...(why ? { error: why } : {}),
            },
          );
        }
        return said(
          delete_snapshots
            ? `${done} and ${purged}.`
            : `${done}. Its disk is gone; any snapshots it had remain, as orphans that can be cloned but not restored.`,
          op
            ? {
                computer_id,
                operation_id: op,
                ...(res?.snapshots_deleted === undefined
                  ? {}
                  : { snapshots_deleted: res.snapshots_deleted }),
              }
            : undefined,
        );
      }),
  );
};

/** What `DELETE computers/{id}` answers on a 2xx, as far as this tool reads it. */
type DeleteAnswer = {
  snapshots_deleted?: number;
  operation_id?: unknown;
  ok?: boolean;
  computer_deleted?: boolean | null;
  purge?: unknown;
  error?: unknown;
};

const isPlainRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);
