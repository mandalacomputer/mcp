# Changelog

Notable changes to `mandala-computer-mcp`. Dates are release dates; the format
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this
project is pre-1.0, so a minor version may carry a behaviour change.

The reasoning behind a change lives in its commit message rather than here.
This is the summary you read to decide whether to upgrade.

Note that in an MCP server the error text *is* the interface: what a tool says
about a refusal is what the model reads and reasons from. Several entries below
are wording changes, and they are behaviour changes in the way that matters.


## [Unreleased]

## [0.38.0] - 2026-12-27

### Fixed

- `suspend_computer` refused with `503` `suspend_failed` and
  `suspend_outcome: "not_started"` on a macOS computer says that nothing was
  paused or saved, the computer is still running and the `idempotency_key` is
  spent, so a retry needs a new key or none, instead of advising the same key.
  So does any other `not_started` 503 that names an `operation_id`, without
  saying the computer is running. The README names both.
- `suspend_computer` and `set_computer_secrets` say that a macOS computer with
  any secret bound cannot be suspended (409, `secrets_bound`), and that a stop
  and a start does not change that: stop it instead, or remove every binding and
  boot it again first. They used to say that a stop and a start clears every 409
  with reason `unsupported`, and that naming `revision_id` keeps the computer
  suspendable, which is true only on Linux.
- `create_computer`, `clone_computer` and `clone_snapshot` say what a full Mac
  means (`503`, code `host_full`): nothing was created, waiting, stopping or
  suspending does not help, and a macOS computer has to be deleted first. They
  used to say to send the call again after a short wait. `clone_snapshot` also
  says to compare the sizes first, because deleting a computer frees only its own
  memory. A `create_computer` refused for want of room without a code says to
  send it again at most once, and for a macOS template to check `list_computers`
  first.
- `click`, `scroll` and `mouse_button` say that without a coordinate a macOS
  computer acts where a tool last put the pointer, not where a person has since
  moved it, and refuses them until a tool has put it somewhere.
- `click` says that a macOS computer ignores `count` except for a left double or
  triple click, and clicks once. The tool's description and its answer both
  reported a multi-click there.
- `press_key` says that `hold_seconds` is at most 10 on a macOS computer, which
  refuses a longer hold; the limit elsewhere is still 30.
- `update_computer` says that a macOS computer refuses every change it makes, a
  rename included (reason `unsupported_on_macos`).
- `get_account` says an account's Mac holds at most two computers, stopped and
  suspended ones included, and that `remaining.kept_computers` does not take
  that limit into account.
- `get_computer_ssh` and `set_computer_ssh` name the right reason when some
  keys are not on the computer. While an account requires two-factor
  authentication, the keys of a person who has not set it up are left out until
  they do. The tools blamed the limit of 200 keys per computer instead,
  whatever the number of keys. Past 200 keys they say that such a person's keys
  then count toward the limit. The `set_computer_ssh` description names this
  exclusion too.
- `get_guest_token_setting`, `set_guest_token_setting` and the README say that
  guest tokens do not work on a macOS computer: nothing answers the token
  address there, and the setting has no effect even though it reads as on. The
  answers used to say programs on it may fetch one.
- `remove_ssh_key`, `get_guest_token_setting`, `set_guest_token_setting` and
  the README say that removing an SSH key ends the guest tokens of every
  computer the key could log in to, and that none is issued there for ten
  minutes after.
- `get_guest_token_setting`, `set_guest_token_setting` and the README say that an
  API key ends guest tokens when it is revoked or expires, whichever comes first.
- `get_desktop_url` and the README say that both desktop links on every
  computer of the account also stop working when required two-factor
  authentication is turned on while someone on the account has not set it up,
  and when someone on an account that requires it turns theirs off or has it
  removed.
- `get_desktop_url` and the README say how many desktop connections can be open
  at once: 16 to a computer, 12 of them watch-only or shared, and 48 and 40
  across the account's computers on one server. macOS computers have no such
  limit.
- `list_audit_log` describes the gap reasons `row-limit-sign-ins` and
  `row-limit-switches`, and the order in which entries are removed when an
  account passes its row ceiling: refused entries, then sign-ins and account
  switches, then any other entry.
- `list_audit_log` says that `target` is the account's own id for most entries
  about the whole account, and null only when an entry names no one thing. It
  said null for every whole-account entry.
- `list_audit_log` and the README say that the log also holds password and
  two-factor changes, SSH keys, reissued desktop credentials and what the
  platform did on its own (computers stopped, suspended or deleted over plan,
  with no plan, out of credit or after a trial, seats suspended, webhooks
  turned off), name those actions, and say when the address is null.
- `get_webhook`, `list_webhooks` and `update_webhook` no longer blame only the
  creator, or the key that created it, for a webhook the platform disabled.
  `creator_removed`, `pre_verification` and `reset_unproven_identity` also
  cover the person who last changed its url or turned it back on. `key_revoked`
  also covers the API key or connected app that did so, and a connected app
  that was disconnected as leaked.
- `list_webhook_deliveries` and the answer for a dropped test say that a
  delivery cursor beginning `test:` (a test delivery) or `body:` (an event that
  carried no cursor) is not a stream position and must not be passed as
  `since`. The answer for a dropped test says to replay from the last delivery
  before the first dropped one; a later one would skip the dropped events.
- `create_credential_gateway_binding` says an account on pay as you go can make
  a binding too, not only one with a paid plan or a trial.
- `create_credential_gateway_binding` says that a provider redirect, or an
  answer with a Content-Encoding other than identity, reaches the computer as a
  502 without the redirect's status or Location, and that the final URL must be
  called directly through a binding that covers it.
- `run_agent` and `start_agent_run` are offered on AI credits from $0.03
  available rather than $0.02, which no longer covers a first model call. The
  tool text and README say what a first call needs: about $0.03 on
  `claude-sonnet-5-5` or $0.06 on `claude-opus-5-5` with a short prompt, more
  with a long one. They also say what each model call reserves: its estimated
  input and longest answer, at least $0.25, or all that is left of the credits
  or of `max_cost_usd` when that is less. The answer is limited to what was
  reserved, and a call that does not fit is not sent.
- A run refused because the account's AI credits cannot cover it no longer says
  that waiting never helps. Just after a plan renewal the new allowance is
  issued once the invoice is paid, and the answer, `get_credits` and the plugin
  skill say how to recognise that (`granted_micros` 0) and what the user can do.
- A capture or publish refused with `result_quota_exhausted` says to wait a few
  seconds and send it again when a capture or publish has just failed or an
  object was just deleted, because those still count for a few seconds and no
  listing shows them. It used to say retrying does not help and to delete
  retained objects. The tool descriptions, the listing summary and the README
  say the same.
- `get_retention` no longer says a snapshot you took by hand is never removed
  automatically. The retention window never ages one out, but a pay-as-you-go
  account whose balance has been used up for 30 days may, after a warning, have
  its computers and all their snapshots deleted. It also says that moving to a
  smaller paid plan applies the smaller window at once.
- `max_cost_usd` is described as the budget each model call is sized to, and the
  `max_cost` and `credits_exhausted` verdicts say the last text may be cut
  short, and that a `max_cost` run with no steps may not have fit its prompt and
  history. The README adds that `cost_usd` says whether a call was charged.
- `clone_computer` and `clone_snapshot` say that the copy does not take the
  source's idle window, snapshot schedule, end time, browser proxy or egress
  proxy, and that a memory fork therefore starts with its traffic going out
  directly.

## [0.37.0] - 2026-12-23

### Fixed

- `wait_for_computer` ends at once on a macOS computer that is stopped or
  suspended, and says its boot failed if it was just started, instead of
  waiting out its timeout. `use_computer` says a macOS computer that reads
  `building` is starting and needs no second start, and that a stopped or
  suspended one is to be started. `timeout_s` now says to allow 300 seconds
  for a macOS computer that is booting.
- `get_desktop_url` with `control: true` no longer sends the holder of a macOS
  computer's link to `read_clipboard` and `write_clipboard`, which macOS
  computers refuse. The clipboard, file and resumable upload tools, the `text`
  argument of `type_text` and the plugin skill say so too, and
  `window_action` says it is Linux only.
- `create_snapshot` no longer says the computer is untouched after a memory
  capture that failed: such a capture can leave it paused while it still reads
  `running`. A failed disk capture still says it is untouched.
- `publish_artifact` and `retain_execution_output` say that nothing was
  published, and what to do next, when the platform refuses them with
  `artifact_mismatch`, `artifact_source_unavailable`, `output_unavailable`,
  `artifact_too_large`, `artifact_unavailable`, `execution_unavailable` or
  `capture_source_invalid`. They used to say the capture may have committed.
  Lost answers, timeouts and errors without one of those codes still do.
- `publish_artifact`, `retain_execution_output`, `delete_artifact` and
  `delete_result` refused before any request is sent, or unable to connect to
  the platform, say so and why, instead of that they may have committed. An
  `expected_size` over `max_bytes` (8 MiB by default) says to raise `max_bytes`
  or publish a smaller file.
- `429 result_capacity` is no longer described as always clearing by itself:
  if the call is refused again, the advice is to delete retained artifacts and
  results. `publish_artifact` and `retain_execution_output` also say that
  `expires_at` is the latest a version is kept.
- `delete_snapshot` answered `503` says the same call is safe to send again,
  instead of warning that a repeat can do it twice. The plugin skill says so too.
- `get_usage` no longer says a `degraded` total clears by retrying: history
  that was written off stays missing.
- `get_computer_ssh` says a macOS computer cannot run SSH, instead of that its
  hypervisor refused the setting.
- `suspend_computer` refused with `507` `insufficient_storage` on a macOS
  computer says that nothing was paused or saved and the computer is still
  running, instead of that the outcome is unknown. Its `idempotency_key`, the
  README and the plugin skill say that this refusal spends the key.
- `exec`, `run_agent_chat`, the `524` advice, the README and the plugin skill no
  longer say the hosted platform cuts a request at about two minutes. `timeout_s`
  works up to 600; what may give up first is the MCP client or a proxy on the
  way. `exec` also says that a Windows command must be a single line, and that
  output is cut at 4 MiB per stream on macOS rather than 16.
- Tool descriptions now say what differs on a macOS computer:
  `restart_computer` is refused while secrets are bound (stop and start it
  instead); `create_computer` has a fixed screen size and one disk size;
  `create_snapshot` takes a disk snapshot of a stopped computer only, and its
  `409 not_stopped` has advice of its own, both warning that stopping a
  suspended computer discards its session; `clone_computer` refuses a suspended
  source; `restore_snapshot` answers when the boot has started, not finished,
  and is refused while secrets are bound; and the input tools refuse a resized
  or JPEG `screenshot`. The plugin skill says how snapshots differ too.
- `read_clipboard`, `write_clipboard` and `get_desktop_url` say that installing
  the missing clipboard package in the guest fixes their `400`, instead of that
  nothing can.
- `window_action` says that `close` asks the application, which may show a save
  prompt, instead of that it cannot be undone. A close whose answer still has a
  window says the window was still open.
- `move_computer` says to leave the computer stopped until the move ends, in its
  description and when the wait ends first.
- `check_template` says that it reports a `disk_gb` below the floor of one of the
  platform's families or a `system/` parent.
- `snapshot_schedule` says when an old newest snapshot is not a missed backup,
  and that a new or changed schedule starts from its next window.
- The webhook tools say that macOS computers send no webhook events, which events
  Windows computers never send, that `file.changed` never reaches a webhook, that
  events while a subscription is disabled are lost rather than held, that a
  subscription is paused while the person it answers for is suspended, and that
  trials have none. An unreadable `rotate_webhook_secret` answer no longer
  recommends disabling the subscription first. A subscription whose newest attempt
  was accepted reads `last delivery accepted` instead of `healthy`, and an empty
  delivery listing names a disabled or paused subscription among the causes.
- `get_usage` says macOS computers are in none of its figures, and `get_credits`
  that its hourly cost leaves them out while the runway allows for their daily
  charge.
- `get_account` gives the disk room for a create or resize as an upper bound, and
  says what else the platform counts.
- Secret bindings list the reserved `env` names, and `delete_secret` warns that a
  computer whose egress proxy signs in with the secret loses its outbound
  network. `delete_secret`, the README and the plugin skill no longer send a Mac
  with secrets bound to `restart_computer`, and the skill no longer says a
  running Mac gets a replaced value at once, and says that sending one to a
  running Linux computer is best effort. `delete_secret` and the README say to
  save the work in a resumed session before the delete, since the restart that
  follows ends that session.
- `create_credential_gateway_binding` says that an origin that does not resolve
  makes every call answer `403`, and gives the call limits. `create_public_url`
  says the URL answers `503` unless the computer is running, and gives the time
  limits.
- `get_operation` and `wait_for_operation` list a macOS create among the
  operations that stay `running`.
- The README says that a graceful stop can be refused with `409 contention`, that
  a snapshot whose deletion failed needs a second `delete_snapshot`, and where a
  file-bound secret is on macOS.

## [0.36.2] - 2026-12-20

### Fixed

- `set_computer_secrets` no longer says every change to a computer's bindings
  waits for its next start or restart. Its description and answer now say
  when a change arrives on each OS. On Linux, on an image that supports it,
  variables added, removed or renamed reach new shells and every exec within
  seconds, while a file newly bound, renamed or removed changes only at the
  next start or restart. That live push is asynchronous and best effort, so
  the text points at `get_computer`'s `secrets_pending` to check it. On
  macOS, a removed binding is deleted from the running computer at once, a
  new one arrives at the next start, and a Mac with secrets bound is
  restarted by stopping and starting it. A removal the Mac cannot confirm is
  refused with 503 with the bindings unchanged, but the value may already be
  gone from the guest, which reports its values as uncertain until the same
  request is sent again or the computer is stopped.
- `get_computer_secrets`, `set_computer_secrets`, `replace_secret`,
  `set_secret` and `create_computer` no longer say a replaced value reaches a
  running macOS computer live. That is true on Linux only; a running Mac gets
  a replaced value at its next start.
- `set_secret` and `replace_secret` no longer answer that a running computer
  is sent a replaced value now and that a restart delivers it. The answers,
  `replace_secret`'s description and `get_computer_secrets`'s description now
  say only a running Linux computer is sent it live (best effort); a running
  Mac keeps the old value until its next start, and a Mac with secrets bound
  is restarted by stopping and starting it. Where they point at
  `get_computer`'s `secrets_pending`, they now say `null` means it could not
  be checked.

## [0.36.1] - 2026-12-20

### Fixed

- `get_computer_secrets` and `set_computer_secrets` no longer present a file
  binding's location as the Linux directory on every computer. Each file
  binding is listed by its file name, and the answer says once where files
  are: `/run/mandala-secrets/user/files/<file>` on Linux,
  `/var/run/mandala-secrets/files/<file>` on macOS. The tool descriptions and
  the `file` field's description give both directories too.
- `set_computer_secrets` no longer says bindings are for Linux computers only:
  Linux and macOS computers take them, and a Windows computer is refused.

## [0.36.0] - 2026-12-19

### Changed

- `wait_for_event` on a macOS computer ends at once saying the computer runs
  macOS and has no event stream, instead of suggesting an outdated host or a
  watch-only key.
- `window_action`: a 503 with reason `contention` is now reported as not sent
  and safe to resend after the Retry-After, instead of an unknown outcome.
- A 429 with no Retry-After and no platform body (the edge refusing before the
  request reached the API) now tells the model nothing was done and to back
  off, doubling the wait, instead of showing a bare `HTTP 429`. A 429 with a
  Retry-After that nothing more specific explained names the wait. This
  applies to every tool, including the account and listing tools (`whoami`,
  `get_account`, `list_workspaces`, `list_runs` and the like). On
  `run_agent_chat` a 429 whose body records a run that may have acted still
  gets no resend advice, and one with no readable body (empty, cut off while
  reading, or too large to read as JSON) is never called safe to resend: it
  says a run may already have taken billed steps, to take a screenshot before
  sending the task again, and to wait the Retry-After it carried (backing off,
  doubling the wait, only when it named none).
