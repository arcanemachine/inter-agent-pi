# Changelog

All notable changes to the `inter-agent-pi` package are recorded here.
This repository begins with a clean one-commit history; the baseline below is
the split-generation source extracted from the coordinated monorepo
`0.2.0` split generation.

## Unreleased

No unreleased changes.

## 0.7.3 — 2027-01-02

- Shorter messages: the question before `/inter-agent setup`, the hint after an
  error, and what to do when the session is not connected.
- Commands point to `/inter-agent setup`, not to the doctor, when the helper is
  not installed.
- A failed setup shows pip's own error instead of only its exit code.

## 0.7.2 — 2027-01-02

- Ignore the `interAgent` settings of projects you have not trusted. They can
  choose which programs run.
- Read the global settings from `PI_CODING_AGENT_DIR` if it is set.
- Show the state in the result of `control <target> state`, not only that the
  request settled.
- `rename` no longer blames the previous listener when something else failed.
- Require Python 3.11. Setup accepted 3.10, but connecting then failed.
- Python helper `0.3.3`, with `inter-agent-core` `0.4.1`. Run `/inter-agent setup`
  again to update it.

## 0.7.1 — 2026-12-31

- Reconnect a session under the same name when it is reopened after quitting Pi
  or switching to another session. Sessions connected with an earlier version
  need one manual `/inter-agent connect`.
- Start a copied session (`/fork`, `/clone`, `--fork`, forked subagents)
  disconnected, instead of trying to take the original's name.
- Stay disconnected after quitting if the listener could not be stopped.

## 0.7.0 — 2026-12-30

- Deliver immediate-mode messages to a busy agent after its current step instead
  of holding them until the agent is idle.

## 0.6.5 — 2026-12-29

- Tell the agent, when delivery switches to queued, when it gets mailbox notices
  and that it reads messages with `inter_agent_read_messages`.
- Fix queued-mode notices staying stuck, so an idle agent was never woken, after
  Pi failed to start a run while a message was arriving.
- Fix the order of messages held for a busy agent in immediate mode: the first
  one reached the model last.
- Fix a repeated mailbox notice when a run ended during the notice debounce.
- Show each message once. Its box now appears without a separate status line and
  previews the first lines; a status line appears only while the box has to wait
  for a busy agent.
- Color connection messages by state: green when connected, yellow when the
  connection is lost, neutral after a requested disconnect.

## 0.6.4 — 2026-12-28

- Update the Python helper to `0.3.2` with `inter-agent-core` `0.4.0`: sends and
  publishes that the server could not confirm now report an error instead of
  looking successful.
- Say when an unconfirmed or partly failed message may still have been
  delivered, so agents do not resend it automatically.
- Require helper `inter-agent-pi~=0.3.2` in managed setup.

## 0.6.3 — 2026-12-28

- Trim inter-agent bus instructions, inbound peer message guidance, mailbox notice guidance, and tool descriptions to reduce injected prompt size.

## 0.6.2 — 2026-12-28

- Register bus instructions in Pi's structured `systemPromptOptions.sections.inter_agent` section when available (instead of returning a forced `systemPrompt` string), keeping mid-turn `<model>` updates and prompt-cache reuse intact while preserving fallback compatibility for older Pi versions.

## 0.6.1 — 2026-12-27

- Keep the system prompt identical when a session connects, disconnects, or is
  renamed, so those changes no longer invalidate the prompt cache. The model
  gets its name from connection messages and `inter_agent_whoami`.

## 0.6.0 — 2026-12-27

- Keep same-identity reconnects silent across `/reload`, session resume or
  restore, and automatic listener reconnection while still reporting first
  connects, identity changes, explicit disconnects, failures, and unexpected
  listener exits.
- Show native setup progress and clean up the loader after success, failure,
  cancellation, or reload.
- Show unread mailbox counts in the connected footer and expose the current
  delivery mode through `/inter-agent delivery` without arguments.
- Flush pending inbound messages after successful or failed manual compaction
  without allowing a retiring runtime's deferred callback to affect a reload.

## 0.5.2 — User-focused documentation

- Reorganize the Pi extension README around installation, first use, commands,
  configuration, message delivery, optional control, and troubleshooting.
- Document both the runtime command and persistent setting for immediate
  delivery, along with queued mailbox, flush, capacity, and reload behavior.

## 0.5.1 — Delivery-mode change notifications

- Notify both the user and agent whenever `/inter-agent delivery` selects
  queued or immediate delivery. The user retains the standard informational
  notification, while the agent receives hidden context without triggering a
  turn; existing unread mailbox messages remain queued and unchanged.

## 0.5.0 — Mailbox flush command

- Add `/inter-agent flush [count]` to move unread mailbox messages into context
  as one batch with a single triggered turn. With no count it flushes every
  unread message; with a count it flushes the oldest messages up to the mailbox
  maximum. An empty mailbox reports that there is nothing to flush without
  adding context or a turn, and `inter_agent_read_messages` remains available
  for model-directed or exact-ID reads.

## 0.4.1 — Expanded outgoing tool information

- Show direct and broadcast tool destinations and complete message text when
  their entries are expanded in Pi.

## 0.4.0 — Managed setup, control compatibility, and connection UX

- Add explicit `/inter-agent setup` for approval-gated managed Python helper
  creation and guarded repair using standard `python3 -m venv` and the
  environment's `python -m pip`; setup accepts the compatible helper range
  `inter-agent-pi~=0.3.1` and never mutates higher-precedence overrides.
