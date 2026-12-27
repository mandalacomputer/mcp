---
name: mandala-computer
description: Drive a Mandala Computer — a real Linux desktop in the cloud the agent can see and click — through the `mandala` MCP server. Use when a task needs a GUI, a browser session, a display, or a machine that is not this one; when the user says "mandala", "cloud desktop", "computer use", "spin up a computer", "open it in a real browser"; or before the first create_computer / screenshot / run_agent call of a session.
---

# Driving a Mandala Computer

The `mandala` MCP server exposes desktop tools, each described well enough to
call from its own text. It covers every API operation but five, which are left
out on purpose because each would put a credential in a model's context: minting
and revoking API keys, and the three browser-connection routes, whose raw
capability the SDKs' browser drivers keep to themselves. This skill is the part the
tools cannot say for themselves: when a computer is the right answer, what it
costs, and which of the tools to reach for so a task does not become a
screenshot per step.

## Is a computer the right tool?

Reach for one when the work needs a **display**: a web app with no API, a
browser session that has to be logged in and clicked through, a desktop
application, a file that has to be seen rendered, or a machine that must not be
this one — untrusted code, a clean OS, a second network position.

Use local execution when a shell command needs no remote desktop or isolated
environment. A running Mandala computer consumes running capacity. On a plan,
runtime and individual exec calls do not add a charge to the monthly
subscription; on pay as you go, running time is charged from the credit balance.
AI-credit usage is charged separately. Use `exec` when the task belongs on the remote computer.

## Setup, once

The plugin starts a local stdio server. The user can sign in once through the
TypeScript CLI (`mandala-computer` on npm, requiring Node 22 or newer) and use
the saved credentials. MCP itself supports Node 20.3 or newer with an existing
saved profile or an environment key:

```sh
npm install -g mandala-computer
mandala login
claude mcp add mandala -- npx -y mandala-computer-mcp
```

The TypeScript CLI alone implements `mandala login`; the Python distribution's
command is `mandala-py`, which has no `login`. Browser approval is a user action. Do not
use model tools to approve devices, receive device secrets, or write the
credential file.

Local stdio selects `--profile`, then `MANDALA_PROFILE`, then the default in
`~/.mandala/credentials.json`. Profile names are case-sensitive. For example,
`mandala login --profile Work --workspace Research` saves a workspace profile;
add `--profile Work` after `mandala-computer-mcp` to use it. An explicit API key
or nonempty `MANDALA_API_KEY` wins over profile selection without accessing the
store. Whitespace-only environment keys are absent; empty explicit keys fail.

The saved store needs a current-owner real directory with mode `0700` and an
owned regular `0600` file with exactly one link. Symlinks, hardlinks, malformed
files and unsafe protection fail at startup. Verified POSIX file protection is
required; Windows users can use explicit/environment keys. Base overrides must
match the saved profile's complete canonical API base, including its path and
port. A session keeps its chosen key/base until restarted.

- `MANDALA_API_KEY` — optional API key from **Settings → Credentials → API
  keys** at https://app.mandala.computer. Treat it as a password. It may cover the account
  or only one workspace, which is why a 404 below is not always what it looks like.
- `MANDALA_MODEL_KEY` — optional Anthropic or OpenAI key, enabling `run_agent`,
  `start_agent_run` and `run_agent_chat` when filters permit them. The platform
  stores no copy and model work is billed to that key. It is separate from the
  saved Mandala API credentials. Without it `run_agent_chat` is not registered,
  and `run_agent` and `start_agent_run` are registered only when the account's
  AI credits can pay for a run (checked once at startup); then they run on
  those credits. The reads of runs and threads need neither.

If startup fails, read the local error and ask the user to correct the named
profile/protection setting, run the TypeScript `mandala login` command, or set
`MANDALA_API_KEY`. Invalid filters also prevent startup. Do not work around an
unavailable server with `exec` or a browser. Revoke a device-named API key in
**Settings → Credentials → API keys** when it is no longer needed. A revoked key
causes an ordinary refusal; MCP never logs in, changes profiles, rereads the
file, or replays the refused action. The user can explicitly log in again and
restart.

Optional configuration:

- `MANDALA_BASE_URL` — a platform other than the default
  `https://app.mandala.computer/api/v1`: a self-hosted install, or staging.