- `store_not_encrypted` on a template build (503) is reported as nothing sent
  and no build started, a known outcome, not "may or may not have happened";
  it is still not an immediate resend. The 409 advice now covers a create (the
  same create may work once or twice, on another host) as well as a clone (the
  source is unchanged; a later try may work). `build_template`'s description
  says the same.
- `screenshot` on a macOS computer, which ignores `width`, `scale`, `region`,
  `format`, `quality` and `capture`: an answer with no capture name and no
  capture size to a shaped request now says the picture is the whole screen
  at full size, with no offset or division, rather than giving a crop or scale
  mapping that does not apply; a pinned request answered that way says the
  computer does not support pinned crops. The tool and parameter descriptions
  say so.
- `snapshot_schedule`: reading a schedule that is enabled while the account's
  policy turns snapshot schedules off now says no automatic snapshots are
  being taken (and when the switch is still reaching some hosts). The
  description says `enabled` is the saved setting, not a promise.
- `list_audit_log`: an incomplete page listing 20 or more gaps now says at
  most 20 recorded gaps are listed, so other holes may exist outside them,
  and to narrow `from`/`to` to look. The description says how gaps are capped
  and what each `reason` (`store-unavailable`, `row-limit-refused`,
  `row-limit`) means.
- `create_credential_gateway_binding`: the secret's value may end in one line
  break (`\n` or `\r\n`), which is allowed and not sent; the description
  used to say a trailing newline was refused.
- Public URL tools: a private URL opens only for an account API key with no
  expiry (a workspace-scoped or computer-limited key only on its own
  computers) or a dashboard browser sign-in; a key that expires or a guest
  token gets 401. `create_public_url` and `update_public_url` say a key that
  expires is refused with 403, and the per-computer limits include pay as you
  go (2). `list_public_urls` says `enabled` is false on macOS computers.
- Guest token tools: the full list of calls a guest token is refused, when a
  token ends (including after 16 newer tokens on the same computer), and
  fetching a new one with `Mandala-Metadata-Refresh: true` after a 401.
- `create_computer`: secrets bound at create work on macOS too, where they
  arrive once the desktop is up; a Windows computer is refused.
- README: computers are Linux unless the account has been granted macOS (on
  request) or Windows (by an administrator's grant); no plan includes either.
- `stop_computer` says a graceful stop can be refused with a 409 (reason
  `contention`) when another operation is still holding the computer, that
  nothing was stopped then, and that `force` gets past it; it no longer says
  an ordinary stop always ends stopped.
- `exec` and the server instructions say `background: true` is Linux only
  (Windows and macOS computers refuse it, and retrying does not help), and
  that a `cwd` the shell cannot enter gives exit code 1 on macOS rather than
  127.
- `open_url` says it works only on Linux computers and how to open a page on
  a Mac instead.
- `type_text` says typing on a macOS computer is ASCII only, and `type_text`
  and `paste_text` say `paste_text` is not available on macOS.
- `delete_snapshot`, when the row is still in its earlier state after the
  wait, says the deletion may have failed with nothing destroyed and that
  nothing retries it, so call `delete_snapshot` again; it no longer says the
  platform retries every stalled row itself or that the deletion waits for a
  dependent on its own.
- `write_file_chunk` and `get_file_upload` say a 404 saying the upload or
  destination directory does not exist means a missing folder or lost
  staging, to be restarted at offset 0, rather than an older host.
- `clone_snapshot` says a snapshot of a macOS computer is always a disk
  snapshot whose clone ends stopped, that `memory: true` for it is refused
  with a 422, and that one taken on a macOS release the host no longer offers
  is refused with a 409 `template_unavailable`.
- The README names the Python distribution's command correctly (`mandala-py`,
  which has no `login`).


## [0.35.1] - 2026-12-14

### Changed

- A response body that is not the platform's JSON error is no longer quoted
  in any tool's error answer, in `wait_for_computer`'s and `move_computer`'s
  progress lines, or in the answer either wait gives at its deadline: an HTML
  page from an edge, a plain-text body, a JSON body with no sentence in it,
  and a success answer that is not JSON. An error response says so in a
  fixed sentence, beside the status and the request id; a success answer
  that is not JSON names the request and says its body is not shown. A
  request id is shown only when it is short, on one line, and holds no
  credential. The platform's own `error` sentence
  (and an RFC 9457 `detail` or `title`) is still shown when there is one.
  For embedders: `APIError.message` for such a body is now that fixed
  sentence; the body itself is still on `APIError.body`.

## [0.35.0] - 2026-12-13

### Added

- `get_computer` and `list_computers` say "STOPPED OUT OF MEMORY", with when
  and why, for a stopped computer whose last run ended because it ran out of
  memory on its host (`out_of_memory`: it used more than it is allowed, or its
  host ran out). The field was already in the data; the one-line summary a
  model reads first said only `stopped`.

### Changed

- `get_desktop_url` no longer says an owner transferred during an MFA reset
  reissues only the control link: when that transfer suspends their seat, both
  links are reissued on every computer of the account. A seat suspension is
  now described on its own: both links when a member or owner loses their
  seat, only the watch-only view and embed link when only viewers do. The
  README says the same.
- The server instructions, the README and the skill no longer promise that a
  computer is suspended after 30 minutes untouched. A host may suspend an idle
  computer after its own idle window, but that window is set per host and can
  be off, so release capacity with `suspend_computer` or `stop_computer` when
  finished.
- `write_file_chunk` says a `503` usually means the host's upload buffers or
  the guest agent were busy just then: wait a moment, read `get_file_upload`
  and continue from its offset.

## [0.34.0] - 2026-12-12

### Added

- `click`, `type_text`, `press_key`, `scroll`, `drag` and `move_mouse` take
  `screenshot: true` (OPL-7285): act and look in one call. The answer carries
  a fresh picture of the screen taken about 0.7 s after the action, as image
  content with the capture name, size and mapping note `screenshot` gives.
  `settle_ms` (0 to 5000, default 700) changes the wait, and
  `screenshot_width`, `screenshot_scale`, `screenshot_format` and
  `screenshot_quality` shape the picture with `screenshot`'s own limits and
  refusals. The action is sent as a batch of one in the OpenAI action
  vocabulary, the only form the platform answers with a picture, so a
  combination that vocabulary cannot spell is refused before anything is sent:
  a click or a scroll needs `x` and `y`, a drag `from_x` and `from_y`, a click
  is single or a left double, and `press_key` takes no `hold_seconds`. A
  picture that cannot be taken (or read, or is over the inline image limit) is
  reported in its place beside an action that still happened; an action that
  fails part way is reported as before, with the picture of the screen as it
  stopped when the platform sends one, and advice to look before sending it
  again in place of any retry advice; an answer that does not confirm the
  action completed (empty, unreadable, too large to read, or without one
  completed action), or a server error whose answer is not the batch's, is
  an error saying its outcome is unknown, never a success. The options without `screenshot: true` are refused. Without them,
  nothing a tool sends or answers changes.
  `paste_text`, `mouse_button`, `wait` and `cursor_position` do not take it.

### Changed

- **The event stream takes its socket credential from the field that carries
  it, not out of the URL.** `poll_events`, `wait_for_event` and the rest of
  the event stream read the credential from the computer's `vnc.token` and,
  wherever `vnc.subprotocol_auth` is true, send it as the `mandala.auth.`
  subprotocol entry with every `token` taken out of the URL. A returned
  `events_url` with no `token` is the normal case and connects exactly as one
  that carries it does; if the URL's `token` and the field differ, the
  field's credential is the one sent. Before this release the credential was
  read out of the URL's `token`, so a URL without one connected with no
  credential at all. A `webSocket` factory passed to `Session` gets the
  subprotocol form only when it is marked `acceptsProtocols: true`, as
  before; an unmarked one is still called with the URL alone, as returned.

### Deprecated

- **A socket credential in the URL's `token` query parameter, on the
  platform: deprecated as of 2026-12-12, refused from 2027-01-11.** From that
  date the platform refuses a desktop, terminal or event-stream socket that
  presents its credential only as `?token=`, with the `401` a missing
  credential gets; the credential has to arrive as the `mandala.auth.`
  subprotocol entry, which a computer advertises with
  `vnc.subprotocol_auth: true`. This server's own event stream already sends
  it that way wherever the computer advertises it, with the default socket
  factory (since 0.33.0), taking it from `vnc.token` whether or not the URL
  carries `?token=` (since this release). What still sends `?token=`, and so
  stops working on that date:
  - **A `webSocket` factory passed to `Session` (`SessionConfig.webSocket`)
    without `acceptsProtocols: true`.** It is called with the URL alone, as
    the platform returned it: credential included while that URL carries
    `?token=`, so a stream opened through it is refused from 2027-01-11, and
    none at all once a returned URL carries no `token`. Accept
    `(url, protocols)`, offer both protocols, and mark the factory
    `acceptsProtocols: true`; or leave the option unset to use the default.
  - **A client of your own opening `events_url` (or any other socket URL a
    tool returns) as given.** Open it without `token` and offer the socket's
    own subprotocol and `mandala.auth.<credential>`, as the README describes.
    The credential is the field for that socket: `vnc.token` for `events_url`,
    the terminal and the full-control desktop, and `vnc.view_token` for the
    watch-only desktop URL (`view_url`, what `get_desktop_url` returns by
    default). Never put `vnc.token` on a watch-only socket: it grants
    control.
  - **0.32.0 or older.** Those versions always send `?token=`: upgrade.
  - **A computer that does not report `subprotocol_auth: true`.** For it the
    event stream opens the URL as given, because offering a subprotocol the
    computer does not advertise fails the handshake (asked again on every
    reconnect); from 2027-01-11 that is refused too. Upgrading does not change
    this path. Check before that date that the computers you use report it,
    and contact support about any that do not.

### Fixed

- The windows and computer read that `poll_events` and `wait_for_event` attach
  after a gap in the event stream is bounded at 2 seconds again on Node 20,
  where the bound's timer could be collected before it fired and the read then
  ran as long as the request did.

## [0.33.0] - 2026-12-12

### Changed

- `restore_snapshot` now asks the platform to answer as soon as it accepts a
  restore (`Prefer: respond-async`, OPL-6761), rather than holding the request
  open until a large snapshot has been put back. When the platform answers
  `202` it waits on the restore's operation, reporting progress, and answers
  once the restore has finished with the same answer as before; a restore that fails is now a tool
  error carrying the operation's `error.code` (such as `restore_failed`, or
  `lost`, which says to read the computer) and the platform's sentence. A
  platform that answers `200` has already finished the restore, and that is
  returned at once as before, so older platforms behave as they did.
- `restore_snapshot` takes `wait` (default true) and `timeout_s` (default
  2700, up to 3600). With `wait: false` it hands back the operation_id as soon
  as the platform accepts the restore and says the restore is still running;
  follow it with `wait_for_operation`. A wait that runs out, or is cancelled,
  is an error saying the restore is still running, never a failure of it; so
  is a read of the operation that fails, which says the restore's outcome is
  unconfirmed and names the operation to follow.
- `get_operation` and `wait_for_operation` name `restore_failed` among the
  failure codes, and say a restore the platform accepted early stays running
  until it finishes.
- The event stream behind `poll_events`, `wait_for_event` and
  `wait_for_file_change` keeps its credential out of the socket URL when the
  computer offers it (OPL-7236). When a computer's `vnc` object reports
  `subprotocol_auth: true`, the socket is opened without the `token` query
  parameter and offers two subprotocols instead: `mandala.v1` and
  `mandala.auth.` followed by the token as base64url without padding. Every
  other parameter (`since`, `watch`) stays on the URL. The flag is re-read on
  every connection, alongside the URL. Without it the socket is opened exactly
  as before, with the token in the URL and no subprotocols, which is what a
  platform or host that does not offer the new form still needs.
- A socket factory passed as `webSocket` (an embedding option) is called as
  before, with one argument: a URL that carries its credential. A factory that
  sets `acceptsProtocols: true` on itself opts in to the new form and is
  called with the URL without its credential and the subprotocols to offer.
  The default factory opts in.

### Fixed

- `wait_for_operation`, and the wait in `restore_snapshot`, no longer repeat
  any part of a response body in their progress messages, log lines or
  answers when a read of the operation fails: not an unrecognised JSON error,
  an HTML page, a plain-text body, or a success answer that was not JSON. They
  give the status and request id instead, and keep the platform's sentence
  only when it came as the message of a JSON error. Nor do they show a record
  of work or usage such a body carried; other tools still do.

## [0.32.0] - 2026-12-11

### Changed

- The secret tools no longer call the 1000-secret cap a lifetime limit.
  `list_secrets`, `create_secret` and `delete_secret` now say what the platform
  counts: secrets held, counting deleted ones still kept. Deleting a secret
  nothing uses frees its place at once; one a computer, credential gateway or
  egress proxy still uses keeps counting until nothing uses it. An agent at the
  cap is now told that deleting unused secrets makes room.
- The guest-token tools (`get_guest_token_setting`, `set_guest_token_setting`)
  and the README say that a guest token may not run a command (`exec`), send
  input, or write or upload a file (those answer `403`; use an API key), and
  that a token ends early when an API key or connected app that could reach the
  computer is revoked or the key expires, with none issued there for ten
  minutes after.
- `list_webhook_deliveries`, `test_webhook` and the README describe how
  deliveries are kept now: finished ones for seven days and at most the newest
  200 in each finished state (`delivered`, `exhausted`, `dropped`), and events
  dropped while the queue is full as one `dropped` delivery per stretch whose
  `last_error` counts them (`queue full: N events dropped`). The `before`
  parameter says to start again from the newest page when a pruned id is
  refused.
- New advice for refusal codes the platform sends: `MACOS_PLAN_REQUIRED` (403:
  a macOS computer is not started, restored or resumed off pay as you go or the
  Internal plan, final until the plan changes), `store_not_encrypted` (409:
  nothing was made, the source is unchanged, a later try may work),
  `MFA_REQUIRED` (403: the account requires two-factor authentication the
  person behind the key has not set up), and `AGENT_DISABLED_BY_POLICY` and
  `SNAPSHOT_SCHEDULES_DISABLED_BY_POLICY` (403: the account's policy turned the
  built-in agent or snapshot schedules off; an owner changes it in Settings,
  under Policies). The last three arrive with `reason` `revoked` or
  `unsupported`, whose generic sentences named a changed role, a suspension or
  "another step first"; the code's sentence is now given instead. A run the
  policy stops part way through is no longer described as the model provider
  refusing the model key. The account policy and closure routes remain
  deliberately not tools.

### Fixed

- The 0.30.0 entry below described the encrypted-storage refusal as an account
  setting that also applies to restores and moves. It is a platform-wide rule,
  returned with `code` `store_not_encrypted` on creating, cloning or building
  a new computer or copy, not on a restore or a move. The entry is corrected.

## [0.31.0] - 2026-12-10

### Added

- The surface tables list the account closure read and cancel
  (`GET /account/closure` and `POST /account/closure/cancel`). No tool
  reaches them, on purpose: whether an account is closed is an owner's
  decision, made in the dashboard after proving who they are, and a model has
  no reason to read it or reverse it. The two SDKs and their CLIs wrap both
  for a person. The README says so.

### Changed

- `list_audit_log`'s description now covers what the platform has added to
  the log: an account closure being requested, cancelled or started, and
  artifacts and retained results the platform removed early from a full store
  (`result.evicted`). It also says that an entry the platform wrote on its own
  has a `system` actor and names no person, and that the target is null when
  an entry is about the whole account. The tool itself is unchanged.

## [0.30.0] - 2026-12-10

### Added

- **`list_audit_log`** reads the account's audit log, newest first, a page at
  a time: who did what (time, action, target, result, detail, and the actor's
  type, id, email at the time, role, how they authenticated, key id, staff
  label and address). Filters `from`, `to`, `actor`, `action` (exact or a `.*`
  prefix) and `target`, with `limit` (1 to 200) and `cursor` paging, all
  checked before the request. When the platform knows entries are missing the
  answer leads with `INCOMPLETE` and carries the gaps. Owners only, with a key
  not confined to a workspace or to computers. Read-only, in the `account`
  tag. The export is deliberately not a tool.
