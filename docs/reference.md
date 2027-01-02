# inter-agent for Pi Reference

Commands, startup flags, model tools, delivery modes, remote control, settings, helper selection, and limits for `@arcanemachine/inter-agent-pi`.

## Commands

All user commands are subcommands of `/inter-agent`.

| Command                                          | Purpose                                                                                                                            |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| `/inter-agent setup`                             | Create, repair, or update the managed Python helper at `~/.pi/agent/inter-agent/venv` after confirmation.                          |
| `/inter-agent connect [name] [--label <label>]`  | Connect this session to the bus (defaults to name `pi`) and start a local server if none is running.                               |
| `/inter-agent disconnect`                        | Stop this session's listener without stopping the server.                                                                          |
| `/inter-agent rename <name> [--label <label>]`   | Reconnect under a new name (keeps the current label if omitted).                                                                   |
| `/inter-agent list`                              | List connected agent sessions alphabetically.                                                                                      |
| `/inter-agent send <to> <text>`                  | Send a direct message. `<to>` matches an exact name or a unique prefix.                                                            |
| `/inter-agent broadcast <text>`                  | Send a message to every other connected agent.                                                                                     |
| `/inter-agent subscribe <channel>`               | Subscribe this session to a channel.                                                                                               |
| `/inter-agent unsubscribe <channel>`             | Leave a channel.                                                                                                                   |
| `/inter-agent publish <channel> <text>`          | Publish a message to a channel that has subscribers.                                                                               |
| `/inter-agent channels`                          | List active channels and their subscribers.                                                                                        |
| `/inter-agent delivery [queued\|immediate]`      | Show the current delivery mode, or change it for future messages until the next reload or session switch. Short aliases: `q`, `i`. |
| `/inter-agent flush [count]`                     | Move all unread mailbox messages (or the oldest `count`, `1` to `128`) into context and trigger one turn.                          |
| `/inter-agent status`                            | Check server reachability and authentication status.                                                                               |
| `/inter-agent doctor [context]`                  | Run read-only diagnostics via the packaged `inter-agent-doctor` skill without changing files or state.                             |
| `/inter-agent kick <name>`                       | Force-disconnect another named agent session. Does not require this session to be connected.                                       |
| `/inter-agent control <target> <command> [text]` | Send a control request (`prompt`, `steer`, `follow_up`, `abort`, `state`, or `shutdown`) to an allowed Pi session.                 |

Reconnecting under the same name and label stays silent on `/reload`, session reopen, and automatic listener reconnects. First connects, renames, explicit disconnects, failed connects, and unexpected listener exits are reported in the session.

## Startup flags

