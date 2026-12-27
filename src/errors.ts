/**
 * What the platform's status codes mean, as types.
 *
 * The distinctions here are the ones an agent has to act on and cannot infer
 * from prose. A 400 rarely clears and retrying it burns a turn. A 402 is a plan
 * limit or a short balance, which no amount of waiting fixes and which the user — not the model —
 * has to resolve. A 409 is the one that is not uniform: some of them are a
 * passing state and worth retrying, which the platform says with a `reason`,
 * and the rest are a decision about the request that no retry turns into a
 * yes — see {@link ConflictError} and {@link MoveRequiredError}.
 *
 * Mirrors the mapping in mandala-computer-python's `_exceptions.py`, and
 * deliberately so: two clients disagreeing about what a 402 is means the same
 * failure reads differently depending on which one you reached for.
 */
export class MandalaError extends Error {
  override name = 'MandalaError';
}

/**
 * The message an error carries when the response's body was not the
 * platform's JSON error: an edge's HTML page, a plain-text body, a JSON body
 * with no sentence in it. The body itself is never the message, because every
 * message ends up in a tool's answer or a progress line, and raw response text
 * has no place there (OPL-7274). It stays on `APIError.body` for diagnostics.
 *
 * Without the status: whoever shows the message adds `(HTTP n)` and the
 * request id beside it.
 */
export const NOT_PLATFORM_JSON_MESSAGE =
  "the response was not the platform's JSON error, so its body is not shown";

/**
 * A success answer whose body was not the JSON the route promises.
 *
 * Its message names the request and says the body is not shown; it never
 * quotes it (OPL-7274). The start of the body is kept on `excerpt` for
 * whoever debugs it, and nothing displays that.
 */
export class UnreadableBodyError extends MandalaError {
  constructor(
    message: string,
    readonly excerpt?: string,
  ) {
    super(message);
  }
}

/**
 * A success answer too large to read whole, refused rather than buffered.
 *
 * Its own class because the request it answers was received and acted on: a
 * caller reporting a change it made has to say the outcome is unknown, which
 * a plain error does not tell it.
 */
export class OversizedBodyError extends MandalaError {}

/** Optional diagnostics supplied by an HTTP response; never permission to replay a request. */
export interface APIErrorMetadata {
  requestId?: string;
  allow?: string;
  wwwAuthenticate?: string;
  /**
   * The HTTP method of the request that was refused, when known. Read by
   * {@link isTransient} for one status: a `503` answered to a change may or may
   * not have been acted on, so only a request that is safe to repeat is
   * transient on it.
   */
  method?: string;
  /**
   * The path of the request that was refused, relative to the base URL, when
   * known. Read for one route: a clipboard write answered `503` with
   * `reason: "contention"` is the one change on a `503` the platform documents
   * as safe to send again ({@link clipboardWriteBusy}).
   */
  path?: string;
}

const nonblank = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim().length > 0 ? value : undefined;
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export class APIError extends MandalaError {
  override name = 'APIError';
  /**
   * The platform's own word for what KIND of refusal this is, where it sent
   * one: `contention`, `starting`, `unavailable` or `unsupported` (OPL-3898),
   * `revoked` (OPL-4801) — the one word about the caller rather than the
   * computer — `exists` (OPL-4994), `running` (OPL-5050), or `draining`
   * (OPL-6094), a start refused while the platform updates. `undefined` for
   * most errors, and always will be — the platform is explicit that an absent
   * value means unclassified rather than "none of these".
   *
   * Read on the base class rather than on the one 409 it was filed for, because
   * the platform keys it on the ERROR and not on the route: the same sentinel is
   * reached from several endpoints, and `unavailable` arrives as a 400 as well
   * as a 409 — whoever loses the race to the running check hears the same fact
   * the caller who arrived a moment earlier heard.
   */
  readonly reason?: string;
  /**
   * The platform's machine-readable `code` beside `error`, where it sent one:
   * `LABEL_TAKEN`, `WORKSPACE_MOVING`, `idempotency_in_progress` and so on.
   * Top-level only, and only a nonblank string; `undefined` otherwise. Like
   * `reason`, it is the word to switch on, never the sentence.
   */
  readonly code?: string;
  /** Response header first, then the top-level body ID; never an idempotency key. */
  readonly requestId?: string;
  /** The received Allow header, when supplied. */
  readonly allow?: string;
  /** The received WWW-Authenticate header, when supplied. */
  readonly wwwAuthenticate?: string;
  /** The method of the refused request, upper case, when known. */
  readonly method?: string;
  /** The path of the refused request, relative to the base URL, when known. */
  readonly path?: string;
  constructor(
    message: string,
    readonly status: number,
    readonly body?: unknown,
    /** Parsed Retry-After delay in milliseconds; absent when missing or invalid. */
    readonly retryAfterMs?: number,
    metadata?: APIErrorMetadata,
  ) {
    super(message);
    this.reason = refusalReason(body);
    this.code = record(body) ? nonblank(body.code) : undefined;
    this.requestId =
      nonblank(metadata?.requestId) ?? (record(body) ? nonblank(body.request_id) : undefined);
    this.allow = nonblank(metadata?.allow);
    this.wwwAuthenticate = nonblank(metadata?.wwwAuthenticate);
    this.method = nonblank(metadata?.method)?.toUpperCase();
    this.path = nonblank(metadata?.path);
  }
}

/**
 * The two answers `reason` can carry, as sets rather than as types.
 *
 * Kept as data deliberately. The platform states that a fifth word may be added
 * and that a client must read one it does not recognise as "no answer given" —
 * an allow-list of classes would make the next word a breaking change, and the
 * same word arrives on more than one status, so a subclass of any one of them
 * could not carry it. Both memberships are tested rather than one being inferred
 * from the other, which is what makes an unknown word fall through to the type
 * answer instead of reading as permanent. Mirrors `_REASON_CLEARS` and
 * `_REASON_PERMANENT` in mandala-computer-python's `_exceptions.py`.
 *
 * NOT `draining`, a start refused while the platform updates (OPL-6094), and
 * on purpose, as in both SDKs. These two clear a 400 or a 409; that one is
 * read on a `503` alone, where every other answer to a change is an outcome
 * nobody knows, so it is a rule of its own — {@link pausedForUpdate} — rather
 * than a third word here, which would also make a 409 carrying it transient.
 */
const REASON_CLEARS: ReadonlySet<string> = new Set(['contention', 'starting']);
/**
 * `revoked` is the first of these about the CALLER rather than about a computer:
 * the authority the request arrived with no longer holds — suspended, demoted,
 * removed, or a session the platform has retired (platform OPL-4801). Permanent,
 * and named rather than left to fall through: a 401 or a 403 is none of the four
 * transient classes, so an unrecognised word already answered "not transient" and
 * nothing changes today. What changes is that a future status for this refusal
 * cannot quietly make it look replayable.
 */
/**
 * `exists` is a create-only upload (`write_file` with `overwrite: false`)
 * refused because something is already at the path (platform OPL-4994). Nothing
 * was written, and the same request answers the same way until whatever is there
 * is moved or the caller agrees to replace it — so it is permanent, and has to be
 * said: without it this would be an ordinary {@link ConflictError}, which
 * {@link isTransient} calls worth sending again. {@link FileExistsError} is the
 * class it arrives as.
 */
/**
 * `running` is a computer that IS running, asked for something only a stopped one
 * can have: a resize, today (platform OPL-5050). The mirror of `unavailable`, and
 * kept apart from it for that reason: nothing clears either by waiting and both
 * are fixed by an action on the computer, but the action is the opposite one.
 * Stopping the computer is the fix. Without it here this would be an ordinary
 * {@link ConflictError}, which {@link isTransient} calls worth sending again, and
 * a caller looping on that would resend the same resize until it gave up.
 */
/**
 * `name_taken` and `stale_revision` are the secret store's two 409s: a name
 * already used in that scope, and a `revision_id` that is no longer the
 * secret's current one. Neither clears by waiting — the same request is refused
 * the same way until the caller picks another name or reads the secret again —
 * and without them here both were ordinary {@link ConflictError}s, which
 * {@link isTransient} calls worth sending again.
 */
const REASON_PERMANENT: ReadonlySet<string> = new Set([
  'unavailable',
  'unsupported',
  'revoked',
  'exists',
  'running',
  'name_taken',
  'stale_revision',
  // An evicted screenshot cannot be recovered by replaying its capture name.
  'stale_capture',
  // The computer runs macOS, which does not offer the feature asked for (SSH,
  // public URLs, a memory snapshot). Nothing a wait or a retry changes.
  'unsupported_on_macos',
]);

/** Whether waiting can change a classified refusal's answer. */
export type ReasonKind = 'clears' | 'permanent';

/**
 * How a refusal the platform classified behaves, or `undefined` for a word this
 * version has no opinion about.
 *
 * The EXPORTED half of the two the sets above feed, and the split is
 * deliberate. {@link reasonAdvice} beside it is this server's prose for a
 * language model, tuned to how a model reads an MCP tool result and rewritten
 * whenever one reads it wrong; publishing those sentences would make their
 * wording something this package versions. What an embedder needs from here is
 * narrower and does not move: whether waiting can change the answer.
 *
 * The raw word stays theirs. `APIError.reason` is public, the platform's set is
 * documented and deliberately open, and switching on it is the supported path —
 * this only offers the classification of the words this version knows, so an
 * embedder need not duplicate a table that lives here. A word it has never
 * heard of is `undefined` rather than a guess, which is the same contract
 * `reasonAdvice` keeps and the reason "absent means unclassified" exists.
 *
 * NOT A RETRY PREDICATE. It classifies the WORD, and an error is more than its
 * word: {@link isTransient} answers `MoveRequiredError` and
 * {@link ConnectivityInterruptedError} before it ever looks at `reason`, because
 * both are subclasses of branches that would otherwise say yes (OPL-3775,
 * OPL-3855). A move-required 409 whose body also carries `reason: 'contention'`
 * classifies here as `'clears'` while `isTransient` correctly says no — it is a
 * decision about the size that was asked for, and it answers the same forever.
 * So `if (reasonKind(err.reason) !== 'permanent') retry()` is the loop this
 * sentence exists to prevent; ask {@link isTransient} whether to retry, and ask
 * this what the platform's word meant.
 */
export function reasonKind(reason: string | undefined): ReasonKind | undefined {
  if (reason === undefined) return undefined;
  if (REASON_CLEARS.has(reason)) return 'clears';
  if (REASON_PERMANENT.has(reason)) return 'permanent';
  return undefined;
}

/**
 * What to tell a model about a refusal the platform classified, or `undefined`.
 *
 * The word itself is for a program, and the client here is a language model that
 * cannot switch on a JSON key it never sees: {@link failed} renders an error as
 * one sentence. So the classification travels as the clause it means, and the
 * loop OPL-3898 was filed about — a blanket retry against a computer that is
 * simply stopped — is the one these sentences exist to stop.
 *
 * Deliberately silent about anything else. A word this version does not know is
 * not described at all, because inventing advice for it is the mistake the
 * platform's "absent means unclassified" contract exists to prevent.
 */
export function reasonAdvice(reason: string | undefined): string | undefined {
  switch (reason) {
    case 'contention':
      return 'something was in flight; the same call works once it finishes, so this one is worth sending again';
    case 'starting':
      // The boot window is bounded (OPL-5025): two minutes from a start, a
      // restart, or a reboot inside the guest. An agent still silent after it
      // is answered 502 instead, which is not this word and not this advice.
      return 'the guest agent has not answered yet and the computer is still inside its boot window (about two minutes after a start, a restart or a reboot inside the guest), so this is worth sending again in a moment. A guest agent still silent after that window is answered 502 instead, which waiting alone does not fix';
    case 'unavailable':
      // Softened from "does NOT clear by waiting", which was false of exactly
      // the case OPL-4631 is about and is the sentence a model actually sees:
      // the platform raises this whenever no guest process is up, so a start
      // that has been admitted but has not launched yet lands here too, and
      // telling that caller to start_computer is telling them to start it
      // twice. This refusal cannot see the reservation — it is a
      // reason code, not a computer — so it names the call that CAN.
      return 'the computer is not running; if nothing is starting it this will not clear on its own and start_computer is the fix, and if a start is already under way wait_for_computer says so without starting a second one';
    case 'unsupported':
      // Subject-neutral (OPL-5975). It said "this computer cannot do it at
      // all … the same forever", and the platform sends this word for refusals
      // that are about no computer and that a step clears: a workspace that
      // still holds computers or secrets, a workspace change still unsettled.
      return 'waiting will not change this answer: either it cannot be done at all, or it needs another step first, which the message names. Do not send it again unchanged; take that step, if there is one, and then send it';
    case 'exists':
      // Only THIS attempt is known to have written nothing: a create-only
      // write whose earlier attempt lost its answer may have written the file
      // itself, and the retry meets that file here.
      return 'what this names is already taken and this attempt wrote nothing. This does not clear by waiting. If an earlier attempt\u2019s outcome was unknown, what is there may be yours: read it and compare before choosing something else or replacing it';
    case 'running':
      // The mirror of `unavailable`, with the opposite fix. The last clause is
      // there because stop_computer is a thing a model can do on its own
      // initiative, and a stop the user did not ask for ends whatever was open.
      return 'the computer is running and this needs it stopped (a resize, today). This does not clear by waiting: stop_computer first, then send it again \u2014 and say so rather than stopping a computer the user did not ask you to stop';
    case 'name_taken':
      return 'a secret with this name already exists in this scope; this does not clear by waiting \u2014 pick another name or replace the existing one';
    case 'stale_revision':
      return 'the secret changed since you read it; read it again and retry with its current revision';
    case 'stale_capture':
      // Only the screenshot route sends it today, and that tool words it
      // itself; this is the sentence for any other call that meets it.
      return 'the capture this named is no longer held — a newer screenshot replaced it, or the computer restarted or moved. This does not clear by waiting: take a new screenshot and use the capture it names';
    case 'unsupported_on_macos':
      return 'the computer runs macOS, which does not offer this feature (SSH, public URLs or a memory snapshot, for example). Nothing was done, and neither waiting nor sending it again changes that: say that macOS computers do not support it, or use a Linux computer';
    case 'revoked':
      // Reached only on a status statusAdvice has no sentence for, because the
      // formatter asks that one first and the platform sends this word on 401 and
      // 403 today. It is here so that a different status tomorrow still says the
      // one thing a model has to be told: this is about who is calling, not about
      // the computer, and sending it again unchanged changes nothing.
      return 'the authority this server is calling with no longer holds — a credential, role or account that changed, rather than anything wrong with the computer. Sending this again unchanged is refused the same way, and it can be decided partway through a call, so check what already took effect';
    default:
      return undefined;
  }
}