- The surface tables list the account policy read and write
  (`GET` and `PATCH /account/policy`) and its `require_mfa` switch. No tool reaches them: an owner
  decides an account's policy in the dashboard.
- A computer's summary line says `disk encrypted at rest` when the platform
  reports its disk is on encrypted storage (`disk_encrypted`, which the
  structured result carries either way). New computers and copies are made
  only on storage the platform has verified as encrypted; a create, clone or
  build that cannot meet that is refused with `code` `store_not_encrypted`,
  and the refusal's message says so. (Corrected after release: this entry
  first described it as an account setting that also covered restores and
  moves.)

## [0.29.0] - 2026-12-08

### Added

- `clipboardWriteBusy` and `suspendNotStarted` for embedders: the first
  recognises a clipboard write refused with `503` and reason `contention`, the
  second a suspend refusal that carries `suspend_outcome: "not_started"`.

### Changed

- **A clipboard write the guest agent was too busy to take is worth sending
  again.** `write_clipboard` answered `503` with reason `contention` now says
  it clears in about a second, that the text may already be on the clipboard,
  and that sending the same text again after the `Retry-After` is safe, instead
  of telling the model the change may or may not have happened. `isTransient`
  is true for it, on that route only.
- **A suspend refusal says whether saving began.** `suspend_computer` reads
  `suspend_outcome`: with `not_started` it says this attempt was refused
  before it began pausing or saving and can be sent again with the same
  `idempotency_key`, without claiming the computer is running (it may be
  stopped, or still paused from an earlier attempt held for disk-space
  recovery), and points at `get_computer` for its state; without it, it says a
  session may already be saved and to read `get_computer` before any other
  lifecycle action, since `stop_computer` discards a saved session. Its
  description now says only a `409` with reason `contention` clears by waiting
  (`unsupported` needs a stop and a start, and no reason is unclassified) and
  names the `503` for too little disk space.
- **`get_desktop_url` names everything that ends a desktop link.** Besides a
  restart and a workspace move: anyone on the account being removed, having
  their seat suspended or being demoted, an owner transfer during an MFA reset
  (control link only), a rotation of leaked credentials, and the account being
  suspended. The control link's answer no longer says only two things end it.

## [0.27.0] - 2026-12-05

### Added

- `get_guest_token_setting` and `set_guest_token_setting`: read and flip a
  computer's switch for guest identity tokens, the short-lived tokens a program
  on the computer can fetch to call the API without a key on its disk. Neither
  answers a token. `enabled: false` revokes every token the computer holds and
  says how many; owners only. Tagged `secrets`; the read survives read-only.

### Changed

- **A retained capture refused with `429 result_capacity` says nothing was
  captured and to send it again.** `publish_artifact`,
  `retain_execution_output` and the retained reads used to answer a full
  platform store, too many captures in progress or the pause after a stalled
  transfer with "may have committed … do not repeat a capture". The platform
  refuses these before anything is reserved and they clear by themselves, so
  the answer now says so and names the Retry-After. Both capture tools'
  descriptions name the refusal.
- **`delete_agent_thread` says deleting a schedule's thread pauses that
  schedule** (`paused_reason` `thread_deleted`, until
  `resume_agent_schedule`), and that a thread a schedule continues is never
  replaced to make room. It used to say nothing else changes.
- **The schedule tools describe threads as the platform runs them.** A
  schedule without `thread_id` starts each fire afresh and keeps no thread
  (`get_agent_run` reads each run), where they used to promise a new thread
  every fire; and a full thread rolls the schedule over to a new thread that
  carries on from it, so `thread_id` is read back rather than kept.
- **`exec` states the command limit**: at most 65536 bytes, refused with a
  400 before a suspended computer is resumed, and cmd.exe's 8191 characters
  on Windows; a longer script goes through `write_file`. Its `background`
  parameter says a background command keeps the computer awake for its first
  hour only, after which it takes a never-suspend slot of the plan or the
  computer may be suspended, and that a longer job pins the computer with
  `update_computer` `idle_suspend_min: 0`.
- **Webhook health names the two newer security disables.** A webhook disabled
  as `pre_verification` or `reset_unproven_identity` is explained, with the
  same advice as the other security disables: it never comes back on its own,
  and an owner or member re-enables it only after checking its URL with the
  person. `key_revoked` now also names a connected app whose access was
  revoked after its refresh token was reused.

## [0.26.0] - 2026-11-22

### Added

- Agent schedule tools: `create_agent_schedule`, `update_agent_schedule`,
  `list_agent_schedules`, `get_agent_schedule`, `pause_agent_schedule`,
  `resume_agent_schedule` and `delete_agent_schedule` (which takes
  `confirm: true`). A schedule starts a background agent run on a computer at
  each time a cron expression names, on the account's AI credits. Tagged
  `agent`; the reads survive read-only.

## [0.25.0] - 2026-11-21

### Added

- `get_account` keeps `usage.kept_build_gb`, the nominal GB of the template
  builds the account keeps, which was dropped from the answer before. Builds
  share the disk pool and `remaining.configured_disk_gb` leaves them out, so the
  answer now states the room a create or disk resize has (that figure minus the
  builds), or says it is unknown while build history is unread and a create or
  disk growth may be refused with 503.

### Changed

- The polls behind `wait_for_computer`, operation, snapshot and build waits now
  end on any 400, as the TypeScript and Python SDKs do. A 409 polls on a
  clearing word (`contention`, `starting`) only when the word is at the top
  level of the body; one nested under `error` no longer keeps a wait going to
  its deadline.
- `read_clipboard`, `write_clipboard` and `paste_text` no longer say Windows
  computers are refused: the platform serves them there through the signed-in
  desktop session. A session too busy or too new to run the request in time
  answers a 409 with no reason, which the descriptions call worth a bounded
  retry. `get_desktop_url`'s guidance says the same.
- `get_account` describes `capabilities.windows` as a per-account grant from an
  administrator, which no plan includes, rather than a plan permission.
- `get_webhook` and `list_webhooks` explain the `creator_removed`,
  `key_revoked` and `session_revoked` disables: who or what disabled the
  subscription, that it never comes back on its own, and that an owner or
  member may re-enable it with `update_webhook` and `enabled: true` after
  checking its url.
- `create_webhook` says events with `source: "guest"` reach webhooks at a
  limited rate per computer, that one whose data is over 16 KiB of JSON is not
  sent, and that window titles and classes arrive truncated.
- `update_computer`'s `ends_at` says a change made while the computer is being
  stopped for its current end time is a 409 with reason `contention`, as the
  platform sends it.

## [0.24.0] - 2026-11-17

### Added

- `add_ssh_key` takes `replaces`: the id of the person's registration of the
  key that the add may replace, or `null` when they hold none. If theirs has
  changed by the time the add runs, the add is refused as a conflict and
  nothing is replaced. Left out, the add is unconditional, as before.

## [0.23.0] - 2026-11-11

### Added

- `cancel_build` stops one of the account's running builds. Its answer still
  reads `running` until the build has ended, so it says to follow with
  `get_build` or `watch_build`.
- `list_artifacts` and `list_results` list what a computer holds, newest first,
  with how full the computer's and the account's retained quotas are. Each call
  shows at most 300 rows; `offset` (default 0) skips that many of the newest,
  and when older rows exist the reply gives the `offset` to read on with. A
  non-zero `offset` at or past the end is refused.
- `ssh_key_challenge` issues a challenge to prove an SSH key is yours, and
  `add_ssh_key` takes `challenge` and `signature` (both or neither; one alone is
  refused before anything is sent). A key added with them is proven and
  connects to a computer by id or by name.
- `list_webhook_deliveries` takes `state`, `limit` (1 to 100) and `before`. A
  full page says older deliveries may exist and gives the `before` to read on
  with.

- macOS computers, available on request. `get_account` reports
  `capabilities.macos`: `true` only when this account may create macOS
  computers. Against a platform that does not send it, it reads `false`, and
  the tool's description now says what both capabilities mean. A computer's or
  template's `os` can now be `macos` as well as `linux` and `windows`.

### Changed

- `build_template` no longer says a `409` about a secret's value, or a `503`,
  is worth retrying. A secret `409` (reason `unsupported`) is final until the
  secret is replaced; a `503` is an unknown outcome, so it says to call
  `list_builds` before building again. It now describes the one-build-per-account
  `429` and points to `cancel_build`.
- `test_webhook` says a test the platform recorded as `dropped` (its queue is
  full) was never sent, and that new events are being dropped too, instead of
  saying to wait for the endpoint's answer. For replaying missed events it
  points to the computer's own event stream: a client holding the account key
  reads `vnc.events_url` from the REST `GET /computers/{id}` response and
  connects with `since` set to the last delivered cursor. This server does not
  hand out that URL, because it carries a desktop credential.
- An SSH key the platform marks `unproven` is said to connect by computer id
  only, on `add_ssh_key` and in `list_ssh_keys`, which now shows each key's
  possession.
- `get_computer` and the computer listings say when a running computer is held
  paused by its host for disk space, and not to stop or restart it.
- `delete_secret` says that a suspended computer's saved session and memory
  snapshots holding the secret are lost whatever the computer is bound to by
  then, and how to rotate without losing them.
- A capture refused because a retained quota is full (`409`
  `result_quota_exhausted`) says nothing was captured and names the listing and
  delete tools, instead of saying the capture may have committed.
  `publish_artifact` and `retain_execution_output` describe that refusal.
- New refusal words: reason `unsupported_on_macos` is final, and the codes
  `STORAGE_OVER_PLAN` (`402`) and `MACOS_LICENCE_REQUIRED` (`403`) each say what
  clears them.

## [0.22.0] - 2026-11-01

### Added

- Pay as you go. An account without a subscription can pay for computers from
  prepaid credits, by the second while they run. `get_credits` now says how the
  account is billed and, on pay as you go, what its computers cost an hour now
  and how long the balance lasts at that rate. A platform that does not send
  these fields is read as before.
- A refusal for a pay-as-you-go balance too low to start something (a 402 with
  `code` `INSUFFICIENT_BALANCE`) now tells the model that nothing was started,
  that retrying does not help, and that credits need adding on the Billing
  page. It does not report a plan limit. The answer says how far short the
  balance is, and carries `projected_micros` and `required_micros`.

### Changed

- `run_agent` and `start_agent_run` are offered from $0.02 of available AI
  credits, the least the platform admits, rather than $0.25. `max_cost_usd` still
  starts at 0.25.

### Fixed

- An API key that expires is never given a computer's desktop credentials, and
  `wait_for_event`, `poll_events` and `wait_for_file_change` went on reporting a
  stream that was reconnecting, forever. They now end with an answer that names
  the key and says one without an expiry is needed, and `get_desktop_url` names
  the same cause. A computer with no desktop credentials under any other key
  keeps retrying as before.
- `publish_template` refused because a ref is taken now says to bump
  `metadata.version`, not to read a path. The advice for `exists` on any other
  route no longer assumes a file.
- A `403` without `reason: "revoked"` is no longer put down to a changed role or
  a suspended account. It names what it can be: a role too low, a key limited by
  workspace, computers or expiry, or an unverified email address.
- `write_file` no longer says incomplete contents are never published. That holds
  only with `overwrite: false`: a default write goes straight to the path, so a
  failed one can leave part of the new file, with the old one gone.
- Tool descriptions, the skill and the README now say what the API reference
  says about pay as you go, a file tool's `400` on a stopped computer, a funded
  call in flight when a run is cancelled, gateway secret values, `gap` and final
  webhook deliveries and suspended accounts, background handles that expire, and
  the `409` for an end time changed during its own stop. The skill lists the
  `account` tag and the hosted endpoint. The `provider` argument no longer names
  a variable a hosted session does not use.

## [0.21.0] - 2026-10-30

### Added

- **A computer's end time: `ends_at` and `ends_in_hours` on `create_computer`
  and `update_computer`.** The computer stops by itself at that time, as
  `stop_computer` would, with its disk kept; it fires once. Give an RFC 3339
  time or a number of hours from now (fractions allowed), not both. On
  `update_computer` it must be the only field, and `null` clears it; both
  mistakes are refused before any request. `get_computer` and the computer's
  summary line show `ends_at` when one is set. An answer that does not confirm
  the end time asked for is a tool error naming the computer: no `ends_at`, a
  malformed one, a different one (such as an earlier end time left in place,
  as a platform that predates end times answers), or one still there after
  clearing it. The computer is left as it is, never stopped or deleted. An
  `ends_at` must come back as the same instant, to the second. An
  `ends_in_hours` end time is checked against the platform's own clock (the
  answer's `Date` header), so a local clock that is off does not refuse one
  that was applied: it must lie within [Date + hours − request duration − 2 s,
  Date + hours + 2 s]. Without that header the local window is widened by ten
  minutes either way, and the answer succeeds but says the end time is
  UNCONFIRMED. A clear is confirmed by the absence of `ends_at`. A same-key retry answered with the first request's stored
  answer (a replay) can only be checked to be no later than asked for: past
  that (Date + hours + 2 s with a `Date` header) it is an error, and otherwise
  the answer succeeds but says the end time is UNCONFIRMED, shows it, and asks
  for `get_computer` to check it.
- **API key limits in `whoami` and `list_api_keys`.** Each key now carries
  `expires_at` (when it stops working, `null` for never) and `computer_ids`
  (the only computers it may reach, `null` for every computer its scope
  reaches). An expired key is refused with 401 `API key expired`. Minting
  keys stays out of this server, as before.
- **`auth_header` on `create_credential_gateway_binding`.** `x-api-key` has
  the platform send the secret as `x-api-key: <secret>` rather than
  `Authorization: Bearer <secret>`, which is what an Anthropic key needs; the
  answer then says Claude Code inside the computer runs with
  `ANTHROPIC_BASE_URL=<base_url>` and `ANTHROPIC_API_KEY=mandala-placeholder`.
  Left out, nothing is sent and the default stays `authorization`. Listings
  and the create say which header each binding uses (a binding with none
  reported reads as `Authorization: Bearer`), and that the computer may send
  the placeholder in either header. The described limits are now a 7 MiB
  request, a 64 MiB answer and 10 minutes per call, with streamed answers.

## [0.20.0] - 2026-10-29

### Added

- **Credential gateway: `list_credential_gateway_bindings`,
  `create_credential_gateway_binding`, `delete_credential_gateway_binding`.**
  Let programs inside a computer call an HTTPS API with a secret from the
  account's store without the secret ever reaching the computer: they call the
  binding's `base_url` with a placeholder Bearer token, and the platform sends
  the request on with the secret, for the one origin, path prefix and methods
  the binding allows. The create's answer says how to call it. An origin with
  a path, query, port or credentials, a relative path prefix, and an empty,
  repeated or unknown method are refused before any request. An answer that is
  not a binding is never described as one, and a delete of an id that is not
  there says nothing was revoked. The new `credential_gateway` tag selects the
  three tools.

## [0.19.1] - 2026-10-29

### Fixed

- A fresh install (`npx mandala-computer-mcp`, `npm i mandala-computer-mcp`)
  listed no tools: `tools/list` answered `-32601 Method not found`. Since
  2026-10-23 such installs resolved `@modelcontextprotocol/sdk` 1.32.2, which
  sets up its tool handlers when the server is built, and the server then
  removed them. Every 0.x release from 0.13.0 to 0.19.0 is affected on a fresh
  install. The handlers are now left in place, and the SDK is pinned to an exact
  version.

## [0.19.0] - 2026-10-28

### Added

- `start_agent_run` accepts `max_steps` up to 500 (default 20). The foreground
  `run_agent` and chat tools keep the ceiling of 100.
- `time_limit` stop reason. Every agent run has a fixed 60-minute wall-clock
  limit; reaching it ends the run with `stop: time_limit` and keeps the work
  already done. `get_agent_run` says so above the JSON, and the run tools'
  descriptions now say that a background `completed` status only means the
  loop ended: `stop: end_turn` is the one that means the task finished.

### Changed

