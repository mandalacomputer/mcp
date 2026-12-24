import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { Bytes } from '../api.js';
import {
  APIError,
  ConflictError,
  CreateOnlyConflictError,
  FileExistsError,
  GatewayTimeoutError,
  platformSaid,
  RangeNotSatisfiableError,
} from '../errors.js';
import {
  apiErrorMessage,
  failed,
  guarded,
  image,
  isInlineImage,
  json,
  MAX_INLINE_IMAGE_BYTES,
  refused,
  said,
  text,
  withErrorMetadata,
} from '../format.js';
import * as P from '../paths.js';
import { retainIntent, synchronousResultId } from '../results.js';
import { retentionSchema } from './results.js';
import type { Registrar } from './types.js';

const idArg = {
  computer_id: z
    .string()
    .optional()
    .describe('Which computer. Defaults to the one selected with use_computer.'),
};

const pidSchema = z
  .number()
  .int()
  .positive()
  .max(Number.MAX_SAFE_INTEGER)
  .describe('The positive, safe-integer pid exec returned.');

/**
 * How much of a file this server will put into a model's context.
 *
 * The platform moves up to 64 MiB in one request, which is right for artifacts
 * and catastrophic for a context window. A read that came back at that size
 * would not be a large answer, it would be the end of the conversation — so the
 * read is bounded here, says how much it kept, and says where to ask for the
 * next piece.
 */
const MAX_INLINE_BYTES = 256 * 1024;

/**
 * How large a window a read asks the platform for.
 *
 * The most this tool could ever hand back, which is the image cap rather than
 * the text one: the content type is not known until the response arrives, and a
 * window sized for text would cut every image over 256 KiB into bytes that will
 * not decode. Text is cut to MAX_INLINE_BYTES on arrival, and the rest of the
 * body is cancelled rather than read.
 */
const MAX_WINDOW_BYTES = MAX_INLINE_IMAGE_BYTES;

/**
 * `no_wake` on a file transfer (OPL-5026): refuse rather than resume a
 * computer that is not running. Sent as the one value the platform takes.
 */
const noWakeArg = z
  .boolean()
  .default(false)
  .describe(
    'true: do not resume a computer that is not running — refuse instead (409), so nothing is resumed and no running capacity is consumed. Use it to look at a suspended computer’s files only if it is already awake. false (the default) resumes a suspended computer to answer, which consumes running capacity.',
  );

/**
 * A 409 on a transfer sent with `no_wake`, read as the refusal it most likely is.
 *
 * The platform refuses a computer that is not running with a 409 that has, so
 * far, carried no `reason` — a change under way gives it `unavailable`. Either
 * way it means the same thing here, so both are answered alike; any other word
 * is left to the ordinary refusal, which says what it means.
 */
function noWakeRefusal(err: unknown, id: string, what: string): CallToolResult | undefined {
  if (!(err instanceof ConflictError)) return undefined;
  if (err instanceof FileExistsError) return undefined;
  if (err.reason !== undefined && err.reason !== 'unavailable') return undefined;
  return withErrorMetadata(
    refused(
      `${apiErrorMessage(err)} (HTTP ${err.status})\n\n${id} was not resumed, because no_wake was set: ` +
        `most likely it is not running, and ${what}. start_computer wakes it (a resume consumes running capacity), ` +
        'or call again without no_wake to let this resume it.',
    ),
    err,
  );
}