- `MANDALA_COMPUTER_ID` — bind one machine at startup, so `use_computer` is
  never needed and every call may leave `computer_id` out.
- `MANDALA_NO_LIFECYCLE=1` (or `true`, `yes`, `on`) — withholds every tool that makes a computer or
  destroys one: `create_computer`, `clone_computer`, `clone_snapshot`,
  `delete_computer`, `delete_snapshot`. If you were sent here to create a
  computer and `create_computer` is absent, this or the filters below may be
  deliberate. Say that the needed capability is unavailable.
- `MANDALA_READ_ONLY=1` — register only tools with `readOnlyHint: true`.
  Like `MANDALA_NO_LIFECYCLE`, accepts `1`, `true`, `yes`, `on` or `0`,
  `false`, `no`, `off`; whitespace and letter case are ignored. Empty or
  unset means off; unknown values fail at startup. Reads that can resume and
  consume running capacity, including `read_file` and `cursor_position`, are withheld.
  Mixed tools such as `wait_for_computer` and `snapshot_schedule` are also
  withheld. `screenshot`, `read_clipboard` and `list_windows` keep the hint.
- `MANDALA_TAGS=input,guest` — select a union of lowercase tool tags:
  `account`, `activities`, `agent`, `artifacts`, `computers`, `credential_gateway`, `events`,
  `executions`, `files`, `guest`, `input`, `lifecycle`, `public_urls`, `results`, `secrets`,
  `signals`, `snapshots`, `ssh`, `templates`, `usage`, `webhooks`.
  Entries are comma-separated, trimmed and deduplicated; empty entries are
  ignored, and empty or unset means unfiltered. Unknown tags, including
  uppercase names, fail at startup and name the valid set. `files` means
  `list_directory`, `read_file`, `write_file`, `write_file_chunk`, `get_file_upload`, `cancel_file_upload`, `wait_for_file_change`; the last also belongs to
  `events`. `guest` covers execution, windows, clipboard and URL tools;
  `input` includes screenshots and waits. `templates` includes listing and
  builds. See the README's Tool filters table for the full inventory.

Filters intersect: tags cannot restore a tool withheld by read-only,
`MANDALA_NO_LIFECYCLE`, or a missing model key. A connected server may have
far fewer tools than this skill names (`agent` plus read-only keeps only the
four reads of runs and threads). `files` plus read-only exposes
only `list_directory`. `run_agent_chat` needs the caller's model key, and
`run_agent` and `start_agent_run` need that key or AI credits that can pay, and
lifecycle disabled alone does not withhold them. Check the actual
tool list before following any workflow below; use only tools that are
present. If the task requires a withheld tool, explain the limitation instead
of trying another route to the same action. `use_computer` is not read-only:
pass `computer_id` explicitly when it is absent, or use the stdio startup
binding. If shutdown tools are withheld, report the computer's state instead
of attempting the cleanup recipe below.

### The two ways it gets installed

**stdio**, which is what the plugin does, and what any client that can spawn a
subprocess should do — one server per client, holding the key from its own
saved profile or environment:

```sh
claude mcp add mandala -- npx -y mandala-computer-mcp
```

**HTTP**, for a caller that cannot spawn a subprocess — claude.ai, a phone, a
shared team endpoint. One server, many callers, and it holds no credential of
its own: each caller sends their own key as a bearer token.

```sh
# whoever runs it, once
MANDALA_ALLOWED_HOSTS=mcp.example.com npx mandala-computer-mcp --http --port 3000

# each caller
claude mcp add --transport http mandala https://mcp.example.com/mcp \
  --header "Authorization: Bearer com_…"
```

HTTP never loads the local credential store and ignores `MANDALA_API_KEY`,
`MANDALA_PROFILE` and `--profile`. Over HTTP it also ignores `MANDALA_MODEL_KEY`
and `MANDALA_COMPUTER_ID`, rather than lending the operator's model-provider key and the operator's machine to
everyone who connects. A caller who wants `run_agent` there sends their own
Anthropic or OpenAI key as an `X-Model-Key` header, and the three tools that start a run are registered for
that session only if they did and the filters permit it. Without that header,
`run_agent` and `start_agent_run` are registered when the caller's own account's AI credits can
pay, checked when the session starts.