- `stop` tells the model the guest now gets up to 45 seconds to shut down on
  its own (was 20), that an ordinary stop can take about 83 seconds to answer,
  and that the MCP client should allow at least 95 seconds for the call;
  `force` saves those 45 seconds. The README and the plugin skill say the same.

## [0.18.0] - 2026-10-24

### Added

- `exec_poll` and `exec_kill` say, above the JSON, when a background command's
  output cannot be read (`output_unavailable`, today `"daemon_restarted"`): the
  command was already running when the service on the computer's host
  restarted, so its status and exit code are reported with empty streams. The
  two tool descriptions explain the case, including that `exec_kill` is refused
  for such a command while it still runs.
- `get_execution` passes `output_unavailable` through and says, above the JSON,
  that the execution's output cannot be read and that running the command again
  does not recover it. Absent, `null` and empty leave it unset; any other value
  that is not a short lowercase word reads `"unknown"`. Its description explains
  the route's 409s: `contention` is worth sending again shortly after the host
  service restarts, and a 409 with no reason is the guest agent not having
  confirmed the command for five minutes, which a later read can get past once
  it does but an immediate retry does not.
- `read_execution_output` says a 409 with code `output_unavailable` that also
  carries the `output_unavailable` marker (for a recovered command,
  `"daemon_restarted"`) is final: sending the read again will not help. Without
  the marker it is a guest log that could not be opened, which just after a
  command starts can be one not created yet, so a later read can succeed. The
  refusal text of both execution reads now follows the platform's
  classification — `contention` worth sending again, a marked
  `output_unavailable` final, and an unclassified 409 not to be retried in a
  loop — where every 409 used to read the same.
- `exec_poll` no longer calls a 409 with no reason final, in its description or
  in the refusal itself: for a recovered command it is the guest agent not
  having confirmed its state for five minutes, which a later poll gets past
  once the agent answers or the command exits. The refusal says not to poll in
  a loop and to check the computer's health. `exec_kill` keeps the general
  advice, since its refusal holds while the command runs.
- `exec_poll` and `exec_kill` say, above the JSON, when `command` is only the
  first part of a recovered command line (`command_truncated`, at most the first
  1 KiB). `command` and `command_truncated` stay in the JSON as sent.

### Security

- **Lockfile takes `body-parser` 2.4.0 and `fast-uri` 3.1.9.** `body-parser`
  2.0.0–2.3.0 could be held busy by trailing bytes after a compressed request
  body, which reaches the `--http` server through Express; `fast-uri` before
  3.1.9 had several URI parsing issues. Both are within the existing ranges.
- **Tool arguments are validated with zod 4.** zod before 4.6.6 could exhaust
  memory validating an oversized constrained collection (GHSA-mrhx-c7xc-m3w5),
  and no 3.x release is patched, so the server now requires zod `^4.6.7`. Over
  `--http` that is every caller's arguments.
- **A tool call's arguments may hold at most 100,000 array elements and object
  members.** The count is taken as the request arrives, before it is parsed or
  any schema runs, because an array with no maximum of its own was validated
  element by element, keeping an issue for each bad one, however many arrived.
  A call over it, to any tool name, is refused with
  `arguments contain more than the maximum of 100000 elements`. Over `--http`
  the budget covers a whole batch, whose calls are validated side by side: a
  batch whose `tools/call` arguments exceed it between them is refused with a
  `413` and none of its calls is run.

### Changed

- **Refusals of invalid tool arguments use zod 4's wording.** Each still names
  the argument and what was wrong with it, in different words: `Required`
  becomes `Invalid input: expected string, received undefined`,
  `Expected number, received string` becomes
  `Invalid input: expected number, received string`, an unknown argument is
  `Unrecognized key: "name"` rather than `Unrecognized key(s) in object: 'name'`,
  an enum miss is `Invalid option: expected one of "a"|"b"`, a bound is
  `Too small: expected number to be >=1`, and a fraction where a whole number
  is needed is `expected int, received number`.
- **Integer arguments are limited to the safe-integer range, and say so.** An
  integer argument with no upper or lower bound of its own now lists
  `minimum`/`maximum` of ±9007199254740991 in `tools/list`, and a value
  beyond it is refused rather than sent. An integer argument that reuses
  another's definition is now listed in full rather than as a `$ref` to it,
  and a map argument (`env`) lists `propertyNames: {"type": "string"}`.
  Nothing else in any tool's input schema changed.

## [0.17.2] — 2026-10-22

### Fixed

- Correct public-URL guidance: omitted access is public on paid plans and private
  on trials; private URLs support appropriately scoped account API keys and
  dashboard browser sign-in. Trials cannot request public access.
- Describe runtime, storage and exec usage as resource consumption rather than
  extra subscription charges. AI-credit and model-provider billing is unchanged.
- After an uncertain URL creation with omitted access, report access as unknown
  until listed instead of assuming public. Preserve the warning against replay.
- Document the five intentional API operation exclusions in the surface check.

## [0.17.1] — 2026-10-21

### Changed

- **A free trial's refusals say what happened and what to do.** On a trial
  account the platform answers a create, start or resume with a `503` carrying
  `code: "TRIAL_FULL"` (every trial slot in use, with a `Retry-After`) or
  `"TRIAL_UNAVAILABLE"` (trials paused), decided before anything is sent. These
  were answered as a change that may or may not have happened; they now say
  nothing happened and nothing was used up, give the wait for `TRIAL_FULL`, and
  on a keyed tool say the same `idempotency_key` is safe to send again.
  `isTransient` is unchanged for both. The `402`s `TRIAL_LIMIT`,
  `TRIAL_CREATES_USED` and `PLAN_REQUIRED`, and the `409`
  `TRIAL_CREATE_PENDING`, each get their own sentence instead of the general
  plan or unclassified-conflict one. `TRIAL_CREATE_PENDING` says to poll
  `list_computers` for the computer being made, which may not be listed yet,
  rather than to create another, and never to resend the create on a timer.

## [0.17.0] — 2026-10-19

### Changed

- **A start refused while the platform updates says nothing started.** While
  the platform updates, it refuses new agent runs for a few minutes with a `503`
  carrying `reason: "draining"` and a `Retry-After`, before anything starts.
  `run_agent` used to answer it as a change that may or may not have happened,
  `start_agent_run` as a run that may have started, and `run_agent_chat` as work
  that may already be billed. All three now say that nothing started and nothing
  was billed, and give the seconds to wait before sending the same call again.
  Their descriptions say so too. Every other `5xx` keeps the uncertain answer,
  and this server still resends nothing itself.
- **`isTransient` is true for that refusal.** It is the one change answered
  `503` that the exported `isTransient` calls worth sending again unchanged, and
  only with `reason: "draining"` at the top level of a flat body that records
  no run: a body that also reports steps, usage, a cost or a thread keeps the
  uncertain answer. The rule covers only the `503`: `reasonKind` does not
  classify `draining`.

## [0.16.0] — 2026-10-18

### Added

- **Background agent runs.** `start_agent_run` starts the same run `run_agent`
  does, on the same payer and with the same arguments, and answers at once with
  a `run_id` instead of holding the call open for minutes. `get_agent_run` reads
  it back — status, every step so far, cost on AI credits, and how it ended —
  and is meant to be polled; `list_agent_runs` pages through the account's runs
  (`computer_id`, `status`, `limit`, `before`), and `cancel_agent_run` stops one.
  Every answer says in words that only `completed` with `stop: end_turn` is a
  finished task, and that an `interrupted` run may have done more than it
  recorded. `start_agent_run` is registered exactly when `run_agent` is; the
  other three always are, since a run can be started from any client.
- **Kept conversations.** `run_agent` and `run_agent_chat` take `thread_id`, to
  continue an earlier run's conversation on the same computer, and `store:
  false`, to keep nothing; both refuse the two together before sending anything.
  Their answers name the thread a run was kept in, a failed run's included.
  `list_agent_threads` and `get_agent_thread` read kept conversations, warning
  about turns that ended `running`, `aborted` or `interrupted` (an answer holds
  the newest turns that fit in about 48,000 characters, and `before_turn` reads
  further back), and
  `delete_agent_thread` (with `confirm: true`) removes one. All seven new tools
  are in the `agent` tag; the four reads stay under `MANDALA_READ_ONLY`.

### Changed

- **`run_agent_chat` no longer says earlier messages are ignored.** The platform
  now gives the model the user and assistant messages before the last user
  message as the conversation so far, and the description says so.
- **A run that ran out of rate budget says so.** `stop: rate_limited` reads as a
  run that did not finish, rather than as an unrecognised ending.

## [0.15.0] — 2026-10-18

### Changed

- **Wait tools end on a refusal that waiting cannot change.** `wait_for_computer`,
  `wait_for_operation`, `move_computer`, `create_snapshot`, `delete_snapshot`,
  `get_build` and the event stream's reconnect used to poll through every 409
  until the deadline, up to 15 minutes, and then report a timeout. A 409 with a
  permanent `reason` (`unsupported`, `running`, `exists`, `revoked`,
  `name_taken`, `stale_revision`, `stale_capture`), or with the code
  `idempotency_outcome_unknown` or `template_image_preparing`, now ends the wait
  at once with that refusal. `contention` and `starting` (on a 400 too), and the
  codes `idempotency_in_progress` and `WORKSPACE_MOVING`, still poll. A 409 with
  no `reason` ends the wait too, except on `wait_for_computer`'s desktop probe,
  where it is the documented answer for a desktop session that is not up yet.
  `wait_for_computer`'s probes still poll through `unavailable`, because the
  status read that follows names a stopped computer itself. The same rule as
  both SDKs.
- **Listings fail on a row they cannot read.** `list_computers` and
  `list_snapshots` used to drop a row that was not an object with a warning, and
  kept one with no `id`; either now fails the call, as `list_webhooks`,
  `list_webhook_deliveries` and `list_ssh_keys` already did. A webhook row whose
  `events` or `computers` is not a list of ids fails `list_webhooks` too: an
  unreadable `computers` read as `[]` would mean every computer.
- **`exec` refuses an `env` past the platform's caps before sending it:** at
  most 64 entries, each at most 4096 bytes counted as `NAME=value` in UTF-8.
  The platform refuses the same, so this saves only the round trip. `create_webhook` and `update_webhook` refuse a `url`
  over 2048 characters the same way. The caps are in the tool descriptions, and
  `check:surface` now compares 9 of the platform's limits, not 5.
- **The Claude Code plugin pins the server it starts** to its own version
  (`npx -y mandala-computer-mcp@0.15.0`), so a plugin runs the server its skill
  was written for rather than npm's latest. A test and the release workflow hold
  the pin to the package version.

### Fixed

- **`watch_build` reports a stream the platform ended over the caller's
  authority as that refusal.** An `error` frame carrying a `status` (a revoked
  key, a role taken away) now reaches the model with its status, `reason` and
  request id and the advice for it, rather than "call get_build", which the same
  caller would be refused.
- **MCP Registry entry:** `MANDALA_API_KEY` names the current page (Settings →
  Credentials → API keys), `MANDALA_MODEL_KEY` says it enables `run_agent_chat`
  and makes `run_agent` bill the key instead of AI credits, and the optional
  `MANDALA_PROFILE`, `MANDALA_BASE_URL`, `MANDALA_COMPUTER_ID`,
  `MANDALA_NO_LIFECYCLE`, `MANDALA_READ_ONLY` and `MANDALA_TAGS` are declared.
- `delete_workspace` says that webhook subscriptions confined to the workspace
  are deleted with it, with their delivery records, and account-wide ones are
  not. `write_file_chunk` says a 404 from an older host means resumable upload
  is unavailable there, and not to resend the chunk through `write_file`.
- A `stale_capture` refusal met outside `screenshot` now carries advice.
- The skill no longer says the Python distribution has a `mandala` command; it
  is `mandala-py`, with no `login`.

## [0.14.0] — 2026-10-16

### Added

- **Resumable upload tools.** `write_file_chunk`, `get_file_upload` and
  `cancel_file_upload` upload a file of up to 2 GiB to a Linux computer with
  Python 3, in the `files` group (and not in read-only mode). Each call carries
  at most 256 KiB of decoded base64, to keep transfers out of the model's
  context — the SDK or CLI is the better tool for large local files. The model
  keeps a fresh 32-character lowercase hex `upload_id`, sends chunks at the
  confirmed `offset`, and reads status after any error before retrying; the
  last chunk publishes atomically, and `overwrite: false` refuses an occupied
  destination. Cancel removes staging and the completion receipt, never the
  published file. Staging uses guest disk until cancelled and does not expire.
  `write_file` is unchanged.

## [0.13.2] — 2026-10-16

### Security

- **Dependencies with published advisories updated.** `@modelcontextprotocol/sdk`
  1.32.1 and `undici` 6.29.1 are now the minimums; the lockfile also takes
  `proxy-addr` 2.0.8 (IPv4-mapped IPv6 spoofing of the trusted-proxy check,
  which the hosted `--http` server uses for its per-address budgets), `qs`,
  `ip-address`, `hono` and `fast-uri`. Development moves to vitest 4.1.12,
  which still runs on Node 20. `npm audit` is clean, and CI now runs it on
  every pull request and daily.

### Fixed

- **A release now reaches the MCP Registry reliably.** 0.13.1's listing was
  refused because the registry checked npm seconds after the publish, before
  npm served the new version. The release workflow now publishes the listing
  from a job of its own that waits for npm to serve the version with the right
  `mcpName`, retries the publish, and can be re-run without publishing to npm
  again.

## [0.13.1] — 2026-10-15

### Added

- **Listed in the official MCP Registry** as `io.github.mandalacomputer/mcp`,
  with both the npm package (stdio) and the hosted endpoint at
  `https://app.mandala.computer/mcp` (streamable HTTP, OAuth). `package.json`
  carries the matching `mcpName`, and each release tag now republishes
  `server.json` to the registry. No change to the tools.

## [0.13.0] — 2026-10-13

### Added

- **Public URLs: `list_public_urls`, `create_public_url`,
  `update_public_url`, `delete_public_url`.** Serve a port inside a computer
  at `https://<label>.<base_domain>`, where `base_domain` is the one the
  listing answers (e.g. `mandala.dev`). A URL is public by default, and the
  create's answer says so in its first sentence; `access: "private"` requires
  an API key of the account. Port 22 and an empty update are refused before
  any request. An answer that is not a public URL is never described as one:
  a create, update or delete whose answer cannot be read says the change may
  have happened and to check `list_public_urls` first, and a URL answered as
  turned off (`disabled: true`) is described as answering 404 to everyone. A
  delete of an id that is not there says nothing was deleted, and that the
  same 404 answers a computer the key cannot see. A deleted URL's label stays
  with the account: no other account can ever take it, and the account may
  use it again unless the platform has blocked it. A listing marks the URLs
  past the computer's limit, which answer 404. The create says who sees the
  one-time notice page (any request that looks like a browser opening a page,
  program or not), that `mandala-skip-warning: 1` skips it, and that in the
  computer's own browser, where `open_url` cannot send headers, Continue is
  the way past it. Each refusal code (`LABEL_TAKEN`, `PUBLIC_URL_LIMIT`,
  `PUBLIC_URLS_BLOCKED`, `PUBLIC_URLS_DISABLED`, `WORKSPACE_MOVING`) gets its
  own advice. The new `public_urls` tag selects the four tools.

- **`move_computer_to_workspace`** (OPL-5932) changes which workspace a
  computer belongs to, and so who can reach it. It needs an account-wide member
  or owner key, an explicit `computer_id` and `workspace_id` (`null` for none),
  and a stopped computer with no saved session, snapshots, secret bindings or
  proxy credentials; it never removes any of those to force a move. It is in
  the `lifecycle` tag. A move replaces the computer's desktop and share
  credentials, which `get_desktop_url` now says.

- **`list_workspace_members` reports `seat_suspended`** (OPL-5919): true while
  a member waits for a seat on the account and cannot act on it. The answer
  says how many are waiting. A value that is not a boolean fails the listing.

- **Activities keep `funded` and `cost_usd`** on a managed-agent run summary:
  whether the account's AI credits paid for the run, and the charge.

