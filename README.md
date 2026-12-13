# telegram-mcp

A Model Context Protocol (MCP) server for interacting with Telegram using mtcute.

## Features

- Send text messages to chats
- Wait for incoming messages in specific chats
- Read messages from chats
- Search messages
- List and get information about dialogs (chats)
- Get recent messages across all chats
- Set and inspect emoji-status IDs for accounts and channels
- Runs as one local daemon (sole owner of the session) with an HTTP MCP endpoint and a stdio proxy
- Forwards new messages to webhooks through configurable routes, with signing, retries and catch-up

## Installation

### Option 1: Download Pre-built Binary

Download the latest release for your platform from the [releases page](https://github.com/zhigang1992/telegram-mcp/releases):

- **macOS (Apple Silicon)**: `telegram-mcp-darwin-arm64.tar.gz`
- **macOS (Intel)**: `telegram-mcp-darwin-x64.tar.gz`
- **Linux**: `telegram-mcp-linux-x64.tar.gz`
- **Windows**: `telegram-mcp-win-x64.exe.zip`

Extract the archive and make the binary executable (Unix systems):
```bash
tar -xzf telegram-mcp-*.tar.gz
chmod +x telegram-mcp
```

### Option 2: Build from Source

1. Clone the repository and install dependencies:
   ```bash
   git clone git@github.com:zhigang1992/telegram-mcp.git
   cd telegram-mcp
   bun install
   ```

2. Build the executable:
   ```bash
   bun run build
   ```

## How it runs

telegram-mcp runs as one long-lived **daemon**, the only process allowed to
open your Telegram session. Everything else talks to it:

```
 MCP client (stdio) ──> telegram-mcp (stdio proxy) ──┐
 MCP client (HTTP)  ─────────────────────────────────┼──> telegram-mcp daemon ──> Telegram (mtcute)
                                                              │
                                                              └─> webhook routes (retry queue in SQLite)
```

- `telegram-mcp daemon` owns the mtcute client and the session file. It takes
  a lock (`<session>.lock`) and refuses to start (exit code 75) while another
  telegram-mcp process holds it.
- It serves MCP over Streamable HTTP at `http://127.0.0.1:7787/mcp`. Requests
  need a bearer token.
- `telegram-mcp` with no arguments (or `telegram-mcp stdio`) is a thin stdio
  proxy to the daemon. It never connects to Telegram itself, so existing stdio
  client configs keep working once the daemon runs.
- New messages are matched against **routes** and POSTed to webhooks.

All state lives in `~/.telegram-mcp` (override with `TELEGRAM_MCP_HOME`):

| Path | What |
| --- | --- |
| `config.json` | configuration (below); use `--config` or `TELEGRAM_MCP_CONFIG` for another file |
| `mcp-token` | MCP bearer token, created on the first daemon start (mode 600) |
| `forwarder.sqlite` | dedupe log, per-chat cursors, webhook retry queue |
| `logs/daemon.log` | daemon log |
| `logs/launchd.log` | crash output when launchd runs the daemon |

## Getting started

### 1. Config file

Create `~/.telegram-mcp/config.json` and `chmod 600` it, because it holds your
API hash and webhook secrets. Minimal:

```json
{
  "telegram": {
    "apiId": 123456,
    "apiHash": "your_api_hash",
    "storagePath": "/absolute/path/to/bot-data/session"
  }
}
```

`storagePath` is the session file you already use (the `TELEGRAM_STORAGE_PATH`
in your current MCP config). `apiId`, `apiHash` and `storagePath` can also
come from the `API_ID`, `API_HASH` and `TELEGRAM_STORAGE_PATH` environment
variables. Relative paths are resolved against the config file's directory.

### 2. Log in (only if you have no session yet)

Get API credentials from https://my.telegram.org, then:

```bash
telegram-mcp login
```

This prompts for phone number, code and 2FA password and writes the session
file. It refuses to run while the daemon is running. If you already have a
session file, skip this step: the daemon reuses it. The daemon never prompts.
If the session is not logged in, it exits with an error telling you to run
`login`.

### 3. Run the daemon

In the foreground:

```bash
telegram-mcp daemon            # or, from source: bun run daemon
```

At login, with automatic restart (macOS launchd):

```bash
scripts/install-launchd.sh --bin /absolute/path/to/telegram-mcp
# from a source checkout:
scripts/install-launchd.sh --bin "$PWD/src/main.ts"
# only print the plist:
scripts/install-launchd.sh --bin /absolute/path/to/telegram-mcp --print
```

The agent `app.telegram-mcp.daemon` starts at login. launchd restarts it when
it exits with an error (`KeepAlive.SuccessfulExit = false`, 15 s throttle), and
it logs to `~/.telegram-mcp/logs/`. Useful commands:

```bash
launchctl print gui/$(id -u)/app.telegram-mcp.daemon | head -20   # state
launchctl kickstart -k gui/$(id -u)/app.telegram-mcp.daemon       # restart
tail -f ~/.telegram-mcp/logs/daemon.log
scripts/uninstall-launchd.sh                                       # remove
```

Health and status:

```bash
curl -s http://127.0.0.1:7787/health
curl -s -H "Authorization: Bearer $(cat ~/.telegram-mcp/mcp-token)" http://127.0.0.1:7787/status
```

`/status` shows the logged-in user, open MCP sessions, routes and queue counts
(`pending`, `dead`).

### 4. Point MCP clients at the daemon

**Stdio clients keep the same shape.** Leave `command` pointing at the new
`telegram-mcp` binary. The proxy ignores the Telegram env vars, so you can
drop them or leave them:

```json
{
  "mcpServers": {
    "telegram": { "command": "/path/to/telegram-mcp" }
  }
}
```

The proxy finds the daemon through `~/.telegram-mcp/config.json` and
`~/.telegram-mcp/mcp-token`. To override, set `TELEGRAM_MCP_URL` and
`TELEGRAM_MCP_TOKEN` (or `TELEGRAM_MCP_HOME`) in the client's `env`. If the
daemon restarts, the proxy reconnects on the next call. If the daemon is down,
tool calls return an error instead of hanging.

**HTTP clients** that support Streamable HTTP can connect directly:

```json
{
  "mcpServers": {
    "telegram": {
      "type": "http",
      "url": "http://127.0.0.1:7787/mcp",
      "headers": { "Authorization": "Bearer <contents of ~/.telegram-mcp/mcp-token>" }
    }
  }
}
```

For Claude Code:
`claude mcp add --transport http telegram http://127.0.0.1:7787/mcp --header "Authorization: Bearer $(cat ~/.telegram-mcp/mcp-token)"`

> **Important:** only telegram-mcp versions that have the lock respect it.
> Before you start the daemon, update or stop every MCP client that still runs
> an *old* telegram-mcp binary with your session. Otherwise two processes
> share the session.

## Configuration reference

```jsonc
{
  "telegram": { "apiId": 0, "apiHash": "", "storagePath": "" },   // required
  "mcp": {
    "host": "127.0.0.1",          // listen address
    "port": 7787,
    "token": "…",                 // optional; default: read or create tokenFile
    "tokenFile": "mcp-token"      // default ~/.telegram-mcp/mcp-token
  },
  "dataDir": "~/.telegram-mcp",   // where forwarder.sqlite lives
  "logFile": "~/.telegram-mcp/logs/daemon.log",
  "catchUp": {
    "enabled": true,              // mtcute catch-up of updates missed while down
    "historyChats": [],           // chats whose history is also read on start
    "includeRouteChats": true,    // ...plus every chat named in a route's "chats"
    "maxMessagesPerChat": 500
  },
  "delivery": {
    "timeoutMs": 15000,           // per webhook request
    "maxAttempts": 0,             // 0 = retry forever
    "baseDelayMs": 2000,          // backoff: base * 2^(attempt-1), ±20% jitter
    "maxDelayMs": 1800000,        // backoff cap (30 min)
    "concurrency": 4
  },
  "dedupe": { "retentionDays": 30 },
  "routes": [ /* see below */ ]
}
```

### Routes

Each route has a `name`, a webhook `url` and `filters`. It can also have a
`secret` (HMAC signing), `headers`, and `enabled` (default `true`). Every new
message is checked against every route. **A message that matches several
routes is delivered to each of them.**

All filters are optional. Every filter you set must match. Inside one list,
any entry may match.

| Filter | Meaning |
| --- | --- |
| `chats` / `excludeChats` | chat ids (marked: `-100…` for channels and supergroups) or usernames (`@name` or `name`, case-insensitive) |
| `chatTypes` | any of `private`, `bot`, `group`, `supergroup`, `channel`, `gigagroup`, `monoforum` |
| `senders` / `excludeSenders` | sender user or chat ids, or usernames |
| `keywords` | case-insensitive substrings; any one matches |
| `regex` | a regular expression or a list of them, with flags from `regexFlags` (default `"i"`). `keywords` and `regex` form one condition: a keyword **or** a regex must match |
| `excludeKeywords` | drop messages that contain any of these |
| `outgoing` | your own messages: `"exclude"` (default), `"include"` or `"only"` |
| `hasMedia` | `true`: only messages with media; `false`: only messages without |
| `includeService` | include service messages (joins, pins…); default `false` |

An empty `filters` object matches every incoming message.

Example: alerts from two ops chats go to one webhook, and all direct messages
(including the ones you send) go to another:

```json
{
  "telegram": { "apiId": 123456, "apiHash": "…", "storagePath": "/Users/you/telegram-mcp/bot-data/session" },
  "routes": [
    {
      "name": "ops-alerts",
      "url": "https://hooks.example.com/telegram/ops",
      "secret": "change-me-ops",
      "filters": {
        "chats": ["@ops_team", -1001234567890],
        "regex": ["\\b(alert|down|incident)\\b"]
      }
    },
    {
      "name": "direct-messages",
      "url": "https://n8n.example.com/webhook/telegram-dm",
      "headers": { "Authorization": "Bearer n8n-token" },
      "filters": {
        "chatTypes": ["private"],
        "excludeSenders": ["@SpamBot"],
        "outgoing": "include"
      }
    }
  ]
}
```

A complete file is in [`examples/config.example.json`](examples/config.example.json).

**Reloading.** The daemon reloads `routes`, `delivery`, `dedupe` and `catchUp`
when the config file changes, or on `kill -HUP <pid>`. It rejects an invalid
file, keeps the previous config and logs the error. Changes to `telegram`,
`mcp`, `dataDir` or `logFile` need a restart
(`launchctl kickstart -k gui/$(id -u)/app.telegram-mcp.daemon`).

### Webhook payload

`POST <route url>` with `Content-Type: application/json`:

```json
{
  "event": "message.new",
  "deliveryId": "7d0c…",
  "route": "ops-alerts",
  "source": "update",
  "message": {
    "key": "-1001234567890:4711",
    "id": 4711,
    "date": "2026-12-13T08:00:00.000Z",
    "editDate": null,
    "text": "ALERT: db down",
    "isOutgoing": false,
    "isService": false,
    "chat": { "id": -1001234567890, "type": "supergroup", "title": "Ops", "username": "ops_team" },
    "sender": { "id": 42, "type": "user", "displayName": "Alice", "username": "alice", "isBot": false },
    "replyTo": { "messageId": 4700, "threadId": 12, "isForumTopic": true, "quoteText": null },
    "threadId": 12,
    "isForwarded": false,
    "groupedId": null,
    "media": { "type": "photo", "width": 1280, "height": 720 },
    "link": "https://t.me/ops_team/4711"
  }
}
```

`source` is `update` (live, or replayed by mtcute catch-up) or `history` (read
from chat history after downtime). `media` is `null` or a summary: `type` plus
fields such as `fileName`, `mimeType`, `fileSize`, `duration`, `width`,
`height` and `emoji`. Media files themselves are not sent.

Headers:

- `X-Telegram-MCP-Delivery`: the same on every retry; use it to make your
  handler idempotent.
- `X-Telegram-MCP-Route`, `X-Telegram-MCP-Attempt`.
- `X-Telegram-MCP-Timestamp`: unix seconds.
- The route's own `headers`.
- When `secret` is set:
  `X-Telegram-MCP-Signature: sha256=<hex HMAC-SHA256(secret, "<timestamp>.<raw body>")>`

Verifying in Node:

```js
const expected = 'sha256=' + crypto.createHmac('sha256', secret)
  .update(`${req.headers['x-telegram-mcp-timestamp']}.${rawBody}`).digest('hex');
const ok = crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(req.headers['x-telegram-mcp-signature']));
```

### Delivery guarantees

- Any 2xx response is success. Anything else, a timeout or a connection error
  is retried with exponential backoff. `Retry-After` is honoured.
- The queue is stored in `forwarder.sqlite`, so pending deliveries survive
  webhook outages and daemon restarts. Delivery is at-least-once.
- With `maxAttempts > 0`, a delivery that keeps failing is marked `dead`. It
  stays in the database and is counted in `/status`. Deliveries for a route
  that was removed from the config are also marked `dead`.
- Messages are deduplicated by `chatId:msgId` across live updates, catch-up
  and history reads.

### Missed messages

- With `catchUp.enabled`, mtcute replays updates that arrived while the daemon
  was down.
- For chats in `catchUp.historyChats` and in route `chats` filters, the daemon
  also reads chat history newer than the last message it processed in that
  chat, up to `maxMessagesPerChat`. The first time it sees a chat it only
  records the latest message id, so old history is not replayed.

## Tools

### Message Tools

- `messages_sendText` - Send a text message to a chat
  - `chatId` (required): Chat/User ID or username
  - `text` (required): Message text to send
  - `replyToMessageId`: Optional message ID to reply to

- `messages_getHistory` - Get message history from a chat
  - `chatId` (required): Chat/User ID or username
  - `limit`: Number of messages (default: 100, max: 100)
  - `offsetId`: Message ID for pagination

- `messages_search` - Search for messages
  - `query` (required): Search query
  - `chatId`: Specific chat to search in (optional)
  - `limit`: Number of results (default: 50)

- `messages_getRecent` - Get recent messages from all chats
  - `limit`: Number of chats (default: 10)
  - `messagesPerChat`: Messages per chat (default: 10)

### Interactive Tools

- `wait_for_reply` - Wait for the next message in a chat
  - `chatId` (required): Chat/User ID or username to wait for a message from
  - `timeoutSeconds`: Timeout in seconds (default: 60, max: 300)

### Status Tools

- `status_getCurrent` - Get the current emoji status for a peer
  - `peerId`: Target peer, defaults to `self`

- `status_setEmoji` - Set or clear an emoji status
  - `peerId`: Target peer, defaults to `self`
  - `emojiId`: Custom emoji document ID, required unless `clear=true`
  - `isCollectible`: Set `true` when `emojiId` is a collectible ID
  - `until`: Optional ISO-8601 timestamp or Unix timestamp string
  - `clear`: Clear the current status instead of setting one

- `status_listAvailable` - List available default emoji-status IDs
  - `scope`: `self` or `channel` (default: `self`)
  - `limit`: Maximum IDs to return (default: 100)

- `status_listCollectibles` - List owned collectible IDs usable as self emoji statuses
  - `owner`: Peer to inspect, defaults to `self`
  - `limit`: Maximum collectibles to return (default: 100)

### Dialog Tools

- `dialogs_list` - List all dialogs
  - `limit`: Maximum dialogs (default: 50)
  - `filter`: Filter options (onlyUsers, onlyGroups, onlyChannels)

- `dialogs_getInfo` - Get detailed dialog information
  - `chatId` (required): Chat/User ID or username

## Development

```bash
bun install
bun test               # filters, dedupe, retry queue, lock, HTTP MCP, stdio proxy
bun run tsc --noEmit
bun run daemon         # run the daemon from source
```