// A pattern rather than .startsWith: both refuse the same strings, but the
// listed JSON Schema for .startsWith carries a `format` no validator knows.
const absolutePath = (what: string) =>
  z
    .string()
    .regex(/^\//, `${what} must be an absolute path starting with /`)
    .describe(`Absolute path ${what === 'cwd' ? 'to run in' : 'inside the guest'}.`);

/**
 * The refusal that means a computer's background slots are all held, and the
 * number the platform named — or `undefined` for any other conflict.
 *
 * A computer runs at most sixteen background commands at once (platform
 * OPL-3584). The seventeenth is refused 409 with `this computer already has 16
 * background commands running`, and that refusal deliberately carries NO
 * `reason` (OPL-3898): the slots may be held by long-lived servers, so
 * the platform will not advise a retry it cannot promise. An absent word is no
 * classification, and since OPL-5975 {@link isTransient} says no to an
 * unclassified 409 and the formatter says the platform did not say it clears —
 * true, and still a sentence with no next step in it.
 *
 * Matched on PROSE, which is worth saying out loud, because matching on prose is
 * what OPL-3724 got this client out of. What that decision governs is the retry
 * PREDICATES: an exported contract, mirrored word for word by two other clients,
 * where a reworded sentence silently changes what an embedder's program does.
 * Neither predicate is touched here and neither knows this sentence exists. What
 * is decided here is one tool's next-step paragraph — the platform's own message
 * is printed in full either way, and a match that stops matching degrades to
 * exactly the answer this route gives today.
 *
 * Gated as tightly as the evidence allows: a 409 and nothing else, only where
 * this very call asked for a slot, only where the platform classified nothing —
 * if a later version does classify this, its word wins and {@link reasonAdvice}
 * speaks instead of the paragraph below — and only on a sentence carrying both
 * the count and the noun phrase. The count is read back out rather than written
 * in, so raising the cap on the platform cannot turn this into a lie.
 */
const BACKGROUND_SLOTS_FULL = /already has (\d+) background commands? running/i;

function backgroundSlotsFull(err: unknown): number | undefined {
  if (!(err instanceof ConflictError) || err.reason !== undefined) return undefined;
  const held = Number(BACKGROUND_SLOTS_FULL.exec(apiErrorMessage(err))?.[1]);
  return Number.isSafeInteger(held) && held > 0 ? held : undefined;
}

/**
 * That refusal, turned into a next step — the shape `moveOffered` gives the
 * resize that needs a move (OPL-3775).
 *
 * The platform's sentence first and whole, because it is the one that says how
 * many are running and on which computer. What is added is what that sentence
 * will not say: that nothing on this side frees a slot, and the name of the tool
 * that does. A slot is held for exactly as long as its command runs — a command
 * that has finished is not counted, so there is nothing to reap and no poll that
 * releases anything — and `background` is the flag this server recommends for
 * servers, which do not exit.
 *
 * It stops short of "do not retry", because that would be false and this file
 * has no way to know which it is: a build among the sixteen finishes on its own
 * and its slot comes back moments later. It names the two situations and lets
 * the caller say which one it is in, which is the difference between a next step
 * and a guess.
 */
const backgroundFull = (err: ConflictError, held: number) =>
  withErrorMetadata(
    refused(
      `${apiErrorMessage(err)}\n\nA slot is held for as long as its command runs, and all ${held} are held now. ` +
        `Nothing on this side frees one: a command that has already finished is not counted, so there is ` +
        `nothing to reap, and a poll reads output rather than releasing anything. If any of the ${held} are ` +
        `servers, they do not exit on their own and another exec with background: true gets this same answer ` +
        `for as long as they run. The way out is to stop one you no longer need — exec_kill on a pid an ` +
        `earlier exec returned, with exec_poll to see which are still running. If they are builds or installs ` +
        `rather than servers, one of them finishes by itself and its slot comes back a moment later.`,
    ),
    err,
  );

/**
 * A window action that timed out on the way back, turned into the next step it
 * needs — which is a READ, and never this call again (OPL-3910).
 *
 * The platform documents a 504 on `POST /computers/{id}/windows/{window}` and
 * says what it means: the guest accepted the action and did not report the
 * result before the deadline, so the route answers without a `reason` on
 * purpose, because the action may already have happened and an uncertain
 * outcome is not permission to repeat it (OPL-3898).
 *
 * Substituted rather than appended, which is the opposite of what
 * {@link backgroundFull} does, and for a reason that only applies here. A 504
 * whose response named nothing gets its message written by
 * `errorForStatus`, and that message ends "the same call again is the
 * move" — true for the reads and creates it was written for, false on a route
 * whose actions are applied once. Printing it above a paragraph that says the
 * reverse would leave the model to pick, so {@link platformSaid} asks whether a
 * hop that actually knew this request said something. Its sentence is kept,
 * but merely naming a timeout does not prove what happened at the dispatch
 * boundary. Only a response that explicitly says the request or action was not
 * dispatched settles the outcome; every other structured gateway timeout, and
 * one with no sentence at all, gets the unknown-outcome advice below.
 *
 * The whole class rather than the one status. A 524 is the same event reached
 * from a proxy's ceiling instead of from the guest's silence, and it carries
 * the stronger version of the same fact — the platform very likely has the
 * request and is still working on it. Either way the outcome is unknown and
 * `list_windows` is what settles it.
 *
 * `close` gets its own sentence because it asks the application, which may
 * answer with a save prompt: the window can be gone, closing or waiting on a
 * person. The others are untidy on a repeat: a second `move` puts the frame
 * where it already is.
 */
const WINDOW_ACTION_NOT_DISPATCHED =
  /^\s*(?:(?:upstream|gateway|service)(?: was)? unavailable before dispatch|(?:the )?(?:request|(?:window )?action|command) (?:(?:was (?:not|never)|has not been|never) dispatched|did not (?:get dispatched|reach the guest))|nothing (?:was|got) dispatched)[.!]?\s*$/i;

const windowOutcomeMayBeUnknown = (err: GatewayTimeoutError) => {
  const named = platformSaid(err.body);
  return named === undefined || !WINDOW_ACTION_NOT_DISPATCHED.test(named);
};

const windowOutcomeUnknown = (err: GatewayTimeoutError, action: string, windowId: string) => {
  const named = platformSaid(err.body);
  return withErrorMetadata(
    refused(
      `${named ? `${named}\n\n` : ''}The ${action} on ${windowId} did not report a result before the ` +
        `deadline (HTTP ${err.status}). That is not a refusal and it is not a report that nothing ` +
        `happened: the guest may have taken the action and lost the race to say so, so the outcome is ` +
        `UNKNOWN and the ${action} may already have been applied. Do not send this call again to find ` +
        `out — call list_windows, which says what the desktop is actually like now. ` +
        (action === 'close'
          ? `The window may be gone, still closing, or showing a save prompt. If list_windows no longer ` +
            `has it, the close is done; if it does, take a screenshot before closing it again.`
          : `A repeated ${action} is untidy rather than destructive, but it still answers with a guess ` +
            `where a read answers with the window.`),
    ),
    err,
  );
};

export const registerGuest: Registrar = (server, session) => {
  server.registerTool(
    'exec',
    {
      title: 'Run a command in the guest',
      description:
        'Run a shell command inside the computer. Runs as root with no display by default — anything that opens a window needs desktop: true; on a Linux computer anything slower than a few seconds needs background: true (Windows and macOS computers refuse background commands: run the work in the foreground with a suitable timeout_s instead); and anything that needs an environment variable takes env rather than an assignment written into the command. Your MCP client may stop waiting before timeout_s does. One computer runs at most sixteen background commands at once: the seventeenth is refused rather than queued, and exec_kill on a pid you already hold is what makes room. What the command printed comes back as `stdout` and `stderr` when it is text, and as `stdout_b64` and `stderr_b64` — base64 of the exact bytes — when it is not, so a command that emits binary is never quietly turned into replacement characters.',
      inputSchema: {
        ...idArg,
        command: z
          .string()
          .describe(
            'A shell command line, at most 65536 bytes (64 KiB) in UTF-8; a longer one is refused with a 400 naming the limit, before a suspended computer is resumed, and very long env names count toward it too. On Windows the command runs through cmd.exe, whose own limit of 8191 characters (including any cwd) applies first, so a longer one fails in the guest. A Windows command must also be a single line: a line break with more text after it is refused with a 400, so join commands with & or &&. For a longer script, or a multi-line one on Windows, write it with write_file (a .bat file on Windows) and run the file.',
          ),
        retain_output: z
          .union([z.boolean(), retentionSchema])
          .optional()
          .describe(
            'Explicit synchronous output retention only. False/absent preserves default behavior. A valid result_id confirms a retained version; optional failure never replays the command.',
          ),
        timeout_s: z
          .number()
          .int()
          .min(1)
          .max(P.EXEC_MAX_TIMEOUT_S)
          .default(30)
          .describe(
            `How long to wait for it to exit, up to the server limit of ${P.EXEC_MAX_TIMEOUT_S} seconds. A command that outlives this keeps running inside the guest — your deadline passing means you stopped waiting, not that the work was destroyed. Nothing is returned until the command ends, so your MCP client, or a proxy on the way, may give up first; the command then keeps running. On Linux, use background: true for anything slower than a minute or two; Windows and macOS have no background commands, so there set timeout_s as high as the command needs, up to the limit.`,
          ),
        desktop: z
          .boolean()
          .default(false)
          .describe(
            'Run inside the logged-in desktop session instead of as root with no display. Required for anything with a window: the guest agent has no DISPLAY, so a GUI app started without this cannot draw. Not needed for secrets bound as environment variables (set_computer_secrets): on an image that supports it, every exec, plain or desktop, runs with the bound variables as they are at that moment. Linux only.',
          ),
        background: z
          .boolean()
          .default(false)
          .describe(
            'Linux only. A Windows computer refuses it with a 400 (reason unsupported) and a macOS computer with a 409 (reason unsupported_on_macos); neither clears by retrying. On those systems run the command in the foreground with a suitable timeout_s, or detach the job from inside the command and check on it with later exec calls. Return a handle immediately instead of waiting. Use for builds, installs, test suites and servers, then read output with exec_poll. To learn that it finished, wait_for_event with types ["process.exited"] and the pid this returns — the computer reports the exit, so waiting for it costs one call rather than an exec_poll loop. Strictly better than backgrounding with "&", which throws away the exit code and the output. A computer runs at most sixteen of these at once, and past that this is refused with a 409 saying how many are already running rather than queued. A slot is held until its command exits, which for a server is never, so the way out of that refusal is exec_kill on a pid an earlier exec returned — not another attempt. A running background command keeps the computer awake for its FIRST HOUR only: after that, a computer kept awake only by background commands takes one of the plan’s never-suspend slots (Studio 1, Swarm 4, none on any other plan; explicitly pinned computers take them first), and past them it is suspended once its idle window passes — the command is not killed but makes no progress until the computer resumes. For a job that may run longer than an hour, pin the computer first with update_computer idle_suspend_min: 0 (within the plan’s never-suspend allowance).',
          ),
        cwd: absolutePath('cwd')
          .optional()
          .describe(
            'Absolute path to run in. If the shell cannot enter it the command does not run: exit_code is 127 on Linux and Windows, and 1 on macOS.',
          ),
        env: z
          .record(z.string(), z.string())
          .optional()
          .describe(
            `Environment for this command, as {NAME: "value"}. Use it instead of writing FOO=bar in front of the command: a prefix assignment is shell syntax, so a value holding a space, a quote, a newline or a $ has to be quoted correctly by you and is silently truncated or re-parsed when it is not, while this reaches the process whole and unquoted. It also keeps a secret out of the command line, which is world-readable in the guest's ps and, for a background command, comes back to you inside every exec_poll answer. The variables are added on top of the guest's login profile rather than replacing it, so PATH and the rest are still there, and they apply to this command only — including with desktop: true. Names must not be empty or contain "=". At most ${P.EXEC_MAX_ENV_ENTRIES} entries, each at most ${P.EXEC_MAX_ENV_ENTRY_BYTES} bytes counted as NAME=value in UTF-8; past either nothing runs.`,
          ),
      },
    },
    ({ computer_id, command, timeout_s, desktop, background, cwd, env, retain_output }, extra) =>
      guarded(async () => {
        const id = session.resolve(computer_id);
        const retain = retainIntent(retain_output, background);
        let status: number | undefined;
        let res: Record<string, unknown>;
        try {
          const api = session.api.with(extra.signal),
            body = P.execBody({ command, timeout_s, desktop, background, cwd, env, retain_output });
          if (retain !== undefined) {
            const observed = await api.jsonWithStatus<Record<string, unknown>>(
              'POST',
              P.computerAction(id, 'exec'),
              { body },
            );
            res = observed.value;
            status = observed.status;
          } else
            res = await api.json<Record<string, unknown>>('POST', P.computerAction(id, 'exec'), {
              body,
            });
        } catch (err) {
          // The one refusal on this route whose next step is a different tool
          // (OPL-3909). Caught here rather than in `failed`, for the reason
          // `moveOffered` is caught in update_computer: the answer names
          // exec_kill, and the error class — shared with every embedder and
          // with two other clients — has no business knowing a tool name.
          //
          // Only when this call asked for a slot. The refusal cannot be reached
          // any other way, so the guard costs nothing and makes a false match on
          // a foreground conflict impossible rather than merely unlikely.
          const held = background ? backgroundSlotsFull(err) : undefined;
          if (held !== undefined) return backgroundFull(err as ConflictError, held);
          throw err;
        }
        if (background) {
          // A pid is the whole product of a background exec: without one there
          // is nothing to poll and nothing to kill. Reported as a success, "pid
          // undefined" sends the model to exec_poll with a handle that cannot
          // exist, and the command goes on running in the guest unattended.
          // Decoded on every branch of this route: the 202 that hands back a
          // handle carries the same two output fields as the 200 that waited.
          const { body, note } = decodeExec(res, false);
          if (!Number.isSafeInteger(res.pid) || (res.pid as number) <= 0) {
            return refused(
              `The command was accepted but the guest reported no pid that is a usable positive safe integer, so there is no safe handle to poll or kill it with. It may still be running inside the computer — check with exec "ps aux".${note}`,
              body,
            );
          }
          const stable = P.isExecutionId(res.execution_id);
          const acceptedBody =
            stable && body && typeof body === 'object' && !Array.isArray(body)
              ? { ...body, execution_id: res.execution_id }
              : body;
          const identityNote = stable
            ? ' Use get_execution for its last observation and read_execution_output with explicit offsets for independent reads; these never consume the shared PID cursor.'
            : 'execution_id' in res
              ? ' The command was accepted, but its stable identity is unavailable because the returned execution_id was malformed. Do not replay the command; the valid PID remains available for legacy inspection, subject to PID reuse.'
              : '';
          return said(
            `Started as pid ${res.pid}. Read its output with exec_poll, stop it with exec_kill.${identityNote}${note}`,
            acceptedBody,
          );
        }
        const { body, note } = decodeExec(res, false);
        const retained = retain !== undefined ? synchronousResultId(res, status!) : undefined;
        const presented =
          retained && body && typeof body === 'object' && !Array.isArray(body)
            ? { ...body, result_id: retained }
            : body;
        const retentionNote =
          retain === undefined
            ? ''
            : retained
              ? ' Retained result confirmed; use get_result or read_result_output for a separate explicit read.'
              : ' No retrievable retained result ID was confirmed. Do not replay the command to recover it.';
        return said(`${execSummary(res)}${note}${retentionNote}`, presented);
      }),
  );

  server.registerTool(
    'exec_poll',
    {
      title: 'Read a background command',
      description:
        "What a backgrounded command has printed since the last time you asked, and whether it has finished. A handle answers 404 from ten minutes after its command exits, or sooner once the computer holds more than 64 of them, the same 404 as a pid that never was. The output is a cursor, not a buffer: each poll gives you only the new bytes, so two readers on one pid split the output between them rather than each seeing all of it. Finishing is also what releases a computer's background slot, so this is how you tell which of your handles still hold one — the poll itself frees nothing. Output comes back as `stdout` and `stderr` when it is text and as `stdout_b64` and `stderr_b64` when it is not; a chunk cut through the middle of a character keeps both halves, with the text stopping at the last whole one and a note naming the bytes the next poll begins with. A command that was already running when the service on the computer's host restarted still answers whether it is running and its exit code, but never its output: both streams stay empty and `output_unavailable` says why. Its `command` is then the platform's kept copy, only the first 1 KiB at most, and `command_truncated: true` says it was cut. Shortly after such a restart a poll can be refused as worth sending again; a refusal that does not say so is not worth sending again at once: for such a command it means the guest agent has not confirmed its state for five minutes, and a later poll answers again once the agent does or the command exits.",
      inputSchema: {
        ...idArg,
        pid: pidSchema,
      },
      // Deliberately not readOnlyHint. It read as one — nothing is created and
      // nothing is destroyed — but the annotation is the sentence directly
      // above it, negated: a poll advances a cursor in the guest, so the bytes
      // it returns are bytes no later poll can return. Clients treat the hint
      // as licence to call without asking and to retry a call that timed out,
      // and a retried "read-only" poll silently drops whatever the first
      // attempt had already consumed.
      // No readOnlyHint, for the reason above — and BOTH other flags set,
      // because the spec's defaults are wrong in one direction and unstated in
      // the other the moment readOnlyHint is absent (OPL-4516).
      //
      // destructiveHint would default to TRUE, so without it this asks a host
      // whether it may perform DESTRUCTIVE UPDATES in order to read.
      // `cursor_position` and `read_file` set it for that reason; these were not
      // revisited with them.
      //
      // idempotentHint is FALSE, which is the difference from those two, and it
      // is set rather than left to its default for the same reason as the other:
      // a host reading an absent flag as "unknown, safe to retry" would retry a
      // timed-out poll and silently drop what the first attempt consumed, which
      // is the harm the paragraph above it is about.
      annotations: { destructiveHint: false, idempotentHint: false },
    },
    ({ computer_id, pid }, extra) =>
      pollGuarded(async () => {
        const id = session.resolve(computer_id);
        const res = await session.api
          .with(extra.signal)
          .json<Record<string, unknown>>('GET', P.execHandle(id, pid));
        const more = res.more
          ? '\n\n`more` is set — there is further output waiting; poll again straight away.'
          : '';
        // `continued`, because a poll reads from wherever the last one stopped:
        // a character the previous chunk cut in half arrives here as leading
        // continuation bytes, and those are not the start of binary output.
        const { body, note } = decodeExec(res, true);
        return said(
          `${execSummary(res)}${more}${unavailableNote(res)}${commandNote(res)}${note}`,
          body,
        );
      }),
  );

  server.registerTool(
    'exec_kill',
    {
      title: 'Stop a background command',
      description:
        'Kill a backgrounded command and everything it started. Answers with its final state, including whatever it printed that you had not read. Also how you make room when a computer is already running its maximum of sixteen background commands: the slot comes back with the command. A command that was already running when the service on the computer\u2019s host restarted cannot be stopped here while it runs — that is refused, and sending it again does not help — so stop it from inside the computer with exec.',
      inputSchema: { ...idArg, pid: pidSchema },
      annotations: { destructiveHint: true },
    },
    ({ computer_id, pid }, extra) =>
      guarded(async () => {
        const id = session.resolve(computer_id);
        // `send`, because a DELETE answering 204 is the ordinary REST shape and
        // `json` now raises on an empty body. Reported as an error, the kill
        // that in fact succeeded would send the model back at a pid that no
        // longer exists.
        const res = await session.api
          .with(extra.signal)
          .send<Record<string, unknown>>('DELETE', P.execHandle(id, pid));
        // Also a cursor read — the kill answers with whatever the command
        // printed that no poll had taken yet.
        const { body, note } = decodeExec(res, true);
        return said(`Killed pid ${pid}.${unavailableNote(res)}${commandNote(res)}${note}`, body);
      }),
  );

  server.registerTool(
    'open_url',
    {
      title: 'Open a URL on the desktop',
      description:
        "Put a web page on the screen in the guest's browser: the first of firefox-esr, firefox or chromium the image has (the Debian desktops open firefox-esr, Omarchy opens chromium). An image with none of them is an error, not a silent success. The command returns before the window draws — on a cold browser that gap has been as long as ten seconds — so screenshot until the screen changes rather than concluding from one frame that nothing launched. Linux only: a Windows computer refuses the desktop session this uses (400, reason unsupported) and a macOS computer refuses it too (409, reason unsupported_on_macos); neither clears on retry. On a Mac, run `open '<url>'` with a plain exec (no background, no desktop) instead.",
      inputSchema: { ...idArg, url: z.url() },
    },
    ({ computer_id, url }, extra) =>
      guarded(async () => {
        const id = session.resolve(computer_id);
        const res = await session.api
          .with(extra.signal)
          .json<Record<string, unknown>>('POST', P.computerAction(id, 'exec'), {
            body: P.execBody({ command: P.openUrlCommand(url), timeout_s: 30, desktop: true }),
          });
        // The exec route, so the exec output fields, even though a nohup'd
        // browser prints nothing worth reading: left raw they would put a
        // base64 field in front of a model for no reason at all.
        const { body, note } = decodeExec(res, false);
        // A launch that did not happen is an error. The browser itself is
        // backgrounded and reports nothing; what exits non-zero is the lookup
        // for one, or the shell never starting.
        // A timed-out exec is not a failed launch: the platform reports it as
        // exit -1 with `timed_out` set, and it kills nothing — the command is
        // still running in the guest and may yet put the browser up. Saying
        // "nothing was opened" would invite a retry and a second window.
        if (res?.timed_out === true) {
          return said(
            `The launch for ${url} had not finished when the 30-second wait ran out, so whether it opened is unknown: the command is still running in the guest and the browser may still appear. Screenshot (or list_windows) before trying again, so a retry does not open it twice.${note}`,
            body,
          );
        }
        const exit = res?.exit_code;
        if (typeof exit === 'number' && exit !== 0) {
          const stderr =
            body &&
            typeof body === 'object' &&
            typeof (body as { stderr?: unknown }).stderr === 'string'
              ? (body as { stderr: string }).stderr.trim() || undefined
              : undefined;
          return refused(
            `Could not open ${url}: the launch exited ${exit}${stderr ? ` (${stderr})` : ''}. Nothing was opened.${exit === 127 ? ' This image has no browser this tool knows (firefox-esr, firefox or chromium); install one with exec, or open the page some other way.' : ''}${note}`,
            body,
          );
        }
        return said(
          `Asked the desktop to open ${url}. Give it a few seconds, then screenshot — the browser draws after the command returns.${note}`,
          body,
        );
      }),
  );

  server.registerTool(
    'list_windows',
    {
      title: 'List what is on the desktop',
      description:
        'The windows the window manager knows about — id, title, class, geometry, focus. A screenshot says what the desktop looks like; this says what any of it is, which is how you tell a browser that failed to open from one that has not painted yet. Match on class, not title: the class is the application, the title is whatever page it is showing. Linux only.',
      inputSchema: {
        ...idArg,
        include_all: z
          .boolean()
          .default(false)
          .describe(
            'Include panels, the desktop wallpaper and other furniture. Off by default — a stock guest with one terminal open has five windows, four of which are not applications.',
          ),
      },
      annotations: { readOnlyHint: true },
    },
    ({ computer_id, include_all }, extra) =>
      guarded(async () => {
        const id = session.resolve(computer_id);
        const res = await session.api
          .with(extra.signal)
          .json('GET', P.computerAction(id, 'windows'), {
            query: { include: include_all ? 'all' : undefined },
          });
        return json(res);
      }),
  );

  server.registerTool(
    'window_action',
    {
      title: 'Act on a window',
      description:
        "Focus, raise, minimize, maximize, unmaximize, close, move or resize one window. The reply is the window afterwards, not an acknowledgement — the window manager places the frame and applications snap to their own grid, so a move to 300,200 routinely lands at 305,229. Believe the response, not the request. Linux only. On a Wayland desktop a tiled window cannot be moved or resized — float it first — and an action the compositor refuses is a 400. Prefer focus over raise: raising without focusing gives a window that is visibly in front and silently not receiving keystrokes. A 504 is neither a refusal nor a report that nothing happened unless its structured response explicitly says the request was not dispatched: an absent or ambiguous explanation leaves the action possibly already applied. An uncertain outcome is not permission to repeat it — the next call is list_windows, which says what the desktop is now, not this one again. close works like the window's close button, so the application may ask whether to save: a reply that still has a window means it was still open, so take a screenshot and answer any prompt; gone: true, or a 404 saying the window is no longer on the desktop, means it closed. A 503 with reason contention means the action was not sent; send it again after the Retry-After.",
      inputSchema: {
        ...idArg,
        window_id: z.string().describe('From list_windows, e.g. "0x2600003".'),
        action: z.enum(P.WINDOW_ACTIONS),
        x: z
          .number()
          .int()
          .min(-32768)
          .max(32767)
          .optional()
          .describe('Required for move, with y: -32768 to 32767.'),
        y: z
          .number()
          .int()
          .min(-32768)
          .max(32767)
          .optional()
          .describe('Required for move, with x: -32768 to 32767.'),
        width: z
          .number()
          .int()
          .min(1)
          .max(32767)
          .optional()
          .describe('Required for resize, with height: 1 to 32767.'),
        height: z
          .number()
          .int()
          .min(1)
          .max(32767)
          .optional()
          .describe('Required for resize, with width: 1 to 32767.'),
      },
    },
    ({ computer_id, window_id, action, x, y, width, height }, extra) =>
      guarded(async () => {
        const id = session.resolve(computer_id);
        let res: unknown;
        try {
          res = await session.api.with(extra.signal).json('POST', P.window_(id, window_id), {
            body: P.windowBody({ action, x, y, width, height }),
          });
        } catch (err) {
          // The failure whose advice has to arrive WITH it (OPL-3910). A
          // description is read once, at the top of a session, and the turn
          // that meets a 504 is not that turn — so the one refusal on this
          // route that must not be retried says so where it happens, the way
          // exec's full slot table does above.
          if (err instanceof GatewayTimeoutError && windowOutcomeMayBeUnknown(err)) {
            return windowOutcomeUnknown(err, action, window_id);
          }
          throw err;
        }
        // A close that answers with a window did not close it yet, and the usual
        // reason is a save prompt nobody has answered.
        if (action === 'close' && (res as { window?: unknown } | null)?.window) {
          return said(
            `close on ${window_id}. The window was still open: it may be asking whether to save.`,
            res,
          );
        }
        return said(`${action} on ${window_id}. This is the window as it now is:`, res);
      }),
  );

  server.registerTool(
    'read_clipboard',
    {
      title: "Read the desktop's clipboard",
      description:
        "What is on the computer's desktop clipboard right now — the CLIPBOARD selection, which is what Ctrl-C writes and Ctrl-V pastes. Not available on a macOS computer, which refuses it (reason unsupported_on_macos). Use this rather than running xclip through exec: exec runs a login shell, so anything the guest user's profile prints lands on the same output ahead of your command's, which corrupts a read you are trying to parse. This does not share that stream. It requires a Linux desktop image with its desktop's clipboard tool installed — xclip on X11, wl-clipboard (wl-paste/wl-copy) on Wayland images such as Omarchy. An image without that tool gets a 400 that names it, which retrying or restarting does not clear: install that package in the guest with exec (it runs as root), then call this again, or use a computer created from an image that has it. On a Windows computer it needs no extra tool: the request runs in the signed-in desktop session, and a session too busy or too freshly signed in to run it in time answers a 409 that names no reason; that one may clear, so retry it a bounded number of times rather than looping. It is a READ, not a subscription: this call notices nothing on its own, and repeating it is how a copy inside the guest is discovered. What does notice is wait_for_event on clipboard.changed, which fires when the selection changes hands and says which selection it was — the text is deliberately not on that stream, so this is still the call that fetches it. It also does not wake a suspended computer, so a stopped or suspended one is refused rather than started; start_computer first if you need it, unless a start is already under way — wait_for_computer tells you which. The 409s are not alike either, and the answer says which KIND it is rather than leaving you to match on the sentence: a computer that is not running does not clear by waiting UNLESS a start has already been admitted for it, in which case wait_for_computer is the call and start_computer would only start it twice — while a guest agent that is busy or still inside its boot window is worth asking again in a moment. A desktop session or X server that is not answering carries no such word, deliberately, because the platform cannot tell a guest still coming up from one nobody is logged into: bound your attempts there rather than looping on it. At most 128 KiB comes back, and more than that is refused rather than cut short.",
      inputSchema: { ...idArg },
      annotations: { readOnlyHint: true },
    },
    ({ computer_id }, extra) =>
      guarded(async () => {
        const id = session.resolve(computer_id);
        const res = await session.api
          .with(extra.signal)
          .json<{ text?: unknown }>('GET', P.computerAction(id, 'clipboard'));
        // Checked rather than rendered. `String(undefined)` is "undefined" — a
        // clipboard nobody copied, which a model would go on to paste.
        if (typeof res?.text !== 'string') {
          return refused(
            'The clipboard read came back with no text in it. Nothing was read; try again, and if it keeps happening the computer may not have a desktop session up yet.',
          );
        }
        return res.text === ''
          ? said('The desktop clipboard is empty.')
          : said('On the desktop clipboard:', { text: res.text });
      }),
  );

  server.registerTool(
    'write_clipboard',
    {
      title: "Put text on the desktop's clipboard",
      description:
        'Puts text on the computer\u2019s desktop clipboard, ready to paste. Not available on a macOS computer, which refuses it (reason unsupported_on_macos). This leaves it on the clipboard and touches nothing on screen — follow it with press_key and keys ["ctrl","v"] to get the text into whatever has focus. Those are two separate key NAMES in the array, not one string "ctrl+v", which press_key would reject as an unknown key. Use this rather than the setsid/xclip/base64 recipe through exec: it is one call, it is confirmed, and it cannot be broken by a quote in the text. It requires a Linux desktop image with its desktop\u2019s clipboard tool installed — xclip on X11, wl-clipboard (wl-paste/wl-copy) on Wayland images such as Omarchy. An image without that tool gets a 400 that names it, which retrying or restarting does not clear: install that package in the guest with exec (it runs as root), then call this again, or use a computer created from an image that has it. On a Windows computer it needs no extra tool: the request runs in the signed-in desktop session, and a session too busy or too freshly signed in to run it in time answers a 409 that names no reason; that one may clear, so retry it a bounded number of times rather than looping. Unlike read_clipboard this DRIVES the computer, so a suspended one is resumed to serve it and that resume consumes running capacity. At most 64 KiB of text goes in — half what comes out, because the text crosses to the guest inside a single command argument. Empty text ("") CLEARS the clipboard, and is the only way to: do it after pasting a secret, since otherwise the desktop keeps holding it. The platform confirms the write by reading the selection back before it answers, so a success here means the desktop is holding your text rather than that a command ran; a refusal saying the desktop did not take it means something else claimed the clipboard in that instant, and sending it again works. A 503 with reason contention means the computer\u2019s guest agent was too busy to take the write: it clears in about a second, the text may already be on the clipboard, and sending the same text again after the Retry-After is safe. Not every refusal here is one of those, and the answer says which it is rather than leaving you to match on the sentence: a computer that is not running is a 409 that start_computer fixes and that retrying never will, while a guest agent still inside its boot window is worth another attempt. A desktop that is not answering is deliberately left unclassified — it can equally be a guest still coming up or a session nobody is logged into — so bound your attempts there instead of looping.',
      inputSchema: {
        ...idArg,
        text: z
          .string()
          .describe(
            'The text to put on the clipboard. At most 64 KiB of UTF-8. "" clears the clipboard.',
          ),
      },
    },
    ({ computer_id, text }, extra) =>
      guarded(async () => {
        const id = session.resolve(computer_id);
        await session.api
          .with(extra.signal)
          .json('PUT', P.computerAction(id, 'clipboard'), { body: P.clipboardBody(text) });
        if (text === '') return said('The desktop clipboard is cleared.');
        return said(
          'On the desktop clipboard, and the desktop has taken it. To paste it into whatever has focus, ' +
            'call press_key with keys ["ctrl","v"] — two key NAMES, not the one string "ctrl+v" that ' +
            'press_key refuses as an unknown key.',
        );
      }),
  );

  const uploadArgs = {
    ...idArg,
    path: absolutePath('path').refine(
      (path) =>
        path.startsWith('/') &&
        path !== '/' &&
        !path
          .split('/')
          .slice(1)
          .some((part) => part === '' || part === '.' || part === '..'),
      'Use a normalized absolute Linux file path.',
    ),
    upload_id: z
      .string()
      .regex(/^[a-f0-9]{32}$/)
      .describe(
        'A fresh random 32-character lowercase hex ID; retain it to resume. Never reuse for different contents.',
      ),
    no_wake: noWakeArg,
  };
  server.registerTool(
    'write_file_chunk',
    {
      title: 'Stage a resumable file chunk',
      description:
        'Linux with python3 only; a macOS computer refuses it (reason unsupported_on_macos). Stage up to 256 KiB in one chunk of a file up to 2 GiB. Supply raw bytes as base64, in order, keeping path, upload_id, size, overwrite and source contents unchanged. The final chunk publishes atomically. After any error call get_file_upload and continue from its offset; never guess or restart blindly, except after the 404 described below. A 503 often means the host\u2019s upload buffers or the computer\u2019s guest agent were busy just then: wait a moment (its Retry-After, if given), then read get_file_upload and continue from its offset. An empty chunk at offset=size retries publication. Call cancel_file_upload after completion or to abandon staging. Staging consumes guest disk until cancelled, with no expiry. May resume a suspended computer and consume running capacity. A 404 saying the upload or destination directory does not exist means either the destination\u2019s parent folder is missing (create it, then start again at offset 0) or this upload_id has no staging left (start again at offset 0 with the same path, size and source); that is the one case where restarting from 0 is correct. Only a 404 without that message, from a host that predates resumable upload, means the feature is unavailable there: do not resend the chunk through write_file, which is neither atomic nor resumable. For large local files prefer the SDK or CLI, avoiding model-context transfers.',
      inputSchema: {
        ...uploadArgs,
        content_base64: z.string().max(360 * 1024),
        offset: z.number().int().min(0).max(2147483648),
        size: z.number().int().min(0).max(2147483648),
        overwrite: z.boolean().default(true),
      },
    },
    ({ computer_id, path, upload_id, no_wake, content_base64, offset, size, overwrite }, extra) =>
      guarded(async () => {
        if (!isBase64(content_base64)) return refused('Invalid base64; nothing was sent.');
        const bytes = new Uint8Array(Buffer.from(content_base64, 'base64'));
        if (
          bytes.length > MAX_INLINE_BYTES ||
          offset > size ||
          bytes.length > size - offset ||
          (bytes.length === 0 && offset !== size)
        )
          return refused('Invalid chunk range or chunk exceeds 256 KiB; nothing was sent.');
        const id = session.resolve(computer_id);
        let value: unknown;
        try {
          value = await session.api
            .with(extra.signal)
            .json('PUT', P.computerAction(id, 'files/uploads'), {
              query: {
                path,
                upload_id,
                offset,
                size,
                overwrite: String(overwrite),
                ...(no_wake ? { no_wake: '1' } : {}),
              },
              raw: bytes,
            });
        } catch (err) {
          if (no_wake && err instanceof ConflictError && err.reason === 'unavailable') {
            const asleep = noWakeRefusal(err, id, 'no upload chunk was staged');
            if (asleep) return asleep;
          }
          if (err instanceof FileExistsError || err instanceof CreateOnlyConflictError) {
            return withErrorMetadata(
              refused(
                `${err.message}\n\nRead get_file_upload for upload_id ${upload_id} and inspect ${path} before deciding what to do. Do not blindly resend, change the path, or overwrite. Staging may remain until cancel_file_upload; a previous attempt may already have published the destination.`,
              ),
              err,
            );
          }
          throw err;
        }
        const progress = uploadProgress(value, path, upload_id);
        if (
          progress.size !== size ||
          progress.offset !== offset + bytes.length ||
          progress.complete !== (progress.offset === size)
        )
          return refused(
            'The reply does not confirm this chunk. Read get_file_upload before retrying; publication is unconfirmed.',
          );
        return said(
          progress.complete
            ? `Upload published at ${path}. You may remove the receipt with cancel_file_upload.`
            : `Bytes staged only; the destination has not been published. Continue from offset ${progress.offset} with the unchanged source.`,
          progress,
        );
      }),
  );
  for (const [name, method] of [
    ['get_file_upload', 'GET'],
    ['cancel_file_upload', 'DELETE'],
  ] as const) {
    server.registerTool(
      name,
      {
        title: method === 'GET' ? 'Read resumable upload status' : 'Remove upload staging',
        description:
          method === 'GET'
            ? 'Read the confirmed offset and completion receipt before retrying an interrupted chunk. A 404 means no staging exists for this upload_id and path (never started, cancelled, removed, or its folder is gone): start the upload again at offset 0. May resume the computer unless no_wake is set. Not available on a macOS computer, which refuses it (reason unsupported_on_macos).'
            : 'Remove an interrupted upload or completed upload receipt. Never deletes the published destination. Idempotent if staging is absent. May resume the computer unless no_wake is set. Not available on a macOS computer, which refuses it (reason unsupported_on_macos).',
        annotations: { destructiveHint: method === 'DELETE', idempotentHint: true },
        inputSchema: uploadArgs,
      },
      ({ computer_id, path, upload_id, no_wake }, extra) =>
        guarded(async () => {
          const id = session.resolve(computer_id);
          let value: unknown;
          try {
            value = await session.api
              .with(extra.signal)
              .json(method, P.computerAction(id, 'files/uploads'), {
                query: { path, upload_id, ...(no_wake ? { no_wake: '1' } : {}) },
              });
          } catch (err) {
            if (no_wake && err instanceof ConflictError && err.reason === 'unavailable') {
              const asleep = noWakeRefusal(err, id, 'upload staging was not accessed');
              if (asleep) return asleep;
            }
            throw err;
          }
          return method === 'GET' ? json(uploadProgress(value, path, upload_id)) : json(value);
        }),
    );
  }

  server.registerTool(
    'write_file',
    {
      title: 'Put a file into the guest',
      description:
        'Write a file inside the computer. Not available on a macOS computer, which refuses it (reason unsupported_on_macos). Paths must be absolute — the guest agent inherits whatever working directory it was started in, so a relative path resolves somewhere you did not name. By default the write goes straight to the path: a file already there is truncated as the upload starts, so a failed or cut-off write can leave only part of the new contents, and the old contents are gone. Pass overwrite: false to create the file only if nothing is there: a path that is taken is refused and that attempt writes nothing — retrying does not change that. With overwrite: false the contents are written beside the path and published only once complete, so incomplete contents never appear at it, though a failure while publishing or answering can leave the COMPLETE file there. After any error, read the path before retrying or overwriting, since what is there may be your own upload. When a partial file must never appear at the path, use overwrite: false or write_file_chunk. On a stopped computer this is a 400 that names no reason, which unlike other 400s clears: start_computer, then send it again. A refusal saying this computer\u2019s host cannot do a create-only write, and a 503 on one, mean nothing was sent — but neither means the path is free. overwrite: false is for Linux computers; a Windows computer refuses it. A suspended computer is resumed to take the write, which consumes running capacity, unless no_wake is set.',
      inputSchema: {
        ...idArg,
        path: absolutePath('path').describe(
          'Absolute path inside the guest, e.g. /home/user/Desktop/notes.txt.',
        ),
        content: z.string().describe('The file contents.'),
        encoding: z
          .enum(['utf8', 'base64'])
          .default('utf8')
          .describe('base64 for anything that is not text.'),
        overwrite: z
          .boolean()
          .default(true)
          .describe(
            'true (the default) writes straight to the path, truncating a file already there, so a failed write can leave a partial file. false creates the file only if nothing is there, publishes it only once complete, and refuses without writing anything when the path is taken.',
          ),
        no_wake: noWakeArg,
      },
    },
    ({ computer_id, path, content, encoding, overwrite, no_wake }, extra) =>
      guarded(async () => {
        const id = session.resolve(computer_id);
        // Node's base64 decoder is lenient: it drops characters outside the
        // alphabet and stops early on bad padding, without ever throwing. A
        // truncated or garbled payload would then write a short file and be
        // reported as a success — the file is there, it is wrong, and nothing
        // says so. Checked here so the answer is a refusal instead.
        if (encoding === 'base64' && !isBase64(content)) {
          return refused(
            `That is not valid base64, and decoding it would have written a corrupt ${path} while reporting success. Nothing was written. Re-encode the content, or send it with encoding: "utf8" if it is text.`,
          );
        }
        // The same failure the base64 check above refuses, reached down the
        // other branch: a write that lands and is wrong. Nothing on the utf8
        // path refused half a character — `Buffer.from(…, 'utf8')` substitutes
        // U+FFFD and says nothing — so the file was written with a replacement
        // character where the caller's text was, and the tool reported success.
        // `clipboardBody` has refused exactly this since it was written, on the
        // grounds that a write that succeeds with different text than was asked
        // for is worse than one that fails. A file is not a weaker case than a
        // clipboard; it is the more durable one.
        if (encoding === 'utf8' && P.hasUnpairedSurrogate(content)) {
          return refused(
            `That content has an unpaired surrogate in it — half of a character, usually from a string cut through the middle of an emoji. It is not valid UTF-8, so ${path} would have been written with a replacement character where your text was, and reported as a success. Nothing was written. Send the whole character, cut the text on a character boundary, or send the exact bytes with encoding: "base64".`,
          );
        }
        const bytes = new Uint8Array(
          Buffer.from(content, encoding === 'base64' ? 'base64' : 'utf8'),
        );
        let res: { path?: string; bytes?: number };
        try {
          res = await session.api.with(extra.signal).json<{ path?: string; bytes?: number }>(
            'PUT',
            P.computerAction(id, 'files'),
            // The path is a query parameter, and the URL builder encodes it. Doing
            // that matters more than it looks: `+` decodes to a space and `&`
            // ends the parameter, so an unencoded path with punctuation in it
            // writes a DIFFERENT file and nothing reports that, because the
            // platform never sees what was meant.
            //
            // `overwrite` is sent only to ask for create-only (OPL-4994). Absent
            // means replace on every platform version, so the default request
            // is the one this tool always sent.
            {
              query: {
                path,
                ...(overwrite ? {} : { overwrite: 'false' }),
                ...(no_wake ? { no_wake: '1' } : {}),
              },
              raw: bytes,
            },
          );
        } catch (err) {
          // A create-only upload's reasonless 409 is CreateOnlyConflictError
          // whether or not no_wake was sent, and claims nothing about the path
          // or the computer's state — the same answer the Python SDK gives.
          if (no_wake && !(err instanceof CreateOnlyConflictError)) {
            const asleep = noWakeRefusal(err, id, `nothing was written to ${path}`);
            if (asleep) return asleep;
          }
          // Only THIS attempt is known to have written nothing. A create-only
          // write whose earlier attempt lost its answer may have written the
          // file itself, and the retry then meets its own file here — so the
          // sentence must not tell a model to go elsewhere or overwrite blind.
          if (err instanceof FileExistsError) {
            return withErrorMetadata(
              refused(
                `${apiErrorMessage(err)}\n\nSomething is already at ${path}, and this attempt wrote ` +
                  'nothing: the file there is untouched by it. This does not clear by waiting, so do not ' +
                  'send the same call again. If an earlier attempt\u2019s outcome was unknown, the file may ' +
                  'be yours: read it and compare before choosing another path or overwriting. To replace ' +
                  'it on purpose, call write_file again with overwrite: true (or without overwrite).',
              ),
              err,
            );
          }
          // A create-only 409 with no usable reason — the body lost, empty, not
          // the platform's JSON, or JSON without a string `reason`. The Api
          // raises it as CreateOnlyConflictError so no caller resends it; the
          // words here claim nothing about the path, nor that this attempt
          // wrote nothing \u2014 without the platform's word, the 409 may come from
          // a hop that had already forwarded the write. Not apiErrorMessage:
          // the body's own text could say "already exists" without the
          // platform's `exists` reason.
          if (err instanceof CreateOnlyConflictError) {
            return withErrorMetadata(
              refused(
                `${err.message} (HTTP ${err.status})\n\nThis create-only write to ${path} was refused ` +
                  'as a conflict, reason unknown, and whether this attempt wrote anything is ' +
                  'unconfirmed. Do not send the same call again: it was not said to clear by waiting. ' +
                  'Read the path to see what is there before choosing another path or overwriting.',
              ),
              err,
            );
          }
          throw err;
        }
        // The platform's count, or none. Substituting the local length claimed
        // the whole upload landed when nothing said so; both SDKs answer
        // undefined/None here, and this says so in words (OPL-5522).
        if (typeof res.bytes !== 'number' || !Number.isFinite(res.bytes)) {
          return said(
            `Wrote ${res.path ?? path}. The platform answered without a byte count, so how many of the ${bytes.length} bytes sent were written is not confirmed; read_file can check.`,
            { ...res, bytes: null },
          );
        }
        return said(`Wrote ${res.bytes} bytes to ${res.path ?? path}.`, res);
      }),
  );

  server.registerTool(
    'read_file',
    {
      title: 'Get a file out of the guest',
      description:
        'Read a file from inside the computer. Not available on a macOS computer, which refuses it (reason unsupported_on_macos). On a stopped computer this is a 400 that names no reason, which unlike other 400s clears: start_computer, then send it again. Text comes back as text and images come back as images; anything else comes back base64. A large file comes back a window at a time rather than filling the conversation: `offset` says where the window starts, and the note under a truncated read gives the exact offset to pass next. There is no size a file can be that makes it unreadable this way — a 2 GB log is pages, not a refusal — but a file you want whole is still better pushed out of the guest than carried through a conversation, and the note says how. This reaches the guest agent to do it, so a suspended computer is resumed to answer and that resume consumes running capacity — it can even come back 402 — unless no_wake is set, which refuses instead. read_clipboard, by contrast, refuses a suspended computer rather than starting it.',
      inputSchema: {
        ...idArg,
        path: absolutePath('path'),
        offset: z
          .number()
          .int()
          .min(0)
          .max(Number.MAX_SAFE_INTEGER)
          .default(0)
          .describe(
            'Byte offset to start at. 0 is the beginning of the file. Each call returns a window from here, and the truncation note names the offset of the byte after the last one it returned — pass that to read on. Never assume a window covers what you asked for: read the offset out of the note rather than adding a fixed number.',
          ),
        no_wake: noWakeArg,
      },
      // Not readOnlyHint, for the reason cursor_position is not: the platform
      // marks `GET computers/:id/files` as spending, because reaching the guest
      // agent resumes a suspended computer and a resume consumes running capacity — its own
      // note says even reading a file out of an idle machine can come back 402.
      // The other two flags are set for the same reason, in opposite
      // directions: once readOnlyHint is false the spec defaults
      // destructiveHint to TRUE and idempotentHint to FALSE, and both defaults
      // are wrong here. Reading a log destroys nothing, and reading it twice is
      // reading it twice — a host that gates retry-of-a-timed-out-call on
      // idempotentHint would refuse to retry a plain file read.
      annotations: { destructiveHint: false, idempotentHint: true },
    },
    ({ computer_id, path, offset, no_wake }, extra) =>
      guarded(async () => {
        const id = session.resolve(computer_id);
        let file: Bytes;
        try {
          file = await session.api.with(extra.signal).bytes(
            'GET',
            P.computerAction(id, 'files'),
            {
              query: { path, ...(no_wake ? { no_wake: '1' } : {}) },
              // The window this tool asks the platform for, which is not the
              // same as the window it will return. It is the larger of the two
              // caps below — the most this tool could ever hand back — because
              // the content type that decides between them is not known until
              // the response arrives, and asking for the text window would clip
              // every raster image over 256 KiB into something that will not
              // decode. SVG and other non-raster `image/*` types are not
              // inlined as pictures, so they take the text cap — otherwise an
              // 8 MiB SVG would land in the conversation as text/base64.
              //
              // Asking for a window at all is what makes a large file reachable:
              // without a Range the platform serves whole files and refuses
              // anything past 64 MiB outright, so this tool's answer for a 2 GB
              // log used to be a 413 and a suggestion to go and use exec.
              headers: { Range: `bytes=${offset}-${windowEnd(offset)}` },
            },
            (contentType) =>
              isInlineImage(contentType) ? MAX_INLINE_IMAGE_BYTES : MAX_INLINE_BYTES,
          );
        } catch (err) {
          if (err instanceof RangeNotSatisfiableError)
            return withErrorMetadata(pastEnd(path, offset, err.size), err);
          if (no_wake) {
            const asleep = noWakeRefusal(err, id, `nothing was read from ${path}`);
            if (asleep) return asleep;
          }
          throw err;
        }

        const served = file.window;
        // A 206 promises a particular window, and only the requested start can
        // safely be used as this page. Trusting a contradictory Content-Range
        // can skip the gap before a later window or repeat a stale earlier one
        // forever. A 200 is different: an unmeasurable file may legitimately
        // ignore Range, and that case is diagnosed below without calling it a
        // served window.
        if (served && served.start !== offset) {
          return refused(
            `${path} was requested from offset ${offset}, but the platform served a window starting at offset ${served.start}. Refusing the mismatched 206 response because using it could skip or repeat file bytes; retry the read rather than continuing from this response.`,
          );
        }

        const start = served?.start ?? 0;
        const received = file.bytes;
        const receivedNext = start + received.length;
        const total = file.totalBytes;
        const size =
          total === undefined
            ? served
              ? 'an unknown number of'
              : `more than ${receivedNext}`
            : String(total);
        // `file.truncated` is about this response body; `more` is about the
        // file. They stopped being the same question when the Range arrived: a
        // 9 MiB image comes back as a complete 8 MiB window that was never
        // truncated, and so does a window the platform trimmed. On a 206 the
        // end of the file comes from the Content-Range and nowhere else.
        const more =
          total === undefined ? served !== undefined || file.truncated : receivedNext < total;
        // Everything, rather than a part of it. Kept apart from `more` because
        // a read that began at an offset holds only a part of the file even
        // when it read that part to the end — which is what the image branch
        // has to refuse and what the header line has to say.
        const whole = start === 0 && !more;
        // The platform did not serve a window: either it said outright that it
        // cannot (`Accept-Ranges: none`, a file whose length the guest cannot
        // measure) or a hop dropped the status on the way. Either way these
        // bytes are the head of the file and an offset means nothing here.
        const unranged = !file.window;
        // And the caller asked for one, so what came back is not what was asked
        // for. This is the half that has to be said even when nothing was
        // truncated: a short /proc file read at offset 5000 arrives whole and
        // reads as a clean answer, and it is a different stretch of bytes from
        // the one that was requested.
        const misled = unranged && offset > 0;

        if (isInlineImage(file.contentType)) {
          // A window of an image is not an image, so this stays a refusal. Two
          // ways to be holding one, and they are different mistakes: a picture
          // too big to put in a conversation, and a picture somebody asked for
          // the middle of. Only the first is about the cap, and telling a caller
          // who passed an offset that their 40 KB icon is over an 8 MiB limit
          // would be a wrong answer wearing a real number.
          if (start > 0) {
            return refused(
              `${path} is a ${file.contentType} and this read started at offset ${start}, so what came back is a slice out of the middle of it. A slice of a PNG is not a picture, and nothing was decoded as one. Read it with offset: 0 to get the image itself — the file is ${size} bytes, and anything over ${MAX_INLINE_IMAGE_BYTES} is refused there too, with what to do about it.`,
            );
          }
          // A wildcard total says only that this is a window, never that the
          // window is the whole image. Even a short body that fitted under the
          // cap is therefore not safe to decode, and its unknown size is not
          // evidence that it exceeded the cap either.
          if (served && total === undefined) {
            return refused(
              `${path} arrived as a partial ${file.contentType} response whose total size is unknown. A window of an image is not a picture, so nothing was decoded as one. Read it again from offset: 0 through an endpoint that reports the full size, or push the original out of the guest with exec "curl -T ${shellQuote(path)} <your-upload-url>".`,
            );
          }
          // The refusal now knows the file's real length, off the window's
          // Content-Range, where it could only say "more than" before — and it
          // no longer reads as though the bytes themselves were out of reach.
          if (more) {
            return refused(
              `${path} is a ${file.contentType} of ${size} bytes, over the ${MAX_INLINE_IMAGE_BYTES}-byte inline limit. It was not read into the conversation, because an image cannot be truncated and one this size would end it. The file is not out of reach — read_file serves a window of any file at any offset — but a window of a PNG is not a picture, so shrink it in the guest and read that: exec "convert ${shellQuote(path)} -resize 1280x ${shellQuote(`${path}.small.png`)}". To keep the original, push it out of the guest with exec "curl -T ${shellQuote(path)} <your-upload-url>".`,
            );
          }
          if (received.length === 0) {
            return refused(
              `${path} came back as an empty ${file.contentType} file. Nothing was returned as an image because zero bytes cannot be decoded as one.`,
            );
          }
          // A picture that arrived whole because the offset was ignored is
          // still a picture, so it goes back — but unremarked it reads as the
          // window that was asked for, and the next offset would be ignored
          // just the same. The caption is the only place that can say so.
          const caption = misled
            ? `${path} (${size} bytes) — the offset was ignored: this file cannot be read from one, so these are its first bytes and not the ${offset} you asked from.`
            : `${path} (${size} bytes)`;
          return image(received, file.contentType, caption);
        }

        // Do not advance into the middle of a UTF-8 character. If the cap cut
        // a valid text prefix after the leading bytes of its final character,
        // leave those few bytes for the next page. Binary content is preserved
        // exactly: utf8Page only trims when everything before that incomplete
        // tail is itself valid UTF-8.
        const kept = more ? utf8Page(received) : received;
        const next = start + kept.length;

        const note =
          unranged && (more || misled)
            ? `\n\n[${ignoredOffset(path, file, offset, next, total, more)}]`
            : more
              ? `\n\n[${continuation(path, start, next, total)}]`
              : '';
        const where = whole
          ? `${size} bytes`
          : kept.length === 0
            ? `empty window at offset ${start} of ${size}`
            : `bytes ${start}-${next - 1} of ${size}`;
        const decoded = decodeUtf8(kept);
        if (decoded === undefined) {
          return text(
            `${path} is not text (${where}, ${file.contentType}). Base64:\n\n` +
              Buffer.from(kept).toString('base64') +
              note,
          );
        }
        return text(`${path} (${where}):\n\n${decoded}${note}`);
      }),
  );
};

/**
 * The last byte of the window a read asks for, saturated rather than wrapped.
 *
 * `offset` is bounded only by the largest integer JavaScript counts exactly, so
 * adding the window to it can leave that range — and a last-byte-pos that has
 * gone imprecise names a byte nobody meant. Clamping keeps the header a
 * well-formed range whose end is at worst past the end of the file, which the
 * platform trims to the file rather than refusing.
 */
function windowEnd(offset: number): number {
  return Math.min(offset + MAX_WINDOW_BYTES - 1, Number.MAX_SAFE_INTEGER);
}

/**
 * What to say when the platform answers 416: the offset named no byte.
 *
 * The mistake a model paging an unmeasured file will actually make, and the one
 * refusal on this route that carries its own fix — the response's Content-Range
 * gives the file's real length, so the answer can name the offset that would
 * have worked instead of leaving another guess to be made.
 *
 * An empty file is the odd case underneath it. A Range against zero bytes is
 * unsatisfiable by the letter of RFC 9110, and the platform says so, but
 * `read_file /tmp/empty` asking for the beginning of a file that has no
 * beginning is not a mistake anybody made — it is a real read of a real file
 * that happens to have nothing in it, and it was a plain answer before this
 * tool started sending a Range. It stays one.
 */
function pastEnd(path: string, offset: number, size: number | undefined): CallToolResult {
  if (size === 0) {
    return offset === 0
      ? text(`${path} (0 bytes): the file is empty.`)
      : refused(`${path} is empty, so offset ${offset} names nothing in it.`);
  }
  if (size === undefined) {
    return refused(
      `${path} has no byte at offset ${offset}, and the platform did not say how long it is. Read from offset 0 to find out how far it goes.`,
    );
  }
  return refused(
    `offset ${offset} is past the end of ${path}, which is ${size} bytes. Its last byte is at offset ${size - 1}; read_file with offset: 0 starts again from the beginning.`,
  );
}

/**
 * How much of what came back, said the same way by both notes below.
 */
function shown(next: number, start: number, total: number | undefined): string {
  const of = total === undefined ? 'an unknown number of' : String(total);
  return `showed ${next - start} of ${of} bytes${start ? `, starting at offset ${start}` : ''}`;
}

/**
 * The note under a read that did not reach the end of the file.
 *
 * It names this tool as the way past this tool, which is the whole of what
 * changed here: the note used to say `read_file has no offset and always starts
 * at the beginning`, and sent the reader to `exec "tail -c +N | head -c M"` —
 * a shell in the guest, an agent-side 16 MiB ceiling, and an off-by-one on
 * `tail`'s one-based count, all to read the next 256 KiB of a file.
 */
function continuation(
  path: string,
  start: number,
  next: number,
  total: number | undefined,
): string {
  const pieces =
    total === undefined ? 'many' : String(Math.ceil((total - next) / MAX_INLINE_BYTES));
  return (
    `truncated: ${shown(next, start, total)}. To read on, call read_file again with ` +
    `offset: ${next} — that is where this window stopped, and a window is allowed to be ` +
    `shorter than the one asked for, so it is not always where you would have counted to. ` +
    `Covering the rest would take about ${pieces} more reads; if you want the whole file rather ` +
    `than a part of it, push it out of the guest instead of through this conversation, ` +
    `e.g. exec "curl -T ${shellQuote(path)} <your-upload-url>".`
  );
}

/**
 * The note under a read whose Range the platform did not serve.
 *
 * A file whose length the guest cannot measure — a `/proc` entry — has no byte
 * positions to name, so the platform ignores the header and sends the file from
 * the start with a `200`. Two things go wrong if that is left unsaid, and they
 * are different enough to need separate sentences: bytes the caller asked for at
 * an offset are not the bytes it got, and there is no offset that would have
 * worked, so an answer that reads like an ordinary truncation sends a paging
 * loop round to ask for the same bytes forever.
 *
 * This is the one place the exec workaround survives, and it earns its keep
 * here: `tail -c +N` is the only thing that can start part-way into a file this
 * route will only ever hand over whole.
 */
function ignoredOffset(
  path: string,
  file: Bytes,
  offset: number,
  next: number,
  total: number | undefined,
  more: boolean,
): string {
  const head = more
    ? `truncated: ${shown(next, 0, total)}`
    : `read whole: ${next} bytes, which is all of ${path}`;
  const why = file.unrangeable
    ? `${path} has no length the guest can report — a /proc entry, say — so the platform served it from the start and ignored the offset`
    : `the platform answered with the whole file rather than a window, so it ignored the offset`;
  const what =
    offset > 0
      ? `these bytes are the START of ${path}, not the ${offset} you asked from`
      : 'an offset would be ignored the same way, so this file cannot be paged';
  const onward = more
    ? `Read on with exec "tail -c +${next + 1} ${shellQuote(path)} | head -c ${MAX_INLINE_BYTES}" instead — tail counts from one, which is why that number is one past the last byte shown.`
    : `Nothing is missing from this answer. To read part of a file like this rather than all of it, use exec "tail -c +N ${shellQuote(path)} | head -c M" — tail counts from one, so N is your offset plus one.`;
  return `${head}. ${why} — ${what}. ${onward}`;
}

/**
 * Whether a string is base64 the decoder will not silently repair.
 *
 * Drawn to match what Node actually decodes correctly, not to a stricter idea
 * of the format: padding is optional, and the base64url alphabet decodes to the
 * same bytes as the standard one, so refusing either would reject content that
 * used to be written byte-perfectly — with a message claiming it was corrupt.
 * Whitespace is tolerated too; models wrap long payloads, and a newline every
 * 76 characters is what most encoders emit.
 *
 * What is left is the part that genuinely cannot be decoded: a character
 * outside both alphabets, or a length of 4n+1, which is not a whole number of
 * bytes in any padding convention.
 */
function isBase64(s: string): boolean {
  const compact = s.replace(/\s+/g, '');
  if (!compact) return true;
  if (!/^[A-Za-z0-9+/\-_]*={0,2}$/.test(compact)) return false;
  return compact.replace(/=+$/, '').length % 4 !== 1;
}

/** Quote one guest path as a single POSIX-shell argument. */
function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

/** How many bytes a UTF-8 lead promises, or 1 if it is not a multi-byte lead. */
function utf8Expected(first: number): number {
  return first >= 0xc2 && first <= 0xdf
    ? 2
    : first >= 0xe0 && first <= 0xef
      ? 3
      : first >= 0xf0 && first <= 0xf4
        ? 4
        : 1;
}

/**
 * Start of a genuinely incomplete multi-byte sequence at the tail, if any.
 *
 * Walks back over continuation bytes to the lead. Accepts only a valid lead
 * whose remaining bytes are all continuations and whose length is short of
 * what that lead promised — not "any 1–3 octets that make the prefix decode".
 */
function incompleteUtf8Lead(bytes: Uint8Array): number | undefined {
  if (bytes.length === 0) return undefined;
  let lead = bytes.length - 1;
  while (lead > 0 && bytes[lead] >= 0x80 && bytes[lead] <= 0xbf) lead--;
  const expected = utf8Expected(bytes[lead]);
  const present = bytes.length - lead;
  if (expected <= 1 || present >= expected) return undefined;
  return lead;
}

/** UTF-8 if it is UTF-8, and undefined if it plainly is not. */
function decodeUtf8(bytes: Uint8Array): string | undefined {
  // A NUL is legal UTF-8 and is never in a file anybody meant to read as text.
  if (bytes.includes(0)) return undefined;
  // Each file window is decoded independently. Preserve U+FEFF when it happens
  // to be the first character in this window: at a nonzero offset it cannot be
  // a transport marker, and at offset zero it is still a valid character the
  // caller asked us to return byte-for-byte.
  const fatal = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  try {
    return fatal.decode(bytes);
  } catch {
    // utf8Page already leaves a split character for the next page when it
    // can. At EOF, or on a tiny page containing only part of one character,
    // keep the exact bytes as base64 instead of inventing replacement text.
    return undefined;
  }
}

/** Leave an incomplete final UTF-8 character for the next byte window. */
function utf8Page(bytes: Uint8Array): Uint8Array {
  if (bytes.length === 0) return bytes;
  const lead = incompleteUtf8Lead(bytes);
  // Never return an empty page with the same continuation offset. This can
  // only happen for an unusually tiny partial response, not at the normal cap.
  if (lead === undefined || lead === 0) return bytes;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, lead));
    return bytes.subarray(0, lead);
  } catch {
    return bytes;
  }
}