- **The platform's error `code` in error results.** An error result carries
  it as `code` in its metadata, and `APIError.code` carries it for embedders,
  so two refusals with one status, such as `LABEL_TAKEN` and
  `PUBLIC_URL_LIMIT`, can be told apart without reading the sentence. The two
  SDKs' CLIs carry the same word as `api_code`.

### Changed

- **Every tool refuses an argument it does not declare.** The listed schemas
  already said `additionalProperties: false`, but about a hundred tools
  silently dropped an unknown key and went ahead without it: a misspelt
  `workspace_id` on `create_secret` stored the secret account-wide, a misspelt
  `resume_only` on `start_computer` did a full start, and a misspelt flag on
  `delete_computer` still deleted. Now an unknown key is an input error that
  names it, and nothing is sent. Nested objects (a screenshot `region`, a
  snapshot schedule's `set`) are strict too, and so is a top-level
  `__proto__`, which the MCP SDK's own parse used to drop before any schema
  ran; it is refused over stdio and HTTP alike. A client that sent extra keys
  and relied on them being ignored now gets an error.

- **A 409 the platform did not classify is final: `isTransient()` answers
  `false`.** The platform documents a 409 without a `reason` as unclassified,
  and a client treating 409 as uniformly transient loops forever on the
  refusals that are decisions: a public URL label that is taken
  (`LABEL_TAKEN`), a computer at its public URL limit (`PUBLIC_URL_LIMIT`), a
  webhook past the subscription cap, a test of a disabled webhook, an SSH key
  already registered, the SSH key limit, the cap of sixteen background
  commands. A 409 is now transient only with `reason` `contention` or
  `starting`, or with `code` `idempotency_in_progress` or `WORKSPACE_MOVING`
  and no word saying otherwise (`WORKSPACE_MOVING` with `reason:
  "unsupported"` is final). A word this version does not know is no answer, so
  on its own it leaves the 409 final. The TypeScript SDK, the Python SDK and
  the MCP server classify every 409 the same way. A word that clears now
  counts only at the top level of the body and only on a 400 or a 409, as both
  SDKs read it: a nested word grants no retry, and a 5xx carrying `contention`
  keeps its status's own answer. An unclassified 409 now says so in the tool's
  answer — the platform did not say it clears, so do not send it again
  unchanged — and the server instructions no longer say most 409s pass.

- **Retry advice is given only where `isTransient()` agrees.** A word that
  clears is said to clear only on a 400 or a 409, so a 500 carrying
  `contention` is not told to send again. "Call again with the same
  `idempotency_key`" is given only for the passing `idempotency_in_progress`
  409, not beside a word that does not clear or on another status. Each code's
  advice is given only on the status the platform sends it with, so a 401 to
  405 keeps its own never-retry sentence, and a word this version knows beside
  a code speaks instead of the code's advice; `WORKSPACE_MOVING` says to send
  it again only where `isTransient()` does.

- **The advice for `reason: "unsupported"` names no subject.** It said "this
  computer cannot do it at all … the same forever", which was wrong for a
  workspace that still holds computers or secrets, or a workspace change that
  has not settled: a step clears those. It now says waiting will not change the
  answer and the message names the step, if there is one.

- **A 403 `PUBLIC_URLS_BLOCKED` gets its own advice** rather than "a role that
  changed or an account suspended": the platform turned public URLs off, and
  neither retrying nor waiting changes it.

- **`delete_computer` reports a deletion only on the platform's word**:
  `computer_deleted: true`, or `ok: true` with no `error` on a plain delete. A
  2xx that confirms nothing — `{error, computer_deleted: false}` with no `ok`,
  `computer_deleted: null`, an empty body — is reported as unconfirmed, and the
  session stays bound to the computer.

- **Webhook, webhook delivery and SSH key listings fail on a malformed row**,
  which used to be dropped: `list_webhooks` (a row that is not an object, or
  is missing its `id`, its `url` or a boolean `enabled`),
  `list_webhook_deliveries` (one missing its `id`, `state` or `attempts`) and
  `list_ssh_keys` (one without an `id`). The new `list_public_urls` reads its
  rows the same way. A row left out was a subscription or a key that may be
  live, missing from the answer read to find out. The TypeScript SDK and the
  Python SDK fail on these rows too.

- **`delete_workspace`** says a workspace holding active secrets is refused too,
  and that the way out is to move its computers with
  `move_computer_to_workspace` (or delete them) and delete its secrets.

- **`stop_computer`** says an ordinary stop waits up to 20 seconds and then
  forces the computer off itself, so `force` only skips that wait. It was
  described as the fix for a stop that fails, which sent agents to cut power
  for nothing.

- **`create_computer` that did not start** no longer says a second start
  often works: a start refused for low disk answers the same until space is
  freed, so the answer says to wait rather than loop.

- **`list_moves`, `list_operations` and `get_operation`** say that a key
  confined to a workspace sees only that workspace's computers.

- **The server instructions** say workspace moves need `computer_id`
  explicitly, where the rest of the computer tools can use the selected one.

- **Docs.** The skill gains public-URL guidance (public by default; pass
  `access: "private"` unless the user wants it open) and
  `move_computer_to_workspace`, and says the five operations without a tool —
  minting and revoking API keys, and the three browser-connection routes — are
  left out on purpose. The README says the same, and that every tool refuses
  an unknown argument.

## [0.12.0] — 2026-10-11

### Added

- **`screenshot` takes `capture`, to crop the frame you measured.** A live
  screenshot now names its capture and gives the capture's own size, before
  any cropping or scaling. Send that name back as `capture` with `region` and
  the crop is cut from that same frame, not from whatever the screen shows by
  then. With `capture`, `fresh` is no longer defaulted to true, and
  `fresh: true` beside it is refused with nothing sent. This replaces the
  0.11.0 note that `screenshot` did not offer `capture` yet. The skill and the
  README describe it.

- **`run_agent` and `run_agent_chat` take `provider`, and accept OpenAI
  keys.** `provider: "openai"` runs `gpt-6.1-sol` by default, and a GPT or
  o-series `model` selects OpenAI without it; a custom model name needs an
  explicit `provider`. `MANDALA_MODEL_KEY`, or `X-Model-Key` over HTTP, must be
  a key for that provider. Leaving both out keeps the Anthropic default.

- **`run_agent` runs on the account's AI credits when no model key is
  configured.** The server reads `GET /credits` on the session's own key —
  once at startup over stdio, per session at initialize over HTTP, with that
  caller's bearer — and registers `run_agent` only when the account is not
  frozen and has at least $0.25 available. Any failure of that read leaves the
  tool out. On credits the tool takes `max_cost_usd` (0.25 to 20) and not
  `system` or `provider`, sends no `X-Model-Key`, and its answer reports
  `cost_usd` and `credits_remaining_usd`. A model key still always wins, the
  hosted server still never uses an operator's key or setting, and
  `run_agent_chat` stays BYOK only.

  A `402` carrying `top_up_url`, before the stream or on it, is reported as the
  account's credits not covering the run, with the billing page resolved
  against the API's origin and the code `insufficient_credits`, and the stops
  `credits_exhausted` and `max_cost` read as runs that did not finish. The
  platform reports its AI service failing as `Mandala AI is unavailable` over
  its provider's status; on a run on credits, that sentence at any status, and
  any `402` without `top_up_url`, reads as the AI service failing, not as the
  caller's credential (401), role (403), the computer (404), the request
  (413), the plan or a model key's billing. The advice is to try later and,
  when steps already ran, to send only what is left. Keyed runs are unchanged.

- **`get_credits`** reads the account's AI credits: available, balance, held,
  debt, frozen, this period's plan grant, the unexpired lots and a page of the
  journal (`before`, `limit`). In the `usage` tag.

### Changed

- **Clicks are measured against the capture size, not the computer's
  `resolution`.** The server instructions and `get_computer` say so: the size
  a screenshot returns can differ from the computer record's `resolution`.

- **A `stale_capture` refusal is permanent.** The capture it names is gone,
  and sending the name again cannot bring it back. Take a new screenshot
  without `capture`, remeasure the region and use the new name.

- **`run_agent` reads every documented stop.** `pause_turn`, `incomplete` and
  `safety_check` each get their own first line as a run that did not finish,
  in place of a bare `ended: …`. A cost that is not a finite, non-negative
  number is left out of the answer rather than repeated.

## [0.11.0] — 2026-10-08

### Changed

- **No change to the tools.** Released alongside `mandala-computer` 0.11.0 so
  the two keep one version. The screenshot route's new `capture` parameter,
  which cuts a picture from the capture an earlier screenshot named, is not
  offered by `screenshot` here yet.

## [0.10.0] — 2026-10-03

### Added

- **An input tool's `context` includes the page in Chromium.** When the
  focused window is Chromium the answer carries `page`: its URL, title and one
  line per interactive element visible in it, saying what it is, what it says
  (with its accessible name too when that differs, so two "×" buttons are
  told apart) and the point to click. When there is no page, `page_not_read` gives the
  platform's reason (another window focused, Chromium not listening, an older
  computer image) beside the windows, which used to be dropped.

- **`create_computer` and `list_computers` take `workspace_id`.** An
  account-wide key creates a computer in that workspace, with its secrets named
  from that workspace's scope, and lists one workspace's computers, or with
  `'unassigned'` the ones in none. A workspace the key cannot reach is not
  found. An empty filtered listing says the filter matched nothing rather than
  that the account is empty. Needs a platform that accepts `workspace_id` on
  these two routes; an older one creates in no workspace and lists everything.

- **`create_computer` and `list_computers` use the saved profile's default
  workspace.** Started from a profile with a default from
  `mandala workspaces use`, a call that leaves out `workspace_id` creates in,
  or lists, that workspace, as `mandala computers create` and `computers list`
  and the secret tools already did; an explicit `workspace_id` always wins. A
  secret created in the default workspace could not be bound to a computer
  created here, which landed in none. Both say when the default chose the
  workspace. When `~/.mandala/defaults.json` cannot be read, `create_computer`
  without `workspace_id` is refused with nothing sent, and `list_computers`
  lists unfiltered. Explicit and environment keys, and the hosted server, are
  unchanged.

### Changed

- **The clipboard guidance names the Wayland tool.** `read_clipboard`,
  `write_clipboard` and `get_desktop_url` with `control: true` said the
  clipboard tools need `xclip` in the image, which is only the X11 half: a
  Wayland image such as Omarchy needs `wl-clipboard` (`wl-paste`/`wl-copy`)
  instead, and the platform's permanent 400 there names that tool. They now
  name the tool each desktop needs, and so does the README. Wording only.

- **`remove_ssh_key` and `set_computer_ssh` say what the platform does.**
  `remove_ssh_key` said a session already open with the removed key goes on
  until it disconnects; the platform closes any session opened with it as each
  computer receives the new key list, within moments. `set_computer_ssh` now
  also says the keys of a member whose seat is suspended do not log in.
  Wording only.

- **`delete_workspace` says only an empty workspace can be deleted.** Its
  description, its success text and the README said a deleted workspace's
  computers were kept, and an agent that trusted it was then told by the
  platform's 409 to delete computers it had been told would survive. The
  platform refuses to delete a workspace that still holds computers (409,
  saying how many) and deletes and revokes nothing. Documentation only.

- **`list_ssh_keys` says where each key works from this account**: every
  account, this account only, or another account only, from the key's `reach`
  (which other account is never said). When a listed key is bound to another
  account it says that this account's computers refuse it, that adding it
  again is a conflict and this API key cannot remove it, and what to do:
  remove it and add it again from the dashboard, or add a separate key.
  `remove_ssh_key`'s not-found answer now includes a key bound to another
  account, which an API key cannot remove.

- **`remove_ssh_key` says it removes only a key bound to this account.** The
  platform now removes, for an API key or connected app, only a key that
  `list_ssh_keys` marks "this account only". A key added from the dashboard
  ("every account") answers as if there were no such key, like one bound to
  another account, so a leaked credential cannot take away SSH access the
  person uses on other accounts. The tool's description says so, and its
  not-found answer no longer says the key may already be gone or the id wrong:
  it says nothing was removed, names the keys this connection cannot remove,
  and that those are removed from the dashboard.

- **`list_ssh_keys`, `add_ssh_key` and `set_computer_ssh` say a key added
  through the API is bound to its credential.** A key registered with
  `add_ssh_key` now reaches only the account the API key (or connected app)
  acts on, and is removed when that credential is revoked; a key added from the
  dashboard still reaches every account where the person is an owner or member.
  The tools' behaviour is unchanged.