/**
 * The `code`s that mark a 409 as a passing state when its `reason` does not
 * say otherwise (OPL-5975), taken from the platform's own words for each:
 *
 * - `idempotency_in_progress`: the call with this key is still being carried
 *   out; send it again shortly for its answer. The platform sends it with
 *   `reason: "contention"` as well, which already says so; the code is named
 *   so that it is still read as passing if the word is ever missing.
 * - `WORKSPACE_MOVING`: the computer's workspace change is unsettled; try
 *   again once the move has finished. Sent with `reason: "contention"` while
 *   the move is settling, and `reason: "unsupported"` when it is stuck and
 *   needs checking — the word, read first, decides those two.
 *
 * Every other 409 without a reason the platform documents as passing is NOT
 * a passing state: the platform says an absent `reason` is no
 * classification, and a client that treats 409 as uniformly transient "loops
 * forever on half of them". That includes the ones that carry a code and no
 * word — `LABEL_TAKEN`, `PUBLIC_URL_LIMIT` — and the ones that carry neither:
 * the webhook cap, a test of a disabled webhook, an SSH key already
 * registered, the SSH key limit, the sixteen background-command slots.
 */
const CODE_CLEARS: ReadonlySet<string> = new Set(['idempotency_in_progress', 'WORKSPACE_MOVING']);

/** Whether a 409 carries a code the platform documents as a passing state. */
export function conflictCodeClears(err: APIError): boolean {
  return err.code !== undefined && CODE_CLEARS.has(err.code);
}

/**
 * What to tell a model about a refusal the platform named with a `code`, or
 * `undefined` for a code with nothing to add. Ahead of {@link statusAdvice} in
 * the formatter, because these codes are more specific than the status:
 * `PUBLIC_URLS_BLOCKED` is a 403 that is neither a role nor a suspended
 * account, and `PUBLIC_URLS_DISABLED` is a 404 that is not a missing computer.
 */
export function codeAdvice(err: APIError): string | undefined {
  // Each code on the one status the platform sends it with. The same code on
  // another status is not the refusal this advice describes, and the status's
  // own advice — a 401 to 405 is never a retry — is left to speak.
  const statuses = CODE_STATUS[err.code ?? ''];
  if (
    statuses === undefined ||
    !(Array.isArray(statuses) ? statuses : [statuses]).includes(err.status)
  )
    return undefined;
  // The word first, as in isTransient: a reason this version knows, beside any
  // code but WORKSPACE_MOVING (whose advice reads the word itself), is the
  // more specific answer, and its own advice is given instead.
  // The account-policy codes are the exception: the platform sends each with a
  // permanent word (`revoked`, `unsupported`), and that word's own sentence
  // names the wrong cause (a role or a suspension, or "another step first")
  // where the code names the actual one. A permanent word and this advice
  // agree that nothing changes by sending it again.
  const kind = reasonKind(err.reason);
  if (
    err.code !== 'WORKSPACE_MOVING' &&
    kind !== undefined &&
    !(kind === 'permanent' && CODE_OVER_REASON.has(err.code ?? ''))
  )
    return undefined;
  switch (err.code) {
    case 'LABEL_TAKEN':
      return 'that label is taken, and this does not clear by waiting. A label is never given to a second account, so one another account has ever held, or one the platform has blocked, reads as taken, as does one a URL of this account holds now (list_public_urls shows those). Choose another label, or leave label out to have one picked';
    case 'PUBLIC_ACCESS_REQUIRES_PLAN':
      return 'trial accounts can use private URLs only. Use access: "private", or tell the user a paid plan is needed for public access; retrying the same public request will not help';
    case 'PUBLIC_URL_LIMIT':
      return 'this computer already has as many public URLs as its plan allows, and this does not clear by waiting. Delete one it no longer needs (list_public_urls), point an existing one at this port with update_public_url, or say the plan is the limit';
    case 'not_stopped':
      return 'a snapshot of a macOS computer is taken only while it is stopped with no saved session: stop it first. Stopping a suspended one discards its session, so resume it (start_computer) and save the work before you stop it. If the message says an operation has not settled, just send the same call again in a moment';
    case 'PUBLIC_URLS_BLOCKED':
      return 'the platform has turned public URLs off for this computer or this account. It is not a role, a credential or anything wrong with the computer, and neither retrying nor waiting changes it: say so to the user, who can contact support if they think it is a mistake';
    case 'PUBLIC_URLS_DISABLED':
      return 'public URLs are not enabled here at all. This is not a missing computer or URL, and waiting does not change it: say that public URLs are unavailable';
    case 'TRIAL_LIMIT':
      return 'this account is on a free trial, and the trial does not include this; the sentence says what. Nothing was done, and neither retrying nor waiting changes it: stay within what the trial includes, or say that a plan is needed for this';
    case 'TRIAL_CREATES_USED':
      return 'this trial has launched every computer it can, and deleting one does not give a launch back. Nothing was created, and waiting does not change it: use the computer the trial already has (list_computers), or say that a plan is needed to launch another';
    case 'PLAN_REQUIRED':
      return 'this account has no plan that covers this: a trial whose time is over, or no plan at all. Nothing was done, and neither retrying nor waiting changes it: say that a plan is needed';
    case 'INSUFFICIENT_BALANCE':
      // Pay as you go (OPL-6261): the account's prepaid balance, not its plan.
      return `this account pays as it goes from prepaid credits, and its balance is too low to start this (it must cover a quarter of an hour of what is started, and at least $0.25)${shortfall(err)}. Nothing was started, and neither retrying nor waiting changes it: say that credits need adding on the Billing page, and call get_credits for the balance`;
    case 'STORAGE_OVER_PLAN':
      return 'this account moved to a plan that includes less storage, the notice period after that change has ended, and it still stores more than the plan includes, in computer disks and template builds or in snapshots. Nothing was done, and neither retrying nor waiting changes it until what it stores fits: say that computers or snapshots it no longer needs must be deleted, or a larger plan chosen';
    case 'MACOS_LICENCE_REQUIRED':
      return 'this computer runs macOS and the account has not accepted Apple\u2019s macOS licence. Nothing was done, and sending it again answers the same until then: say that an owner of the account accepts the licence on the Billing page';
    case 'MACOS_PLAN_REQUIRED':
      return 'this computer runs macOS, which runs only on pay as you go or the Internal plan, and this account is on another plan (the sentence says which). Nothing was done: the computer was not started, restored or resumed, and neither retrying nor waiting changes that until the plan changes: say that a macOS computer needs pay as you go, or that support can help';
    case 'store_not_encrypted':
      // A platform-wide rule on making a new computer or copy, not an account
      // setting. A build answers it 503, a create or clone 409, and the error
      // does not say which call it came from, so the 409 advice covers both.
      if (err.status === 503)
        return 'no builder verified as encrypting its storage is taking builds right now. Nothing was sent and no build started; a later try may work, so say so rather than retrying in a loop';
      return 'new computers and copies are made only on hosts verified as encrypting their storage, and the host involved could not verify that just now. Nothing was done: no computer or copy was made. After create_computer, the computer was refused on the host it was placed on, and sending the same create again (same idempotency key) may work, because it can be placed on another host; try once or twice, not in a loop. After a clone of a computer or a snapshot, the source is unchanged and still usable where it is, but its host is the one not verified, so sending it again at once gets the same answer; a later try may work once that host is verified again: say so, and the user can contact support';
    case 'MFA_REQUIRED':
      return 'this account requires two-factor authentication, and the person this key acts as has not set it up. It is not a role, a suspension or anything wrong with the computer, and neither retrying nor another key for the same person changes it: tell the user to set it up in the dashboard under Settings, Security, after which the same key works. It can be decided partway through a call, so check what already took effect before repeating anything that writes';
    case 'AGENT_DISABLED_BY_POLICY':
      return 'the account\u2019s policy has turned the built-in agent off (disable_agent), so nothing was sent to a model provider and nothing was done. Do not retry and do not look for another route to the same thing: tell the user an owner of the account can change it in the dashboard, in Settings under Policies, unless support set it';
    case 'SNAPSHOT_SCHEDULES_DISABLED_BY_POLICY':
      return 'the account\u2019s policy has turned snapshot schedules off (disable_snapshot_schedules), so no schedule was set. A snapshot taken by hand (create_snapshot) still works, and a schedule can still be removed. Do not retry and do not look for another route to the same thing: tell the user an owner of the account can change it in the dashboard, in Settings under Policies, unless support set it';
    case 'result_quota_exhausted':
      return `the computer\u2019s or the account\u2019s retained quota is full (${err.reason === 'account_quota' ? 'the account\u2019s' : err.reason === 'computer_quota' ? 'the computer\u2019s' : 'which one is in reason'}). Nothing was captured. If a capture or publish has just failed, or an object was just deleted, it still counts for a few seconds and no listing shows it: wait a few seconds and send the same call again before deleting anything. Otherwise, or if it is refused again, retrying does not help: the quota clears only as retained objects expire or are deleted. Call list_artifacts and list_results to see what is held, and delete_artifact or delete_result what is no longer needed`;
    case 'result_capacity':
      // Nothing was stored, and it often clears by itself: the platform's
      // store or free space is full, too many captures or reads are in
      // progress for the account, or a stalled transfer started a pause. Not
      // always: a full store refuses an account over its share of it until
      // that account deletes. It can also stop a capture already under way.
      return `the retained-results store has no room for this right now (the platform's store or free space is full, this account has too many captures or retained reads in progress, it is in the pause that follows a stalled capture, or a capture was stopped to make room). Nothing was stored or read, so there is nothing to look for or clean up. Send the same call again ${retryWait(err.retryAfterMs)}; if a capture or publish is refused again, call list_artifacts and list_results and delete what is no longer needed, because a full store refuses the accounts holding the most first`;
    case 'TRIAL_CREATE_PENDING':
      // The earlier create can be absent from list_computers while it is under
      // way (the platform refuses on it before it is listed), so the recovery
      // is to poll for it, not to wait on a computer nobody has an id for. And
      // never a timed resend (Codex round 2): the earlier create can finish
      // in between, and a fresh create would then be a second computer.
      return 'this trial\u2019s earlier create is still under way, and a trial makes one computer at a time. This call created nothing. Do not create another. The computer being made may not be listed yet: call list_computers every few seconds until it appears, then wait_for_computer with its computer_id. Never create again on a timer: the earlier create can finish just before a resend, which would then make a second computer and spend another launch. If the computer does not appear, look for the earlier create in list_operations, and if neither shows it, tell the user its outcome is not known yet';
    case 'WORKSPACE_MOVING':
      // The word decides, as it does in isTransient: `unsupported` is the
      // stuck change, which a step clears. Otherwise "send it again" is said
      // only where isTransient agrees — never over a permanent word, a nested
      // word (which grants no retry), or anything else it calls final.
      if (err.reason === 'unsupported')
        return 'this computer\u2019s workspace change is not settled, and waiting alone will not settle it. Repeating the same move_computer_to_workspace call reconciles it, or check the workspace change in the dashboard; then send this again';
      if (!isTransient(err)) return undefined;
      return 'this computer is being moved to another workspace; this clears once the move has finished, so wait a moment and send it again';
    default:
      return undefined;
  }
}

/** A figure off a refusal body, in micros, or `undefined` for anything but a safe integer. */
function micros(body: unknown, field: string): number | undefined {
  const value = record(body) ? body[field] : undefined;
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined;
}

const usd = (value: number): string =>
  `${value < 0 ? '-' : ''}$${(Math.abs(value) / 1_000_000).toFixed(2)}`;

/**
 * What an `INSUFFICIENT_BALANCE` refusal says about the gap, as a clause, or
 * nothing where the platform did not send both figures. `projected_micros` is
 * what counts toward the start, which after a balance has run out is only the
 * credit added since, so it need not match get_credits. It can be negative.
 */
function shortfall(err: APIError): string {
  const has = micros(err.body, 'projected_micros');
  const needs = micros(err.body, 'required_micros');
  if (has === undefined || needs === undefined) return '';
  return `: ${usd(has)} counts toward this start and it needs ${usd(needs)}`;
}

/**
 * Codes whose advice {@link codeAdvice} gives over the permanent `reason` word
 * they arrive with: `MFA_REQUIRED` with `revoked`, and the two policy switches
 * with `unsupported`.
 */
const CODE_OVER_REASON: ReadonlySet<string> = new Set([
  'MFA_REQUIRED',
  'AGENT_DISABLED_BY_POLICY',
  'SNAPSHOT_SCHEDULES_DISABLED_BY_POLICY',
]);

/**
 * The status each code in {@link codeAdvice} arrives with, or the statuses
 * where one code means two documented refusals.
 */
const CODE_STATUS: Readonly<Record<string, number | readonly number[]>> = {
  LABEL_TAKEN: 409,
  PUBLIC_ACCESS_REQUIRES_PLAN: 402,
  PUBLIC_URL_LIMIT: 409,
  not_stopped: 409,
  PUBLIC_URLS_BLOCKED: 403,
  PUBLIC_URLS_DISABLED: 404,
  WORKSPACE_MOVING: 409,
  TRIAL_LIMIT: 402,
  TRIAL_CREATES_USED: 402,
  PLAN_REQUIRED: 402,
  INSUFFICIENT_BALANCE: 402,
  TRIAL_CREATE_PENDING: 409,
  STORAGE_OVER_PLAN: 402,
  MACOS_LICENCE_REQUIRED: 403,
  MACOS_PLAN_REQUIRED: 403,
  // 409 on a create or clone; 503 on a template build, where nothing was sent.
  store_not_encrypted: [409, 503],
  MFA_REQUIRED: 403,
  AGENT_DISABLED_BY_POLICY: 403,
  SNAPSHOT_SCHEDULES_DISABLED_BY_POLICY: 403,
  result_quota_exhausted: 409,
  result_capacity: 429,
};