The endpoint at `https://app.mandala.computer/mcp` is this HTTP server, hosted:
nothing to install, and it signs in through the browser with OAuth rather than a
key (`claude mcp add --transport http mandala https://app.mandala.computer/mcp`).

## The shape of a session

```
create_computer(size="large")          one call: built, booted, and bound to this session
wait_for_computer(until="guest")       "running" is the VM; "guest" is the desktop answering
… the work …
suspend_computer()  or  stop_computer()   ALWAYS, before you say you are done
```

1. **Prefer a computer that already exists.** `list_computers` first. A
   suspended machine resumes with `start_computer` in about a second, keeps its
   windows and logins, and creates nothing new to pay for. Bind it with
   `use_computer`; every later call then leaves `computer_id` out.
2. **Create with a named `size`** from `list_sizes`. Those shapes are kept
   pre-booted and answer in seconds; a custom cpu/ram/disk shape boots cold.
   Send `size` alone or the explicit fields alone, never both. `create_computer`
   binds the new machine to the session for you.
3. **Wait for the guest, not for "running".** `wait_for_computer` with
   `until="guest"` before the first `screenshot`, `exec` or `open_url`. A
   screenshot of a boot screen is not a failure, it is impatience.
4. **Do the work** — see the next two sections.
5. **Release running capacity when finished.** A forgotten computer occupies
   capacity, and on pay as you go is charged, until it is suspended or stopped: its
   host may suspend it after an idle window, but that window is set per host
   and can be off, so never count on it. Suspending frees
   capacity; on a plan it does not reduce the monthly subscription charge, and on
pay as you go it stops compute being charged. `suspend_computer` is a pause (RAM to disk, resume in a
   second, same session); `stop_computer` is a shutdown (disk kept, session
   gone). Say which you did and why in your final message, and name the
   computer so the user can find it. `delete_computer` only when the user asked
   for the machine to go — it is irreversible and requires `confirm: true`.

A skill that leaves a computer running is worse than no skill. If you are
unsure whether the user wants it kept, suspend it and ask.

## Getting the task done: one call, or a loop

**`run_agent` is one call for the whole loop, and is usually the right level.**
Give it the task in plain language and the platform screenshots, decides,
clicks and types inside itself, then answers with a sentence and the list of
what it did. Ten clicks are not ten images in your context. Use it for
anything that is more than two or three interactions: filling a form, logging
in and navigating somewhere, reading a value off a page, driving an
application. It needs a running computer, and something to pay for it: a
model key (`MANDALA_MODEL_KEY` in the server's environment over stdio, or the
caller's own `X-Model-Key` header over HTTP, where the server's variable is
ignored), or else the account's Mandala AI credits. If every other `mandala`
tool is present and `run_agent` is not, that may be due to a filter, or to no
model key and no credits that could pay when the session started. Check the
configured filters before explaining which mechanism applies; an HTTP user
needs their own header rather than the operator's environment variable, and
`get_credits` shows the account's credits.

- All agent runs stop after a fixed 60-minute wall-clock limit with `stop: time_limit`.
  A background `completed` status only means the loop ended; check for `stop: end_turn`.
- `max_steps` (default 20, max 100 foreground / 500 background) bounds actions, not time, model calls or
  spending. A client needs `progressToken` plus `resetTimeoutOnProgress` to
  keep long calls alive; otherwise choose a smaller value.
- Read the first line of the answer. `finished` is done. `RAN OUT OF STEPS` is
  a task that is probably not done: look with `screenshot`, then either finish
  the last step yourself or run again with a narrower prompt from where it got
  to. Do not re-run the same prompt with a bigger number without looking first.
- A run is minutes. Do not start one and then poll `screenshot` beside it.
- A run can be stopped part way through by something that is about the caller
  rather than the computer — a key revoked, a role changed or an account
  suspended (a `401` or `403` carrying `reason: "revoked"`). The answer says so
  and lists the steps that did run; those are billed. Re-running the same prompt
  pays for them again and is refused the same way, so fix the cause first, and
  when you do resume, resume from what the completed steps already did.
- A `402`, `504` or `529` in the middle of a run is the model provider's own
  status for the model key (its billing, timeout or overloaded error), not the
  Mandala plan: tell the user to check that model-provider account, not to
  upgrade their plan.
