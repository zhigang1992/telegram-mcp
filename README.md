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
- Manages routes from the command line and offers a health check for uptime monitors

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

#### pm2 instead of launchd

Use one or the other, not both: the second daemon would only fail on the
session lock.

```bash
# from source
pm2 start "$PWD/src/main.ts" --name telegram-mcp --interpreter "$(which bun)" --restart-delay 15000 -- daemon
# compiled binary
pm2 start /absolute/path/to/telegram-mcp --name telegram-mcp --interpreter none --restart-delay 15000 -- daemon

pm2 save                 # remember the process list
pm2 startup              # prints the command that starts pm2 at boot
pm2 restart telegram-mcp
```

The daemon still writes its own log to `~/.telegram-mcp/logs/daemon.log`;
`pm2 logs telegram-mcp` only shows crashes and library output.

#### If the daemon hangs at startup with no log output

Seen on a Mac whose home directory is on an external volume: `bun` started by
launchd or pm2 hung while opening files, before the daemon could log anything,
although the same command worked in a terminal. It later cleared up without a
confirmed cause. One possibility is macOS waiting for a privacy permission for
files on removable volumes. Things to check:

- an unanswered permission dialog on the Mac's screen;
- System Settings → Privacy & Security → Files and Folders (Removable Volumes)
  or Full Disk Access, for `bun` (or the compiled `telegram-mcp`) and for the
  program that starts it;
- whether `telegram-mcp daemon` starts from a terminal. Stop the hung process
  first.

#### Several accounts

Run one daemon per account. Each needs its own home directory, session file,
port, and service label or name. Set `telegram.storagePath` and `mcp.port` in
each home's `config.json`, for example `~/.telegram-mcp-work/config.json` with
port 7788, then:

```bash
export TELEGRAM_MCP_HOME=~/.telegram-mcp-work
telegram-mcp login       # only if this account has no session file yet

# launchd
scripts/install-launchd.sh --bin /absolute/path/to/telegram-mcp --label app.telegram-mcp.work
# or pm2
pm2 start /absolute/path/to/telegram-mcp --name telegram-mcp-work --interpreter none --restart-delay 15000 -- daemon
```

The token, queue, dedupe log and daemon log live in that home, so nothing is
shared. Do not set `TELEGRAM_MCP_CONFIG`, `TELEGRAM_STORAGE_PATH` or
`TELEGRAM_MCP_TOKEN` globally, or the daemons will share them. A stdio client
picks its account with `"env": { "TELEGRAM_MCP_HOME": "/Users/you/.telegram-mcp-work" }`;
an HTTP client uses that daemon's port and token.

#### Health and status

```bash
curl -s http://127.0.0.1:7787/health
curl -s -H "Authorization: Bearer $(cat ~/.telegram-mcp/mcp-token)" http://127.0.0.1:7787/status
```

`/status` shows the logged-in user, open MCP sessions, routes, watched chats
(`open`, `polling` or `starting`) and queue counts (`pending`, `dead`).

`/health` answers `200 {"ok":true}` while the Telegram connection is usable, and
`503 {"ok":false,"reason":"..."}` otherwise:

| `reason` | Meaning |
| --- | --- |
| `disconnected` | no connection for over a minute; shorter reconnects are ignored |
| `no_response` | Telegram did not answer two checks in a row |
| `unauthorized` | the session was logged out; stop the daemon and run `telegram-mcp login` |

The daemon checks the connection itself about once a minute. Requests to
`/health` only read the last result, so you can poll as often as you like.

#### Monitoring from another machine (Uptime Kuma)

The main port listens on 127.0.0.1 only. To let a monitor on your network poll
the daemon, add a second listener to `config.json` and restart the daemon:

```json
"health": { "host": "192.168.1.20", "port": 7790 }
```

`host` is this Mac's address on that network; give it a fixed one in your
router, or use `0.0.0.0` for all interfaces. This listener serves only
`/health`, without a token. It exposes no account, chats, routes or URLs, and
neither `/mcp` nor `/status`. If the address is not available yet, for example
before Wi-Fi is up, the daemon keeps retrying. If the macOS firewall is on,
allow incoming connections for `bun` or `telegram-mcp`.