/**
 * A 409 the platform did not classify: no `reason` this version knows, no code
 * from {@link codeAdvice} or {@link CODE_CLEARS}, and none of the 409s that
 * carry their own class and say what they are. Not a passing state
 * (OPL-5975): the platform says absent means no classification.
 */
export function unclassifiedConflict(err: unknown): boolean {
  return (
    err instanceof ConflictError &&
    !(err instanceof MoveRequiredError) &&
    !(err instanceof FileExistsError) &&
    !(err instanceof CreateOnlyConflictError) &&
    reasonKind(err.reason) === undefined &&
    !conflictCodeClears(err) &&
    codeAdvice(err) === undefined &&
    idempotencyCode(err) === undefined
  );
}

/** What a model is told about an {@link unclassifiedConflict}. */
export const UNCLASSIFIED_CONFLICT_ADVICE =
  'the platform did not say whether this clears, so treat it as one that does not: do not send it again unchanged. The message usually says what to do instead';

/**
 * Whether this is the keyed call's "still running" refusal as the platform
 * documents it: a 409 with code `idempotency_in_progress` that the retry
 * predicate calls transient. A permanent word beside the code, or another
 * status, is not that refusal, and earns no "send it again with this key".
 */
export function idempotencyInProgress(err: APIError): boolean {
  return (
    err.status === 409 && idempotencyCode(err) === 'idempotency_in_progress' && isTransient(err)
  );
}

/** The platform's `code` on a keyed call's own refusals (OPL-5127), or `undefined`. */
export function idempotencyCode(err: APIError): string | undefined {
  const code = record(err.body) ? err.body.code : undefined;
  return code === 'idempotency_in_progress' ||
    code === 'idempotency_outcome_unknown' ||
    code === 'idempotency_key_reused'
    ? code
    : undefined;
}

/**
 * What to tell a model about the refusals a call's `idempotency_key` produces
 * (platform OPL-5127), or `undefined` for any other error. Ahead of the
 * `reason` advice, which for `idempotency_in_progress` says only "worth sending
 * again" and not with WHAT. `tool` is the lifecycle tool that was called, which
 * decides the route after `idempotency_outcome_unknown` (see
 * {@link resendAfterSpentKey}); without it the cautious route is given.
 */
export function idempotencyAdvice(err: unknown, tool?: string): string | undefined {
  if (!(err instanceof APIError)) return undefined;
  const operation =
    record(err.body) && typeof err.body.operation_id === 'string'
      ? err.body.operation_id
      : undefined;
  switch (idempotencyCode(err)) {
    case 'idempotency_in_progress':
      // Only the passing refusal the platform documents: a word beside the
      // code that does not clear, or another status, is answered by its own
      // advice instead (Codex, round 4 on #213).
      if (!idempotencyInProgress(err)) return undefined;
      return `the same call with this idempotency_key is still running; wait and call again with the same idempotency_key for its answer${operation ? `, or read get_operation ${operation}` : ''}`;
    case 'idempotency_outcome_unknown':
      return `the platform did not hear how the call with this idempotency_key ended; do not send it again with this key, since the same key answers the same thing. ${resendAfterSpentKey(tool, operation, undefined, tool ? `call ${tool} again` : undefined)}`;
    case 'idempotency_key_reused':
      return 'this idempotency_key was already used with a different request, so nothing was done; send this request with a new key, or none';
    default:
      return undefined;
  }
}

/**
 * The lifecycle tools whose resend after a spent key waits for the operation
 * to be final: the ones that make a new computer or overwrite a disk. A second
 * one is costly (a second computer, a second overwrite), and a read of the
 * computer made straight away cannot see one that is still landing.
 *
 * Every other keyed tool but restart (start, stop, suspend, delete, move and
 * update_computer) changes a computer a read shows, and doing it twice does no
 * harm the read cannot catch, while the operation of a call whose key is spent
 * stays `pending` for an hour however quickly the host gave up (platform
 * OPL-5304). Holding those to the same gate would mean an hour before the start
 * the user asked for could be sent again.
 *
 * restart_computer is neither: see {@link UNSEEN_BY_READ}.
 */
const WAITS_FOR_FINAL = new Set([
  'create_computer',
  'clone_computer',
  'clone_snapshot',
  'restore_snapshot',
]);

/**
 * The keyed tools whose step a read of the computer cannot see: a restart is a
 * guest reset, and the computer reads `running` before and after one, with no
 * boot or reset time among its fields. "Read the computer, and resend if the
 * step did not take effect" can then only ever read as "did not take effect",
 * and a resend resets the guest a second time, losing whatever ran since the
 * first. Nor does waiting for the operation settle it: a spent key's operation
 * ends `failed` (`lost`) an hour later whether or not the host reset the guest.
 * So the route is the operation's `succeeded` or `running` where it says one,
 * and otherwise the user's say before a second restart
 * ({@link resendAfterUnseenStep}).
 */
const UNSEEN_BY_READ = new Set(['restart_computer']);

/** Whether a spent key's resend for `tool` is the user's call, since no read shows the step. */
export function resendUnseenByRead(tool: string | undefined): boolean {
  return tool !== undefined && UNSEEN_BY_READ.has(tool);
}

/** Whether a spent key's resend for `tool` waits for its operation; `true` when the tool is not known. */
export function resendWaitsForFinal(tool: string | undefined): boolean {
  return tool === undefined || WAITS_FOR_FINAL.has(tool);
}

/**
 * The route to a new-key resend after a keyed call whose outcome is unknown and
 * whose key is spent, chosen by the tool that was called: the wait for a final
 * operation ({@link resendOnlyOnceFinal}) where a duplicate is costly and
 * unseen, the operation and then the user ({@link resendAfterUnseenStep}) for a
 * restart, which no read of the computer shows, and a read of the computer
 * ({@link resendAfterRead}) everywhere else.
 */
export function resendAfterSpentKey(
  tool: string | undefined,
  operation?: string,
  key?: string,
  resend = 'send the call again',
): string {
  if (resendUnseenByRead(tool)) return resendAfterUnseenStep(operation, key, resend);
  return resendWaitsForFinal(tool)
    ? resendOnlyOnceFinal(operation, key, resend)
    : resendAfterRead(operation, resend);
}

/**
 * The route for a spent key on a restart (see {@link UNSEEN_BY_READ}). It never
 * conditions a resend on get_computer, which reads `running` either way: the
 * operation says the restart happened (`succeeded`) or is under way
 * (`running`), and anything else leaves it possibly done, so a second restart
 * is the user's call.
 */
export function resendAfterUnseenStep(
  operation?: string,
  key?: string,
  resend = 'send the call again',
): string {
  const find = operation
    ? `get_operation ${operation}`
    : `the operation it recorded, found by list_operations with idempotency_key ${key ? `"${key}"` : 'set to this key'}`;
  return (
    `A restart cannot be seen in get_computer — it reads running before and after one — so do not read the computer to decide. Read ${find} instead. ` +
    `If it succeeded, the restart happened; if it is running, it is under way, so wait_for_operation${operation ? ` ${operation}` : ''} rather than resending. ` +
    `Otherwise (pending, failed, lost, or no operation found), treat the restart as possibly done: the guest may already have been reset. Ask the user before you ${resend} with a new idempotency_key, or none, since a second restart resets the guest again and loses whatever ran since the first`
  );
}

/**
 * The route for a spent key on a step a read of the computer shows: start,
 * stop, suspend, delete, move, update_computer (not restart; see
 * {@link UNSEEN_BY_READ}). Read, and resend with
 * a new key or none if the step did not take effect. A named operation is read
 * too, because `succeeded` and `running` do answer the question; `pending` does
 * not, since a spent key's operation stays pending for an hour whatever
 * happened, so it is named as no reason to wait.
 */
export function resendAfterRead(operation?: string, resend = 'send the call again'): string {
  return (
    `Read get_computer${operation ? ` and get_operation ${operation}` : ''} first. ` +
    (operation
      ? `If the operation succeeded, the step happened; if it is running, the step is under way, so wait_for_operation ${operation} rather than resending. Pending says only that the platform has not settled it yet, which can take an hour, and is no reason to wait. `
      : '') +
    `If get_computer shows the step did not take effect, ${resend} with a new idempotency_key, or none — there is no need to wait for the operation to be final first`
  );
}

/**
 * The route to a new-key resend for the tools that make a new computer or
 * overwrite a disk (see {@link WAITS_FOR_FINAL}) after a keyed call whose
 * outcome is unknown and whose key is spent: a `5xx` the platform answered that
 * names an `operation_id`, or `idempotency_outcome_unknown` (platform OPL-5304).
 * A platform `5xx` naming none is not this route: its key is resent as it is
 * (see `keyedFailure` in tools/operations.ts).
 *
 * The condition has to be one a read can decide. The platform keeps such a
 * call's operation `pending` for up to an hour, because its host may still be
 * carrying the call out, so a read of the computer made straight away can show
 * no effect for a create, clone or restore that then lands; a resend with a new
 * key at that moment is not deduplicated and does the step twice. So the first
 * read is the operation, and a resend waits until it is final. `key`, when
 * known, names how to find an operation the error did not name; `resend` is
 * the verb phrase for the resend, e.g. `call start_computer again`.
 */
export function resendOnlyOnceFinal(
  operation?: string,
  key?: string,
  resend = 'send the call again',
): string {
  const find = operation
    ? `get_operation ${operation} (wait_for_operation ${operation} waits on it)`
    : `the operation it recorded, found by list_operations with idempotency_key ${key ? `"${key}"` : 'set to this key'}`;
  return (
    `Read ${find} first. While it is pending or running the call may still be carried out, so wait for it to be final — wait_for_operation, again if that wait runs out — and do NOT resend it meanwhile, with any key. ` +
    `If it succeeded, the step happened. Only once it is final as failed (error.code lost, for one) or no longer found, AND get_computer (list_computers after a create or a clone) shows the step did not take effect, ${resend} with a new idempotency_key, or none. ` +
    'If no operation is found at all, a slow create or clone may still land: read the computer again after a few minutes before resending'
  );
}

/**
 * Whether a lifecycle call that failed with this may still have happened, and
 * its key is still the safe way to send it again: a request that may have been
 * received before the connection died, the platform saying the keyed call is
 * still running, or a `5xx` that the platform itself never answered (see
 * {@link platformAnsweredFailure}).
 *
 * NOT a `5xx` the platform answered, which `keyedFailure` in
 * tools/operations.ts splits by whether it names an `operation_id`. One that
 * does is a call the platform settled as lost (OPL-5304): the same key can only
 * be answered `409 idempotency_outcome_unknown` for the rest of its 24 hours,
 * so that caller is told to read first. One that names none is usually a
 * refusal given before the call was sent anywhere, which releases the key and
 * deletes its operation (platform OPL-5310, OPL-5365), so that caller is told to
 * resend with the same key — which is also safe if it was not released.
 */
export function keyedOutcomeUnknown(err: unknown): boolean {
  return (
    err instanceof ConnectivityInterruptedError ||
    (err instanceof APIError &&
      (idempotencyInProgress(err) || (err.status >= 500 && !platformAnsweredFailure(err))))
  );
}

/**
 * Whether a `5xx` came from the platform itself rather than from a hop in
 * front of it. Says nothing about whether the key was spent: that turns on
 * whether the body names an `operation_id` (see {@link keyedOutcomeUnknown}).
 *
 * The platform answers every error with a JSON object. A proxy that gave up
 * (a Cloudflare or nginx `502`/`504`, or an edge-only `520`-`526`) answers
 * with an HTML page or nothing, which the code that settles the key did not
 * write, so the same key sent again answers the call's own outcome or says it
 * is still running. The `520`-`526` range is an edge's own vocabulary whatever
 * its body says. Should one of these turn out to have been settled as lost
 * after all, the resend is answered `idempotency_outcome_unknown`, whose own
 * advice says what to do next; nothing is done twice either way.
 */
export function platformAnsweredFailure(err: unknown): boolean {
  return (
    err instanceof APIError &&
    err.status >= 500 &&
    !(err.status >= 520 && err.status <= 526) &&
    record(err.body)
  );
}

/**
 * What to tell a model about a refusal that is about the CALLER, not the computer.
 *
 * The companion to {@link reasonAdvice}, for the three statuses the platform can
 * answer with partway through a call rather than only at the start of one: the
 * credential, the role and the plan are all checked again before the platform
 * does anything further, so a long call can be refused after part of its work is
 * already done.
 *
 * Which makes the wording the interesting part. A model reads one sentence and
 * decides from it whether to send the call again, and the default instinct on
 * anything that looks like a transport failure is to retry — so the sentence has
 * to say, in words and not by omission, that a retry is wrong and that some of
 * the work may already stand. None of the three is a fault on the computer, and
 * a model told only "unauthorized (HTTP 401)" reads it as one.
 *
 * A 404 is deliberately not classified here: it does not separate deleted
 * from out of this key's reach, so a single clause would have to be wrong about
 * one of them — that judgement belongs to the tools that know which id they were
 * given. Silence is the same discipline {@link reasonAdvice} keeps.
 */
export function authenticationAdvice(reason: string | undefined): string {
  const classification =
    reason === 'missing'
      ? 'a platform authentication credential was not supplied'
      : reason === 'invalid'
        ? 'the supplied platform credential was not accepted'
        : reason === 'revoked'
          ? 'the platform authority was revoked and no longer holds'
          : 'a credential was refused; this result alone does not identify whether the account key or model key caused it';
  return `${classification}. Do not replay this request unchanged. A refusal can occur partway through a call; check what already took effect before repeating anything that creates, starts, moves, writes or deletes`;
}

/** Status-specific guidance, with authentication provenance supplied by the refusal reason. */
export function statusAdvice(status: number | undefined, reason?: string): string | undefined {
  switch (status) {
    case 401:
      return authenticationAdvice(reason);
    case 405:
      return 'check the request method against the received Allow metadata, when present. Do not automatically switch methods or replay this request';
    case 403:
      return reason === 'revoked'
        ? 'this account does not permit this — a role that changed, an account suspended, or two-factor authentication the account now requires and the person this key acts as has not set up (the sentence above says which), rather than anything wrong with the computer. Retrying does not help, and it can be decided partway through a call, so check what already took effect before repeating anything that writes'
        : 'this credential may not do this, and the sentence above says why: a role too low for it, an API key limited to a workspace, to some computers or by an expiry, an email address not verified yet, or an account suspended. It is nothing wrong with the computer. Retrying does not help, and it can be decided partway through a call, so check what already took effect before repeating anything that writes';
    case 402:
      return 'the plan on this account, as it stands now, does not cover what was asked for. Not a fault on the computer and not something waiting fixes — say what was refused';
    default:
      return undefined;
  }
}