- On AI credits (no model key) the tool takes `max_cost_usd`, the run's budget,
  and the answer says what the run cost and what is left. A run that ends
  `RAN OUT OF AI CREDITS` or `REACHED max_cost_usd` is unfinished, like
  `RAN OUT OF STEPS`, and its last text may be cut short. A refusal saying the
  account's AI credits cannot cover the run: read `get_credits` before you
  answer. On a paid plan, a `grant` with `granted_micros` 0 means this period's
  allowance is still waiting for the renewal invoice to be paid, usually about
  an hour after the renewal, or longer if the card was declined: the user can
  wait, fix the payment, top up (the answer names the page) or configure a model
  key. Otherwise a person has to top up or configure a model key. Say which, and
  do not run it again until then. A failure saying the platform's AI service
  could not serve the run is not your credential or the computer, whatever its
  status: try later, and send only what the completed steps left undone.

**A task too long to wait for: `start_agent_run`, then `get_agent_run`.**
`run_agent` holds the call open for the whole run. When the client will not hold
a call open for minutes, or there is other work to do meanwhile, start the same
run with `start_agent_run` (same arguments, same payer): it answers at once with
a `run_id`, and the run goes on. Read it with `get_agent_run` every few seconds
until its status is no longer `running`; `cancel_agent_run` stops it.

- Only `status: completed` with `stop: end_turn` is a finished task. Any other
  stop, `failed`, `cancelled` and `interrupted` did not finish, and their steps
  stand: screenshot before deciding what is left.
- `interrupted` (the platform restarted mid-run), and a thread turn that ended
  `running`, `aborted` or `interrupted`, may have done more than it reported.
  Look at the desktop before relying on it either way.
- One run drives a computer at a time: a start on a busy computer is refused
  `409` (`contention`). `list_agent_runs` with `status: running` finds the run to
  wait for or cancel. If a start's answer was lost, list the computer's runs
  with no status filter before starting another: a short run may already have
  ended, and is then the newest.

**Continue a conversation with `thread_id`.** Every run that acts or answers is
kept in a thread, and its answer names the `thread_id` (`agent.thread_id` on
`run_agent_chat`). Send it with the next task on the same computer and the model
is given the earlier turns, told they are done, and acts only on the new task —
better than re-describing everything, and far better than re-running the whole
task. `store: false` keeps nothing (not with `thread_id`). `list_agent_threads`
and `get_agent_thread` read kept conversations. `delete_agent_thread` (with
`confirm: true`) removes one for good — only one this conversation made or the
user named, since every thread on the account is visible to the key.

**`run_agent_chat` uses textual OpenAI-shaped messages and JSON-only results.**
It drives the same BYOK Anthropic or OpenAI loop, not hosted inference or a chat UI.
The last user message is the task; system messages supply standing instructions.
The user and assistant messages before it are given to the model as the
conversation so far; with `thread_id`, the thread's own turns are the conversation
and earlier messages are not read. String text and text-part
arrays are supported. Optional `model` selects a computer-capable Anthropic or
OpenAI model. Both agent tools infer the provider from recognized model names;
custom names require `provider: "anthropic"` or `provider: "openai"`.
`provider: "openai"` without a model selects `gpt-6.1-sol`; omitting both keeps
the Anthropic default. The supplied key must match. OpenAI is BYOK only, stores
Responses continuations at OpenAI, and receives task text, screenshots and tool
results. An OpenAI batch must fit the remaining step and API budget before it
starts; partial failure stops the run without replaying input.
JSON (`stream:false`) preserves `agent.stop`, step count and usage.
Only an explicit, consistent `end_turn` result establishes completion. Treat
limits, refusals, malformed responses and conflicting stop fields as incomplete;
inspect any partial billed work before doing more. It never starts the computer
or retries by calling another agent endpoint. Its progress counts waiting
heartbeats, not completed actions.

**Passive metadata tools** preserve the API's scope and health distinctions.
`list_directory` preserves exact absolute paths and filenames. It contacts the
guest only when running, without resume or idle extension; rate/capacity
admission still applies. A partial unordered listing examines at most 512
entries/128 KiB and has no continuation token. Narrow the path when truncated or
names were skipped; never automatically rescan. Symlinks are not followed and
unavailable entries have no inferred type or size. It does not read file content.

