import { z } from 'zod';
import { NotFoundError } from '../errors.js';
import { guarded, refused, said } from '../format.js';
import * as P from '../paths.js';
import type { Registrar } from './types.js';

/**
 * The webhooks resource (OPL-4300), mirrored as the CRUD and nothing
 * more (OPL-4306). This server never RECEIVES a webhook — it has no endpoint
 * for the platform to POST to, and a model taking turns has nowhere to be
 * woken — so there is no `verify` here, and deliberately so: the design says in
 * as many words that the MCP server and the CLI get the CRUD only. What a
 * model does with these is set up the endpoint a CI job or a queue worker will
 * be woken at, read whether deliveries are reaching it, and hand the secret
 * over to whoever runs it.
 *
 * Every tool here is account-scoped, like `get_usage` and `get_retention`: a
 * subscription belongs to the account and receives events from many computers,
 * so none of them takes a `computer_id` and none of them consults the session's
 * selected computer. A `computers` FILTER is a different thing and is a body
 * field.
 */

const webhookIdArg = {
  webhook_id: z.string().describe('The subscription id — `whk-` and sixteen hex characters.'),
};

/**
 * The types a webhook can subscribe to, for the tool descriptions only.
 *
 * The socket's vocabulary less `file.changed`, which a webhook never carries:
 * a file watch is a connection parameter on the socket, and a webhook has no
 * connection to set one on. Not an enum on the argument, for the reason
 * `wait_for_event` gives about its own list: the platform refuses an unknown
 * type with a 400 that lists the current vocabulary, so a closed enum here
 * would refuse a type the platform had started accepting.
 */
const EVENT_TYPES = [
  'window.opened',
  'window.closed',
  'window.focused',
  'window.blurred',
  'clipboard.changed',
  'process.exited',
  'computer.idle',
  'computer.ready',
  'computer.started',
  'computer.stopped',
  'computer.suspended',
];

/**
 * The four fields a create and an update share, described for the one being
 * built. Omission means two different things on the two routes — "every
 * type" on a create, "leave the filter as it is" on an update — and a model
 * fills a field from ITS description, not from the tool's, so each has to say
 * which it means. One shared copy said the create meaning on both.
 */
const filterArgs = (on: 'create' | 'update') => {
  const omit =
    on === 'create'
      ? 'Omit or send [] for every'
      : 'Omit to keep the current filter; send [] to clear it to every';
  return {
    description: z.string().optional().describe('Free text for the listing, up to 200 characters.'),
    events: z
      .array(z.string())
      .optional()
      .describe(
        `Event types to deliver: ${EVENT_TYPES.join(', ')}. ${omit} type. file.changed is never delivered to a webhook (use wait_for_file_change). Windows computers never send window.*, clipboard.changed, computer.ready or process.exited, and macOS computers send no webhook events of any type. An unknown type is refused by the platform with the current list.`,
      ),
    computers: z
      .array(z.string())
      .optional()
      .describe(
        `Computer ids to deliver for, up to 64. ${omit} computer the key can see. Not checked against your computers — a subscription may name a computer you are about to create. Naming a macOS computer is accepted but delivers nothing: poll get_computer for it instead.`,
      ),
    enabled: z.boolean().optional().describe('Whether deliveries are made.'),
  };
};

type Webhook = {
  id?: string;
  url?: string;
  enabled?: boolean;
  disabled_reason?: string | null;
  last_success_at?: string | null;
  last_failure_at?: string | null;
  last_status?: number | null;
  secret?: string;
};