/**
 * The two output fields every exec route now carries, and what each is called
 * once it is bytes again (OPL-4542).
 *
 * The platform sends command output as `stdout_b64` and `stderr_b64`, always
 * base64 and never conditionally. It used to send `stdout` and `stderr` as JSON
 * strings, so any byte that was not valid UTF-8 arrived as U+FFFD with no way
 * back — and the case that reaches an ordinary caller is not a binary artifact
 * but a plain text log: a poll is cut at 1 MiB on a BYTE offset, so a multi-byte
 * character straddling the cut was destroyed in both halves. The field was
 * renamed rather than given an `encoding` discriminator precisely so that a
 * client which had not been updated fails on a missing field instead of quietly
 * reporting every command's output as empty.
 *
 * `stdout_offset` and `stderr_offset` kept their names and count DECODED bytes.
 * Nothing here has to move a cursor by them — the guest holds the cursor and
 * exec_poll sends no offset — so they pass through untouched, still describing
 * the bytes this server hands over rather than the base64 it was given.
 */
const EXEC_STREAMS: Record<string, { name: string; truncated: string }> = {
  stdout_b64: { name: 'stdout', truncated: 'out_truncated' },
  stderr_b64: { name: 'stderr', truncated: 'err_truncated' },
};

/**
 * What this server puts in front of a model: text when the bytes are text, and
 * base64 when they are not.
 *
 * An SDK ought to expose `bytes` and let its caller decide, because decoding to
 * a string at the library boundary reintroduces exactly the corruption the
 * rename removed. That is right, and it is not available here: a tool result is
 * JSON in a conversation, so there is no `bytes` to hand over and a model cannot
 * read one. The surface that keeps the guarantee instead is read_file's, already
 * established one tool along — text comes back as text, and anything that is not
 * text keeps its base64 field rather than being decoded into replacement
 * characters. So a model reading `stdout` knows it is reading what the command
 * wrote, and one reading `stdout_b64` knows the bytes are not text and that
 * nothing was lost on the way to telling it so.
 */