/**
 * What a failed agent run's status means, for run_agent and run_agent_chat.
 *
 * Not {@link statusAdvice}, because on these two routes the same numbers mean
 * something else. The platform re-checks the caller's own authority before each
 * model call, and that refusal is a 401 or 403 carrying `reason: 'revoked'`.
 * Every other failure status on a run is the model provider's own, relayed as
 * the provider sent it for the configured model key: 402 is its
 * `billing_error`, 504 its `timeout_error`, 529 its `overloaded_error`, and a
 * 403 without `revoked` can be its `permission_error`. None of those is the
 * Mandala plan, and telling a model it was left it reporting a plan limit to a
 * user whose fix was on their model-provider account.
 *
 * `undefined` for a status with nothing to add, so the caller keeps its own
 * wording. A 401 without `revoked` is left to {@link authenticationAdvice},
 * which already says it cannot tell the account key from the model key.
 *
 * The one 402 that is Mandala's own is a run on the account's AI credits that
 * could not reserve its first model call (OPL-5866), and the platform says so
 * by naming a top-up page. `topUp` is that page, resolved; given, the 402 is
 * worded as credits run out rather than as the model provider's billing error,
 * because the fix is on the Mandala billing page and not on a provider account.
 */
export function agentRunAdvice(
  status: number | undefined,
  reason: string | undefined,
  tool: string,
  topUp?: string,
): string | undefined {
  if (status === 402 && topUp) return creditsExhaustedAdvice(topUp, tool);
  const noReplay = `Do not call ${tool} again with the same task: completed steps were already billed, so read what they did first`;
  if (status === 403 && reason === 'revoked') {
    return `this Mandala account no longer permits the run — a role that changed, an account suspended, or two-factor authentication the account now requires and the person this key acts as has not set up (the sentence says which), not anything wrong with the computer. Nothing you can send changes that, and a new credential does not either: say what was refused and stop. ${noReplay}`;
  }
  // The platform's own refusal, not the provider's: a provider's status is
  // relayed with no word. Today that is the account's policy turning the
  // built-in agent off while the run was under way.
  if (status === 403 && reason === 'unsupported') {
    return `the Mandala platform stopped the run, not the model provider and not the computer: most likely the account's policy turned the built-in agent off (the sentence says what stopped it), and nothing more is sent to a model provider while it is off. Do not retry and do not look for another route to the same thing: tell the user an owner of the account can change it in the dashboard, in Settings under Policies, unless support set it. ${noReplay}`;
  }
  if (status === 403) {
    return `the model provider may have refused the configured model key (its permission_error: the key cannot use this model or this feature). The Mandala plan is not the cause and neither is the computer; check the model-provider account and the model name. ${noReplay}`;
  }
  const provider =
    status === 402
      ? 'billing_error: the configured model key has no credit or billing set up'
      : status === 504
        ? 'timeout_error'
        : status === 529
          ? 'overloaded_error: the model API is overloaded'
          : undefined;
  if (!provider) return undefined;
  return `this is the model provider's own status for the configured model key (its ${provider}), not the Mandala plan and not the computer — check the model-provider account${status === 402 ? '' : ' and its status page, and try later'}. ${noReplay}`;
}

/**
 * A run on the account's AI credits refused because they cannot cover it.
 *
 * Not the model provider and not the computer. Waiting does not change it, with
 * one exception: just after a plan renewal the period's allowance is issued
 * only once the renewal invoice is paid, and `GET /credits` shows a grant of 0
 * until then. Said so a model reports it rather than retrying.
 */
export function creditsExhaustedAdvice(topUp: string, tool: string): string {
  return `this Mandala account's AI credits cannot cover the run — not the model provider or the computer. Do not call ${tool} again straight away. Read get_credits first (it needs an account-wide key): on a paid plan (billing_mode subscription), a grant with granted_micros 0 means this period's allowance is still waiting for the renewal invoice to be paid, usually about an hour after the renewal, or longer if the card was declined. Tell the user that, and that they can wait, fix the payment, top up at ${topUp}, or configure their own model key. Otherwise waiting does not change it: a person can top up at ${topUp}, or configure their own model key`;
}

/**
 * The platform's own fixed words for its AI service failing a run on credits,
 * over the model provider's status. The provider's text never leaves the
 * platform on such a run, so this sentence is how the failure is recognised.
 */
export const FUNDED_UNAVAILABLE = 'Mandala AI is unavailable';

/**
 * A run on AI credits that the platform's AI service could not serve.
 *
 * Its status is the model provider's, answering Mandala's own key, so neither
 * of the usual readings fits: a 401 or 403 is not the caller's credential or
 * role, a 404 not the computer, a 413 not the request, a 402 not the plan, and
 * there is no model key of the caller's to check. Steps already taken stand and
 * were charged, so running the same prompt again would repeat them.
 */
export function fundedUnavailableAdvice(tool: string): string {
  return `the platform's AI service could not serve this run on credits — its model provider answered this status, which is not the computer, your credential or the plan, and there is no key of yours to check. Waiting can clear it. If no step ran, ${tool} can be tried again later; if steps ran, they stand and were charged, so read what they did and send only what is left`;
}

/**
 * The platform's one-word classification off a refusal body, or `undefined`.
 *
 * Shape-checked in the manner of {@link moveOffer} and for its reason: this
 * decides a retry policy, so a body with a `reason` that is not a string has to
 * read as "no answer given" and fall back to what this server did before the key
 * existed. Any string is kept, including one this version has never heard of —
 * the callers compare against the sets above, because the sets are the contract
 * and the raw word belongs to whoever is embedding this.
 */
function refusalReason(body: unknown): string | undefined {
  if (!record(body)) return undefined;
  if (typeof body.reason === 'string') return body.reason;
  return record(body.error) && typeof body.error.reason === 'string'
    ? body.error.reason
    : undefined;
}

/** 401 — the key is missing, malformed, or revoked. */
export class AuthenticationError extends APIError {
  override name = 'AuthenticationError';
}

/** 402 — the account's plan will not allow this. Not a retry. */
export class PlanLimitError extends APIError {
  override name = 'PlanLimitError';
}

/** 403 — the key's role on the account is too low for this route. */
export class PermissionDeniedError extends APIError {
  override name = 'PermissionDeniedError';
}

/** 404 — no such computer, snapshot, guest path, or route. */
export class NotFoundError extends APIError {
  override name = 'NotFoundError';
}

/** 405 — the path does not support the requested method; inspect the received Allow. */
export class MethodNotAllowedError extends APIError {
  override name = 'MethodNotAllowedError';
}

/**
 * 409 — the thing exists but is in the wrong state for this right now.
 *
 * The one status on this list that is SOMETIMES temporary: a guest still
 * booting, a guest agent busy with another call, a desktop session that has not
 * come up yet. Those are worth retrying, and the platform says so with a
 * `reason`; one without a word is not (OPL-5975, see {@link isTransient}).
 *
 * USUALLY, and the exception is why {@link MoveRequiredError} exists. Whether a
 * 409 clears is a property of the BODY and not of the status: some describe a
 * passing state, and some describe a decision about the request — the size does
 * not fit, the computer is the wrong one for this, the saved session cannot
 * travel — which no amount of retrying turns into a yes. This class said
 * "worth retrying" flatly, {@link isTransient} agreed with it, and that
 * predicate is exported, so a host application wrapping a resize in
 * `if (isTransient(err)) retry()` looped on a refusal that was never going to
 * move (OPL-3775).
 *
 * Only the refusal that could be acted on has been given a class of its own so
 * far, because a type is worth adding where a caller can DO something different
 * with it. The rest stay here and are told apart by {@link APIError.reason},
 * which is the word the platform added for that purpose (OPL-3898) and the one
 * its own reference now says to switch on — never the sentence, which is prose
 * written for a person and rewritten whenever a better one is — or by
 * {@link APIError.code} where the platform documents a code as passing. Where
 * neither says so, the refusal is unclassified and {@link isTransient} says no
 * (OPL-5975): not every refusal here has an answer yet, and an unanswered one
 * is not a promise that waiting helps.
 */
export class ConflictError extends APIError {
  override name = 'ConflictError';
}

/**
 * The 409 that is an OFFER rather than a refusal: a resize needs the computer
 * moved to another host first.
 *
 * `PATCH /computers/{id}` growing `ram_mb` past what the computer's current host
 * can run answers 409 with a `move` object on the body rather than only a
 * sentence — `{"required":true,"possible":true}` means somewhere else in the
 * region could run that size, and `POST /computers/{id}/move` is how a caller
 * agrees to go there. `possible:false` means nowhere in the region can, and the
 * size is the thing to change.
 *
 * Its own class for the reason {@link RangeNotSatisfiableError} has one: it is a
 * refusal the caller can correct without knowing anything it did not just learn,
 * and the correction is a different call rather than a smaller number. Reaching
 * it through a bare `ConflictError` left the flag on `body` where nothing looked
 * for it, and left the retry predicate saying yes.
 *
 * {@link movePossible} is the branch, and it is deliberately read off the body
 * here rather than left to every caller: `move.required` is true in both cases
 * and it is the second field that decides what to do.
 */
export class MoveRequiredError extends ConflictError {
  override name = 'MoveRequiredError';
  constructor(
    message: string,
    status: number,
    body: unknown,
    /** Whether a host in this region could run the size that was asked for. */
    readonly movePossible: boolean,
    retryAfterMs?: number,
    metadata?: APIErrorMetadata,
  ) {
    super(message, status, body, retryAfterMs, metadata);
  }
}

/**
 * The 409 a create-only upload gets when the path is already taken.
 *
 * `PUT /computers/{id}/files?overwrite=false` creates the file only if nothing
 * is at `path`. When something is, the answer is 409 with `reason: "exists"` and
 * THIS request wrote nothing — an earlier attempt whose answer was lost may have
 * written the file itself. Its own class for the reason {@link MoveRequiredError}
 * has one: it is a {@link ConflictError} by status and the opposite of one by
 * nature — it clears only when the caller decides, never by waiting — so
 * {@link isTransient} says no to it. A subclass, so `instanceof ConflictError`
 * written before this existed still catches it.
 *
 * Raised only for the platform's explicit `reason: "exists"`, so the class is
 * the claim: something is at the path. A create-only 409 whose reason could
 * not be read is {@link CreateOnlyConflictError} instead, which claims nothing
 * about the path.
 */
export class FileExistsError extends ConflictError {
  override name = 'FileExistsError';
}

/**
 * A create-only upload refused with 409 whose reason could not be read.
 *
 * `PUT /computers/{id}/files?overwrite=false` is answered 409 `exists`
 * ({@link FileExistsError}) or 409 `unsupported` when it is refused. A 409 can
 * also arrive with no usable reason: the body interrupted, empty, a proxy's
 * page instead of the platform's JSON, or JSON whose `reason` is missing, not a
 * string, or blank. {@link Api} raises that refusal as this class (see
 * {@link createOnlyRefusal}), with {@link APIError.reason} `undefined` and a
 * message saying the reason is unknown. It does NOT say the path is taken, and
 * it does not say whether the write landed.
 *
 * Final, not transient: {@link isTransient} says no to it. Sending the same
 * create-only write again repeats a refusal that was not said to clear, and a
 * delayed retry after the path is cleared could create the file when no one
 * expected it. Read the path to find out what is there before deciding. The
 * raw body stays on {@link APIError.body} for diagnostics. A subclass of
 * {@link ConflictError}, so `instanceof ConflictError` still catches it.
 */
export class CreateOnlyConflictError extends ConflictError {
  override name = 'CreateOnlyConflictError';
}

/**
 * A create-only upload's 409, never left looking like a passing conflict.
 *
 * Applied by {@link Api} to every `PUT computers/:id/files` sent with
 * `overwrite=false`, so an embedder's {@link isTransient} and this server's
 * tools give one answer. The platform's taken path is 409 `exists`, which
 * {@link errorForStatus} already maps to {@link FileExistsError}. A 409 without
 * a usable word — the body lost, empty, a proxy's page, or JSON whose `reason`
 * is missing, not a string, or blank — would otherwise be a bare
 * {@link ConflictError} that {@link isTransient} calls worth sending again: a
 * retry of a refusal that does not clear, and one that could create the file
 * later if the path were cleared in between. So it is a
 * {@link CreateOnlyConflictError} here, final, with a neutral message: not the
 * body's own text, which could say "already exists" without the `exists`
 * reason. The body stays on the error for diagnostics. A 409 that DID carry a
 * string reason keeps the platform's classification, whatever the word.
 */
export function createOnlyRefusal(err: APIError): APIError {
  if (!(err instanceof ConflictError) || err instanceof FileExistsError) return err;
  if (err instanceof CreateOnlyConflictError) return err;
  if (typeof err.reason === 'string' && err.reason.trim() !== '') return err;
  const refusal = new CreateOnlyConflictError(
    'a create-only upload was refused as a conflict, reason unknown: the 409 carried no ' +
      'reason that could be read, so whether the path is taken was not said; treat it as ' +
      'final rather than sending the same write again',
    err.status,
    err.body,
    err.retryAfterMs,
    {
      requestId: err.requestId,
      allow: err.allow,
      wwwAuthenticate: err.wwwAuthenticate,
      method: err.method,
      path: err.path,
    },
  );
  // The constructor reads the body again, and would keep a blank word. Unknown
  // is `undefined`, as documented on CreateOnlyConflictError.
  (refusal as { reason?: string }).reason = undefined;
  return refusal;
}

/**
 * Whether this request is a create-only upload: `PUT computers/:id/files` with
 * `overwrite=false`. The only request {@link createOnlyRefusal} applies to.
 */
export function isCreateOnlyUpload(
  method: string,
  path: string,
  query: Record<string, string | number | boolean | undefined> | undefined,
): boolean {
  if (method.toUpperCase() !== 'PUT') return false;
  if (!/^\/?computers\/[^/]+\/files(?:\/uploads)?$/.test(path)) return false;
  const overwrite = query?.overwrite;
  return overwrite === false || overwrite === 'false';
}