- **The template and build tools say which need an account-wide key.**
  `publish_template`, `get_template` (on the account's own namespace),
  `retire_template`, `build_template`, `list_builds`, `get_build` and
  `watch_build` now say the platform refuses a key confined to a workspace
  with a 403; such a key can still list templates, read `system` ones and
  launch a template by its ref. `build_template` says its secrets resolve among
  the account-wide ones, no longer "in your scope". The README's partial-listing
  section no longer says a workspace-scoped key gets no marked rows on any
  listing: its computer listing marks the rows the platform's record holds as
  unreachable or being deleted, and it cannot list builds at all. The tools'
  behaviour is unchanged.

- **`wait_for_computer` with `until: "guest"` returns within moments of a
  computer's secrets landing**, rather than up to a whole poll interval later.
  While a running computer's secrets are on their way, its browser or egress
  proxy is pending, or its desktop session is not logged in yet, the wait now
  polls 250ms after its first read, doubling up to the usual 2s. A poll that
  failed still waits 2s, or the `Retry-After` the platform sent.

### Fixed

- **`move_computer` reports the outcome of the move it started, not a later
  one.** The platform keeps one move row per computer, so once a move has
  finished another caller can start a second and replace the row, and the
  tool's wait matched the row by computer id alone. It now matches the row
  whose `started_at` equals the one the platform answered the move with, and
  when this computer's row carries a different one it refuses, saying a newer
  move (started at that time) replaced it and that `list_moves` shows it,
  instead of reporting the newer move's outcome as this one's. A move answered
  with no `started_at` is still matched by computer id. This matches
  `waitForMove(move)` in `mandala-computer` for TypeScript.

- **`add_ssh_key` takes a .pub file as read, trailing newline and all.** The
  platform refuses a `public_key` holding any line break, and the tool sent its
  argument untouched, so the contents of a .pub file (which end in a newline)
  were refused with a 400 "public_key must be one line holding one key".
  Surrounding whitespace is now dropped before the key is sent, as both SDKs
  already do; a key that is blank once trimmed is refused without sending
  anything. A line break inside the key is still sent, and still refused.

- **`list_operations` no longer says dashboard calls record none.** The
  platform records the dashboard's lifecycle calls the same way and lists them
  with the API's, all but a move; the tool's description now says it lists the
  operations started on the account from either.

- **An event stream refused for the open-stream cap now stops and says so,
  instead of staying `connecting`.** The platform refuses a stream past 8 open
  on one computer or 128 per account on one server with a 409 and no reason,
  which a websocket sees as an ordinary failed connection on a running
  computer, so the event tools retried it for the life of the session. After
  five connections in a row fail to open on a computer that reads `running`,
  the stream stops, and `poll_events` and `wait_for_event` say to close another
  stream on that computer. A connection that opens, or a read that does not say
  `running`, starts the count again, so a briefly unreachable server still
  recovers.

- **A webhook the platform disabled for the account's plan no longer reads
  "disabled by you".** When the account moves to a plan without webhooks the
  platform disables its subscriptions with `disabled_reason: "plan"`, and
  enables them again itself, oldest first up to the plan's allowance, when a
  plan with webhooks is chosen. `list_webhooks` and `get_webhook` called every
  disable that was not `failing` "disabled by you"; they now say the platform
  did it because of the plan, and that `update_webhook` with `enabled: true` is
  refused (402) until then. A reason this server does not know is named
  (`disabled (reason: …)`). `update_webhook`'s description says the same 402.

## [0.9.0] — 2026-09-30

### Added

- **A saved profile's default workspace** (local stdio only): started from a
  saved profile, the secret tools use the default workspace
  `mandala workspaces use` saved for it in `~/.mandala/defaults.json` when a
  call leaves out `workspace_id`; an explicit `workspace_id` wins. Their
  descriptions say so, and `list_secrets` says when the default chose the
  scope. Not applied to a key confined to a workspace, to a default saved for
  another account, or with an explicit or environment key. An unreadable file
  is noted on stderr; the reading tools then use account-wide, but
  `create_secret`, `set_secret`, `replace_secret` and `delete_secret` refuse a
  call without `workspace_id`, sending nothing, rather than act account-wide.
  MCP never writes the file, and the hosted HTTP server neither reads it nor
  changes its tools.

- **`create_workspace`, `rename_workspace` and `delete_workspace`**, in the
  `account` tag. They need an owner's key that is not confined to a workspace;
  any key confined to one is refused with 403. `delete_workspace` needs
  `confirm: true`, revokes every API key confined to the workspace (its
  description says so) and answers how many; its computers are kept. None of
  them is offered to a read-only session. A `503` answered to any of them says
  the change may or may not have happened and to read the state before sending
  it again, as every other change tool does. Needs a platform that has these
  routes; an older one answers 405.

- **`MANDALA_MCP_MAX_SESSIONS_PER_WORKSPACE`** (`maxSessionsPerWorkspace` in
  `runHttp`) holds each workspace to a sub-ceiling of hosted sessions across
  all its tokens, by the workspace the platform names for a workspace-scoped
  key. Default a quarter of the account ceiling (16 of 64). Such keys still
  share their operator's account ceiling above it: the operator's own
  sessions and all its end customers' together stay under the account's.
  Past the sub-ceiling an initialize is answered `429` with `Retry-After`.

- **`click` takes a `count` up to 10, on any button.** A left double and
  triple click are still sent as `double_click` and `triple_click`; every
  other repeat — four left clicks, a right or middle double click, which were
  refused before — is that button's click with a `count`, paced as a double
  click is. Needs a platform that accepts `count`.
- **Every input tool takes `context: true`** — `click`, `type_text`,
  `paste_text`, `press_key`, `scroll`, `drag`, `move_mouse`, `mouse_button`
  and `wait` — and answers the desktop's windows and the focused one as they
  stand just after the action, saving a `list_windows` call. When they cannot
  be read the action still happened, and the answer says why instead of
  listing them.
- **A `User-Agent` naming this server and its version**:
  `mandala-computer-mcp/<version> node/<version>`, so the platform can tell
  which client and release sent a request. The version now lives in
  `src/version.ts`, which `src/server.ts` re-exports as before; the release
  workflow checks a tag against that file and `package.json`.

### Security

- **A suspended account holds one hosted session in all, however many keys
  or tokens it has.** The hold was per token, so an account with five keys
  kept five sessions. It is now per account: at its next initialize, or the
  next request, notification or event stream on any of its sessions, the
  account's other idle sessions are closed down to one, those whose token
  the platform has refused first. An initialize from another of its tokens
  (a refreshed OAuth token, say) takes the one slot over while it is idle,
  and is answered `429` while it is serving a request; a session with a
  request in flight is never closed. Whether the account is suspended is the
  newest-started check's answer from any of its tokens, so a slow check
  that finishes last cannot undo a newer one, and a newer check finding the
  account active lifts the hold at once for all its tokens. Self-hosted
  servers are unchanged.

### Changed

- **An account's default hosted session ceiling is 64, a quarter of the
  pool** (it was 128, half, so two accounts could hold every session between
  them). `MANDALA_MCP_MAX_SESSIONS_PER_ACCOUNT` (`maxSessionsPerAccount`)
  still overrides it.
- **The last quarter of the session pool (64 of 256) is kept for accounts
  holding less than their share of it**, a share being the other three
  quarters divided by the accounts holding sessions, the asking one
  included. An account at its share once only that quarter is free is
  answered `503` with `Retry-After`, as a full pool is, and nothing is closed
  for it. It applies to a self-hosted `--http` server too, where each token
  is its own account, and is not configurable.

- **`list_api_keys` says why it has no mint or revoke companion**: they are
  left out on purpose, so a raw key never lands in a transcript and a model
  never revokes a key on its own reading of the list; a person does both in the
  dashboard or with `mandala api-keys`.

- **`wait_for_computer` with `until: "guest"` now waits for the desktop
  session** on a Linux computer. The guest agent answers a few seconds before
  the desktop user is logged in, and an `exec` with `desktop: true` sent in
  between was refused with a 409 "no active desktop session". A computer whose
  desktop session never becomes active now gives up naming it rather than
  reporting the guest as answering. Only a desktop probe that finished with
  exit 0 counts; one that timed out inside the guest is polled through. This
  is more than the SDKs' `waitForGuest` / `wait_for_guest` waits for; the
  value keeps the name `"guest"`, and the tool's description and the README
  say so.
- **The hosted server tells a refused API key that it is one.** A `com_…` key
  the platform does not accept was answered "no longer accepts this access
  token. Refresh it, or authorize again." — advice for an OAuth token, which
  an API key is not and cannot follow. It now reads "The platform does not
  accept this API key. Check it, or create a new one in Settings →
  Credentials." The 401 and its `WWW-Authenticate` challenge are unchanged, an
  OAuth access token keeps the old wording, and neither message repeats the
  bearer.
- **The secret store's two 409 words, `name_taken` and `stale_revision`, are
  permanent**: `isTransient` says no to them, `reasonKind` answers
  `"permanent"`, and a secret tool's refusal shows the word and says to pick
  another name or replace the existing one, or to read the secret again and
  retry with its current revision. Needs a platform that sends them; without
  the word a secret-store 409 reads as before.
- **The missing-key error points to Settings → Credentials → API keys**, the
  dashboard tab that holds API keys, instead of a Settings tab named "API keys"
  that no longer exists. The README and the plugin skill say the same.

### Fixed

- **`list_api_keys` and the README name the real dashboard control** that
  allows this server's key to manage keys: Settings → Credentials → API keys →
  the key's menu → **Allow managing keys**. They used to name a "Manage keys"
  setting, which the dashboard does not have.
- **`run_agent_chat` reads an RFC 9457 error body as its sentence**, as every
  other tool already does: a refusal with no `error` but a `detail` or `title`
  now shows `detail`, then `title`, instead of "Chat request failed without a
  usable error message". A 521-523 keeps this server's own wording.
- **`paste_text` sends its shortcut as `keys`**, `["ctrl", "shift", "v"]`, as
  both SDKs do, instead of the string `key: "ctrl+shift+v"`. `ctrl+v`, the
  platform's default, sends nothing extra.
- **An RFC 9457 error body reads as its sentence.** A refusal with no `error`
  but a `detail` or `title` (Cloudflare answers its own 403s and 5xx that way)
  now shows `detail`, then `title`, instead of `HTTP <status>` or raw JSON. It
  does not count as the platform naming the failure, so a status this server
  has its own wording for keeps it.
- **A 502 is a plain `APIError`**, as in both SDKs, rather than an
  `OriginResponseError`; it keeps its own message and is still polled through
  by the wait tools and not called transient. **521-523, 525 and 526 always
  get this server's wording**, as in the SDKs, even when the body carried a
  message, both on the error and in every tool's reply. The one exception is
  `run_agent_chat`'s run-failure envelope (a nested `error` object): there the
  status is the model provider's, forwarded after earlier steps ran and were
  billed, so the reply keeps the provider's message.
- **`write_file` no longer claims every byte landed when the platform gave no
  count.** It reported the local length; it now says no count came back and
  answers `bytes: null`, as the SDKs answer undefined/None.
- **A secret name is trimmed before its length is checked**, as the platform
  trims it, so a padded name that is 60 characters once trimmed is accepted,
  and the trimmed name is what is sent. Length is counted in characters (code
  points), as the platform counts it.

## [0.8.0] — 2026-09-29

### Added

- **`MANDALA_MCP_MAX_SESSIONS_PER_TOKEN`** sets the per-bearer session limit
  of a `--http` server (default 16), so 17 or more agents on one key need not
  evict each other's sessions and lose their `use_computer` bindings. It takes
  a whole number from 1 to 256, the server's whole session pool; anything
  else is refused at startup. A suspended account's bearer is still held to
  one, and a token is also held to its account's limit, below.
- **`MANDALA_MCP_MAX_SESSIONS_PER_ACCOUNT`** (`maxSessionsPerAccount` for
  embedders of `runHttp`) sets how many sessions one account may hold across
  all its tokens: default 128, half the pool. Read by the same rules as the
  per-token variable. On a self-hosted server each token is an account of its
  own, so a token that should hold more than 128 needs both raised.

### Fixed

- **`run_agent` and `run_agent_chat` no longer blame the plan for the model
  provider's refusals.** On these routes a `402` is the model provider's
  billing error for the configured model key, a `504` its timeout and a `529`
  its overload, and the advice now says to check the model-provider account.
  A `403` gets account advice (a role that changed, an account suspended) only
  when it carries `reason: "revoked"`; any other `403` is named as a possible
  permission error on the model key. This applies to a run that started and
  failed; a refusal given before any run started (a role that cannot run
  agents, a plan that does not cover them) keeps the role and plan advice.
- **`run_agent_chat` says it is for short tasks.** It does not stream, and the
  hosted edge cuts a request that does not stream after about 120 seconds,
  which stops the run and loses its result; the description and README say so
  and point long tasks to `run_agent`, and a `524` is answered with that
  explanation.
- **`run_agent_chat`'s answer to the edge's `524` says one thing.** A `524`
  with no JSON body (none at all, or the edge's HTML page) also carried the
  generic gateway text, which says the work carries on and is usually still
  going, beside the advice that the run was stopped. The answer now says only
  that the edge cut the request after about 120 seconds and the run stopped
  with it.
- **`open_url` opens the browser the image has.** It named `firefox` and
  backgrounded it, so it reported success either way, including on Omarchy,
  which ships only `chromium`. It now opens the first of `firefox-esr`,
  `firefox` or `chromium`, and an image with none is an error (exit 127)
  rather than a success. A launch still running when the 30-second wait runs
  out is reported as unknown (screenshot before retrying), not as a failure.
- **A lifecycle tool's platform `5xx` that names no `operation_id` is resent
  with the same `idempotency_key`.** Such an answer is usually a refusal given
  before the call was sent anywhere (another launch in progress, no host, an
  incomplete template catalogue), which releases the key; resending with it is
  safe either way. The spent-key, read-first route is kept for a `5xx` that
  names an `operation_id` and for `idempotency_outcome_unknown`.
- **The hosted server admits a suspended account.** Its bearer check read
  `GET ssh-keys`, which a suspended account is refused, so it was answered
  `503` and could never reach `whoami`; the check now reads `GET whoami`.
- **`delete_computer` reports a snapshot purge left incomplete.** A `202` with
  `ok: false` is now said to be a deleted computer with copies still queued,
  refused or unknown, quoting the platform's `error`, and `ok` and `purge` are
  kept in the structured answer.
- **`clone_snapshot` no longer says a disk clone boots.** A clone built from a
  disk ends its build stopped and has to be started with `start_computer`; the
  answer says "Built", not "Forked", since nothing in it says a fork resumed.
- Descriptions: `create_computer`'s `template` and `list_templates` describe
  the fallback to base and the retryable `503` while the catalogue is
  incomplete, and call the template's disk a minimum; `build_template` and
  `check_template` state the `system/...` parent rule and the `spec.secrets`
  rules (by id, at most 32, which refusals are worth retrying); every `exec`,
  plain or desktop, is said to see bound environment variables on an image
  that supports it; `create_webhook` says eight attempts (seven retries).

### Security

- **One bearer can no longer fill the HTTP server's session pool.** The only
  limit was the process-wide one (256 sessions), so a single accepted token,
  a suspended account's included, could hold every session and every other
  caller's initialize was answered `503` until the idle sweep. A bearer now
  holds at most 16 live sessions (`maxSessionsPerBearer` for embedders of
  `runHttp`), and a suspended account's bearer at most one, which is still
  enough to reach `whoami`. At its limit, an initialize closes that bearer's
  least recently used idle session to make room, and only once the new
  session exists, so an initialize that is refused or fails closes nothing;
  a session with a request in flight, including one still waiting on its
  token check, is never the one closed. When none is idle it is answered
  `429` with `Retry-After`; if the one it planned to close is put to work
  before the new session is made, the new one is dropped and answered `404`
  instead. Another bearer's sessions are never touched. A self-hosted server
  checks no bearer, so there the per-bearer cap only spreads one key's
  clients, and the process-wide cap still bounds an untrusted caller, even
  when `maxSessionsPerBearer` is not a usable number.
- **An account suspended after its bearer opened sessions no longer keeps
  them all.** The one-session limit was applied only at initialize, so a
  bearer that opened 16 sessions while active held all 16 after suspension,
  and while any of them was busy its next initialize was answered `429`
  saying it held its maximum of one session and should close one. Now the
  next request on any of its sessions, and its next initialize, close its
  other idle sessions down to one; the session serving that request and any
  with a request in flight are kept, and go on a later request once idle. A
  `429` for a bearer still over its limit says how many it holds and to wait
  for the busy ones.
- **One account can no longer fill the hosted server's session pool by
  holding many keys.** The limit was per bearer, so an account with 16 keys
  held all 256 sessions and every other tenant's initialize was answered
  `503`. Sessions now also count against the account the platform's
  `whoami` names for each token (a token whose `whoami` names none is an
  account of its own), and an account holds at most 128, half the pool.
  Initializes in flight are counted per account, so a burst across its keys
  cannot pass the ceiling together. At the ceiling an initialize closes an
  idle session to make room only if it is the requesting token's own (least
  recently used first, as at its own cap, and even while it is under that
  cap) or one of the same account whose token the platform has already
  refused; otherwise it is answered `429` with `Retry-After`, naming only
  the account's limit. A live session of another token, or any session of
  another account, is never closed for it. A refused session counts until it
  is closed, so an account cannot pass its ceiling by revoking its own keys.
  A session left behind by an OAuth refresh keeps counting too, until the
  client closes it (`DELETE /mcp` with the old token) or it idles out after
  30 minutes, so an account above half its ceiling when its clients refresh
  can be answered `429` for that long. Suspension is unchanged and still held per token. A full pool is still a
  `503`, now with `Retry-After`, and nothing is closed to make room in it.
- **A revoked token's sessions idle out on the hosted server, whatever
  else its holder sends.** Only a POST carrying a request has its token
  checked, yet a notification, a response, the standing `GET /mcp` stream,
  a `HEAD /mcp` or a `DELETE /mcp` the server refused (an unsupported
  protocol version, say) each kept its session from idling out, so a revoked token's holder could
  keep its sessions, and its account's ceiling, held indefinitely without
  ever being found refused, answering the account's valid tokens `429`. That
  traffic is still served, but now keeps a session alive only while the
  platform's acceptance of its token is still cached (60 s), so such a
  session idles out within about that plus the session idle timeout (30
  minutes). Each request renews the acceptance, so a client that makes one
  at least once per idle timeout is unaffected, and a session with a request
  in flight is still never swept.
  A self-hosted server is unchanged.

## [0.7.0] — 2026-09-27

### Added

- **`list_workspaces`, `get_workspace` and `list_workspace_members`**, read
  only, over the platform's `GET workspaces`, `GET workspaces/{id}` and
  `GET workspaces/{id}/members`: a workspace is `{id, name, created_at}`, a
  member `{user_id, email, name, role, accepted_at, suspended}`. A key confined
  to a workspace lists only that one and is refused the members (403). All
  three are in the `account` tag.
- **`paste_text`**: puts 1 to 8192 bytes of UTF-8 on the desktop clipboard and
  presses the paste shortcut, over the platform's input `paste` action, with an
  optional `shortcut` of `ctrl+v` (the default) or `ctrl+shift+v`. It is in the
  `input` tag, and `type_text`'s description points to it.
- **`modifiers` on `drag`**, the same list `click` and `scroll` take: keys held
  down for the whole gesture, sent as the drag's held keys.
- **`resume_only` on `start_computer`**, sent as `resume_only=true`. On a
  stopped computer with no saved session it succeeds without booting, and the
  answer says to read the status rather than take it as a start.
- **`model` on `run_agent`**: an Anthropic model id passed to the platform's
  agent body; left out, the platform picks.
- **`minted_by_key_id` on `list_api_keys` and `whoami`'s key**: the key that
  minted it over the API, or `null`. It was dropped from both answers. The
  description says revoking a key does not revoke the keys it minted.
- **`delete_computer` says its operation**: `(operation op_…)` in its sentence,
  and `operation_id` in the JSON it now appends when the platform recorded one.

- **`egress_proxy` on `create_computer` and `update_computer`:** `{server,
  credentials_secret_id?}` sends ALL of a computer's outbound TCP through a
  proxy (`http://`, `https://` or `socks5://`, explicit port, no bypass list);
  on `update_computer` it travels alone and `null` removes it. Its description
  tells the model that it fails closed, drops UDP to the internet and ICMP,
  does not proxy DNS, closes open connections when it changes, and that the
  credentials secret is not bound to the computer. A key it does not have
  (such as `bypass`), or `egress_proxy` beside any other field, is refused
  before a request is sent. A computer's summary line names the proxy, its
  credentials id, and `egress_proxy_pending`.

- **`idempotency_key` on every lifecycle tool:** `create_computer`,
  `clone_computer`, `start_computer`, `stop_computer`, `suspend_computer`,
  `restart_computer`, `update_computer`, `move_computer`, `delete_computer`,
  `restore_snapshot` and `clone_snapshot` send an `Idempotency-Key` — a fresh
  random one per call, or the tool's new optional `idempotency_key` input
  (1 to 255 printable ASCII characters, no spaces; anything else is refused
  before a request is sent). A failure whose outcome is unknown ends with the
  retry that cannot do the step twice. After a dropped connection or timeout
  once the request went out, a `5xx` a proxy in front of the platform answered
  (an HTML or empty body, or `520`-`526`), or the platform's
  `409 idempotency_in_progress`, that is the same key: `To retry without
  risking a second <what>, call <tool> again with idempotency_key "<K>".` After
  a `5xx` the platform answered itself, it is not: the platform has settled
  that key as lost, so resending with it can only answer
  `idempotency_outcome_unknown`, and the call may still be under way on its
  host (its operation stays `pending` for up to an hour, whatever happened).
  For `start_computer`, `stop_computer`, `suspend_computer`,
  `delete_computer`, `move_computer` and `update_computer`, the answer says to
  read `get_computer` (and `get_operation` when the error named one:
  `succeeded` means it happened, `running` means wait, `pending` alone is no
  reason to wait) and, if the step did not take effect, to call the tool again
  with a new key, or none. For `restart_computer`, which `get_computer` cannot
  show (a computer reads `running` before and after a reset), it says to read
  the operation instead (`get_operation`, or `list_operations` with the key):
  `succeeded` means the restart happened, `running` means wait, and anything
  else leaves it possibly done, so the user is asked before a second restart
  with a new key, or none. For
  `create_computer`, `clone_computer`, `clone_snapshot` and `restore_snapshot`,
  where a read made straight away cannot see a build or restore still landing,
  it says to read the operation first (`get_operation` with the `operation_id`
  the error named, or `list_operations` with the key), to wait with
  `wait_for_operation` and not resend with any key while it is `pending` or
  `running`, and to send the call with a new key, or none, only once the
  operation is final as `failed` or not found AND `get_computer` (or
  `list_computers` after a create or a clone) shows the step did not happen.
  The `idempotency_key` input's description says the same, per tool. The
  platform's `idempotency_in_progress`, `idempotency_outcome_unknown` and
  `idempotency_key_reused` refusals each get a sentence of their own
  (`idempotency_outcome_unknown` ends with the same per-tool route), and
  `isTransient` is false for `idempotency_outcome_unknown`. `list_operations`
  takes `idempotency_key`, an operation carries the key it was started with,
  and `delete` is a documented kind.

- **Lifecycle operations: `get_operation`, `list_operations` and
  `wait_for_operation`**, over the platform's `GET operations` and
  `GET operations/{id}`. `wait_for_operation` answers on `succeeded` and is an
  error carrying the platform's `error.code` and sentence on `failed`; it
  reports progress while it waits. `succeeded` means the platform finished its
  step, not that the desktop has booted, and every answer says so beside it.
  `kind` and `state` are open strings. The lifecycle tools now say the
  `operation_id` their answer carried (`create_computer`, `clone_computer`,
  the four power tools, `update_computer` when it resized, `restore_snapshot`,
  `clone_snapshot`), `create_computer` keeps it off the envelope of a create
  that would not boot, and `move_computer` carries it onto the outcome it
  reports. The three tools are in the `lifecycle` tag.
- **`browser_proxy` on `create_computer` and `update_computer`**: a proxy
  (`{server, bypass}`) for a computer's browsers, over the platform's new body
  field; `null` on `update_computer` removes it. Only the shape is checked
  here — which schemes and hosts are accepted is the platform's rule, and its
  400 sentence comes back as it is. `wait_for_computer` with `until: "guest"`
  now also waits while the platform reports the setting still being applied,
  and a computer's one-line description names its proxy and that gap.
- **`screenshot` takes `region`, `scale`, `format` and `quality`**, over the
  platform's new query parameters: a crop in screen pixels (measured before
  any scaling), a shrink factor in (0, 1], `png` or `jpeg`, and a JPEG quality
  of 1-100 — a cheaper frame for the model. A shaped picture comes back with a
  note that says how to turn a position in it into the screen coordinates
  `click` takes. `width` with `scale`, and `quality` on a PNG, are refused
  before anything is sent. A suspended computer refuses a crop, a scale, a PNG
  or a quality (409 `unavailable`), and the refusal names the two ways out:
  `start_computer`, or `fresh: false` without those arguments for the saved
  picture.