type ExecStream =
  | { kind: 'text'; text: string; head: Uint8Array; tail: Uint8Array }
  | { kind: 'bytes' }
  | { kind: 'undecodable' };

const NO_BYTES = new Uint8Array(0);

/**
 * How many bytes at the start finish a character an earlier read cut in half.
 *
 * A UTF-8 stream never begins with a continuation byte, so leading ones in a
 * chunk that follows another chunk are the remainder of a split character and
 * nothing else. At most three, which is the most a character can owe; a run
 * longer than that is not a split character, and leaving the extras in place
 * makes the decode below fail and the whole chunk stay base64 — which is the
 * right answer for output that was never text.
 */
function orphanUtf8Tail(bytes: Uint8Array): number {
  let n = 0;
  while (n < bytes.length && n < 3 && bytes[n] >= 0x80 && bytes[n] <= 0xbf) n++;
  return n;
}

/**
 * One output field, decoded — with the character halves the chunking cut off.
 *
 * `continued` and `continues` are what make a partial character at either end a
 * casualty of the cut rather than proof the command wrote bytes. A whole stream
 * that ends mid-character IS binary and stays base64; a 1 MiB poll that does is
 * a text log the guest sliced on a byte boundary, and the missing half arrives
 * on the next poll.
 */
function decodeExecStream(
  raw: string,
  continued: boolean,
  offset: unknown,
  continues: boolean,
): ExecStream {
  // Node's base64 decoder drops what it does not recognise, so a field that is
  // not base64 would decode to a shorter, plausible-looking string. It cannot
  // happen against a platform that always encodes; if it does, it is not output
  // and must not be presented as any.
  if (!isBase64(raw)) return { kind: 'undecodable' };
  const bytes = new Uint8Array(Buffer.from(raw, 'base64'));
  // Whether anything actually precedes these bytes. The route says only whether
  // anything CAN — a cursor read may follow an earlier one — and the FIRST poll
  // of a pid is a cursor read that nothing precedes, where stripping leading
  // bytes would delete output the command really wrote and explain it with a cut
  // that never happened. The offset settles it: it counts decoded bytes and
  // names the end of this chunk, so the chunk began at `offset - length`. A
  // chunk that begins at zero is the head of the stream. Absent or not a number,
  // the route's answer stands; a start that does not come out positive is read
  // as the head of the stream, which strips nothing and at worst leaves a
  // genuine split character in the base64.
  const mid =
    continued &&
    (typeof offset !== 'number' || !Number.isFinite(offset) || offset - bytes.length > 0);
  const start = mid ? orphanUtf8Tail(bytes) : 0;
  const rest = bytes.subarray(start);
  const lead = continues ? incompleteUtf8Lead(rest) : undefined;
  const middle = lead === undefined ? rest : rest.subarray(0, lead);
  // A NUL is legal UTF-8 and is never in output anybody meant to read as text —
  // the same line `decodeUtf8` draws for a file, drawn here for a stream.
  if (middle.includes(0)) return { kind: 'bytes' };
  try {
    const tail = lead === undefined ? NO_BYTES : rest.subarray(lead);
    return {
      kind: 'text',
      // U+FFFD where the chunk was cut, and only there — one marker for one
      // character, on the side that lost it, so text concatenated across polls
      // has the character missing rather than nothing at all to say a character
      // was. This is not the corruption the rename removed: those bytes were
      // consumed and gone, while these are named in hex beside the text and
      // arrive whole on the next read. read_file marks a cut file the same way.
      text:
        new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(middle) +
        (tail.length ? '\ufffd' : ''),
      head: bytes.subarray(0, start),
      tail,
    };
  } catch {
    return { kind: 'bytes' };
  }
}