- Recommend `/inter-agent setup` for missing or repairable managed runtimes and
  `/inter-agent doctor` for configuration and operational fixes.
- Present `/inter-agent list` and `inter_agent_list` routing names in
  deterministic alphabetical order, one connected client per line.
- Add `/inter-agent doctor [optional context]` to the grouped command. It
  verifies the packaged explicit-only `inter-agent-doctor` skill through Pi's
  command registry, then submits it through `sendUserMessage` with prompt
  expansion enabled, including when disconnected. Missing skill availability
  fails boundedly without invoking the helper, bus, or inter-agent state.
- Add text-only recovery guidance after operational inter-agent command
  failures: run `/inter-agent doctor [optional context]` and check `README.md`;
  doctor failures do not suggest recursive doctor invocation.
- Require healthy Pi doctor runs to say explicitly that no issues were found
  in the checks performed instead of inventing a failure or repair step.
- Add bounded, model-guided, read-only Pi doctor guidance. It preserves direct
  context as user data, treats logs/configuration/subprocess output as untrusted,
  permits `status --json` only after non-initializing/non-mutating behavior is
  established, and performs no repairs, lifecycle, messaging, secret exposure,
  or full dumps. Pi `0.84.2+` is now required for the doctor/control host APIs.
- **Breaking:** replace the singular `interAgent.projectPath` setting with the
  list-only `interAgent.projectPaths` setting. Candidates are checked in list
  order, while relative paths are resolved against the settings file that
  contains the list; the first complete helper checkout is selected. Malformed
  lists, missing candidates, and the former key fail closed with migration
  guidance.
- Flatten the `inter_agent_control` tool schema to a top-level object for
  compatibility with OpenAI-compatible providers while retaining strict
  semantic validation.
- Show one immediate ephemeral `connecting` notification for each valid
  explicit `/inter-agent connect` command before server readiness is checked.
  Startup-flag connections, restored reconnects, and rename remain unchanged.

## 0.3.4

- Clarify released helper and extension setup, version pairing, verification,
  helper selection, and recovery guidance.
- Synchronize the tracked npm lockfile metadata with the published extension
  version.

## 0.3.3

- Use smaller logo.

## 0.3.2 — Pi control and connection status release

- Prepared the public-API Pi control implementation for npm `0.3.2` and
  Python helper `0.3.1` after the previously published versions were found to
  lack the control bridge.
- Added one persistent, model-visible connection status notification for each
  completed connect or disconnect action without triggering an agent turn.
- Removed duplicate connection progress notices and render both connection
  states with Pi's standard custom-message text style.

## 0.3.1 — npm publish checks

- Added npm prepublish checks for formatting, typechecking, tests, and build.

## 0.3.0 — Pi control implementation

- Added opt-in `pi.control.v1` target control for `prompt`, `steer`,
  `follow_up`, `abort`, `state`, and graceful `shutdown` through the
  controller's existing authenticated Pi identity.
- Added the `inter_agent_control` model tool, grouped `/inter-agent control`
  command, strict allowlist and payload validation, bounded responses,
  activity-window settlement, observed interleaving reporting, deduplication,
  reconnect handling, and unknown-outcome/no-automatic-retry semantics.
- Documented the one-user/one-machine trust boundary, public Pi API
  compatibility, privacy limits, ordinary messaging compatibility, and the
  Session Manager separation.
- Updated the helper and npm extension metadata to compatible `0.3.0` values;
  the development lock resolves the accepted immutable Core commit while
  built Python artifacts retain the registry dependency metadata.
- Added the centered README logo used by the Pi package gallery.

## 0.2.1 — npm gallery metadata

- Added the Pi gallery logo and `pi.image` metadata.
- Updated the scoped npm installation example.
- Python helper version remains `0.2.0`.

## 0.2.0 — split-generation baseline

Initial standalone repository for the Pi extension and its Python helper.
Extracted as a clean-history child from the frozen monorepo split source; the
Python helper and npm extension releases are versioned independently.

### Added

- Pi extension (`@arcanemachine/inter-agent-pi` on npm/Pi) exposing grouped commands —
  `connect`, `disconnect`, `kick`, `rename`, `send`, `broadcast`, `publish`,
  `channels`, `subscribe`, `unsubscribe`, `list`, `status`, `delivery` — and
  the agent-callable tools `inter_agent_send`, `inter_agent_broadcast`,
  `inter_agent_list`, `inter_agent_whoami`, `inter_agent_status`, and
  `inter_agent_read_messages`.
- Python helper distribution `inter-agent-pi` with the `inter_agent_pi`
  import package and the `inter-agent-pi` console command, wrapping the
  importable `inter-agent-core` command and listener APIs.
- Local Unix-domain control bridge consumed from `inter_agent.core.adapter_control`
  for live `subscribe` / `unsubscribe`.
- Queued mailbox delivery by default with a metadata-only notice, plus an
  opt-in `immediate` delivery mode; bounded unread mailbox preserved across a
  same-process `/reload` through a versioned, one-use, process-global handoff.
- Automatic listener reconnection with bounded backoff and give-up; terminal
  `KICKED` handling that stops one listener process without reconnecting.
- Plaintext and explicit TLS support, sharing the default bus state and secret
  resolution from `inter-agent-core`.

### Runtime dependency

- Depends on `inter-agent-core` (`0.2.0`) and `websockets` (`16.0`). The
  committed prepublication lock resolves core from the permanent core root
  pinned in `tool.uv.sources`; extension release work removes that source and
  re-locks against the published core package before publication.