- **`whoami`** and **`list_api_keys`**, in the `account` tag, over the
  platform's new `GET whoami` and `GET api-keys`. `whoami` needs no permission;
  `list_api_keys` needs the key's opt-in "Manage keys" permission, and without
  it answers the platform's 403 sentence, which says how to turn it on. Neither
  ever shows a raw key. Minting and revoking keys are deliberately not tools: a
  mint would put a long-lived credential into the model's context, and a revoke
  is irreversible.
- **`set_secret`**: make a name hold a value — create the secret, or replace its
  value if the scope already holds one by that name (matched ignoring ASCII
  case, as the platform keeps names unique). The upsert the SDKs and both CLIs
  already had. A conflict between its read and its write is read again up to
  three times; a 503 is never sent again, and the value is never shown back.
  In the `secrets` tag.
- **`browser_proxy.credentials_secret_id` on `create_computer` and
  `update_computer`**: the id of a secret whose value is `user:password`, for
  a proxy that asks for one. Before this the schema refused the field, so the
  setting `get_computer` returns could not be sent back as it was, and an
  update without it removed the proxy's credentials, leaving every browser on
  the computer answered 407 by its upstream. The secret must be bound to the
  computer as a file; `update_computer` replaces the setting whole, so copy
  the id from `get_computer` to keep it for the same proxy. The descriptions
  say not to carry the id to a different server, since the credentials are
  sent to the proxy on every request and belong to the one they were set for.
  A value that is not a secret's id is
  refused before any request, and a computer's one-line summary names the
  secret: `browsers via <server> (with credentials <id>)`.

### Changed

- **`create_computer` takes `browser_proxy: null`**, and sends it: a template
  you published may carry a default browser proxy, which the computer inherits
  unless the create sends another one, or `null` for none. The schema refused
  `null` before.
- **`write_clipboard` takes empty text**, which the platform reads as a clear
  (the only way to clear the clipboard, after pasting a secret, say). It was
  refused before any request; the answer now says the clipboard is cleared.
- **`wait_for_computer(until="guest")` waits for an egress proxy's
  credentials.** While `egress_proxy_pending` is true every connection the
  computer opens is closed, so the wait holds until it clears, as it does for
  `browser_proxy_pending`. The tool and `until` descriptions say so. Because
  a wait can time out on an ordinary delivery, one that times out on it names
  `egress_proxy_pending` and says to call again to keep waiting; only if it
  persists across waits (the credentials secret was deleted, or an
  `update_computer` egress change got a `5xx` or no answer) does it say to
  send the `egress_proxy` setting again with `update_computer`, naming a
  secret that exists. Removing the proxy is named as the user's decision, since
  it sends all traffic directly. A wait that times out held on
  `browser_proxy_pending` names that flag too.
- **`screenshot` labels a suspended computer's saved frame.** A response marked
  `X-GC-Frame: suspended` (`fresh: false` on a suspended computer) is labelled
  as a saved frame with its own pixel size, not the live screen and not in
  click coordinates, instead of "Screen is WxH". The tool description qualifies
  its coordinate claim to match. `Bytes` carries the header as `frame`.
- **`get_computer_ssh` and `set_computer_ssh` say when only some keys are on
  the computer.** When `keys_pushed` is below `key_count` (one computer accepts
  at most 200), the answer says only that many are there and the rest are
  refused, instead of saying all of them can log in.
- **Descriptions brought in line with the platform:** `clone_snapshot` says a
  resumed copy gets its own MAC, address, hostname, machine ID, SSH host keys
  and desktop password and runs beside its source (it said the copy shared its
  source's identity and could not); `create_computer`'s `egress_proxy` says a
  create carrying one is never answered from the warm pool (not "always a cold
  boot") and that connections are closed, not leaked, until the credentials
  arrive; `check_template` names two refusals only a publish can make, a
  `spec.hardware.disk_gb` below the family's or parent's disk floor (400) and a
  build into a family that is not the account's (403).
- **A busy suspended computer's `screenshot` refusal keeps the shape rule.** A
  shaped screenshot refused with a word that clears by itself used to offer
  `fresh: false` without saying the crop, scale, PNG or quality has to go too.
  That word can come from a suspended computer whose saved desktop is busy, and
  there a shaped `fresh: false` is refused. The caveat now stays whenever the
  platform's sentence speaks of the saved desktop or of a suspend. A computer
  part way into a suspend is still refused as a busy screen, like a running one,
  and gets no caveat; the retry named first reaches it once it is suspended.

- **`wait_for_computer(until="guest")` waits for a bound computer's secrets.** A
  computer with secrets bound runs, and its guest answers, a few seconds before
  the values land, and a command run in between saw them unset. "guest" now
  also waits until the platform's `secrets_delivering` is false — or, on a
  platform that predates the field, until the receipt names the latest
  delivering start, the fallback both SDKs use. A delivery that
  failed stops the computer, and the refusal now says so, with the platform's
  reason. `get_computer` and the other computer summaries say "its secrets are
  still on their way in" while it lasts. A restart delivers bound secrets again
  and reads running before they land. `restart_computer`'s description and its
  answer now say so: waiting with "guest" covers that redelivery on a platform
  that reports it as `secrets_delivering`, and on one that does not, a command
  run in those first seconds can see its secrets unset.
- `--http`: a request with no session that is not an initialize now answers
  `401` when it carries no key, and, in hosted OAuth mode, when the platform
  refuses its token. It answered `400` "No session id" either way, which sent a
  client to its session handling when the fix was its credential. A caller
  whose key is fine still gets the `400`. The `429` for an address that has
  sent too many refused tokens now says "tokens" rather than "initializes",
  since it counts both.

### Fixed

- **`whoami` answers for a key confined to a workspace.** The platform now
  withholds the holder's email and name, and the account's name and plan, from
  such a key, answering `null` for each, because it may be in an end customer's
  hands. The tool refused that answer as malformed; it now accepts it, and its
  one-line summary names the user id where it named the email. The tool's
  description says which fields are `null` and why.
- **A 409 whose `reason` is `running` is permanent.** It is the platform's
  refusal of something only a stopped computer can have, a resize today, and
  nothing clears it by waiting. `isTransient` called it worth sending again, as
  it does any other `ConflictError`, and `reasonKind` had no answer for it; now
  `isTransient` answers `false`, `reasonKind` answers `'permanent'`, and a
  refused `update_computer` tells the model to stop the computer first, and to
  say so rather than stop one the user did not ask it to stop.

## [0.6.0] — 2026-09-25

Read before upgrading. The model gains five secret store tools, including
`create_secret`, `replace_secret` and `delete_secret`, which change the
account's secrets; they are in the `secrets` tag, so a deployment that should
not do that can leave them out with `MANDALA_TAGS`, or with `MANDALA_READ_ONLY`,
which keeps only their reads, `list_secrets` and `get_secret`. `--http` gains a hosted OAuth mode, off unless its
variables are set. For embedders, `isTransient` no longer calls a `503` on a
change transient, and a create-only upload's refusals arrive as two new
`ConflictError` subclasses, `FileExistsError` and `CreateOnlyConflictError`.
Several tool refusals and descriptions are reworded (see **Changed**).

### Added

- **Hosted OAuth mode for `--http`.** With
  `MANDALA_MCP_RESOURCE_METADATA_URL` set, every `/mcp` request without a
  bearer, and every one whose token the platform refuses, is a `401` with
  `WWW-Authenticate: Bearer resource_metadata="…", scope="mcp:tools"`, so MCP
  clients authorize and refresh on their own. A different bearer on an existing
  session is answered `404` (initialize again) rather than rebound. A bearer
  is checked with the platform before an initialize creates a session and
  before a request is dispatched (only a `2xx` counts, cached 60 s), and
  refused initializes are budgeted per source without locking out a valid
  client behind the same address.
  `MANDALA_MCP_SERVICE_SECRET` is sent as `X-Mandala-MCP-Service` on every
  platform request; a client's own header of that name is never forwarded.
  Without either variable nothing changes.

- **`write_file` takes `overwrite`.** It defaults to `true`, which replaces a
  file already at the path as before and sends nothing new. `overwrite: false`
  creates the file only if nothing is there; a path that is taken is refused,
  and the reply says that attempt wrote nothing, that retrying does not change
  it, that if an earlier attempt's outcome was unknown the file may be yours (read
  it and compare before choosing another path or overwriting), and that
  `overwrite: true` replaces the file on purpose. A create-only 409 with no usable
  reason (a body that could not be read, or JSON without a string `reason`) is
  refused as a conflict with the reason unknown, never as one worth sending
  again, without claiming the path is taken, and with the attempt's outcome
  reported as unconfirmed. Linux computers only.
- **`FileExistsError`**, exported for embedders: the 409 whose `reason` is
  `"exists"`, a `ConflictError` that `isTransient` calls permanent.
  `reasonKind("exists")` is `"permanent"`. Raised only for that explicit word.
- **`CreateOnlyConflictError`**, exported for embedders: the exported `Api`
  raises a create-only upload's 409 with no usable reason as this
  `ConflictError`, with `reason` undefined and a message saying the reason is
  unknown. `isTransient` calls it permanent, and it claims nothing about the
  path.

- **The account's secret store: `list_secrets`, `get_secret`,
  `create_secret`, `replace_secret` and `delete_secret`** (OPL-4984, OPL-5026).
  A value is a tool argument and goes one way. A success shows only the
  decoded documented fields. A refusal shows only the status, the `reason`
  word and the tool's own sentence, never the platform's response text, which
  the `Api` does not keep for these routes. Any output is also scrubbed of the
  value, however short. Every public `Api` operation on a secret route runs
  inside one boundary. The route is judged on the URL actually sent, so `//`,
  `./`, `..` and percent-encoded spellings count. That covers `json`, `send`,
  `bytes`, `listing`, `sse` and `api.secrets`, including body reads,
  validation, iteration and reading the value itself. Any error that escapes is
  rebuilt with a fixed message. It keeps its class, so `isTransient` is
  unchanged, plus the status, the method, a documented `reason` word, a UUID
  request id and an `Allow` list of method names. Any of those that shares
  four characters with the value is dropped, and `Retry-After` is dropped
  entirely. `replace_secret` and `delete_secret` need the current
  `revision_id`, and `delete_secret` needs `confirm: true` and says that a
  computer still bound to the secret cannot start again. For embedders,
  `api.secrets` offers `list`, `create`, `get`, `replace` and `delete`, decoded
  strictly, with `Secret`, `SecretList`, `SecretLimits` and `SecretStore`
  exported as types. Every documented operation is now called by a tool.
- **`read_file` and `write_file` take `no_wake`.** With `no_wake: true` a
  computer that is not running is refused (409) rather than resumed, so nothing
  is charged for a resume. The refusal is read the same way whether it carries
  no `reason` or `reason: "unavailable"`.
- **`type_text` reports how the text was typed** (`mechanism`: key presses,
  Unicode composition, or both in order) and says that sending is not the
  application accepting it. Empty text and more than 400 characters are
  refused before anything is sent.
- **`APIError.method`**: the method of the refused request, set by the `Api`.

### Changed

- **`isTransient` is true for a `503` only on a GET or HEAD.** The platform
  documents that a change answered `503` may or may not have happened, so any
  other method, or an unknown one, is false. This is decided before the
  `reason` word, so `contention` or `starting` cannot make a create look safe to
  replay. The TypeScript and Python SDKs answer the same way. A tool refused
  with `503` says the same thing: read the current state before sending a
  change again.
- **`window_action` resize needs both `width` and `height`**, as the platform
  requires. `x`/`y` are bounded to -32768..32767 and `width`/`height` to
  1..32767.
- **`update_computer`'s `idle_suspend_min` is capped at 10080** (a week), as
  documented.
- **Tool descriptions brought in line with the corrected API docs**
  (OPL-5025):
  - Env secret live apply reaches new shells and `exec` with `desktop: true`.
    It is worded to hold after the platform also gives plain `exec` the bound
    environment (app OPL-5028).
  - A resumed guest's clock is resynced within seconds.
  - `start_computer`, `suspend_computer`, `restart_computer` and
    `stop_computer` state their conditions for computers that hold secrets.
  - `clone_computer`: the source must be stopped or suspended, and the copy
    lands stopped with no secrets.
  - `write_file` says a failure can leave the complete file at the path.
  - `list_templates` and `create_computer` say a template you published is
    named by its `ref`, and `create_computer` gives the resolution depths.
  - `restore_available` is explained on the snapshot tools.
  - `exec` says a missing `cwd` exits 127.
  - `window_action` covers Wayland tiling.
  - `list_webhook_deliveries` calls `last_error` an open set, with the
    retention measured from when a delivery was queued.
  - The `starting` refusal names its two-minute window and the `502` after it.
- **`get_computer` and the listings say when a computer's secrets are
  pending** (`secrets_pending: true`), when that is unknown (`null`), and why a
  delivery failed (`secrets_error`).
- **`clone_snapshot` names the `capture unrecorded` reason** for a memory
  snapshot built from its disk, and shows a reason it does not know rather than
  a generic sentence.

## [0.5.0] — 2026-09-23

### Added

- **`clone_snapshot` takes `memory` and `inherit_secrets`.** `memory: false`
  builds a memory snapshot's clone from its disk alone, as a fresh boot with its
  own network identity. `inherit_secrets: true` consents to resuming a memory
  snapshot of a computer that held secrets, and the tool's description says in
  so many words that the copy then holds the same credentials.
- **`clone_snapshot` says when the session was not resumed.** When the platform
  built the copy from the disk instead (`memory_dropped`), the reply leads with
  that and the reason, rather than reporting a fork the model would go on to
  treat as a live session.
- **`get_computer_secrets` and `set_computer_secrets`.** Read and replace which
  of the account's secrets a computer is bound to — secret id, revision and env
  name; no value ever crosses either tool. A set replaces the whole list (`[]`
  removes every binding), and its reply says the change reaches the guest at the
  computer's next start or restart, not before. Sending the `version` a read
  answered makes the change refuse with 409 if the list moved in between. A
  computer's first binding needs it stopped (409 while running or suspended,
  since a restart does not deliver it); start it afterwards. Both are under a
  new `secrets` tag.