`list_activities` returns one history page; opaque `cursor` continues history,
and `changes:true` requires a cursor to read late updates to older rows. There
is no limit parameter. Preserve nullable `next_cursor`, `changes_cursor`, gap
and health fields. Refresh history after a gap. `get_activity` keeps request
state/revision/scope, optional execution identity and signed exit status.
Accepted background work is not completed execution. Activity IDs identify
requests, never idempotency keys. History is retained, selected, best effort.
`get_activity_results` is passive metadata only: at most eight newest links,
with availability and association intact. `more` has no cursor; caller-selected
artifact association proves neither creation nor command success. Never follow
links implicitly to content, files, captures, downloads or execution polling.
It belongs to both `activities` and `results`, once in a tag union.

`read_signals` belongs to `signals`, separate from the active `events` socket.
Omit `since` or send empty for a head-only baseline; optional `limit` is 1–100,
default 50 at the API. Keep the returned checkpoint even on empty pages because
filtered rows can advance it. Ephemeral retention and explicit reset gaps do
not prove no earlier work or task success. Unsupported 501 and unavailable 503
stay errors, never empty history or new checkpoints. Do not add a watcher,
retry, guest action or page-draining loop. Read-only filters grant no API role;
member/owner and workspace authorization is checked again on each request.

**Drive by hand** — `screenshot`, `click`, `type_text`, `press_key`, `scroll`,
`drag` — when you need to see each frame yourself, when `run_agent` is absent,
or for one or two actions. The rules there:

- A screenshot is how you find out what the screen looks like, and the only
  way to know a click landed. Screenshot after anything you expect to change
  the screen — or pass `screenshot: true` to the click, key, scroll, drag or
  type itself to act and look in one call (the picture is taken about 0.7 s
  after the action; `settle_ms` changes that). Coordinates are the pixels of the full-size frame; if you asked
  for a scaled `width` to save context, point on a full-size one.
- Each screenshot names its `capture` and gives the capture size, which can
  differ from the computer's recorded `resolution`; measure against the
  capture size. To crop a frame you already measured, pass its `capture` with
  `region` rather than taking a new one. A `stale_capture` refusal means that
  frame is gone for good: take a new screenshot without `capture`, remeasure,
  and use the new name. Never apply the old crop to a frame you have not seen.
- A screenshot is **not** how you find out whether anything *happened*. The
  computer reports what it does — `wait_for_event` blocks for a window
  opening, a background command exiting, the desktop coming up; `poll_events`
  hands you what arrived while you were busy; `wait_for_file_change` waits on
  a directory in the guest. Use these instead of a screenshot loop, and read a
  timed-out wait as "nothing yet", not as an error.
- `list_windows` sees what a screenshot cannot: an application that failed to
  start versus one that has not painted yet. Match on `class`, not `title`.
- `open_url` puts a page on the screen. `exec` runs as root with **no
  display** — a GUI program started without `desktop: true` cannot draw.
- On a Linux computer anything slower than a few seconds wants `exec` with
  `background: true`, then `exec_poll` or `wait_for_event` for
  `process.exited`. Windows and macOS refuse background commands: set
  `timeout_s` as high as the command needs, up to 600. A foreground command
  returns nothing until it ends, so your MCP client may give up first, and the
  work then keeps running in the guest unread.
- Text into a field on Linux or Windows: `write_clipboard` then `press_key` with
  `keys: ["ctrl","v"]` — two names, not the string `"ctrl+v"`. Key names are X
  keysyms: `"Return"`, not `"Enter"`.
- `type_text` takes at most 400 characters and types ASCII at about 12 ms a
  character. Text with accents, CJK or emoji types only in Chromium and Xfce
  Terminal on X11; elsewhere on Linux, and on Windows, use the clipboard.
  Either way, a screenshot is what says the text landed.
- A macOS computer refuses `read_clipboard`, `write_clipboard` and
  `paste_text` (reason `unsupported_on_macos`). Enter text there with
  `type_text`, ASCII only and in several calls if it is long, or work through
  `exec`.
- Screenshots deliberately do not count as activity. A loop that only watches
  can see its own machine suspend under it; input, `exec` and files do count.

## Credentials: the secret store