/** `e2 80` — a few bytes named exactly, for a note about the ones not shown. */
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex').replace(/../g, '$& ').trim();

/**
 * An exec answer with its output decoded, and the sentences that go above it.
 *
 * `continued` is whether bytes may precede this chunk — true for the two routes
 * that read a cursor an earlier poll may already have moved, false for the two
 * that answer a command's output from its beginning.
 */
function decodeExec(res: unknown, continued: boolean): { body: unknown; note: string } {
  if (!res || typeof res !== 'object' || Array.isArray(res)) return { body: res, note: '' };
  const source = res as Record<string, unknown>;
  // Whether more of a stream can still arrive: the command has not exited, the
  // guest says it is holding more, the deadline passed while it was still
  // printing, or the guest agent's 16 MiB capture cap cut this one short. The
  // timeout belongs here for the reason execSummary says one line down — the
  // command is still running inside the guest, so a character its last chunk
  // cut in half is a cut and not evidence that a build log is binary. `more` is one flag for both streams on the poll routes —
  // the platform ORs them — while the truncation flags are per stream, which is
  // why this is asked per field rather than once.
  const flowing = source.more === true || source.running === true || source.timed_out === true;
  // Names a `_b64` field on this response will claim. A daemon sending both —
  // one mid-rollout, or an older self-hosted one — would otherwise decide which
  // wins by JSON key order, and a `stdout` that came later would quietly replace
  // the decoded bytes with the U+FFFD-bearing string this whole change exists to
  // stop reading. The base64 field is the authoritative one; its plain twin is
  // dropped rather than raced.
  const claimed = new Set(
    Object.entries(EXEC_STREAMS)
      .filter(([key]) => typeof source[key] === 'string')
      .map(([, field]) => field.name),
  );
  const body: Record<string, unknown> = {};
  const notes: string[] = [];
  for (const [key, value] of Object.entries(source)) {
    // Only the accepted launch can bind stable identity to this command.
    // A reusable PID poll (or kill) cannot reconstruct that association.
    if (key === 'execution_id' || key === 'result_id') continue;
    if (claimed.has(key)) continue;
    const field = EXEC_STREAMS[key];
    if (field === undefined || typeof value !== 'string') {
      body[key] = value;
      continue;
    }
    const { name, truncated } = field;
    const stream = decodeExecStream(
      value,
      continued,
      source[`${name}_offset`],
      flowing || source[truncated] === true,
    );
    if (stream.kind !== 'text') {
      // Left under the name it arrived with, which is the whole signal: the
      // field says base64, so a reader knows to decode it and knows the bytes
      // are exactly what the command wrote.
      body[key] = value;
      notes.push(
        stream.kind === 'bytes'
          ? `${name} is not text, so it is left as \`${key}\` — base64 of the bytes the command wrote, unchanged.`
          : `${key} did not decode as base64 and is left exactly as it arrived. Treat it as unread output rather than as ${name}.`,
      );
      continue;
    }
    body[name] = stream.text;
    if (stream.head.length > 0) {
      notes.push(
        `${name} began with ${stream.head.length} byte(s) (hex ${hex(stream.head)}) finishing a character an earlier read cut in half; they are not in \`${name}\` below.`,
      );
    }
    if (stream.tail.length > 0) {
      notes.push(
        `${name} stops ${stream.tail.length} byte(s) (hex ${hex(stream.tail)}) into a character this chunk cut in half; the \u{fffd} in \`${name}\` below stands in their place, and the rest of the character starts the next read.`,
      );
    }
  }
  return { body, note: notes.length > 0 ? `\n\n${notes.join('\n')}` : '' };
}