/**
 * The `move` object the platform puts on the refusal above, if this body has one.
 *
 * Shape-checked rather than trusted: this decides a retry policy and a tool's
 * next step, so a body with a `move` key that is a string, or an object with no
 * `possible`, must read as "not that refusal" rather than as a move that is
 * impossible. Absent and malformed are the same answer here, and it is the
 * conservative one — an ordinary ConflictError, which is what this was before.
 */
function moveOffer(body: unknown): { possible: boolean } | undefined {
  if (!body || typeof body !== 'object') return undefined;
  const move = (body as { move?: unknown }).move;
  if (!move || typeof move !== 'object') return undefined;
  const { required, possible } = move as { required?: unknown; possible?: unknown };
  if (required !== true || typeof possible !== 'boolean') return undefined;
  return { possible };
}

/**
 * 416 — the `Range` named no byte the file has.
 *
 * Its own class because it is the one refusal on the download route that a
 * caller can correct without knowing anything it did not just learn: the
 * response carries `Content-Range: bytes *\/<size>`, so the file's real length
 * arrives with the complaint about the offset. {@link size} is that number,
 * kept off the message so a tool can put the offset it sent beside it.
 *
 * A model paging a file it has not measured is the caller that meets this, and
 * an offset past the end is the mistake it will actually make.
 */
export class RangeNotSatisfiableError extends APIError {
  override name = 'RangeNotSatisfiableError';
  constructor(
    message: string,
    status: number,
    body?: unknown,
    /** The file's real length, off `Content-Range`, when the response sent one. */
    readonly size?: number,
    retryAfterMs?: number,
    metadata?: APIErrorMetadata,
  ) {
    super(message, status, body, retryAfterMs, metadata);
  }
}

/**
 * 429 — the request is valid; the caller has spent a temporary rate budget.
 *
 * A class rather than a number in a list, and that is the OPL-3724 change in
 * one line: {@link isTransient} used to reach 429 by matching `err.status`,
 * which meant this client answered "is it worth retrying" by a mechanism the
 * other two did not share. It is a moment rather than a property of the
 * request, exactly like a 409, and it belongs in the same shape.
 *
 * {@link retryAfterMs} is set when the response carried a usable `Retry-After`.
 * The poll loops honour it, because retrying at their own faster cadence is
 * how a rate limit becomes a longer one.
 */
export class RateLimitError extends APIError {
  override name = 'RateLimitError';
  // biome-ignore lint/complexity/noUselessConstructor: Preserve the documented public constructor.
  constructor(
    message: string,
    status: number,
    body?: unknown,
    /** From `Retry-After`, in milliseconds from now, when the response sent one. */
    retryAfterMs?: number,
    metadata?: APIErrorMetadata,
  ) {
    super(message, status, body, retryAfterMs, metadata);
  }
}

/**
 * 503 — something the request depends on (a hypervisor, a store, a host's
 * capacity) could not answer or take it right now.
 *
 * A READ answered 503 can be asked again shortly. A CHANGE answered 503 may or
 * may not have happened: the platform answers a failure after the request was
 * sent the same way, with or without a warning in the message. So
 * {@link isTransient} calls a 503 worth repeating only for a request that is
 * safe to repeat — a GET or HEAD, see {@link REPEATABLE_METHODS} — and any
 * change has its current state read before it is sent again. The exception is
 * a start the platform refused while it updates ({@link pausedForUpdate}):
 * nothing started, and the same request is sent again after `retryAfterMs`.
 */
export class UnavailableError extends APIError {
  override name = 'UnavailableError';
}

/**
 * The methods a `503` leaves safe to send again: the two reads.
 *
 * Every other method is a change, and the platform documents that a change
 * answered `503` may or may not have happened. PUT and DELETE are idempotent in
 * HTTP's terms, but "may have happened" still means the caller reads the state
 * rather than replaying blind — the answer the TypeScript and Python SDKs give.
 */
const REPEATABLE_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD']);

/**
 * Whether a `503` leaves the request's outcome unknown: it was a change, or its
 * method was not recorded.
 *
 * Not a start refused during a platform update ({@link pausedForUpdate}): the
 * platform answers that one before anything starts, so its outcome is known —
 * nothing happened. Nor a clipboard write the guest agent was too busy to take
 * ({@link clipboardWriteBusy}): the text may have landed, but the platform
 * documents sending the same text again as safe either way. Nor a window
 * action the host was too busy to send ({@link windowActionBusy}), which never
 * reached the computer, nor a build refused for want of a verified builder
 * ({@link buildStoreNotEncrypted}), which sent nothing, nor a create or clone
 * refused because the account's Mac is full ({@link macFull}).
 */
export function outcomeUnknownOn503(err: unknown): boolean {
  return (
    err instanceof UnavailableError &&
    !pausedForUpdate(err) &&
    !clipboardWriteBusy(err) &&
    !windowActionBusy(err) &&
    !buildStoreNotEncrypted(err) &&
    !macFull(err) &&
    !(err.method && REPEATABLE_METHODS.has(err.method))
  );
}

/**
 * Whether this is a template build refused because no builder verified as
 * encrypting its storage is taking builds: a `503` whose body carries
 * `code: "store_not_encrypted"` at the top level beside a string `error`.
 *
 * Nothing was sent, no build started or counts as running, and nothing was
 * charged, so its outcome is known. It does not clear in a moment, so
 * {@link isTransient} still says no to it: a later try may work.
 */
export function buildStoreNotEncrypted(err: unknown): boolean {
  if (!(err instanceof UnavailableError) || err.status !== 503) return false;
  return (
    record(err.body) &&
    err.body.code === 'store_not_encrypted' &&
    typeof err.body.error === 'string'
  );
}

/**
 * Whether this is a create or clone refused because the account's Mac is full:
 * a `503` whose body carries `code: "host_full"` beside a string `error` and
 * names no operation. Nothing was created, and it does not clear by waiting, so
 * {@link isTransient} says no to it.
 */
export function macFull(err: unknown): boolean {
  if (!(err instanceof UnavailableError) || err.status !== 503) return false;
  const body = err.body;
  return (
    record(body) &&
    body.code === 'host_full' &&
    typeof body.error === 'string' &&
    (body.operation_id === undefined || body.operation_id === null)
  );
}

/** What a full Mac means, for {@link macFull}. */
export const MAC_FULL_ADVICE =
  "the account's Mac is full. NOTHING WAS CREATED. It holds at most two macOS computers, counting stopped, suspended and building ones, and keeps each one's memory aside until that computer is deleted. Sending this again answers the same, and waiting, stopping or suspending a computer does not help. Do not retry in a loop";

/**
 * Whether this is the platform refusing to start an agent run while it updates
 * (OPL-6094): a `503` whose body carries `reason: "draining"` at the top level.
 *
 * The one `503` answered to a change whose outcome is known. The platform
 * decides it before the run starts, so nothing ran, nothing was held and
 * nothing was billed, and it documents the same request as safe to send again
 * after the `Retry-After` it names. Runs already going are not affected.
 *
 * Top level only, as {@link isTransient} reads a word that clears: a `reason`
 * nested inside an `error` object is a run's own failure, relayed after steps
 * may have run and been billed, and grants no replay.
 *
 * And only in the shape the platform documents for it: a flat `error`
 * sentence beside the word, with no record of a run. A body that also reports
 * steps, usage, a cost, a thread or a run's own failure envelope contradicts
 * the word, and evidence of work outranks a word saying there was none — so
 * such a body keeps the answer every other `503` to a change gets.
 *
 * Read from the answer alone, not from the route or the method: an error does
 * not carry the path it answered. That is safe because the platform sends
 * `draining` only on the calls that start an agent run, and this rule relies on
 * it — the same trust {@link isTransient} already gives `contention` and
 * `starting`, which are read from the answer too.
 */
export function pausedForUpdate(err: unknown): boolean {
  if (!(err instanceof UnavailableError) || err.status !== 503) return false;
  const body = err.body;
  return (
    record(body) &&
    body.reason === 'draining' &&
    typeof body.error === 'string' &&
    !RUN_RECORD_FIELDS.some((field) => body[field] !== undefined && body[field] !== null)
  );
}