A credential the guest needs goes in the account's secret store, not into a
command line, a file you write, or a message. `create_secret` stores a value,
and no tool shows it again. `set_computer_secrets` binds it to a computer as an
environment variable or a file, and the computer gets it at its next start, or
at a restart on Linux (a Mac with secrets bound refuses `restart_computer`: stop
and start it). A command that needs a bound variable runs with `exec` and
`desktop: true`. `replace_secret` rotates a value: a running Linux computer is
sent it within seconds, best effort (a file binding, and an env binding for new
desktop shells on images that support it), and `get_computer`'s
`secrets_pending` says whether it is still missing; a restart always delivers
it. A running Mac gets either only at its next start.
`delete_secret` stops a computer that is still bound to it from starting, so
remove the binding first. Never repeat a value back to the user.

## Calling an API without giving the computer the key

When code inside the computer needs an API key the user would rather it never
held, store the key with `create_secret` (its value must be printable ASCII with no
spaces or line breaks, or every call through the binding answers 503) and bind
it with `create_credential_gateway_binding`: an exact `https://` origin, a path prefix
and the methods allowed, as narrow as the task needs. The computer then calls
the answered `base_url` followed by the provider path with the placeholder as
its API key (`Authorization: Bearer <placeholder>` or `x-api-key:
<placeholder>`), and the platform adds the real key. For an Anthropic key, bind
`https://api.anthropic.com`, path prefix `/v1`, with `auth_header: "x-api-key"`;
Claude Code inside the computer then runs with `ANTHROPIC_BASE_URL=<base_url>`
and `ANTHROPIC_API_KEY=mandala-placeholder`. Answers stream. Bindings cannot be
edited: delete and create again. Up to 8 per computer.

## Showing an app: public URLs

`create_public_url` serves a port inside the computer at
`https://<label>.<base_domain>` — the domain comes from `list_public_urls`, so
do not assume one. **Omitted access defaults to public on paid plans and private
on trials.** Public means anyone with the link can open it; trials cannot request
public access. Pass `access: "private"` unless the user wants it open to everyone.
Private URLs accept an account API key (workspace-scoped keys must match the
computer's workspace), or browser sign-in through the dashboard's Open button.
The app must listen on `0.0.0.0`, not `127.0.0.1`. The URL answers 503 while the
computer is stopped or suspended, and a visit never starts it. A label is never
given to a second account: after `delete_public_url` it stays with this account,
which may use it again unless the platform has blocked it, and a label another
account has ever held reads as taken. Delete URLs you no longer need; a computer
over its plan's limit serves only its oldest ones. A browser may see a one-time
notice page before a new account's URL: a client that sets headers can send
`mandala-skip-warning: 1`, and in the computer's own browser (`open_url` cannot
send headers) click Continue.

## Moving a computer between workspaces

`move_computer_to_workspace` changes which workspace a computer is in, and so
who can reach it — not its hardware, which is `move_computer`. It needs an
account-wide key, an explicit `computer_id`, and a stopped computer with no
saved session, snapshots, secret bindings or proxy credentials. Do not stop,
discard, unbind or delete anything to get past a refusal without the user
saying so. A move replaces the computer's desktop and share credentials, so a
`get_desktop_url` link from before stops working.

## Keeping the work: snapshots and clones

A snapshot is a saved point on one computer; a clone is a second computer made
from one. They are how an expensive setup — an install, a login, a configured
application — stops being something you redo.

- `create_snapshot` **before** anything you would not want to do twice, and
  name it after the step rather than letting the platform name it after the
  clock: the name is the only place the reason survives. A disk snapshot is the
  filesystem; a memory one also saves the running session, so a fork of it comes
  up with the windows already open. A macOS computer takes disk snapshots only,
  and only while it is stopped.
- `restore_snapshot` puts the *same* computer back and discards everything on
  that disk since, and it leaves the computer running, consuming running capacity.
  On macOS it answers when the boot has started, not finished: check
  `get_computer` and a short `exec` before relying on it.
  `clone_snapshot` and `clone_computer` make a *new* computer instead, consuming
  storage and, if started, running capacity. They can make identical desktops,
  but each one counts against the account's limits.
- A capture outlives the call that starts it: the platform accepts it and copies
  the disk over the next several minutes. `create_snapshot` waits that out for
  you and answers with the finished snapshot — pass `wait: false` only when you
  have other work to do meanwhile, and then poll `list_snapshots` for the id it
  gave you.
- Both waits report progress on every poll, so a client that sets
  `resetTimeoutOnProgress` can hold the request open through a capture that
  takes minutes. If yours cannot, pass `wait: false` and poll `list_snapshots`
  rather than letting a 60-second default cancel a call while the platform goes
  on copying.