/**
 * The sentence that keeps empty streams from reading as a quiet command.
 *
 * Any value counts, including one this version does not name and one that is
 * not text: the field exists only to say the output is not there, and leaving
 * a model to infer that from two empty strings is the mistake it prevents.
 */
function unavailableNote(res: unknown): string {
  if (!res || typeof res !== 'object' || Array.isArray(res)) return '';
  const why = (res as Record<string, unknown>).output_unavailable;
  if (why == null || why === '') return '';
  return `\n\nThis command's output cannot be read (output_unavailable: ${JSON.stringify(why)}): stdout and stderr are empty because nothing was returned, not because it printed nothing, and later polls will not return it either. Its running state and exit code are still reported. Losing the output did not undo the command, so do not run it again to recover the output: that repeats whatever it did, and while it is still running starts a second copy beside it. Inspect what it changed inside the computer instead, and start it again only once repeating it is known to be safe.`;
}

/**
 * The sentence that keeps a cut command line from reading as the whole one.
 *
 * Read as a caveat: `true`, `1` and their text forms say it was cut, `false`,
 * `0`, absent and null say nothing, and any other value is itself a reason to
 * doubt the command line beside it, so it is said too.
 */
function commandNote(res: unknown): string {
  if (!res || typeof res !== 'object' || Array.isArray(res)) return '';
  const cut = (res as Record<string, unknown>).command_truncated;
  if (cut == null || cut === false || cut === 0) return '';
  if (typeof cut === 'string' && ['false', '0'].includes(cut.trim().toLowerCase())) return '';
  return '\n\n`command` is only the first part of this command line (command_truncated): the platform kept at most its first 1 KiB across a restart of the service on the computer\u2019s host. Do not run it as written; it is not the whole command.';
}