/** `computers/{id}/clipboard`, with or without a leading slash or a query. */
const CLIPBOARD_PATH = /^\/?computers\/[^/?#]+\/clipboard(?:[?#].*)?$/;

/**
 * Whether this is a clipboard write refused because the computer's guest agent
 * had no room to answer it just then: a `503` to `PUT computers/{id}/clipboard`
 * whose body carries `reason: "contention"` at the top level.
 *
 * The platform documents this one `503` to a change as safe to send again: it
 * clears in about a second, after the `Retry-After` it names, and sending the
 * same text again is harmless even if the first write landed — a clipboard
 * holding the same text twice is a clipboard holding it once. So
 * {@link isTransient} says yes to it.
 *
 * Narrowed to the route on purpose. Other changes answer `503` with
 * `contention` too — a command run synchronously among them — and a replay of
 * one of those can do it twice; the word alone grants no replay.
 */
export function clipboardWriteBusy(err: unknown): boolean {
  if (!(err instanceof UnavailableError) || err.status !== 503) return false;
  return (
    err.method === 'PUT' &&
    err.path !== undefined &&
    CLIPBOARD_PATH.test(err.path) &&
    record(err.body) &&
    err.body.reason === 'contention'
  );
}

/** `computers/{id}/windows/{window}`, not `windows/events`, with or without a leading slash or a query. */
const WINDOW_ACTION_PATH = /^\/?computers\/[^/?#]+\/windows\/[^/?#]+(?:[?#].*)?$/;

/**
 * Whether this is a window action refused because the host was too busy to
 * send it to the computer: a `503` to `POST computers/{id}/windows/{window}`
 * whose body carries `reason: "contention"` at the top level beside a string
 * `error`.
 *
 * The platform documents that the action was not sent, so nothing changed and
 * sending the same call again after the `Retry-After` is safe. Narrowed to the
 * route for the reason {@link clipboardWriteBusy} is.
 */
export function windowActionBusy(err: unknown): boolean {
  if (!(err instanceof UnavailableError) || err.status !== 503) return false;
  return (
    err.method === 'POST' &&
    err.path !== undefined &&
    WINDOW_ACTION_PATH.test(err.path) &&
    !/^\/?computers\/[^/?#]+\/windows\/events(?:[?#].*)?$/.test(err.path) &&
    record(err.body) &&
    err.body.reason === 'contention' &&
    typeof err.body.error === 'string'
  );
}

/** What to tell a model about a {@link windowActionBusy} refusal. */
export function windowActionBusyAdvice(retryAfterMs: number | undefined): string {
  return `the host was too busy to send this window action to the computer just then, so it was NOT sent and nothing changed. This clears in about a second: send the same call again ${retryWait(retryAfterMs)}`;
}

/**
 * What to tell a model about a {@link RateLimitError} nothing more specific
 * spoke for, or `undefined`. A 429 with no `Retry-After` and no platform JSON
 * is the edge's own: refused before the request reached the API, so nothing
 * was done.
 *
 * Nothing for a body that records a run (steps, usage, a cost, a thread): a
 * model provider's limit relayed after a run acted, where sending the same
 * call again repeats steps already taken and billed.
 */
export function rateLimitAdvice(err: RateLimitError): string | undefined {
  const body = err.body;
  if (
    record(body) &&
    RUN_RECORD_FIELDS.some((field) => body[field] !== undefined && body[field] !== null)
  )
    return undefined;
  if (err.retryAfterMs !== undefined)
    return `a rate limit, which clears with time. Send the same call again ${retryWait(err.retryAfterMs)}`;
  if (err.body === undefined || err.body === null || typeof err.body === 'string')
    return 'a rate limit applied before the request reached the API, so nothing was done and the same call is safe to send again. It counts requests or connections from this address, which can be shared with other clients, or from inside a computer with the other computers on its host. Wait before retrying and double the wait each time (1, 2, 4, 8 seconds…); do not retry at once';
  return 'a rate limit, which clears with time. Wait before sending the same call again, doubling the wait if it is refused again';
}

/**
 * Whether a suspend was refused before it began saving the session: a refusal
 * whose body carries `suspend_outcome: "not_started"` at the top level.
 *
 * The platform adds it to a suspend's `400`, `409` or `503` when this attempt
 * was refused before it began pausing or saving, so the call can be sent
 * again: under the same key, except after a macOS computer's `503` with code
 * `suspend_failed`, or any `5xx` that names an `operation_id`, whose key is
 * spent and which needs a new key or none. It says nothing about the
 * computer's current state: it may be stopped, or still paused from an earlier
 * attempt (for example held for disk-space recovery, where a stop discards the
 * paused session), so read the computer for that. Its ABSENCE on a suspend
 * refusal is the other half of the answer: a session may already have been
 * saved, so read the computer before any other lifecycle action — a stop
 * discards a saved session. {@link isTransient} is not changed by it: whether
 * to send it again is the caller's decision, as with {@link trialUnavailable}.
 */
export function suspendNotStarted(err: unknown): err is APIError {
  return (
    err instanceof APIError &&
    [400, 409, 503].includes(err.status) &&
    record(err.body) &&
    err.body.suspend_outcome === 'not_started'
  );
}

/**
 * Whether this is a free trial's create, start or resume refused before it
 * was sent anywhere: a `503` whose top-level `code` is `TRIAL_FULL` (every
 * trial slot is in use; it names a `Retry-After`) or `TRIAL_UNAVAILABLE`
 * (trials are paused on the platform). The platform decides both before the
 * request leaves it, so nothing happened and nothing was used up — unlike
 * every other `503` answered to a change, whose outcome is unknown.
 *
 * Read in the shape the platform sends it, a flat `error` sentence beside the
 * code and no `operation_id`, as {@link pausedForUpdate} reads its word. {@link isTransient} is not
 * changed by it: the SDKs read these the same way, and only one of the two
 * clears in seconds.
 */
export function trialUnavailable(err: unknown): err is UnavailableError {
  if (!(err instanceof UnavailableError) || err.status !== 503) return false;
  const body = err.body;
  return (
    record(body) &&
    (body.code === 'TRIAL_FULL' || body.code === 'TRIAL_UNAVAILABLE') &&
    typeof body.error === 'string' &&
    // An answer that names an operation is evidence something was sent, which
    // outranks the code (Codex round 3): it keeps the reconcile-first answer.
    (body.operation_id === undefined || body.operation_id === null)
  );
}

/** What to tell a model about a {@link trialUnavailable} refusal. */
export function trialUnavailableAdvice(err: UnavailableError): string {
  const nothing =
    'This was refused before it was sent anywhere: NOTHING HAPPENED AND NOTHING WAS USED UP, so there is nothing to look for or clean up';
  if (err.code === 'TRIAL_UNAVAILABLE')
    return `trials are paused on the platform right now. ${nothing}. It does not clear in seconds: say so to the user, who can try again later or choose a plan`;
  return `every free-trial slot is in use right now. ${nothing}. Send the same call again ${retryWait(err.retryAfterMs)}`;
}

/** What to tell a model about a {@link clipboardWriteBusy} refusal. */
export function clipboardWriteBusyAdvice(retryAfterMs: number | undefined): string {
  return `the computer's guest agent was too busy to take the clipboard write just then. This clears in about a second. The text may already be on the clipboard, and sending the SAME text again is safe either way: send the same call again ${retryWait(retryAfterMs)}`;
}

/** "after N seconds", from a Retry-After, or a short wait where none is usable. */
/** Whether a Retry-After reading is a wait that can be named: finite and not negative. */
export function usableRetryAfter(retryAfterMs: number | undefined): retryAfterMs is number {
  return retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs >= 0;
}

/** The wait a Retry-After names, as "after N seconds, ..." (or a short wait when none is usable). */
export function retryWait(retryAfterMs: number | undefined): string {
  // Anything that is not a usable wait — absent, NaN, infinite or negative — is
  // said as no wait named, never as "NaN seconds".
  const seconds = usableRetryAfter(retryAfterMs)
    ? Math.max(1, Math.ceil(retryAfterMs / 1000))
    : undefined;
  return seconds === undefined
    ? 'after a short wait (the answer did not say how long)'
    : `after ${seconds} second${seconds === 1 ? '' : 's'}, the Retry-After the platform named`;
}

/** Fields that record a run's work: present on a refusal, they say one ran. */
const RUN_RECORD_FIELDS = ['steps', 'steps_taken', 'usage', 'cost_usd', 'thread_id', 'agent'];

/**
 * What to tell a model about a start refused during a platform update, with
 * the wait the platform named. `resend` is the call to make once it is over.
 *
 * Said in as many words because the default reading of a `503` on a change is
 * the opposite one — "it may have happened, look before you resend" — and a
 * model told that goes looking for a run that was never started.
 */
export function pausedForUpdateAdvice(
  retryAfterMs: number | undefined,
  resend = 'send the same call again',
): string {
  const wait = retryWait(retryAfterMs);
  return `the platform is updating and is not starting new agent runs for a few minutes. This was refused before anything started: NOTHING STARTED AND NOTHING WAS BILLED, so there is nothing to look for or clean up. ${resend.charAt(0).toUpperCase()}${resend.slice(1)} ${wait}`;
}

/**
 * The request was given up on before the platform answered.
 *
 * Not an API failure and not a connectivity failure, which is the whole reason
 * it has a type: an aborted fetch surfaces from the client as a bare
 * `TypeError: This operation was aborted`, and wrapping that as "could not
 * reach <host>" told every reader the platform was down when in fact the caller
 * had hung up. A cancellation is also the one failure here where the request
 * may well have been received and acted on, so the message says so rather than
 * claiming nothing happened.
 *
 * Deliberately not transient: retrying something nobody is waiting for is the
 * behaviour `with(signal)` exists to stop.
 */
export class CancelledError extends MandalaError {
  override name = 'CancelledError';
}

/**
 * The request never left. Nothing was dispatched, so anything may be replayed.
 *
 * NARROWER than it used to be, and the narrowing is the point. This class once
 * wrapped every rejection the transport produced, which meant it also carried
 * the failures that happen AFTER the request reached the platform — a socket
 * reset while the response body was being read, a protocol error on the way
 * back. Those wear the opposite outcome: the platform may well have acted, and
 * the answer is what was lost. They now get {@link ConnectivityInterruptedError},
 * which is a subclass, so `catch (e) { if (e instanceof ConnectivityError) }`
 * still sees both.
 *
 * What is left here is what the name always claimed: DNS that did not resolve,
 * a socket that was refused, a connect that timed out, a TLS handshake that
 * failed. Not one byte of the request was written, so {@link isTransient} can
 * say yes to it even for a caller replaying a create.
 *
 * `Api` raises this one only for a cause it can positively identify as
 * connect-phase; see `neverDispatched` in `src/api.ts`. Everything it cannot
 * identify is the subclass, because the cost of the two wrong answers is not
 * symmetric — see there.
 */
export class ConnectivityError extends MandalaError {
  override name = 'ConnectivityError';
}

/**
 * The request was dispatched and the answer was lost. Outcome unknown.
 *
 * A socket that resets while the response body is being read, an HTTP parser
 * error on the way back, an undici body or headers timeout, a connection
 * failure this client cannot place in either phase. The shared property is the
 * one that matters: the platform may have received the request and acted on it,
 * and nothing in the error says whether it did.
 *
 * So this is FATAL to {@link isTransient} and transparent to
 * {@link isTransientForPoll}, and the split is the same one OPL-3724 made for
 * 502 and 504. Its words apply here unchanged — "a status that is not safe for
 * the riskiest caller of an exported predicate does not belong in it" — and
 * this case had escaped them only because it wears a class whose name says the
 * request never left. `computers.create()` reaches the platform, the platform
 * builds the computer, the socket dies mid-response: an embedder asking
 * {@link isTransient} used to be told yes, replayed the create, and paid for
 * two computers.
 *
 * A SUBCLASS rather than a sibling, which is what keeps this from breaking
 * anyone. `instanceof ConnectivityError` still matches, so existing catch
 * blocks and {@link isTransientForPoll}'s floor need no change; only the one
 * predicate that promises blind replay had to learn the difference. It is the
 * same shape {@link MoveRequiredError} has under {@link ConflictError}, for the
 * same reason: a case that is genuinely a kind of its parent and genuinely
 * answers one question the other way.
 *
 * The poll predicate still rides it out, and that is not an oversight. The wait
 * tools replay reads — a `GET /computers/:id`, an `exec 'exit 0'` probe — and a
 * read whose outcome was lost can simply be read again. Only a caller who might
 * be replaying a WRITE needs the distinction, which is exactly the caller
 * {@link isTransient} is exported for.
 */
export class ConnectivityInterruptedError extends ConnectivityError {
  override name = 'ConnectivityInterruptedError';
}

/**
 * A request this client refused to send: the configured URL or a header value
 * is one the HTTP stack rejects before opening a connection. Not a
 * {@link ConnectivityError}, which a caller may retry: this one answers the
 * same until the configuration changes. Nothing was sent.
 */
export class RejectedLocallyError extends MandalaError {
  override name = 'RejectedLocallyError';
}

/**
 * Whether a failure proves the request never left: a {@link ConnectivityError}
 * that is not the interrupted kind, or one this client refused to send. A
 * write that failed this way did nothing, so it is reported as the failure it
 * is, not as an outcome to go and check.
 */
export const neverSent = (err: unknown): boolean =>
  err instanceof RejectedLocallyError ||
  (err instanceof ConnectivityError && !(err instanceof ConnectivityInterruptedError));

/**
 * 504, 524 — a proxy in front of the platform gave up before the platform answered.
 *
 * Not a refusal. The request arrived, is very likely still running, and nothing
 * was cancelled; what ended was one hop's willingness to hold a connection open
 * with no response crossing it.
 *
 * One class, two retry answers, and {@link isTransientForPoll} keeps them apart
 * by status rather than by type on purpose — the ONE place a status number
 * still decides anything, because a type cannot separate two statuses that
 * share it. A 504 is worth polling again and a 524 is not, because of where
 * each is reachable from: the wait tools are the only thing here that retries,
 * they poll with short requests, and a 504 on one of those is infrastructure
 * noise that clears. A 524 is only ever reached by holding a request open past
 * a proxy's own ceiling — so retrying it unchanged reproduces it exactly, at the
 * same place, because the hop that gave up never saw how long the caller asked
 * to wait.
 *
 * Neither is in {@link isTransient}. That predicate is what an embedder may
 * wrap a create in, and a gateway timeout is the case where the platform has
 * most likely acted already (OPL-3724).
 *
 * The hosted platform answers a foreground `exec` for the whole of its
 * `timeout_s`; a 524 comes from some other proxy on the way, whose ceiling is
 * its own. `background: true` is the shape that does not meet one, because it
 * answers as soon as the command has started.
 *
 * The abandoned command keeps running, which is why the next call on the same
 * computer often raises {@link ConflictError} — the guest agent is still busy
 * with it. That is this failure continuing, not a second one.
 */
export class GatewayTimeoutError extends APIError {
  override name = 'GatewayTimeoutError';
}

/**
 * 521-523 — a proxy in front of the platform could not reach it.
 *
 * The range this once claimed — 520-523, 525, 526 — is the range before the two
 * statuses that needed their own answers were split out of it: 520 to
 * {@link OriginResponseError}, because the platform WAS reached, and 525-526 to
 * {@link OriginTLSError}, because waiting does not fix a certificate.
 *
 * The rest of what an edge generates on its own, and the same bug as
 * {@link GatewayTimeoutError} a few statuses along: with no class and no written
 * message these fell through to the bare `HTTP 522`, which names no cause, no
 * culprit and no way out — the exact reading that cost the debugging above.
 *
 * A different event from a gateway timeout, which is why it is a different type
 * rather than more entries on that one. A 524 means the request arrived and is
 * still being worked on; these mean it never arrived at all, so nothing was
 * started and there is no command outliving anything. A caller branching on the
 * class to decide whether its work survived gets opposite answers, correctly.
 *
 * Deliberately absent from mandala-computer-python's `_exceptions.py`, which
 * this file otherwise mirrors. That mapping is of the platform's own statuses;
 * these belong to whatever is deployed in front of it. The divergence is worth
 * it here because this client's messages are read by a model, which cannot go
 * and look up what a 523 is.
 */
export class OriginUnreachableError extends APIError {
  override name = 'OriginUnreachableError';
}

/**
 * A 3xx, which this client answers rather than follows.
 *
 * Following one is the tempting default and it is wrong twice over. The bearer
 * is the smaller half: `fetch` strips `Authorization` across origins but keeps
 * it on a same-origin hop, so a redirect inside the configured origin carries
 * the key to a path the operator did not name. The larger half is that a
 * redirect is a CONFIGURATION fact — a `MANDALA_BASE_URL` missing its trailing
 * path, an http URL for an https deployment, a tenant that has moved — and
 * following it silently means the operator never learns the value they set is
 * not the value in use, while every request pays an extra round trip forever.
 *
 * So it is surfaced, and it names the `Location`: the whole point is that the
 * next thing the operator does is put that in `MANDALA_BASE_URL`. It is an
 * `APIError` with the real status so {@link isTransientForPoll}'s `>= 500` rule
 * files it with the 4xx, where it belongs — repeating the request unchanged
 * cannot change the answer.
 */
export class RedirectError extends APIError {
  override name = 'RedirectError';
}

/**
 * 520 — the platform answered a proxy with something it could not read.
 *
 * Sits between the other two and must not be filed with either, because the
 * question a caller is really asking is whether their work happened, and this
 * is a status whose honest answer is "unknown".
 *
 * A 502 shared this class until OPL-5522 and is now a bare {@link APIError},
 * as it is in both SDKs, so a caller branching on the class gets one answer in
 * all three clients. It keeps a message of its own, because a 520 is Cloudflare
 * naming its origin's reply unreadable, so arrival is established, while a 502
 * is any proxy saying it has nothing it can use — an invalid reply or no reply
 * at all, indistinguishable from here. See BAD_GATEWAY_MESSAGE.
 *
 * A 524 means the request arrived and is still being worked on. 521-523 mean it
 * never arrived, so nothing was started. A 520 means it **did** arrive — the
 * platform received it and then returned an empty, unknown or oversized
 * response, so it may have been carried out in full, in part, or not at all, and
 * the answer was lost rather than never produced.
 *
 * Which makes a blind retry the thing to be careful about, and a model the
 * likeliest caller to attempt one. Re-sending a read costs nothing; re-sending a
 * create can leave two computers where one was meant, both consuming resources, on the
 * strength of a failure that said the first never happened.
 *
 * It was filed with {@link OriginUnreachableError} at first, on the reading that
 * the whole 52x range is the edge failing to reach the platform. It is not, and
 * the message that came with it — "the request never arrived, so nothing was
 * started" — was exactly the confident falsehood this work exists to remove,
 * pointed the other way. Caught by a review of the Python SDK, which had
 * inherited the same grouping from this file.
 */
export class OriginResponseError extends APIError {
  override name = 'OriginResponseError';
}

/**
 * 525, 526 — a proxy and the platform could not agree on TLS.
 *
 * Split from {@link OriginUnreachableError}, which it used to share, because the
 * two need opposite answers to "should I try again". An unreachable origin is a
 * passing outage; an expired or mismatched certificate fails identically on
 * every retry, and is a deployment somebody has to go and fix.
 *
 * The line was already drawn by status number, so the retry behaviour here was
 * unchanged when this class appeared — but a caller reading the TYPE was told
 * the two were the same thing, while the list beside it said they were not.
 *
 * The type is now what draws it: {@link isTransientForPoll} names this class in
 * its fatal set, and 521-523 fall through to the poll (OPL-3724). Which is also
 * why splitting it mattered more than it looked — the mandala-computer-python
 * SDK had the same pairing and named classes in its fatal set, so a wait helper
 * there could not tell 526 from 522 and spent its whole timeout retrying a
 * certificate.
 */
export class OriginTLSError extends APIError {
  override name = 'OriginTLSError';
}

const BY_STATUS: Record<number, typeof APIError> = {
  401: AuthenticationError,
  402: PlanLimitError,
  403: PermissionDeniedError,
  404: NotFoundError,
  405: MethodNotAllowedError,
  409: ConflictError,
  // 416 has a range-specific constructor and is handled directly by the factory.
  // Retry-After is parsed by Api and passed through errorForStatus.
  // A 429 built without headers still has the same public error class.
  429: RateLimitError,
  // 502 has no entry: it is a bare APIError, as in both SDKs (OPL-5522). It is
  // still given BAD_GATEWAY_MESSAGE in errorForStatus rather than `HTTP 502` or
  // 500 characters of a proxy's HTML, and it still polls through
  // isTransientForPoll, which asks the status and not the class.
  503: UnavailableError,
  504: GatewayTimeoutError,
  // NOT OriginUnreachableError, which is the trap in this range: 520 means the
  // platform WAS reached and answered unreadably. See OriginResponseError.
  520: OriginResponseError,
  521: OriginUnreachableError,
  522: OriginUnreachableError,
  523: OriginUnreachableError,
  524: GatewayTimeoutError,
  // Their own class, not more entries on the one above: an unreachable origin is
  // a passing outage and these are a deployment somebody has to fix.
  525: OriginTLSError,
  526: OriginTLSError,
};

/**
 * What a caller is told when a proxy abandoned the request and named nothing.
 *
 * Used only where the response carried no structured message of its own — see
 * {@link platformNamed}. A 524 is generated at the edge, so that is the usual
 * case: it carries a proxy's HTML error page or — when the request asked for
 * JSON, as every request from this server does — nothing at all. The empty
 * case is the dangerous one:
 * it left the model reading the bare string `HTTP 524`, which names no cause, no
 * culprit and no way out, and whose obvious next move is a retry that fails
 * identically.
 *
 * Two statuses share this class and must NOT share all of this wording, which is
 * why the text is built per status rather than written once. The ceiling — a
 * larger `timeout_s` buying no time, `background: true` as the shape that
 * survives it — is a fact about a 524 specifically. A 504 comes from
 * any hop that gave up early, at no fixed deadline, and
 * {@link isTransientForPoll} says it is worth retrying unchanged; telling its
 * caller that retrying buys no time contradicts that and is false besides. Hedging on "if this was an exec" does
 * not fix it, because the wrong half is the status, not the route.
 */
const GATEWAY_TIMEOUT_SHARED =
  'a proxy in front of the platform gave up waiting for it to answer. Nothing was ' +
  'cancelled: the platform never saw this deadline, so anything this request had already ' +
  'set going carries on without it';

/**
 * The 524 tail: the ceiling, and what it means for the route that meets it most.
 *
 * Still hedged on the route, because a screenshot or a listing can meet the same
 * ceiling and neither takes a `timeout_s` — the wait tools do not reach a 524 at
 * all, which is the other half of why this is safe to say here and was not safe
 * to say for a 504.
 */
const GATEWAY_TIMEOUT_CEILING =
  ' — usually it has the request and is still working. Most often that is a foreground ' +
  'exec, and if this one was, a larger timeout_s buys no time from that proxy; on Linux, ' +
  'background: true with exec_poll is what runs something slower. The next call on that ' +
  'computer may report the guest agent as busy with the command that outlived the request';

/**
 * The 504 tail: no ceiling, no route-specific advice, and retrying is the move.
 *
 * A 504 can be raised by any hop, including one that never reached the platform,
 * so it cannot promise the work is running the way a 524 can.
 */
const GATEWAY_TIMEOUT_TRANSIENT =
  ', though a 504 can also come from a hop that never reached it, so whether the work is ' +
  'running is not knowable from here. No fixed deadline was hit and nothing about the ' +
  'request needs changing: this usually clears, and the same call again is the move — ' +
  'check before repeating anything that creates something, since the first attempt may ' +
  'yet have landed';

/** The message for a gateway timeout, with only the half its status can support. */
function gatewayTimeoutMessage(status: number): string {
  return (
    GATEWAY_TIMEOUT_SHARED + (status === 524 ? GATEWAY_TIMEOUT_CEILING : GATEWAY_TIMEOUT_TRANSIENT)
  );
}

/** What a caller is told when the platform's own answer arrived unreadable. */
const ORIGIN_RESPONSE_MESSAGE =
  'the platform received the request and the exchange then broke on the way back — an ' +
  'empty or unreadable response, a connection dropped before the headers, an origin that ' +
  'stopped part-way. Unlike an unreachable origin, the request did arrive, so it may have ' +
  'been carried out in full, in part, or not at all. Retrying a read costs nothing; before ' +
  'retrying anything that creates something — a computer, a snapshot — check whether the ' +
  'first attempt took effect, or you may end up with two of it';

/**
 * What a caller is told for a 502, which is the two failures either side of it.
 *
 * Not ORIGIN_RESPONSE_MESSAGE. A 520 is Cloudflare
 * saying the origin answered unreadably, so "the request did arrive" is known.
 * A 502 is any proxy saying it has no usable answer, and the two reasons —
 * upstream replied with something invalid, upstream could not be reached — are
 * indistinguishable from the outside. Asserting arrival would be the same shape
 * of confident falsehood as the "nothing was started" this branch removed from
 * 520, pointed the other way, so this says the one true thing instead.
 */
const BAD_GATEWAY_MESSAGE =
  'a proxy in front of the platform had no usable answer from it — either the platform ' +
  'replied with something the proxy could not read, or it could not be reached at all, ' +
  'and which of those happened is not visible from here. So whether the request arrived ' +
  'is unknown, and with it whether the work was done: retrying a read costs nothing, but ' +
  'before retrying anything that creates something — a computer, a snapshot — check ' +
  'whether the first attempt took effect. Usually this is a passing outage that clears';

/** What a caller is told when a proxy could not reach the platform at all. */
const ORIGIN_UNREACHABLE_MESSAGE =
  'a proxy in front of the platform could not reach it. Almost always that means the ' +
  'request was never sent, so nothing was started and there is no work on the other side ' +
  'of this to account for — unlike a gateway timeout. Almost, rather than never, because ' +
  'a connection can also time out after it was established, and bytes already on the wire ' +
  'are not unsent because the answer never came back: retry a read freely, and look before ' +
  'retrying something that creates. Usually this is the platform restarting or a short ' +
  'outage, which clears on its own; if it persists the platform is down, and waiting is ' +
  'the only thing that helps';

/** The same, for the two of those that waiting will not fix. */
const ORIGIN_TLS_MESSAGE =
  'a proxy in front of the platform could not complete a TLS handshake with it, so the ' +
  'request was never sent. This is a misconfigured deployment rather than a passing ' +
  'outage — an expired or mismatched certificate fails the same way on every retry, so ' +
  'report it rather than waiting it out';

/**
 * Whether the response named this failure in the shape this surface uses.
 *
 * A JSON body with a non-empty `error` string or nonblank `error.message` counts. An HTML page and an
 * empty body are an intermediary's, and both are worth discarding for the
 * wording below; a structured message is not. "upstream unavailable before
 * dispatch" is a more specific true thing than anything written here, and
 * replacing it would be this server overwriting a hop that knew more than it
 * does with a guess.
 *
 * Which hop wrote it is not knowable from here, and does not need to be. The
 * test is whether SOMETHING said something specific, not whether it was the
 * platform — a 504 can be raised by any proxy in the chain, including one in
 * front of a MANDALA_BASE_URL this server has never seen.
 */
function platformNamed(body: unknown): boolean {
  return platformSaid(body) !== undefined;
}

/**
 * The sentence a response carried in its own words, or `undefined` for one that
 * carried none — the same test {@link platformNamed} asks, with the answer kept.
 *
 * Exported for the one caller that has to print a message the substitutions
 * above would otherwise have written for it. A tool whose route contradicts the
 * generic wording for a status — `window_action` and a 504, where
 * {@link GatewayTimeoutError}'s tail says the same call again is the move and on
 * that route it is not — cannot append its own paragraph under prose that says
 * the opposite. It needs to know whether the sentence in `message` came from a
 * hop that knew this request, in which case it is worth repeating, or from this
 * file, in which case it is worth replacing (OPL-3910).
 *
 * Reads the BODY rather than the message, deliberately. By the time an error
 * exists the two may differ — that is what the substitutions are — so asking the
 * message whether it is the platform's would be asking the answer to vouch for
 * itself.
 */
export function platformSaid(body: unknown): string | undefined {
  if (!record(body)) return undefined;
  const err = body.error;
  return typeof err === 'string' && err.length > 0
    ? err
    : record(err)
      ? nonblank(err.message)
      : undefined;
}

/**
 * The sentence to put in an error's message: the platform's own, else an RFC
 * 9457 body's `detail`, then its `title`.
 *
 * Cloudflare answers its own 403s and 5xx in that shape to a request asking for
 * JSON, which every request from this server does. Unrecognised, the message
 * was up to 500 characters of raw JSON, and a model read `HTTP 403` or the
 * serialized body instead of the one readable sentence in it. The SDKs read it
 * the same way (OPL-5522).
 *
 * For the MESSAGE only. {@link platformSaid}, and so {@link platformNamed},
 * still count only `error`: a proxy's `detail` describes the edge and cannot
 * know what the request under it was, so on a status this file has wording for
 * the wording still wins.
 */
export function messageFromBody(body: unknown): string | undefined {
  const named = platformSaid(body);
  if (named !== undefined || !record(body)) return named;
  return nonblank(body.detail) ?? nonblank(body.title);
}

/** Build the error for a status, with the platform's own message when it sent one. */
export function errorForStatus(
  status: number,
  message: string,
  body?: unknown,
  retryAfterMs?: number,
  metadata?: APIErrorMetadata,
): APIError {
  const Cls = BY_STATUS[status] ?? APIError;
  // The 409 that is an offer, told apart by its body. Before the substitutions
  // below because it never wants one: the platform's sentence here is the whole
  // explanation of what will not fit and what moving would cost, written to be
  // read by whoever has to agree to it.
  if (Cls === ConflictError) {
    const offer = moveOffer(body);
    if (offer)
      return new MoveRequiredError(message, status, body, offer.possible, retryAfterMs, metadata);
    // The create-only upload whose path was taken, told apart by the platform's
    // word rather than by its sentence.
    if (refusalReason(body) === 'exists')
      return new FileExistsError(message, status, body, retryAfterMs, metadata);
  }
  if (status === 416) {
    return new RangeNotSatisfiableError(message, status, body, undefined, retryAfterMs, metadata);
  }
  // Substituted for an empty body, which says nothing, and for a proxy's HTML
  // page, which says 500 characters of nothing. NOT for a structured message:
  // that is the one case where the response knows more than this file does.
  //
  // Guarded on 502, 504, 520 and 524, where the platform could have spoken
  // through the proxy. NOT on 521-526, which always get the wording below, as
  // they do in both SDKs (OPL-5522): those statuses say the platform was never
  // reached, so a body on one cannot be its account of the request, and one
  // answer across three clients is worth more than a stranger's sentence.
  if (Cls === GatewayTimeoutError && !platformNamed(body)) {
    return new GatewayTimeoutError(
      gatewayTimeoutMessage(status),
      status,
      body,
      retryAfterMs,
      metadata,
    );
  }
  if (Cls === OriginResponseError && !platformNamed(body)) {
    return new OriginResponseError(ORIGIN_RESPONSE_MESSAGE, status, body, retryAfterMs, metadata);
  }
  // A bare APIError, as in both SDKs, but not a bare message: the model would
  // otherwise read `HTTP 502` or a proxy's HTML. See BAD_GATEWAY_MESSAGE.
  if (status === 502 && !platformNamed(body)) {
    return new APIError(BAD_GATEWAY_MESSAGE, status, body, retryAfterMs, metadata);
  }
  if (Cls === OriginTLSError) {
    return new OriginTLSError(ORIGIN_TLS_MESSAGE, status, body, retryAfterMs, metadata);
  }
  if (Cls === OriginUnreachableError) {
    return new OriginUnreachableError(
      ORIGIN_UNREACHABLE_MESSAGE,
      status,
      body,
      retryAfterMs,
      metadata,
    );
  }
  return new Cls(message, status, body, retryAfterMs, metadata);
}

/**
 * Whether an error is worth trying again without changing the request.
 *
 * The PUBLIC answer, exported from the package, and therefore a contract with
 * embedders rather than a private note to this file. Its caller is a host
 * application wrapping an arbitrary call in `if (isTransient(err)) retry()` —
 * including one that creates something — so it names only failures that both
 * clear on their own AND are safe to replay blind.
 *
 * Terminal authentication, authority, payment, missing-resource and method
 * refusals stay terminal even with a contradictory reason. Other cases are
 * answered by TYPE, which is the OPL-3724
 * decision written down. Three clients had drifted into three mechanisms for
 * one question: this file matched classes plus a list of numbers, the
 * TypeScript SDK matched classes alone, and the Python SDK named the fatal
 * exceptions and retried the rest. The status list is what let this one drift,
 * because a number can be added to it without anyone having to say which of the
 * three answers changed. It now reads identically in all three:
 *
 * - {@link ConflictError} — only where the platform says it is passing: a
 *   `reason` of `contention` or `starting`, or a code it documents as
 *   passing (`idempotency_in_progress`, `WORKSPACE_MOVING`). A 409 with
 *   neither is unclassified and not transient (OPL-5975)
 * - {@link RateLimitError} — a cadence, and the response usually says how long
 * - {@link UnavailableError} — something briefly out of reach, for a GET or
 *   HEAD only. Any change answered 503 may have happened, so it is not
 *   transient, whatever `reason` it carries — except `draining` at the top
 *   level, a start the platform refused before it began while it updates
 *   ({@link pausedForUpdate}, OPL-6094), which it documents as safe to send
 *   again after its `Retry-After`, and a clipboard write refused with
 *   `contention` ({@link clipboardWriteBusy}), which it documents as clearing
 *   in about a second and as safe to send again with the same text
 * - {@link ConnectivityError} — the request never left
 *
 * That last line is now literally true, and it was not always. The class used
 * to cover every transport rejection, a lost response body included, so this
 * predicate told a caller replaying a create that the platform had not been
 * reached when in fact it had been and the answer was what went missing.
 * {@link ConnectivityInterruptedError} carries that case now and is excluded
 * below — the same decision as the paragraph after this one, applied to the
 * one class it had missed (OPL-3855).
 *
 * 502 and 504 USED to be here and are deliberately gone. The paragraph below
 * had already conceded the point that removes them: both can arrive after the
 * platform has acted, so replaying a `create_computer` through one can leave a
 * second computer behind a failure that read as nothing having
 * happened. A status that is not safe for the riskiest caller of an exported
 * predicate does not belong in it. Nothing waits less as a result — the wait
 * tools ask {@link isTransientForPoll}, which still rides both out.
 *
 * "Worth trying again" is not "the call definitely did not happen", and no
 * predicate taking only an error can tell you the second. Even here, a 409 can
 * be answered after a change landed. So retry reads freely, and check before
 * repeating anything that creates something.
 *
 * Nor is a status enough on its own to answer it. 409 is the case: some of them
 * are a passing state, and the move offer is a decision that no retry changes,
 * which is why the check below leads with the type rather than the number. If a
 * second such refusal earns a class, it belongs on that line too.
 *
 * One 409 could not be given a class and could not be seen from here at all: a
 * clipboard read or write against a computer that is STOPPED does not clear on
 * its own — a start is the fix, not another attempt — and nothing in the body
 * told it apart from a conflict that is merely passing. The advice was to read
 * the message, which is prose the platform is free to reword and exactly the
 * matching OPL-3724 got three clients out of. The platform now says which kind
 * it is, so {@link APIError.reason} is consulted BEFORE the types below, and an
 * absent word — or one this version does not know — leaves the type answer
 * standing unchanged (OPL-3898).
 *
 * And the fallback for a 409 with no word is NO, not yes (OPL-5975). It used
 * to be yes — "a 409 is usually passing" — and that said yes to every refusal
 * the platform had not classified: a label that is taken, a computer at its
 * public URL limit, the webhook cap, an SSH key already registered, the
 * seventeenth background command (OPL-3909, whose slots may be held by servers
 * and never free). The platform's reference is explicit that an absent
 * `reason` is no classification and that treating 409 as uniformly transient
 * loops forever. So a 409 is transient here only when its word clears or its
 * code is one the platform documents as passing ({@link conflictCodeClears}),
 * and the same classification holds in both SDKs.
 */
export function isTransient(err: unknown): boolean {
  if (err instanceof APIError && [401, 402, 403, 404, 405].includes(err.status)) return false;
  // A keyed call the platform never heard end (platform OPL-5127). A 409 with no
  // `reason`, so the ConflictError branch below would call it worth sending
  // again — and the same key answers the same thing forever: the computer is
  // what says whether it happened. Its sibling `idempotency_in_progress` carries
  // `reason: "contention"` and IS worth sending again: that is the wait for the
  // first call's answer.
  if (err instanceof APIError && idempotencyCode(err) === 'idempotency_outcome_unknown') {
    return false;
  }
  // Preparation requires the original template and a token, and may have failed.
  // A generic retry of the unchanged create is not the continuation protocol.
  if (
    err instanceof APIError &&
    err.body !== null &&
    typeof err.body === 'object' &&
    (err.body as { code?: unknown }).code === 'template_image_preparing'
  ) {
    return false;
  }
  // A move offer is a 409 and is NOT transient — it is a decision about the
  // size that was asked for, and the same request answers the same way forever.
  // First, because it is a subclass of the very branch below that would say yes
  // (OPL-3775). An embedder wrapping a resize in `if (isTransient(err)) retry()`
  // is the caller this line is for.
  if (
    err instanceof MoveRequiredError ||
    err instanceof FileExistsError ||
    err instanceof CreateOnlyConflictError
  )
    return false;
  // A lost RESPONSE is not a request that never left, and only one of the two
  // is safe to replay blind. Same shape as the line above and the same reason:
  // a subclass of a branch below that would otherwise say yes (OPL-3855).
  if (err instanceof ConnectivityInterruptedError) return false;
  // A 503 is a passing moment for a read and an unknown outcome for a change
  // (OPL-5026): the platform answers a failure after the request was sent the
  // same way. Decided BEFORE the reason word, which is about the computer and
  // cannot say whether this request's change landed — a `contention` on a
  // create's 503 must not make the create look safe to replay. Anything but a
  // GET or HEAD, or a request whose method was not recorded, is not replayed.
  // A start refused during a platform update is the one change whose outcome
  // is known — nothing started — and outcomeUnknownOn503 says so (OPL-6094).
  // So is a clipboard write the guest agent was too busy to answer: the
  // platform documents resending the same text as safe (clipboardWriteBusy).
  // A build refused for want of a verified builder sent nothing, but does not
  // clear in a moment: a known outcome, not an immediate resend. Nor does a
  // create or clone on a full Mac, which clears only when a computer is deleted.
  if (buildStoreNotEncrypted(err) || macFull(err)) return false;
  if (err instanceof UnavailableError) return !outcomeUnknownOn503(err);
  // The platform's own word, ahead of the types below, because it is the more
  // specific answer and it is the one that tells the 409 that never clears from
  // the two that do (OPL-3898). Only an APIError carries a shape-checked one:
  // an arbitrary exception may happen to have a `reason` property, and that is
  // neither this protocol nor retry advice.
  if (err instanceof APIError && err.reason !== undefined) {
    // Through the exported classifier rather than the sets directly, so what an
    // embedder is told and what this server does are one answer and not two.
    const kind = reasonKind(err.reason);
    if (kind === 'clears') {
      // A nested run reason can arrive after billed work and grants no replay
      // permission, whatever code sits beside it.
      if (!(record(err.body) && typeof err.body.reason === 'string')) return false;
      // The word describes a refusal: a 400 or a 409. On any other status the
      // status's own answer stands, as in both SDKs.
      if (err.status === 400 || err.status === 409) return true;
    }
    if (kind === 'permanent') return false;
  }
  // A 409 is a passing state only where the platform says so (OPL-5975): a
  // word that clears, above, or a code it documents as passing. One with
  // neither is unclassified, and the platform's own reference says a client
  // treating 409 as uniformly transient loops forever on half of them — a
  // label that is taken, a computer at its URL limit, a webhook cap.
  if (err instanceof ConflictError) return conflictCodeClears(err);
  return err instanceof RateLimitError || err instanceof ConnectivityError;
}

/**
 * The same words, a different question: worth POLLING again.
 *
 * Asked only by the wait tools, and deliberately not exported. They replay a
 * `GET /computers/:id`, a `GET /moves`, a build read or an `exec 'exit 0'`
 * probe — every one of them idempotent, every one of them under a deadline the
 * caller set. That pair of properties is what makes this predicate generous,
 * and it is a property of what those calls DO rather than of the error, which
 * is exactly why it cannot be published: the same `true` handed to an embedder
 * retrying a create means something else entirely.
 *
 * DENY-LIST, and the inversion is the second half of the OPL-3724 decision.
 * Where {@link isTransient} names what may be retried, this names what may not
 * and polls through everything else. The polarity follows from who pays for a
 * wrong answer. Retrying something unretryable costs one poll interval and,
 * at worst, the deadline the caller chose. NOT retrying something that would
 * have cleared costs a wait that reports a machine as unreachable while it was
 * coming up — and every status the edge invents next year lands in that second
 * category under an allow-list, silently, until somebody notices and adds a
 * number. This way round, an unmapped 5xx is ridden out, which is what a poll
 * loop was for.
 *
 * The line is REQUEST versus MOMENT. A failure describing the request answers
 * the same way forever and is fatal here; a failure describing the moment is
 * what a poll exists to outlast.
 *
 * Fatal, therefore:
 *
 * - anything that is not a failed REQUEST. That is the floor, and a deny-list
 *   needs one: only {@link APIError} and {@link ConnectivityError} describe an
 *   exchange with the platform that did not work, and only those can be worth
 *   making again. A `TypeError` from a bug in this file is not the platform
 *   being slow, and riding one out spends the caller's deadline before
 *   reporting the wrong cause.
 *
 *   A bare {@link MandalaError} is caught by the same floor, and that is the
 *   half worth spelling out. `Api` raises them for a response that arrived and
 *   made no sense — "expected JSON from GET /computers/:id, got: <html>" — and
 *   a poll loop raises them as verdicts about a poll that SUCCEEDED. Neither is
 *   a moment to outlast: one is a defect and the other is an answer. Polling
 *   through a verdict is an infinite loop with a deadline on it, which is
 *   exactly what the TypeScript SDK's suite caught when this predicate was
 *   ported there with `MandalaError` as its floor.
 *
 *   {@link ConnectivityInterruptedError} passes that floor and is meant to, on
 *   the strength of what the callers here DO. It says the outcome of one
 *   request is unknown; every request this predicate guards is a read, and a
 *   read whose outcome is unknown can be read again. Fatal to
 *   {@link isTransient} and transparent here is the whole point of there being
 *   two predicates.
 * - {@link CancelledError} — the caller hung up. Excluded by the floor above,
 *   since it is neither, and retrying something nobody is waiting for is what
 *   `with(signal)` exists to stop.
 * - {@link MoveRequiredError} — a decision about the size that was asked for.
 * - {@link OriginTLSError} (525, 526) — a certificate the edge and the platform
 *   cannot agree on fails identically on every retry, so waiting one out spends
 *   the whole deadline to report the wrong cause. Its own message says to go and
 *   fix the deployment; this is what makes that true.
 * - 524 — reached only by holding a request open past the edge's ceiling, so an
 *   identical retry reproduces it at the same place. It shares
 *   {@link GatewayTimeoutError} with 504, which is retryable, and that is why
 *   this one status is still matched by NUMBER: the type cannot separate them.
 * - anything below 500 that is not named. A 4xx describes the request — a bad
 *   body, a revoked key, a plan limit, a deleted id, an offset past the end of a
 *   file — and repeating it unchanged cannot change the answer. Three are named
 *   because they describe the moment instead: 409 (something in flight), 429 (a
 *   cadence), and 408, which RFC 9110 defines as a request the client may repeat
 *   unchanged and which the edge in front of this surface does emit.
 *
 *   A 3xx goes with the 4xx, which is why the test is `>= 500` rather than "not
 *   a 4xx". `Api` treats every non-2xx as an error and does not follow
 *   redirects, so a MANDALA_BASE_URL missing its trailing path answers 301 — and
 *   under a 4xx-only rule that was polled until the deadline, ending in a
 *   give-up that named nothing about the redirect. The mandala-computer-python
 *   SDK found that one; this is the same rule, and it is why all three now say
 *   `>= 500`.
 *
 *   "Does not follow redirects" is a claim about `#fetch`'s `redirect: 'manual'`
 *   and is load-bearing HERE, in a way it was not while the default `'follow'`
 *   silently made it untrue: under `'follow'` a 3xx never reaches this predicate
 *   at all, so the paragraph above described a case that could not arise and the
 *   `>= 500` bound rested on nothing. {@link RedirectError} is what a 3xx
 *   becomes now. Change one and this paragraph is wrong again.
 *
 * A 409 is read by its WORD here as well, and that is where the second half
 * of OPL-3724 meets the first (OPL-6081). It used to be that every 409 polled
 * whatever it said, so a probe refused with `unsupported`, `running` or
 * `exists` — answers that never change — rode out the caller's whole deadline,
 * up to fifteen minutes, before reporting a timeout instead of the refusal.
 * Now, the same rule as the TypeScript and Python SDKs:
 *
 * - a 400 ends the wait whatever word it carries: it describes the request;
 * - a word that clears (`contention`, `starting`) at the TOP level of the
 *   body, or a reasonless 409 whose code the platform documents as passing
 *   ({@link conflictCodeClears}), polls. A clearing word found only nested
 *   under `error` is diagnostic (a run's own error, say) and grants nothing;
 * - a permanent word ends the wait with that refusal, and so do
 *   `idempotency_outcome_unknown` and `template_image_preparing`, which no
 *   amount of waiting turns into another answer;
 * - a 409 with no word polls only where the polled route documents one as a
 *   settling state — the desktop probe, whose route answers a desktop session
 *   that is not up yet with exactly that — and ends the wait everywhere else.
 *   That is {@link PollSettles.reasonless409}.
 *
 * `unavailable` is the one permanent word a wait may opt out of, with
 * {@link PollSettles.unavailable}. It means the computer is not running, which
 * is a permanent answer to whoever asked — and a probe in wait_for_computer is
 * the one caller for whom it may not be, since a computer coming up passes
 * through it. Those loops read the computer's status on the next turn and
 * return a refusal of their own the moment it says stopped or suspended AND
 * the platform says it is holding nothing for the machine — the qualification
 * OPL-4631 added, because a start that has been admitted reads as stopped or
 * suspended until its guest process exists.
 *
 * Everything at 5xx polls through, 502 and 520-523 included: they mean the
 * outcome is unknown, and a read whose outcome is unknown can simply be read
 * again.
 *
 * 5xx has an upper bound as well as a lower one, and it is not decoration. The
 * HTTP parser under `fetch` accepts any three digits, so a broken or hostile
 * origin can answer 700 — which `>= 500` alone called a passing moment and
 * polled until the caller's deadline (Codex adversarial review, OPL-3724).
 */
export function isTransientForPoll(err: unknown, settles: PollSettles = {}): boolean {
  if (!(err instanceof APIError) && !(err instanceof ConnectivityError)) return false;
  if (
    err instanceof MoveRequiredError ||
    err instanceof FileExistsError ||
    err instanceof CreateOnlyConflictError
  )
    return false;
  if (err instanceof OriginTLSError) return false;
  if (err instanceof APIError) {
    if (err.status === 524) return false;
    if (err.status === 409) return refusalPolls(err, settles);
    if (err.status === 408 || err.status === 429) return true;
    return err.status >= 500 && err.status < 600;
  }
  return true;
}

/**
 * What a polled route has documented as a settling state, and so what one
 * wait may poll through that {@link isTransientForPoll} otherwise ends on.
 */
export type PollSettles = {
  /** The route answers a passing state with a 409 that carries no `reason`. */
  reasonless409?: boolean;
  /** The wait reads the computer's status next, which names a stop itself. */
  unavailable?: boolean;
};

/** A 409 inside a poll: its word, its code, then what the route says. */
function refusalPolls(err: APIError, settles: PollSettles): boolean {
  const code = record(err.body) ? err.body.code : undefined;
  if (code === 'idempotency_outcome_unknown' || code === 'template_image_preparing') return false;
  const kind = reasonKind(err.reason);
  // Only a top-level word grants another poll, as in the SDKs.
  if (kind === 'clears' && record(err.body) && typeof err.body.reason === 'string') return true;
  if (kind === 'permanent') return err.reason === 'unavailable' && settles.unavailable === true;
  if (conflictCodeClears(err)) return true;
  return settles.reasonless409 === true;
}