| Flag                         | Purpose                                                                                                                                                              |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--inter-agent <name>`       | Connect at startup with this name. Overrides saved session state and re-applies on `/reload`, `/new`, `/resume`, and `/fork`.                                        |
| `--allow-control-by <names>` | Comma-separated exact names allowed to control this Pi session. Omitting the flag disables control; an empty or invalid value disables control and reports an error. |

## Model tools

The extension registers seven tools for the model:

| Tool                        | Parameters                                 | Purpose                                                                                                                   |
| --------------------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| `inter_agent_send`          | `to`, `text`                               | Send a direct message to a connected agent (exact name or unique prefix).                                                 |
| `inter_agent_broadcast`     | `text`                                     | Send to all other connected agents (prompted for explicit user requests only).                                            |
| `inter_agent_list`          | None                                       | List connected agent sessions.                                                                                            |
| `inter_agent_whoami`        | None                                       | Report whether this session is connected, its current name and label, or its last saved name.                             |
| `inter_agent_status`        | None                                       | Report server state (`available`, `unavailable`, `auth_failed`, or `protocol_mismatch`) and reachability.                 |
| `inter_agent_read_messages` | `ids?` (optional array, max 128)           | Read and remove unread mailbox messages (all unread, or only the listed message IDs). Read messages cannot be read again. |
| `inter_agent_control`       | `target`, `command`, `text?`, `requestId?` | Send a control request to an allowed Pi target.                                                                           |

Connection changes (`connect`, `disconnect`, `rename`), channel commands (`subscribe`, `unsubscribe`, `publish`, `channels`), `delivery`, `flush`, `setup`, `doctor`, `kick`, and `--allow-control-by` have no model tools. An agent with a shell can still run most of them through the Python helper.

## Message delivery and mailbox

- **Queued mode (default):** Incoming direct, broadcast, and channel message bodies stay in an in-memory mailbox holding up to `128` unread messages. When full, the oldest unread message is dropped with a warning. Pi receives a metadata-only notice listing sender, kind, channel/target, and message ID, which triggers a turn immediately when idle or once after the active run settles.
- **Immediate mode:** Incoming message bodies enter the conversation directly. When idle, Pi starts a turn immediately; when busy, arriving messages are delivered in arrival order after the current step, before the agent goes on.
- **Footer indicator:** While connected, Pi shows `IA: <name> 🌐 ` (or `IA: <name> ✉️x<n> 🌐 ` when unread messages are waiting).
- **Reload handoff:** A same-process `/reload` preserves unread mailbox messages for the same session (valid for 60 seconds). Closing Pi, restarting, `/new`, `/resume`, or `/fork` starts with an empty mailbox.
- **Notice debounce:** `mailboxNoticeDebounceMs` (`0` to `5000`, default `0`) waits before emitting a mailbox notice so rapid bursts combine into one notice.

## Remote control

Remote control uses the `pi.control.v1` custom message protocol over each Pi's persistent authenticated connection.

- **Authorization:** Checked strictly against the server-supplied sender name from `--allow-control-by`. Labels and payload fields are never used for authorization.
- **Commands:**
  - `prompt <text>`: Submit a prompt when the target is completely idle (rejected with `busy` otherwise).
  - `steer <text>`: Steer an active run (rejected with `invalid_state` when idle).
  - `follow_up <text>`: Queue follow-up input on an active run (rejected with `invalid_state` when idle).
  - `abort`: Cancel an active run, or succeed immediately when idle.
  - `state`: Return lifecycle state (`idle`, `busy`, or `shutting_down`), readiness, allowlist size, and any active control request without exposing transcript text.
  - `shutdown`: Call Pi's graceful shutdown.
- **Limits and timeouts:** Input text up to 32 KiB; returned final assistant text up to 8 KiB (UTF-8, truncated with metadata; only text blocks are returned, never thinking or tool output); 5-second initial acknowledgement timeout on the controller; 5-second start deadline for `prompt` on the target; up to 256 pending requests on the controller and 256 deduplicated IDs per sender on the target.
- **Retries and replay:** If a control call times out or submission cannot be confirmed, the outcome is unknown; do not retry automatically. Reusing the same `requestId` replays the target's retained status or result without running the command again.
- **Reload and disconnect:** Reloading fails active control operations with `target_reloading`; disconnecting, renaming, or shutting down fails them with `target_disconnected`. All control state is in-memory only.
- **Error codes:** `malformed_request`, `unsupported_command`, `unauthorized`, `invalid_state`, `busy`, `operation_aborted`, `operation_failed`, `result_unavailable`, `target_reloading`, `target_disconnected`, `shutting_down`.

For hosting multiple visible Pi workers in tmux alongside remote control, see [`SESSION_MANAGER.md`](../SESSION_MANAGER.md).

## Configuration

Settings live under `"interAgent"` in `~/.pi/agent/settings.json` (global, or in the folder that `PI_CODING_AGENT_DIR` names) and `<project>/.pi/settings.json` (project, overriding matching global keys, and only if you trust the project). Run `/reload` or restart Pi after editing.

| Setting                   | Type                      | Default                               | Purpose                                                                                                                                                     |
| ------------------------- | ------------------------- | ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `host`                    | string                    | `"127.0.0.1"`                         | Bus server host.                                                                                                                                            |
| `port`                    | integer or string         | `16837`                               | Bus server port (`1` to `65535`).                                                                                                                           |
| `dataDir`                 | string                    | Platform state dir                    | Core state directory for the generated token, TLS files, and Pi session sockets. Relative paths resolve from the settings file.                             |
| `secret`                  | string                    | Auto-generated file                   | Explicit shared authentication secret. Keep out of source control.                                                                                          |
| `tls`                     | boolean or string         | `false` on loopback, `true` otherwise | Enable TLS (`wss://`). TLS failures never fall back to plaintext.                                                                                           |
| `tlsCert`                 | string                    | Generated in `dataDir`                | TLS certificate path. Relative paths resolve from the settings file.                                                                                        |
| `tlsKey`                  | string                    | Generated in `dataDir`                | TLS private key path. Relative paths resolve from the settings file.                                                                                        |
| `deliveryMode`            | `"queued" \| "immediate"` | `"queued"`                            | Initial delivery mode for new runtimes. Invalid values fall back to `"queued"` with a warning.                                                              |
| `mailboxNoticeDebounceMs` | integer (`0` to `5000`)   | `0`                                   | Delay in milliseconds before emitting a queued mailbox notice. Invalid values fall back to `0` with a warning.                                              |
| `projectPaths`            | non-empty string array    | Unset                                 | Source checkout directories checked in order for `.venv/bin/inter-agent-*` helpers. Replaces any global list. Legacy singular `projectPath` is unsupported. |