In Uptime Kuma, add an **HTTP(s)** monitor for `http://192.168.1.20:7790/health`
with accepted status codes 200-299. An interval of 60 s with 1-2 retries works
well. A stopped daemon shows up as a refused connection.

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
  "health": { "host": "192.168.1.20", "port": 7790 },  // optional LAN listener for /health only; off if absent
  "dataDir": "~/.telegram-mcp",   // where forwarder.sqlite lives
  "logFile": "~/.telegram-mcp/logs/daemon.log",
  "catchUp": {
    "enabled": true,              // mtcute catch-up of updates missed while down
    "historyChats": [],           // chats whose history is also read on start
    "includeRouteChats": true,    // ...plus every chat named in a route's "chats"
    "maxMessagesPerChat": 500
  },
  "watch": {                      // chats named in routes and historyChats, see "Which messages arrive"
    "pollIntervalMs": 60000,      // how often each chat's history is checked (min 10000)
    "maxOpenChats": 5             // channels/supergroups followed more closely (0-10)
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

An empty `filters` object matches every incoming message the daemon receives.
That is not every message in your account: see
[Which messages arrive](#which-messages-arrive).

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

**Reloading.** The daemon reloads `routes`, `watch`, `delivery`, `dedupe` and
`catchUp` when the config file changes, or on `kill -HUP <pid>`. It rejects an invalid
file, keeps the previous config and logs the error. Changes to `telegram`,
`mcp`, `health`, `dataDir` or `logFile` need a restart
(`launchctl kickstart -k gui/$(id -u)/app.telegram-mcp.daemon`).

### Managing routes from the command line

Instead of editing `config.json` by hand:

```bash
telegram-mcp webhook add --name ops --url https://hooks.example.com/ops \
  --chat @ops_team --chat -1001234567890 --keyword alert --regex '\bdown\b'
telegram-mcp webhook list
telegram-mcp webhook test ops        # sends a sample payload to the URL
telegram-mcp webhook disable ops
telegram-mcp webhook enable ops
telegram-mcp webhook remove ops
telegram-mcp webhook --help          # every filter has a flag
```

From source, use `bun src/main.ts webhook ...`.

- `add` checks everything before saving. If the daemon is running, it also looks
  up each `--chat` and `--exclude-chat` and prints the titles; if one is not
  found, nothing is saved (`--no-check` overrides this).
- The running daemon loads the change at once, and the command says whether it
  did. If no daemon is running, the change applies on the next start.
- A new route's chats are watched from that moment. Older messages are not sent.
- `config.json` stays the only place routes are stored. It is replaced
  atomically with mode 600, other settings in it are kept, and simultaneous
  commands wait for each other (`config.json.lock` is used for that).
- To change a route, remove it and add it again. Removing a route also gives up
  its undelivered messages; `disable` does not.

To keep secrets out of your shell history, read them from a file or stdin:

```bash
pbpaste | telegram-mcp webhook add --name ops --url https://hooks.example.com/ops --secret-file -
telegram-mcp webhook add --name n8n --url https://n8n.example.com/webhook/x --header-file ./headers.txt
```

`list` hides secrets, header values, and passwords and query values in URLs. It
does show URL paths, which are themselves secret for some services (Slack,
Discord).

These commands are not available as MCP tools, on purpose. An agent that reads
Telegram messages could be talked into forwarding your chats to someone else's
URL.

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

`source` is `update` (live, or replayed by mtcute catch-up) or `history` (found
by reading the chat's history, while running or after downtime). `media` is `null` or a summary: `type` plus
fields such as `fileName`, `mimeType`, `fileSize`, `duration`, `width`,
`height` and `emoji`. Media files themselves are not sent.

`telegram-mcp webhook test` sends the same structure with `"event": "webhook.test"`,
`"test": true` and a made-up message.

Headers:

- `X-Telegram-MCP-Delivery`: the same on every retry; use it to make your
  handler idempotent.
- `X-Telegram-MCP-Route` (percent-encoded if the name is not plain ASCII),
  `X-Telegram-MCP-Attempt`.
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

### Which messages arrive

Telegram does not push every message to every session. For some channels and
supergroups it [may send fewer updates or none](https://core.telegram.org/api/updates#subscribing-to-updates-of-channelssupergroups),
even if you are a member, and it does not say so. The daemon therefore watches
the chats it knows you care about.

**Chats named in an enabled route's `chats` filter or in
`catchUp.historyChats`** are watched actively:

- The first `watch.maxOpenChats` channels and supergroups are kept "open", like
  a chat on screen in a Telegram app. Their messages usually arrive within
  seconds. Telegram allows at most 10 of these.
- The history of every watched chat is also checked every
  `watch.pollIntervalMs`, so a message that was never pushed arrives at the next
  check, normally within about a minute. Checks run one chat at a time with a
  2-second pause, so with more than about 30 chats a round takes longer than a
  minute. If Telegram answers with a flood wait, checks pause for that long.
- After a restart, reading continues where it stopped, so messages sent while
  the daemon was down are delivered (unless `catchUp.enabled` is `false`).
- A chat you add to the config is watched from that moment; older messages are
  not delivered. A chat you remove is released.

Limits: one check reads at most `catchUp.maxMessagesPerChat` messages; if more
arrived since the last one, the oldest are skipped and a warning is logged.
Messages deleted before a check are not seen. The account must be able to read
the chat.

**Routes that name no chats** (for example only `chatTypes` or `keywords`, or no
filters at all) see whatever Telegram pushes, plus the chats watched because
of other settings:

- Private chats and basic groups: reliable in practice. Telegram numbers their
  updates in one sequence, so mtcute notices gaps and fills them, also after
  downtime.
- Channels and supergroups: **not guaranteed.** If Telegram sends nothing for
  one, the daemon cannot know that a message is missing, and restarting does not
  reliably recover it. If such a chat matters, name it in `chats` or add it to
  `catchUp.historyChats`; messages found that way are checked against every
  route.

Messages sent through this daemon's own MCP tools are not announced as updates
either, so a route with `outgoing: "include"` sees them only in watched chats.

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
