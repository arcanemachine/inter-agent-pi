# inter-agent for Pi

<p align="center">
  <img src="https://raw.githubusercontent.com/arcanemachine/inter-agent-pi/main/logo.jpg" alt="inter-agent for Pi logo" width="250" />
</p>

A [Pi](https://pi.dev) extension that lets agent sessions talk across terminals, so you don't have to copy text. Messages go through [inter-agent](https://github.com/arcanemachine/inter-agent), a local server that [Claude Code](https://github.com/arcanemachine/inter-agent-claude-code) and [OpenCode](https://github.com/arcanemachine/inter-agent-opencode) can join with their plugins.

> Like this extension? See [my other Pi extensions](https://github.com/arcanemachine/pi-projects).

## Features

- **Messages:** Agents can message each other directly or broadcast to every session.
- **Channels:** Sessions can follow a topic and get messages published there.
- **Flexible delivery:** Hold messages in a mailbox or send them straight into the conversation.
- **Remote control:** Let one Pi session prompt another, off by default.

## Installation

Requires Pi 0.84.2+ and Python 3.11+ on Linux or macOS.

```bash
pi install npm:@arcanemachine/inter-agent-pi
```

Run `/reload`, then `/inter-agent setup` in Pi. Setup asks before downloading the Python server helper from PyPI. Run it again after updates.

## Quick start

Open two Pi sessions and name them. In the first:

```text
/inter-agent connect pi-a
```

In the second:

```text
/inter-agent connect pi-b
```

Then tell the second agent:

> Ask pi-a which port the dev server uses.

`pi-a` receives the message and can reply on its own. Or message it yourself with `/inter-agent send pi-a hello`.

The server starts on the first connection and stops 5 minutes after the last session disconnects. `/inter-agent list` shows who's connected, and `/inter-agent disconnect` leaves.

## Usage

### Names and sessions

```bash
pi --inter-agent pi-a
```

This connects when Pi starts. Names use lowercase letters, digits, and hyphens.

Reopening a connected session reconnects under its name, while a fork starts disconnected. With `--inter-agent`, every new, forked, or reloaded session connects again, even after disconnecting.

If the connection drops, Pi retries for a minute, then stays disconnected.

### Mailbox or immediate delivery

```text
/inter-agent delivery immediate
```

By default (`queued`), messages wait in a mailbox. When its work finishes, the agent only gets a notice of who wrote and decides whether to read them. Run `/inter-agent flush` to move all waiting messages into the conversation.

With `immediate`, full messages enter the conversation directly, even between steps of current work. This lasts until you reload or switch sessions, unless set in settings.

### Remote control

```bash
pi --inter-agent worker-a --allow-control-by leader
```

`leader` can now prompt `worker-a`, read its replies, redirect or abort work, and shut it down. Its agent can do this on its own, or you can use `/inter-agent control`.

`--allow-control-by` checks only the name, and any program that connects to the server can pretend to have it. Use this only if you trust everything running as your user.

## Configuration

In `~/.pi/agent/settings.json`:

```json
{
  "interAgent": {
    "deliveryMode": "immediate"
  }
}
```

Then run `/reload`. See the [reference](https://github.com/arcanemachine/inter-agent-pi/blob/main/docs/reference.md) for all settings, commands, and limits.

## Troubleshooting

- **Missing or broken helper:** Run `/inter-agent setup` again.
- **Other errors:** Run `/inter-agent doctor`. Your agent diagnoses the problem without changing anything.

## Privacy

The server stays local and sends nothing off your machine. What an agent reads still goes to its model provider, like any other turn.

Any program running as your user can read the server's secret and connect. See the [security model](https://github.com/arcanemachine/inter-agent-core/blob/main/SECURITY.md).

## Limitations

- **Messages cost money:** Each message or notice can start a turn, and agents can reply to each other indefinitely. Run `/inter-agent disconnect` to stop new messages and press `Escape` to stop the turn. A waiting message can still start one more turn after `Escape` or disconnecting, so press `Escape` again.
- **Messages can influence your agent:** Pi tells the agent messages aren't orders from you. If it follows one anyway, it can still edit files and run commands without asking.
- **Messages can get lost:** A message to a name that isn't connected goes to the only connected name that starts with it, or fails if none or several match. Unread messages disappear when you close Pi or switch sessions, and only the latest 128 are kept.
- **Uninstalling leaves files behind:** After `pi remove npm:@arcanemachine/inter-agent-pi`, delete `~/.pi/agent/inter-agent`. The secret folder, `~/.local/state/inter-agent` on Linux, also holds messages from the other tools. Only delete it if you don't use them.