- **Secret bindings as files, and at create.** `create_computer` takes
  `secrets`, binding secrets from the account when the computer is made; with
  none, no `secrets` key is sent. A binding, there and in
  `set_computer_secrets`, names exactly one of `env` (an environment variable)
  or `file` (published as `/run/mandala-secrets/user/files/<file>`), and
  `get_computer_secrets` shows a file binding by its full path. At most 32
  secrets and 8 files per computer, none twice, and names in the platform's
  spelling: a list the platform would refuse is refused before it is sent, and
  names the entry at fault. Both tools now say that every start and restart
  delivers each secret's latest value, and that a secret bound as a file is
  rewritten on a running computer within seconds of its value being replaced.
  Ids must not be empty or carry spaces around them. An answer with a binding
  that is missing its id or revision, names both or neither of `env` and
  `file`, or spells either in a way the platform would not accept, is refused
  whole rather than shown one short; so is one without a whole-number
  `version`.
- **Stable handles for background commands.** A background `exec` now returns
  the platform's stable `execution_id` when it has one, alongside the PID, which
  still works for `exec_poll` and `exec_kill`. `get_execution` reads what was
  last observed of that execution — running, exited or lost — without touching
  the guest, and `read_execution_output` reads stdout and stderr at independent
  byte offsets without moving the shared PID cursors or resuming the computer.
  A command accepted with a malformed id says so and tells the model not to run
  it again.
- **Retained results and artifacts.** Volatile guest output can now be kept.
  `retain_execution_output` captures an immutable copy of a background
  command's output, and a synchronous `exec` takes an optional `retain_output`
  (default behaviour is unchanged). `get_result`, `read_result_output` and
  `delete_result` read, page through and delete those versions.
  `publish_artifact` captures a file the caller names, with its expected size
  and SHA-256; `get_artifact`, `read_artifact` and `delete_artifact` read and
  delete it. `read_artifact` returns content only when the whole artifact fits
  (4 KiB by default, 16 KiB at most) and verifies its size and hash; a larger
  one comes back as metadata alone. None of them resumes a computer or replays
  a command.
- **Passive reads that do not wake a computer.** `list_directory` lists a
  directory on a computer that is already running. `list_activities`,
  `get_activity` and `get_activity_results` read the account's retained API
  activity history, newest first. `read_signals` reads the platform's finite
  facts about a computer without resuming it or opening the event socket.
- **`run_agent_chat`.** The same computer agent as `run_agent`, driven with
  OpenAI-shaped text messages and returning JSON: the last user message is the
  task and system messages are standing instructions. Like `run_agent`, it
  needs a model key for the session.
- **`get_account`.** The account's plan ceilings, what it is using and what is
  left. It is advisory: headroom for indexed snapshots does not reserve
  capacity, and a total the platform could not count is shown as unknown rather
  than as zero.
- **SSH keys and per-computer SSH.** `list_ssh_keys`, `add_ssh_key` and
  `remove_ssh_key` (which asks for confirmation) manage keys, which belong to
  the person the API key was issued to rather than to the account;
  `set_computer_ssh` switches SSH on or off for one computer, reachable only
  through the platform's jump host and accepting the keys of every owner and
  member, with no restart either way; `get_computer_ssh` reads that setting and
  whether the computer can run SSH at all. `add_ssh_key` refuses a private key
  without sending it. All five are under a new `ssh` tag.
- **Tool filters.** `MANDALA_READ_ONLY=1` registers only the tools annotated
  read-only, and `MANDALA_TAGS` (comma-separated, lowercase) registers only the
  named groups. An invalid setting fails at startup, before any transport opens,
  and the instructions a filtered session receives describe only the tools it
  has. The Claude Code plugin forwards both. The tag inventory is in the README.
- **Saved credential profiles.** A local stdio session with no API key can use
  the profile saved by `mandala login`: `--profile`, then `MANDALA_PROFILE`,
  then the saved default. An explicit or environment key still wins. The
  session keeps that identity until it is restarted and never falls back to
  another. HTTP mode ignores profiles and uses each caller's bearer token. The
  plugin forwards `MANDALA_PROFILE`.

### Changed

- **Errors keep the platform's diagnostics.** A tool's error result now carries
  the `reason`, `request_id`, `allow`, `www_authenticate` and `retry_after_ms`
  the platform sent, as labelled and length-bounded metadata. A 401 the
  platform classified says whether the credential was missing, invalid or
  revoked; one it did not is no longer presented as telling the account key
  from the model key. An error nested in a chat run keeps its real status and
  the work already recorded.
- **For embedders:** an unsupported method now raises the exported
  `MethodNotAllowedError` (405), and every `APIError` carries optional
  `requestId`, `allow` and `wwwAuthenticate`. Existing constructor arguments
  keep their meaning.

### Internal

No effect on the tool surface.

- The surface mirror tracked each platform route as it landed — file browser,
  execution results, activity history, signals, retained output, artifacts and
  the `secrets`, `memory` and `inherit_secrets` parameters — pinned as not yet
  implemented until the tool that uses it arrived.
- A new CI job fetches the platform's published OpenAPI anonymously and requires
  evidence that every v1 operation is covered, so a route this server does not
  cover now fails a build rather than going unnoticed.


## [0.4.0] — 2026-09-14

### Changed

- **A mid-call authorization or plan refusal says what it means.** Who the
  caller is, and what their plan covers, are rechecked while a call is in
  flight, so a long call can be refused after part of its work is already done.
  The tool result now says that, rather than handing a model a bare failure to
  guess at.
- **`reason: "revoked"` is classified as permanent.** The platform added a fifth
  refusal word for the case where the authority a request arrived with no longer
  holds — suspended, demoted, removed, or a retired session — and it is the
  first of these words about the *caller* rather than about a computer. Nothing
  was broken before this: a 401 or 403 is none of the four transient classes, so
  an unrecognised word already answered `false`. What changes is that it is
  answered on purpose, and that a model is told to stop rather than left to
  retry by default.

### Fixed

- **A running move is no longer reported as stopped.** `list_moves` tested its
  `live` flag for truthiness — the very flag its own description tells a model
  to poll on — so a move still in progress could be reported as finished. A
  model acting on that starts work against a computer that has not arrived.
- **An event gap is attributed to the call that asked for it**, not to a later
  one. Two defects in the event subscription, both of them answers given to the
  wrong caller.
- **Event delivery survives cancellation and eviction**, delivery frontiers
  survive gaps and stopped waits, and a replacement greeting recognises a
  retained frontier.
- **The progress heartbeat survives an early timer fire.** A timer landing a
  millisecond short of its own deadline took the throttled branch and scheduled
  nothing, so one early fire — which libuv is entitled to deliver — ended the
  keepalive for the rest of the operation and put the 60-second client
  cancellation back.
- Progress is kept independent of slow senders and starts before polling; open
  SSE frames are delivered; partial downloads are validated and an unknown range
  total is preserved; guest text is preserved and tool outcomes reported
  accurately; overlapping watch nominations recover and metadata is bounded.

### Documentation

- **`run_agent` tells the model what a step is, not what it is not.** The
  description said a step was a model call plus a screenshot on your key,
  offering `max_steps` as a spending cap on that basis. That is false in both
  directions — the platform counts a step per *tool call*, one model call can
  spend several, a paused turn costs tokens and no step, and a bash call takes
  no screenshot. Of the three copies of this sentence across the clients, this
  is the one that mattered most: it is not documentation a person skims, it is
  the description handed to the model driving the tool.

### Internal

No effect on the tool surface, listed because it is most of the window.

- The drift check reads the platform's published **surface manifest** instead of
  scanning its source as text, and imports this repository's mirror the way the
  suite does. The scanner and its tests are gone, along with the class of defect
  they kept producing: a false all-clear, reporting the mirror in step because
  the scan had silently read nothing. The new reader fails closed on a manifest
  that is missing, unparseable, of an unknown version, or that names a key
  twice.
- The three limits this server mirrors are now compared against the platform's,
  which nothing did before.
- Several parser fixes landed before that scanner was retired, each ported to
  and from the TypeScript SDK's byte-identical copy.

[Unreleased]: https://github.com/mandalacomputer/mcp/compare/v0.38.0...HEAD
[0.38.0]: https://github.com/mandalacomputer/mcp/compare/v0.37.0...v0.38.0
[0.37.0]: https://github.com/mandalacomputer/mcp/compare/v0.36.2...v0.37.0
[0.36.2]: https://github.com/mandalacomputer/mcp/compare/v0.36.1...v0.36.2
[0.36.1]: https://github.com/mandalacomputer/mcp/compare/v0.36.0...v0.36.1
[0.36.0]: https://github.com/mandalacomputer/mcp/compare/v0.35.1...v0.36.0
[0.35.1]: https://github.com/mandalacomputer/mcp/compare/v0.35.0...v0.35.1
[0.35.0]: https://github.com/mandalacomputer/mcp/compare/v0.34.0...v0.35.0
[0.34.0]: https://github.com/mandalacomputer/mcp/compare/v0.33.0...v0.34.0
[0.33.0]: https://github.com/mandalacomputer/mcp/compare/v0.32.0...v0.33.0
[0.32.0]: https://github.com/mandalacomputer/mcp/compare/v0.31.0...v0.32.0
[0.31.0]: https://github.com/mandalacomputer/mcp/compare/v0.30.0...v0.31.0
[0.30.0]: https://github.com/mandalacomputer/mcp/compare/v0.29.0...v0.30.0
[0.29.0]: https://github.com/mandalacomputer/mcp/compare/v0.27.0...v0.29.0
[0.27.0]: https://github.com/mandalacomputer/mcp/compare/v0.26.0...v0.27.0
[0.26.0]: https://github.com/mandalacomputer/mcp/compare/v0.25.0...v0.26.0
[0.25.0]: https://github.com/mandalacomputer/mcp/compare/v0.24.0...v0.25.0
[0.24.0]: https://github.com/mandalacomputer/mcp/compare/v0.23.0...v0.24.0
[0.23.0]: https://github.com/mandalacomputer/mcp/compare/v0.22.0...v0.23.0
[0.22.0]: https://github.com/mandalacomputer/mcp/compare/v0.21.0...v0.22.0
[0.21.0]: https://github.com/mandalacomputer/mcp/compare/v0.20.0...v0.21.0
[0.20.0]: https://github.com/mandalacomputer/mcp/compare/v0.19.1...v0.20.0
[0.19.1]: https://github.com/mandalacomputer/mcp/compare/v0.19.0...v0.19.1
[0.19.0]: https://github.com/mandalacomputer/mcp/compare/v0.18.0...v0.19.0
[0.18.0]: https://github.com/mandalacomputer/mcp/compare/v0.17.2...v0.18.0
[0.17.2]: https://github.com/mandalacomputer/mcp/compare/v0.17.1...v0.17.2
[0.17.1]: https://github.com/mandalacomputer/mcp/compare/v0.17.0...v0.17.1
[0.17.0]: https://github.com/mandalacomputer/mcp/compare/v0.16.0...v0.17.0
[0.16.0]: https://github.com/mandalacomputer/mcp/compare/v0.15.0...v0.16.0
[0.15.0]: https://github.com/mandalacomputer/mcp/compare/v0.14.0...v0.15.0
[0.14.0]: https://github.com/mandalacomputer/mcp/compare/v0.13.2...v0.14.0
[0.13.2]: https://github.com/mandalacomputer/mcp/compare/v0.13.1...v0.13.2
[0.13.1]: https://github.com/mandalacomputer/mcp/compare/v0.13.0...v0.13.1
[0.13.0]: https://github.com/mandalacomputer/mcp/compare/v0.12.0...v0.13.0
[0.12.0]: https://github.com/mandalacomputer/mcp/compare/v0.11.0...v0.12.0
[0.11.0]: https://github.com/mandalacomputer/mcp/compare/v0.10.0...v0.11.0
[0.10.0]: https://github.com/mandalacomputer/mcp/compare/v0.9.0...v0.10.0
[0.9.0]: https://github.com/mandalacomputer/mcp/compare/v0.8.0...v0.9.0
[0.8.0]: https://github.com/mandalacomputer/mcp/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/mandalacomputer/mcp/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/mandalacomputer/mcp/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/mandalacomputer/mcp/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/mandalacomputer/mcp/compare/v0.3.0...v0.4.0