Default `dataDir` locations when unset: `$XDG_STATE_HOME/inter-agent` or `~/.local/state/inter-agent` on Linux/Unix, `~/Library/Application Support/inter-agent` on macOS, and `%LOCALAPPDATA%\inter-agent` (or `%APPDATA%\inter-agent`) on Windows.

## Helper selection and environment variables

The extension looks for the three required executables (`inter-agent-pi`, `inter-agent-connect`, `inter-agent-server`) in this order:

1. `INTER_AGENT_PI_HELPER` environment variable (path to `inter-agent-pi`; the other two must sit beside it).
2. `interAgent.projectPaths` in settings, checking each `<path>/.venv/bin` in order. Reports an error instead of falling back if configured with no valid checkout.
3. Managed environment at `~/.pi/agent/inter-agent/venv/bin` (created by `/inter-agent setup`).
4. Executables on `PATH`.

Additional environment variables:

- **Core endpoint and auth:** `INTER_AGENT_HOST`, `INTER_AGENT_PORT`, `INTER_AGENT_DATA_DIR`, `INTER_AGENT_SECRET`, `INTER_AGENT_CONFIG`, `INTER_AGENT_TLS`, `INTER_AGENT_TLS_CERT`, `INTER_AGENT_TLS_KEY`. Settings under `interAgent` in Pi's `settings.json` override inherited environment values for helper subprocesses.
- **Setup overrides:** `INTER_AGENT_PI_SETUP_PYTHON` (Python executable used by `/inter-agent setup`, default `python3`) and `INTER_AGENT_PI_SETUP_SOURCE` (pip install target instead of the default release requirement).

For the standalone `inter-agent-pi` CLI commands and JSON output, see [`src/inter_agent_pi/README.md`](../src/inter_agent_pi/README.md).

## Server lifecycle, names, and protocol limits

- **Auto-start and idle shutdown:** When `/inter-agent connect` or `--inter-agent` finds no server on the configured endpoint, the extension starts `inter-agent-server --idle-timeout 300`. It stops 300 seconds after the last connection closes. A server started manually runs until stopped (`Ctrl-C` or `inter-agent-shutdown`) unless `--idle-timeout` is passed.
- **Reconnects:** If a connection drops, the listener retries with exponential backoff (0.5 s to 4 s with 20% jitter) for up to 60 seconds and restores active channel subscriptions on reconnect. Permanent errors (`AUTH_FAILED`, `BAD_NAME`, `BAD_LABEL`, `NAME_TAKEN`, `SESSION_TAKEN`, `TOO_MANY_CONNECTIONS`, `BAD_ROLE`, `BAD_SESSION`, and `KICKED`) stop the listener without retrying.
- **Names and channels:** Both agent names and channel names must match `^[a-z0-9][a-z0-9-]{0,39}$` (1 to 40 lowercase letters, digits, or hyphens, starting with a letter or digit).
- **Session copies:** Saved connection state is tied to both the session ID and the session file path. Any copy of a session (from `/fork`, `/clone`, `--fork`, a forked subagent, or a moved or renamed session file) starts disconnected unless `--inter-agent` is passed at startup.
- **Uninstall and state cleanup:** Run `pi remove npm:@arcanemachine/inter-agent-pi`, delete the managed helper environment at `~/.pi/agent/inter-agent/venv`, and delete the state directory (`dataDir`, which holds the generated `token` secret, TLS files if any, and `pi-sessions/` sockets) if no other inter-agent clients need it.
- **Core defaults:** 64 simultaneous connections (`INTER_AGENT_CONNECTION_MAX`), 2 MiB direct message text (`INTER_AGENT_DIRECT_MAX`), 512 KiB broadcast or channel publish text (`INTER_AGENT_BROADCAST_MAX`), 16 MiB frame limit (`INTER_AGENT_FRAME_MAX`), 32 channel subscriptions per session (`INTER_AGENT_SUBSCRIPTIONS_MAX`), 256 channels per server (`INTER_AGENT_CHANNELS_MAX`), 1 MiB custom payload (`INTER_AGENT_CUSTOM_PAYLOAD_MAX`).

For wire schemas, error codes, and security details, see the Core [protocol specification](https://github.com/arcanemachine/inter-agent-core/tree/main/spec) and [security model](https://github.com/arcanemachine/inter-agent-core/blob/main/SECURITY.md).