type Delivery = {
  id?: string;
  event_type?: string;
  state?: string;
  attempts?: number;
  last_status?: number | null;
  last_error?: string | null;
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

const asRecord = (v: unknown): Record<string, unknown> => (isRecord(v) ? v : {});

/**
 * What a body turned out to be, for a refusal that names the shape that arrived.
 *
 * A list is called a list. `typeof []` is `'object'`, and while only the
 * listings could reach this an `object` was never a shape they wanted — but the
 * single-subscription refusals want exactly that word, so "answered with object,
 * not a subscription" reads as a contradiction to whoever has to act on it.
 */
const shapeOf = (v: unknown): string =>
  v === undefined ? 'no body at all' : v === null ? 'null' : Array.isArray(v) ? 'a list' : typeof v;

/**
 * The rows of a listing, checked, the way `list_computers`, `list_snapshots`
 * and `list_builds` check theirs.
 *
 * Two separate mistakes, and the sentence in front of a listing depends on
 * telling them apart. A body that is not an array at all — an error envelope, a
 * future paginated wrapper, a gateway answering 200 with nothing — coerced to
 * `[]` becomes an affirmative claim about the account made from a body this
 * server could not read; and a listing with a ROW that is not one — not an
 * object, or missing a field every row has — is a listing that cannot be
 * read. These rows used to be dropped with a warning; now one fails the
 * listing (OPL-5975), as the SDKs decode it: a dropped row is a subscription
 * that may be delivering, left out of the answer a caller reads to find out.
 */
const rowsOf = (
  body: unknown,
  valid: (row: Record<string, unknown>) => boolean,
): { rows: Record<string, unknown>[]; malformed: number } | undefined =>
  Array.isArray(body)
    ? {
        rows: body.filter(isRecord),
        malformed: body.filter((item) => !isRecord(item) || !valid(item)).length,
      }
    : undefined;

const nonblank = (v: unknown): boolean => typeof v === 'string' && v.trim() !== '';

/** The fields every subscription row has, each of the type it must be. */
const webhookRow = (w: Record<string, unknown>): boolean =>
  nonblank(w.id) &&
  typeof w.url === 'string' &&
  typeof w.enabled === 'boolean' &&
  idList(w.events) &&
  idList(w.computers);

/**
 * A filter list, where one is sent: every element a nonblank string (OPL-6081).
 * An element that is not one cannot be dropped quietly — `computers: []` means
 * EVERY computer in scope, so a list whose only id was unreadable would read as
 * a subscription far wider than the one that exists.
 */
const idList = (v: unknown): boolean => v === undefined || (Array.isArray(v) && v.every(nonblank));

/** The fields every delivery row has, each of the type it must be. */
const deliveryRow = (d: Record<string, unknown>): boolean =>
  nonblank(d.id) &&
  typeof d.state === 'string' &&
  typeof d.attempts === 'number' &&
  Number.isSafeInteger(d.attempts) &&
  d.attempts >= 0;

const malformedRows = (noun: string, n: number): string =>
  `${n} ${noun} entr${n === 1 ? 'y is' : 'ies are'} malformed (not an object, or missing a field every entry has), so this listing cannot be read`;

/**
 * The single record a one-subscription call answers with, or nothing.
 *
 * The same mistake `rowsOf` refuses for a listing, one object down. `asRecord`
 * turns anything that is not a record into `{}`, and `{}` reads as a
 * subscription with every field absent — which the sentences below then fill
 * in from their own fallbacks and state as fact: `wh_x → ?: nothing delivered
 * yet` is an affirmative report of a subscription's health, and `Updated wh_x`
 * an affirmative report that a change landed, both assembled from a body this
 * server could not read. `json()` throws only for an empty body, so a gateway
 * answering `200 "OK"`, `200 []` or `200 5` arrives here intact.
 */
const recordOf = (body: unknown): Record<string, unknown> | undefined =>
  isRecord(body) ? body : undefined;

/** What ends each security disable's clause in {@link health}. */
const SECURITY_REENABLE =
  'it never comes back on its own; an owner or member may re-enable it with update_webhook and enabled: true, but check its url with the person first, since a leaked credential may have pointed it somewhere they do not control';

/**
 * One subscription's health in a clause, for the sentence in front of a
 * listing or a read. Says the thing a model acts on — whether deliveries are
 * being made, and if not, whose decision that was — rather than restating the
 * timestamps underneath it.
 */
function health(w: Webhook): string {
  if (w.enabled === false) {
    // The reason is a plain string the platform may add to; a value this
    // server does not know is named, never folded into "disabled by you".
    switch (w.disabled_reason) {
      case 'failing':
        return 'DISABLED BY THE PLATFORM after a day of failures — update_webhook with enabled: true to start it again';
      case 'plan':
        return "DISABLED BY THE PLATFORM because the account's plan does not include webhooks — for the first 24 hours it still receives computer.stopped, and it is enabled again automatically (oldest first, up to the plan's allowance) when a plan with webhooks is chosen; update_webhook with enabled: true is refused (402) until then";
      case 'customer':
        return 'disabled by you';
      // Security disables: they never clear by themselves, and the endpoint
      // may be one a leaked credential pointed it at, so re-enabling one is a
      // person's deliberate choice rather than a fix to apply automatically.
      case 'creator_removed':
        return `DISABLED BY THE PLATFORM because the person who created it, last changed its url, or last turned it back on was removed from the account, left it, or was made a viewer — ${SECURITY_REENABLE}`;
      case 'key_revoked':
        return `DISABLED BY THE PLATFORM because the API key it was created, retargeted or last re-enabled through was revoked as leaked, or the connected app (OAuth) it was created, retargeted or last re-enabled through had its access ended, after its refresh token was reused or because it was disconnected as leaked — ${SECURITY_REENABLE}`;
      case 'session_revoked':
        return `DISABLED BY THE PLATFORM because the dashboard session it was created, retargeted or re-enabled from was signed out as leaked — ${SECURITY_REENABLE}`;
      case 'pre_verification':
        return `DISABLED BY THE PLATFORM because it was created, retargeted or re-enabled by a person whose email address was not yet verified, and the first proof of that address turned it off — ${SECURITY_REENABLE}`;
      case 'reset_unproven_identity':
        return `DISABLED BY THE PLATFORM because the person who created, retargeted or last re-enabled it reset their password and the reset disconnected a GitHub or Google sign-in whose email was never confirmed, so whoever held that sign-in could have set it up — ${SECURITY_REENABLE}`;
      default:
        return `disabled (reason: ${w.disabled_reason ?? 'not given'})`;
    }
  }
  const success = instant(w.last_success_at);
  const failure = instant(w.last_failure_at);
  // What the timestamps show and no more: a subscription that is paused because
  // the person it answers for is suspended reads the same as an active one.
  if (success !== undefined && failure === undefined) return 'last delivery accepted';
  if (failure !== undefined && success === undefined) {
    return `no delivery has ever been accepted (newest attempt: ${attempt(w.last_status)})`;
  }
  if (failure !== undefined && success !== undefined && failure > success) {
    return `failing since its last success (newest attempt: ${attempt(w.last_status)})`;
  }
  if (success !== undefined) return 'last delivery accepted';
  return 'nothing delivered yet';
}

/**
 * A timestamp as a number, or undefined for anything that is not one. Parsed
 * rather than compared as strings: two RFC 3339 spellings of nearby instants —
 * one with fractional seconds and one without — do not sort by the clock, and
 * a "last delivery accepted" read off that would be wrong about the newest attempt.
 */
function instant(v: string | null | undefined): number | undefined {
  if (typeof v !== 'string' || !v) return undefined;
  const t = Date.parse(v);
  return Number.isNaN(t) ? undefined : t;
}

const attempt = (status: number | null | undefined) =>
  typeof status === 'number' ? `HTTP ${status}` : 'no answer';

/**
 * The sentence in front of a create or a rotate — the two answers that carry
 * the secret, and the only two that ever will. Said in the first line rather
 * than left to the schema, because a model that files the JSON away and reads
 * it back later has, by then, lost the one thing that cannot be re-read.
 */
const shownOnce = (verb: string, w: Webhook) =>
  `${verb} ${w.id ?? 'the subscription'}. THE SECRET IN THIS ANSWER IS SHOWN ONCE and cannot be read back: store it now, or hand it to whoever runs ${w.url ?? 'the endpoint'}. Every delivery is signed with it (Standard Webhooks v1: webhook-id, webhook-timestamp, webhook-signature over the raw body). rotate_webhook_secret is the only way to get another.`;

/**
 * Whether a 2xx from a create or a rotate actually carries the secret its
 * sentence is about to promise.
 *
 * `asRecord` coerces anything it cannot read to `{}`, which costs a `?` in a
 * listing and costs the whole answer here. The secret is minted once and is
 * never readable again, so "THE SECRET IN THIS ANSWER IS SHOWN ONCE" over a
 * body holding none tells the caller to store something that is not there — and
 * on a rotate the OLD secret is already on its 24-hour clock by then, so the
 * loss surfaces a day later as deliveries failing signature checks, with
 * nothing in the answer that pointed at it. Checked the way build_template
 * checks a 2xx for its `id` (OPL-3835): if the one field that cannot be
 * re-fetched is not there, say the call MAY have happened rather than claim it
 * did.
 */
const carriesSecret = (w: Webhook): boolean =>
  typeof w.secret === 'string' && w.secret.trim() !== '';

/** The states of a delivery listing, counted, so the line says what is stuck. */
function deliveriesLine(id: string, list: Delivery[], state?: string, before?: string): string {
  if (!list.length) {
    if (state || before)
      return `No deliveries${state ? ` in state ${state}` : ''}${before ? ` queued before ${before}` : ''} for ${id}.`;
    return `No deliveries recorded for ${id}. Either nothing it subscribes to has happened, it was created too recently, it is disabled, the person it answers for is suspended, or the computers it covers never send those events (macOS computers send none; Windows computers send no window.*, clipboard.changed, computer.ready or process.exited). If it is enabled, test_webhook queues one you can watch for here.`;
  }
  const counts = new Map<string, number>();
  for (const d of list)
    counts.set(d.state ?? 'unknown', (counts.get(d.state ?? 'unknown') ?? 0) + 1);
  const summary = [...counts].map(([state, n]) => `${n} ${state}`).join(', ');
  const newest = list[0];
  const outcome =
    newest.state === 'delivered'
      ? 'accepted'
      : `${newest.state}${newest.last_error ? ` (${newest.last_error})` : ''}`;
  return (
    `${list.length} deliver${list.length === 1 ? 'y' : 'ies'} for ${id}, newest first: ${summary}. The newest is a ${newest.event_type ?? 'unknown'} event, ${outcome} after ${newest.attempts ?? 0} attempt(s). ` +
    'exhausted means eight attempts failed over about fourteen hours and it will not be retried; pending and in_flight are still being tried.'
  );
}

export const registerWebhooks: Registrar = (server, session) => {
  server.registerTool(
    'list_webhooks',
    {
      title: 'List webhook subscriptions',
      description:
        'Every webhook subscription on the account, with its health: whether it is enabled, when its endpoint last accepted a delivery and when one last failed. A webhook is an HTTPS endpoint the platform POSTs events to — the other transport for the same events wait_for_event reads, for a CI job or a queue worker that wants to be woken rather than to wait. Never carries a secret: that is shown once, by create_webhook or rotate_webhook_secret. A workspace-scoped key sees only the subscriptions confined to that workspace.',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    (_args, extra) =>
      guarded(async () => {
        const body = await session.api.with(extra.signal).json<unknown>('GET', P.WEBHOOKS);
        const checked = rowsOf(body, webhookRow);
        if (!checked) {
          return refused(
            `GET /webhooks answered with ${shapeOf(body)}, not a list of subscriptions. This is not an empty account — do not create a webhook on the strength of it.`,
            body,
          );
        }
        if (checked.malformed) {
          return refused(
            `GET /webhooks answered, but ${malformedRows('webhook', checked.malformed)}. It is not evidence about which subscriptions exist — do not create or delete one on the strength of it; try list_webhooks again.`,
            body,
          );
        }
        const list = checked.rows as Webhook[];
        if (!list.length) {
          return said('No webhook subscriptions on this account. create_webhook makes one.', body);
        }
        const lines = list.map((w) => `${w.id} → ${w.url}: ${health(w)}`);
        return said(
          `${list.length} webhook subscription${list.length === 1 ? '' : 's'}, oldest first:\n${lines.join('\n')}`,
          body,
        );
      }),
  );

  server.registerTool(
    'create_webhook',
    {
      title: 'Subscribe an endpoint to this account’s events',
      description: `Subscribe an HTTPS endpoint to this account’s events. THE ANSWER CARRIES THE SIGNING SECRET ONCE — it is not readable again, so store it or hand it over before doing anything else. Each event is POSTed as the same JSON object wait_for_event hands you, byte for byte, signed with Standard Webhooks v1 headers (webhook-id, webhook-timestamp, webhook-signature); the receiver should verify the raw body, acknowledge with a 2xx before doing the work, and refuse a timestamp more than ${P.WEBHOOK_REPLAY_WINDOW_S} seconds off. A failing delivery gets eight attempts (seven retries) over about fourteen hours; an endpoint that keeps failing for a day is disabled. The url must be https, at most ${P.WEBHOOK_URL_MAX} characters, must not carry a username or password, and must resolve to a public address — a private or loopback address is refused. Paid plans and pay as you go allow ten subscriptions per account; a trial, or an account with no plan, allows none (402). Two bodies are not events: a gap delivery, sent whatever events filters on, says events were lost and the receiver should reconcile with a listing, and a test delivery has type webhook.test. While the account is suspended nothing is queued or sent, and events in that time are skipped for good, with no gap standing in for them. The same happens while the person who created the subscription, or who last turned it back on, is suspended or has their seat suspended: it still reads enabled with no disabled_reason, and deliveries already queued are dropped with a last_error beginning "paused:". When a plan without webhooks ends a subscription it still receives computer.stopped for 24 hours. Events with source: "guest" (window.*, clipboard.changed and computer.ready) reach webhooks at a limited rate per computer, and one whose data is over 16 KiB of JSON is not sent at all; both still reach wait_for_event. Window titles arrive cut to 1 KiB and window classes to 256 bytes, and a window.focused for the window that already has focus is not sent.`,
      inputSchema: {
        url: z
          .string()
          .describe(
            `Where to POST. https:// only, at most ${P.WEBHOOK_URL_MAX} characters, no username or password, resolving to a public address. A port other than 443 is fine.`,
          ),
        ...filterArgs('create'),
      },
    },
    (args, extra) =>
      guarded(async () => {
        const body = await session.api
          .with(extra.signal)
          .json<unknown>('POST', P.WEBHOOKS, { body: P.webhookBody(args) });
        const w = asRecord(body) as Webhook;
        if (!carriesSecret(w)) {
          return refused(
            `POST /webhooks answered with ${shapeOf(body)} and no \`secret\`, so the signing secret is NOT in this answer and cannot be read back. THE SUBSCRIPTION MAY HAVE BEEN CREATED — call list_webhooks to find out rather than creating a second one, and rotate_webhook_secret on it for a secret you can actually store.`,
            body,
          );
        }
        return said(shownOnce('Created', w), w);
      }),
  );

  server.registerTool(
    'get_webhook',
    {
      title: 'Read a webhook subscription',
      description:
        'One subscription with its health: whether it is enabled and why not if not, when the endpoint last accepted a delivery, when one last failed, and the status of the newest attempt. Never the secret. For the individual deliveries and what became of each, list_webhook_deliveries.',
      inputSchema: webhookIdArg,
      annotations: { readOnlyHint: true },
    },
    ({ webhook_id }, extra) =>
      guarded(async () => {
        const body = await session.api
          .with(extra.signal)
          .json<unknown>('GET', P.webhook(webhook_id));
        const record = recordOf(body);
        if (!record) {
          return refused(
            `GET ${webhook_id} answered with ${shapeOf(body)}, not a subscription. Nothing here says whether it is enabled or what it has delivered — do not read this as a healthy subscription with an empty history.`,
            body,
          );
        }
        const w = record as Webhook;
        return said(`${w.id ?? webhook_id} → ${w.url ?? '?'}: ${health(w)}.`, w);
      }),
  );

  server.registerTool(
    'update_webhook',
    {
      title: 'Change a webhook subscription',
      description:
        'Change the endpoint, the description, the filters, or whether it is enabled. Fields you leave out are kept as they are; name at least one. A new url is checked exactly as on create. enabled: true clears a disable the platform imposed for failures and starts fresh; enabled: false stops deliveries and records that you chose to; it does not hold events for later: most events while it is disabled are never sent, and a queued delivery that falls due then is dropped. While the account’s plan includes no webhooks, enabled: true (and a new url) is refused with 402. The secret does not change — rotate_webhook_secret is for that.',
      inputSchema: {
        ...webhookIdArg,
        url: z
          .string()
          .optional()
          .describe(
            `A new endpoint, checked exactly as on create: https, at most ${P.WEBHOOK_URL_MAX} characters, no credentials, public address.`,
          ),
        ...filterArgs('update'),
      },
      annotations: { idempotentHint: true },
    },
    ({ webhook_id, ...fields }, extra) =>
      guarded(async () => {
        const body = P.webhookBody(fields);
        if (!Object.keys(body).length) {
          return refused(
            'Nothing to change: name at least one of url, description, events, computers or enabled. The platform refuses an empty update, so nothing was sent.',
          );
        }
        const answered = await session.api
          .with(extra.signal)
          .json<unknown>('PATCH', P.webhook(webhook_id), { body });
        const record = recordOf(answered);
        if (!record) {
          return refused(
            `The update to ${webhook_id} answered with ${shapeOf(answered)}, not a subscription. THE CHANGE MAY HAVE LANDED — read it back with get_webhook rather than sending it again, since a second update would overwrite whatever the first one did.`,
            answered,
          );
        }
        const w = record as Webhook;
        return said(`Updated ${w.id ?? webhook_id} → ${w.url ?? '?'}: ${health(w)}.`, w);
      }),
  );

  server.registerTool(
    'rotate_webhook_secret',
    {
      title: 'Rotate a webhook’s signing secret',
      description:
        'Mint a new signing secret for a subscription. THE ANSWER CARRIES IT ONCE, like create_webhook. The old secret goes on being honoured for 24 hours — every delivery in that window carries two signatures on the one webhook-signature header, new first, so a receiver that accepts either passes throughout — which is the window to get the new one deployed. Rotating again inside it replaces the previous secret rather than keeping three. Do this when a secret has leaked or when whoever held it has moved on.',
      inputSchema: webhookIdArg,
    },
    ({ webhook_id }, extra) =>
      guarded(async () => {
        const body = await session.api
          .with(extra.signal)
          .json<unknown>('POST', P.webhookAction(webhook_id, 'rotate'));
        const w = asRecord(body) as Webhook;
        if (!carriesSecret(w)) {
          return refused(
            `The rotate on ${webhook_id} answered with ${shapeOf(body)} and no \`secret\`, so the new signing secret is NOT in this answer and cannot be read back. THE ROTATE MAY HAVE HAPPENED — and if it did, the old secret is already on its 24-hour clock and deliveries will start failing signature checks when it runs out. Do not retry blindly: a second rotation may immediately remove the original secret still deployed at the receiver from the signing pair, ending the rest of its 24-hour grace period. Coordinate recovery with whoever updates the receiver so the next secret can be stored and deployed as soon as it is returned. Leave the subscription enabled while you do this: a delivery the receiver refuses is retried for about fourteen hours, whereas events during enabled: false are lost rather than held.`,
            body,
          );
        }
        return said(shownOnce('Rotated the secret on', w), w);
      }),
  );

  server.registerTool(
    'test_webhook',
    {
      title: 'Send a test delivery',
      description:
        'Queue one signed delivery of a synthetic webhook.test event through the ordinary path, so it is signed, retried and recorded exactly as a real one. The answer is the delivery record, ACCEPTED rather than finished: the endpoint has not been called yet when this returns. Read what it said back with list_webhook_deliveries a little later — a first attempt usually goes out within seconds, and a failed one is retried after 30 seconds. A disabled subscription is refused; enable it first with update_webhook. One exception: while the subscription already holds 10,000 deliveries not yet finished, its queue is full and the test is answered with state dropped and last_error "queue full", and is never sent. New events are being dropped too until the backlog drains, recorded as one dropped delivery per stretch of them.',
      inputSchema: webhookIdArg,
    },
    ({ webhook_id }, extra) =>
      guarded(async () => {
        const answered = await session.api
          .with(extra.signal)
          .json<unknown>('POST', P.webhookAction(webhook_id, 'test'));
        const record = recordOf(answered);
        if (!record) {
          return refused(
            `The test delivery on ${webhook_id} answered with ${shapeOf(answered)}, not a delivery record. IT MAY HAVE BEEN QUEUED — call list_webhook_deliveries for ${webhook_id} in a few seconds to find out, rather than queueing a second one.`,
            answered,
          );
        }
        const d = record as Delivery;
        if (d.state === 'dropped') {
          // Answered 202 like any test, but never sent (platform: a full queue).
          // "Call list_webhook_deliveries in a few seconds to read what it
          // answered" would send a model to wait for an attempt that never comes.
          return said(
            `The test delivery ${d.id ?? ''} to ${webhook_id} was NOT sent: it was recorded as dropped${d.last_error ? ` (${d.last_error})` : ''}. ` +
              `${d.last_error === 'queue full' ? 'The subscription already holds 10,000 deliveries not yet finished, so its queue is full, and' : 'If its queue is full,'} new events are being dropped too until the backlog drains, each stretch of them recorded as one dropped delivery whose last_error counts them ("queue full: N events dropped"); what was already queued is kept. ` +
              `list_webhook_deliveries for ${webhook_id} with state: "dropped" lists those stretches. Missed events can still be replayed from each computer's own event stream while the platform holds them: a client outside this MCP server, holding the account key, reads vnc.events_url from the REST GET /computers/{id} response and connects to that WebSocket with since set to the cursor of the last delivery for that computer that arrived before the first dropped one (not a cursor beginning test: or body:, which is not a stream position). This MCP server does not hand out that URL, because it carries a desktop credential. Do not resend the test until the backlog has drained.`,
            d,
          );
        }
        return said(
          `Queued test delivery ${d.id ?? ''} to ${webhook_id}. It is ${d.state ?? 'pending'}: the endpoint has not been called yet. Call list_webhook_deliveries for ${webhook_id} in a few seconds to read what it answered.`,
          d,
        );
      }),
  );

  server.registerTool(
    'list_webhook_deliveries',
    {
      title: 'List a webhook’s deliveries',
      description:
        'Deliveries to one subscription, newest first by when they were queued — the newest hundred unless limit says fewer — each with its state (pending, in_flight, delivered, exhausted or dropped), its attempt count, and the HTTP status or one-line error of its newest attempt. This is where a delivery that ran out of attempts, or was dropped because the queue was full, shows up — while the account and the person the subscription answers for are active, nothing is dropped silently. Events dropped while the queue is full are one dropped delivery per stretch, for the first of them, whose last_error counts them (`queue full: N events dropped`, or `queue full` for one): read the count from last_error rather than counting rows. A delivery exhausts about fourteen hours after it was queued, so on a busy subscription it is far from the newest: pass state: "exhausted" (or "dropped"), or page back with before. A page with as many rows as limit may have older ones behind it; a shorter page is the last. Finished deliveries are kept until seven days after they were queued, and at most the newest 200 in each finished state (delivered, exhausted, dropped), so on a busy subscription an older one can be gone much sooner; pending ones are kept until they finish. The one-line error is an open set — `timeout`, `dns`, `refused`, `reset`, `unreachable`, `tls`, `redirect`, `address refused`, `status NNN` and others — and a dropped delivery says why it was dropped. Each carries a cursor: normally the event’s own, which is what to pass as since to that computer’s event socket to read on from that point. A cursor beginning `test:` (a test delivery) or `body:` (an event that carried no cursor) is not a stream position: do not pass it as since.',
      inputSchema: {
        ...webhookIdArg,
        state: z
          .enum(['pending', 'in_flight', 'delivered', 'exhausted', 'dropped'])
          .optional()
          .describe('Only deliveries in this state. Omit for every state.'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe('How many to return, 1 to 100. Defaults to 100.'),
        before: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe(
            'The id (whd-…) of the last delivery of the previous page: this page is the deliveries queued before it. An id that is not a delivery to this subscription, or one pruned since, is refused (400); on a busy subscription the cap of 200 per finished state can prune one within minutes, so after that refusal start again from the newest page without before.',
          ),
      },
      annotations: { readOnlyHint: true },
    },
    ({ webhook_id, state, limit, before }, extra) =>
      guarded(async () => {
        const body = await session.api
          .with(extra.signal)
          .json<unknown>('GET', P.webhookAction(webhook_id, 'deliveries'), {
            query: { state, limit, before },
          });
        const checked = rowsOf(body, deliveryRow);
        if (!checked) {
          return refused(
            `GET the deliveries of ${webhook_id} answered with ${shapeOf(body)}, not a list of deliveries. This is not an empty history — do not conclude anything about what has been delivered from it.`,
            body,
          );
        }
        if (checked.malformed) {
          return refused(
            `GET the deliveries of ${webhook_id} answered, but ${malformedRows('delivery', checked.malformed)}. Do not conclude anything about what has been delivered from it.`,
            body,
          );
        }
        const list = checked.rows as Delivery[];
        const page = limit ?? 100;
        const more =
          list.length >= page && list.length > 0
            ? ` This page is full (${list.length}), so older deliveries${state ? ` in state ${state}` : ''} may exist: call again with before: "${list[list.length - 1].id}" to read on.`
            : '';
        return said(`${deliveriesLine(webhook_id, list, state, before)}${more}`, body);
      }),
  );

  server.registerTool(
    'delete_webhook',
    {
      title: 'Delete a webhook subscription',
      description:
        'Remove a subscription and every delivery record it holds, pending ones included. Nothing more is sent to the endpoint. Irreversible: a new subscription to the same url gets a new id and a new secret. To stop deliveries without losing the record, update_webhook with enabled: false instead (events while it is disabled are not held for later).',
      inputSchema: {
        ...webhookIdArg,
        confirm: z
          .literal(true)
          .describe('Must be true. This removes the subscription and its delivery history.'),
      },
      annotations: { destructiveHint: true, idempotentHint: true },
    },
    ({ webhook_id }, extra) =>
      guarded(async () => {
        let res: unknown;
        try {
          res = await session.api.with(extra.signal).send('DELETE', P.webhook(webhook_id));
        } catch (err) {
          // A 404 is the state this call asked for, and this tool is annotated
          // `idempotentHint`, so the retry after a lost 2xx is one a client is
          // invited to make. Said as a success but not as "Deleted": the same
          // 404 answers an id that was never on this account — the platform
          // will not say whether a subscription exists outside your scope —
          // and "deleted" over a mistyped id leaves a real subscription
          // delivering. delete_computer and delete_snapshot answer the same way.
          if (!(err instanceof NotFoundError)) throw err;
          return said(
            `Nothing was deleted: the platform has no webhook with the id ${webhook_id} on this account. ` +
              'Either it was already removed — if this is a retry, the first call is the one that did it — or ' +
              'the id is not one of yours, in which case NO subscription has been touched and a real one may ' +
              'still be delivering under the id you meant. list_webhooks says which of the two this is.',
          );
        }
        return said(
          `Deleted ${webhook_id}. Nothing more will be sent to its endpoint, and its delivery history is gone with it.`,
          res,
        );
      }),
  );
};