- `delete_snapshot` waits too, and for the opposite thing: a deletion is
  finished when the row **goes**. After a wait that runs out, a row reading
  `deleting` is one the platform finishes itself, so watch it; one still in its
  earlier state may have failed with nothing destroyed, so call
  `delete_snapshot` again. A 409 saying the snapshot is already being deleted
  means the platform is doing it, not that you should delete something else.
- Read `state` in `list_snapshots` before acting, on every row rather than on
  the newest: a capture still being taken reads `capturing` and restore, clone
  and delete all fail on one. A row that vanishes without ever leaving
  `capturing` is a capture that failed. Only automatic snapshots age out —
  `get_retention` is the window, and one you took yourself with
  `create_snapshot` is never aged out by it. That is not a promise that it is
  permanent: a pay-as-you-go account whose balance has been used up for 30 days
  may, after a warning, have its computers and all their snapshots deleted.

## Refusals: which are worth a second try

The server renders every failure as one sentence, and the sentence usually
says what to do. The judgement it cannot make for you:

- **A 400 does not clear on its own.** Do not resend it. Change the request or
  stop. The exception is a file tool on a stopped computer: `start_computer`,
  then send it again.
- **A 401 or a 403 is about you, not the computer, and either can arrive
  mid-request.** Who you are is checked again while a call is in flight, before
  anything further is done — so a revoked key, a role that changed or an account
  suspended stops a long call after part of its work is already done. Neither
  clears by being resent. The dangerous case is resending one that creates,
  starts, moves, writes or deletes: check what took effect first. Re-authenticate
  for a 401; for a 403 say what was refused and stop. Do not report either as the
  computer being broken or gone, and do not read it as a transport failure worth
  retrying.
- **A 402 is a plan limit** (except from an agent run, where it is the model
  provider's billing error, or the account's AI credits running out when it
  names a top-up page — see above). `PLAN_REQUIRED` is no plan, or a trial that
  has ended; `TRIAL_LIMIT` is something a trial does not include;
  `TRIAL_CREATES_USED` is a trial out of launches. On pay as you go,
  `INSUFFICIENT_BALANCE` is a balance too low to start this, and the answer says
  how far short: credits need adding on the Billing page. Waiting does not fix
  any of these and neither do you — tell the user what was refused and leave it
  there. One that
  arrives after a long wait means the same thing rather than something going
  wrong on the machine: the plan, as it stands now, does not cover the work.
- **A 404 is not proof the computer is gone.** An API key can be scoped to a
  single workspace, and a computer in a *different* workspace answers 404 and
  not 403 — deliberately, so a key that cannot reach a machine is not told the
  machine exists. So a 404 on an id the user handed you means either deleted or
  out of this key's reach, and from here the two are indistinguishable. Do not
  report it as deleted. `list_computers` shows what the key can actually see;
  if the id the user named is not in that list, ask whether the key is the one
  for that workspace. The same holds for a snapshot id and `list_snapshots`.
- **A 409 is not one thing.** Some describe a passing state — a guest still
  booting, an agent busy with another call, the clipboard claimed for an
  instant, a workspace move still settling — and the sentence will say "worth
  sending again". The rest describe a **decision**: the computer is not running
  (fix: `start_computer`, not a retry), a size the host cannot run, a computer
  that has to be stopped first, a label already taken, a limit reached. Those
  answer the same way forever. A 409 whose sentence does not say it will clear
  is one of those — the platform sends no classification for it — so read what
  it says to do instead rather than sending it again.
- **A 409 `starting` is the boot window**: about two minutes after a start, a
  restart or a reboot inside the guest. It clears; send the call again in a
  moment. A guest agent still silent after that window answers 502 instead.