/**
 * A poll refused with a bare 409, reworded so it is neither a retry loop nor a
 * reason to stop watching.
 *
 * On this route that is a command a restarted host service recovered, whose
 * state the guest agent has not confirmed for five minutes. The general
 * advice for an unclassified 409, never to send it again unchanged, would have
 * a model abandon a command whose exit a later poll still reports. Only a 409
 * that carries neither a reason nor a code is reworded; exec_kill keeps the
 * general advice, because its refusal of a running recovered command holds for
 * as long as the command runs.
 */
async function pollGuarded(fn: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await fn();
  } catch (err) {
    if (
      err instanceof APIError &&
      err.status === 409 &&
      err.reason === undefined &&
      err.code === undefined
    ) {
      return failed(
        err,
        true,
        'the platform did not classify this, so do not poll again in a loop. For a command that was already running when the service on the computer\u2019s host restarted, it means the guest agent has not confirmed the command\u2019s state for five minutes: check that the computer is healthy, and a later poll answers again once the agent does or the command exits',
      );
    }
    return failed(err);
  }
}

/** The one line a model needs off an exec result, before the JSON. */
function execSummary(res: Record<string, unknown>): string {
  const bits: string[] = [];
  if (res.running) bits.push('still running');
  // `!= null` and not `!== undefined`: null is the natural JSON encoding of "no
  // exit code yet" for a command that was killed or timed out, and it printed
  // straight through as the line "exit null".
  else if (res.exit_code != null) bits.push(`exit ${res.exit_code}`);
  if (res.timed_out) {
    bits.push(
      'TIMED OUT — the original command is still running inside the guest; the timeout did not kill it. ' +
        "Do not rerun it to recover this foreground run's output: a new exec starts another command and may repeat its effects. " +
        'Inspect the existing process and any effects it may already have had before deliberately starting a new execution. ' +
        'For future long-running commands, use background: true from the start',
    );
  }
  // Named per stream, because the flags are per stream (OPL-4542). Reading only
  // `out_truncated` left a command whose STDERR hit the cap reporting a clean
  // `exit 0` — the shape this sentence exists to prevent.
  const cut = [res.out_truncated ? 'STDOUT' : '', res.err_truncated ? 'STDERR' : ''].filter(
    Boolean,
  );
  if (cut.length > 0) {
    bits.push(
      `${cut.join(' AND ')} TRUNCATED at the output cap (16 MiB per stream, 4 MiB on macOS) — the exit code is not the signal here, the flag is`,
    );
  }
  if (res.killed) bits.push('killed');
  return bits.length ? bits.join('; ') : 'done';
}

function uploadProgress(value: unknown, path: string, uploadId: string) {
  const p = value as {
    path?: string;
    upload_id?: string;
    offset?: number;
    size?: number;
    complete?: boolean;
  } | null;
  if (
    !p ||
    p.path !== path ||
    p.upload_id !== uploadId ||
    !Number.isSafeInteger(p.offset) ||
    !Number.isSafeInteger(p.size) ||
    p.size! < 0 ||
    p.size! > 2147483648 ||
    p.offset! < 0 ||
    p.offset! > p.size! ||
    typeof p.complete !== 'boolean' ||
    (p.complete && p.offset !== p.size)
  )
    throw new Error('Invalid upload status returned; completion is unconfirmed.');
  return p;
}