- **502, 504 and a dropped connection mean the outcome is unknown, not that
  the request never left.** A lifecycle tool's answer then names the
  `idempotency_key` the call went with, and says which of two cases it is.
  After a dropped connection, a proxy that gave up, or
  `idempotency_in_progress`: send the same call again with that key — the
  platform answers with the first call's result, so a create cannot build a
  second computer. After a `5xx` the platform answered itself that names no
  `operation_id`: nothing may have been done (usually it was refused before
  being sent anywhere, which releases the key), so send the same call again with the SAME
  key — the platform carries it out, or answers `idempotency_outcome_unknown`,
  and only then does the next case apply. The exceptions are `suspend_computer`
  refused on a macOS computer with `507` `insufficient_storage`, or with `503`
  `suspend_failed` and `suspend_outcome: "not_started"`: nothing was paused or
  saved and the key is spent, so use a new one, or none. After a `5xx` that
  names an `operation_id`, or `idempotency_outcome_unknown`: the key is spent,
  and the call may still be under way on its host. For a start, stop, suspend,
  delete, move or `update_computer`, read `get_computer` (and `get_operation` if
  the error named one; a `pending` operation alone is no reason to wait, since
  it stays pending for an hour), and if the step did not take effect, send it
  again with a new key, or none. A restart is the exception: `get_computer`
  reads `running` before and after one, so it cannot say whether the reset
  happened. Read the operation (`get_operation`, or `list_operations` with the
  key): `succeeded` means it happened, `running` means wait on it, and anything
  else leaves it possibly done — ask the user before restarting again with a new
  key, or none, since a second restart resets the guest again. For a create, a
  clone or a snapshot restore, read its operation first (`get_operation` with
  the `operation_id` the error named, or `list_operations` with the key); while
  it is `pending` or `running`, wait with `wait_for_operation` and do not resend
  with any key. Only once it is final as `failed` or no longer found, AND
  `list_computers` (or `get_computer`) shows the step did not happen, send it
  again with a new key, or none. A read, a `wait_for_computer`, a `screenshot`
  can simply be sent again.
- **A 503 on a change is the same: it may or may not have happened.** A read
  answered 503 can be sent again shortly. A create, a command, a clone or a
  snapshot answered 503 is read back first — the sentence says so — because
  repeating it blind can do it twice. The exception is a lifecycle tool's 503
  that names no `operation_id`: resend it with the same key, as above, which
  cannot do it twice. `delete_snapshot` is also safe to send again with the same
  id.
- **A start refused while the platform updates started nothing.** While the
  platform updates, `run_agent`, `start_agent_run` and `run_agent_chat` are
  refused before anything starts (a 503 with `reason: draining`), and the
  answer says NOTHING STARTED AND NOTHING WAS BILLED and how many seconds to
  wait. Send the same call again after that; there is no run to look for with
  `list_agent_runs`. Only that sentence means it: an answer that shows
  `draining` but does not say it (because the response also recorded work)
  keeps its own advice, like any other 5xx.
- **A refused resize with an offer** ("another host could run it") does not
  clear by retrying. `move_computer` takes the offer up; it copies the disk,
  so say what that costs before calling it.
- **A stop does not need `force`.** An ordinary stop asks the guest, waits up
  to 45 seconds, and then forces it off itself, so a modal dialog or a hung
  session still ends stopped. `force: true` only skips that wait, and loses
  whatever the guest had not written to disk; leave it out unless the user
  wants the computer off at once.
- **`create_computer` that came back "did not start"** is a computer that
  exists and is selected. Read why it did not start before calling
  `start_computer`: a start refused for low disk or capacity answers the same
  way until that changes, so do not loop on it. Do not create another.

## A short list is an answer

`list_computers`, `list_snapshots` and `list_builds` fan out across
hypervisors and answer 503 rather than a list that is quietly missing things.
`allow_partial: true` accepts the incomplete answer; the result then opens
with an `INCOMPLETE:` line. Read that line to the user — a short list looks
exactly like the missing computers were deleted, and a model that "cleans up"
against one is deleting things it cannot see. Never make a destructive decision
off a listing that said `INCOMPLETE`.

## Things not to do

- Do not paste `get_desktop_url` output with `control: true` anywhere but to
  the user who asked: that link is root on the machine. The default, view-only
  URL is safe to share.
- Do not `retire_template` without naming a `version` unless every version is
  meant to go — it cannot be undone and the name can never be republished.
- Do not delete snapshots as a side effect of deleting a computer without
  reading `snapshot_holdings` first and passing its fingerprint as `expect`.
- Use `get_usage` to answer how many resources the computers used. Its first
  line says if usage history is missing and the figure is low. It does
  not report monetary cost. On a plan runtime does not add a subscription
  charge; on pay as you go `get_credits` is the record of what was charged.
  AI-credit usage is separate.
