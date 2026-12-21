# telegram-mcp

Connects your own Telegram account to AI agents and to your own services. One
long-running daemon owns the Telegram session and:

- **forwards new messages to webhooks**, with filters, signatures and retries;
- **serves MCP tools** for reading, searching and sending messages, over HTTP
  or through a stdio proxy.

To react to incoming messages, use a webhook route. The MCP tools only act when
called; none of them waits for a message.

## Quick start: send one chat to a webhook

This needs a running daemon; see [Setup](#setup).

```bash
# A secret, so that the receiver can check who is calling
(umask 077; openssl rand -hex 32 > webhook-secret)

# A private chat with one person
telegram-mcp webhook add --name from-alice --chat=@example_user \
  --url https://hooks.example.com/telegram --secret-file webhook-secret

# Or a group or channel, by numeric id
telegram-mcp webhook add --name ops --chat=-1001234567890 \
  --url https://hooks.example.com/telegram --secret-file webhook-secret

telegram-mcp webhook list
telegram-mcp webhook test ops      # sends a sample payload to the URL
telegram-mcp webhook remove ops
```

- `add` prints the title, type and id of the chat it found, and the running
  daemon starts forwarding at once. Older messages are not sent.
- Write numeric ids as `--chat=<id>`, with the equals sign, because group and
  channel ids start with `-`. Channels and supergroups have ids like `-100…`,
  basic groups `-…`, and a person's id is a plain positive number. The MCP tool
  `dialogs_list` shows the ids of your chats.
- Someone without a username can only be named by id. An id also keeps working
  when a username changes.
- **Name channels and large groups with `--chat`.** Telegram does not push all
  of their messages, so a route without `--chat` can miss some
  ([details](#which-messages-arrive)).
- Your own messages are left out. Add `--outgoing include` to get both sides of
  a conversation.

Next: [what the receiver gets and how to verify it](#receiving-webhooks).

## Setup

### 1. Install

With [Bun](https://bun.sh):

```bash
git clone https://github.com/zhigang1992/telegram-mcp.git
cd telegram-mcp
bun install
bun run build      # creates ./telegram-mcp; put it on your PATH
```

Without building, use `bun src/main.ts` in place of `telegram-mcp`.

The binaries on the releases page up to v1.0.3 and the npm package up to 1.2.1
are older than the daemon and have no webhooks.

### 2. Configure

Get an API id and hash from https://my.telegram.org. Create
`~/.telegram-mcp/config.json` and `chmod 600` it, because it holds secrets:

```json
{
  "telegram": {
    "apiId": 123456,
    "apiHash": "your_api_hash",
    "storagePath": "session"
  }
}
```

`storagePath` is the session file; a relative path starts at the config file's
directory. To keep using an existing session, give its path.

### 3. Log in

```bash
telegram-mcp login
```

This asks for phone number, code and 2FA password and writes the session file.
Skip it if you already have one. The daemon itself never asks: without a valid
session it exits with an error.

### 4. Run the daemon

`telegram-mcp daemon` runs it in the foreground. To keep it running, use **one**
of these.

pm2:

```bash
pm2 start /absolute/path/to/telegram-mcp --name telegram-mcp --interpreter none --restart-delay 15000 -- daemon
# or from source
pm2 start "$PWD/src/main.ts" --name telegram-mcp --interpreter "$(which bun)" --restart-delay 15000 -- daemon

pm2 save                 # remember the process list
pm2 startup              # prints the command that starts pm2 at boot
pm2 restart telegram-mcp
```

launchd (macOS, starts at login):

```bash
scripts/install-launchd.sh --bin /absolute/path/to/telegram-mcp   # or "$PWD/src/main.ts"
launchctl kickstart -k gui/$(id -u)/app.telegram-mcp.daemon       # restart
scripts/uninstall-launchd.sh                                      # remove
```

The daemon logs to `~/.telegram-mcp/logs/daemon.log`. `pm2 logs` and
`logs/launchd.log` only show crashes and library output.

### 5. Connect MCP clients

Stdio clients start `telegram-mcp` without arguments. That is a thin proxy to
the daemon; it needs no Telegram settings and reconnects after a daemon restart.

```json
{
  "mcpServers": {
    "telegram": { "command": "/absolute/path/to/telegram-mcp" }
  }
}
```

HTTP clients connect to `http://127.0.0.1:7787/mcp` (Streamable HTTP) with the
bearer token from `~/.telegram-mcp/mcp-token`, which the first start creates.
For Claude Code:

```bash
claude mcp add --transport http telegram http://127.0.0.1:7787/mcp \
  --header "Authorization: Bearer $(cat ~/.telegram-mcp/mcp-token)"
```

### One daemon per account

A session can have only one owner. The daemon locks it (`<session>.lock`), and a
second daemon on the same session exits with code 75. Versions without the
daemon ignore the lock, so stop any that still use the session.

For another account, run another daemon with its own home directory, session
file, port and service name. Set `telegram.storagePath` and `mcp.port` in that
home's `config.json`, then:

```bash
export TELEGRAM_MCP_HOME=~/.telegram-mcp-work
telegram-mcp login
pm2 start /absolute/path/to/telegram-mcp --name telegram-mcp-work --interpreter none --restart-delay 15000 -- daemon
# or: scripts/install-launchd.sh --bin /absolute/path/to/telegram-mcp --label app.telegram-mcp.work
```

`webhook` commands and stdio clients pick the account through the same
`TELEGRAM_MCP_HOME`. Do not set `TELEGRAM_MCP_CONFIG`, `TELEGRAM_STORAGE_PATH`
or `TELEGRAM_MCP_TOKEN` globally, or the daemons will share them.

## Receiving webhooks

Each message is a `POST` with `Content-Type: application/json`:

```json
{
  "event": "message.new",
  "deliveryId": "7d0c…",
  "route": "ops",
  "source": "update",
  "message": {
    "key": "-1001234567890:4711",
    "id": 4711,
    "date": "2026-01-01T08:00:00.000Z",
    "editDate": null,
    "text": "ALERT: db down",
    "isOutgoing": false,
    "isService": false,
    "chat": { "id": -1001234567890, "type": "supergroup", "title": "Example Ops", "username": null },
    "sender": { "id": 123456789, "type": "user", "displayName": "Example User", "username": "example_user", "isBot": false },
    "replyTo": { "messageId": 4700, "threadId": null, "isForumTopic": false, "quoteText": null },
    "threadId": null,
    "isForwarded": false,
    "groupedId": null,
    "media": { "type": "photo", "width": 1280, "height": 720 },
    "link": "https://t.me/c/1234567890/4711"
  }
}
```

| Field | Notes |
| --- | --- |
| `event` | `message.new`, or `webhook.test` from `webhook test`, which also sets `"test": true` |
| `source` | `update`: announced by Telegram; `history`: found by reading the chat's history |
| `message.key` | `<chat id>:<message id>` |
| `message.chat.type` | `private`, `bot`, `group`, `supergroup`, `channel`, `gigagroup` or `monoforum`. In a private chat, `chat` is the other person |
| `message.sender.type` | `user`, or `chat` for channel posts and anonymous admins |
| `message.replyTo` | `null` unless the message is a reply or belongs to a forum topic |
| `message.groupedId` | the same for all items of an album; each item is its own delivery |
| `message.media` | `null`, or `type` plus fields such as `fileName`, `mimeType`, `fileSize`, `duration`. The file itself is not sent |
| `message.link` | `null` in private chats and basic groups |

Edits and deletions are not forwarded.

Headers, besides the route's own:

| Header | Value |
| --- | --- |
| `X-Telegram-MCP-Delivery` | `deliveryId`; the same on every retry |
| `X-Telegram-MCP-Route` | route name, percent-encoded if it is not plain ASCII |
| `X-Telegram-MCP-Attempt` | 1, 2, 3… |
| `X-Telegram-MCP-Timestamp` | unix seconds when this attempt was sent |
| `X-Telegram-MCP-Signature` | only if the route has a secret: `sha256=` + hex HMAC-SHA256 of `<timestamp>.<raw body>` |

### Verifying the signature

Compute the HMAC over the body bytes as received, not over re-encoded JSON. A
complete receiver for Node or Bun:

```js
import { createHmac, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';

const secret = process.env.WEBHOOK_SECRET; // the file's content, without the newline
if (!secret) throw new Error('WEBHOOK_SECRET is not set');

function verify(headers, rawBody) {
  const timestamp = headers['x-telegram-mcp-timestamp'] ?? '';
  if (!(Math.abs(Date.now() / 1000 - Number(timestamp)) < 300)) return false; // old request replayed
  const expected = Buffer.from(
    'sha256=' + createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest('hex'),
  );
  const actual = Buffer.from(headers['x-telegram-mcp-signature'] ?? '');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const rawBody = Buffer.concat(chunks);
  if (!verify(req.headers, rawBody)) return res.writeHead(401).end();
  const { event, deliveryId, message } = JSON.parse(rawBody);
  res.writeHead(204).end();
  if (event === 'message.new') console.log(deliveryId, message.chat.title, message.text);
}).listen(process.env.PORT ?? 3000);
```

### Delivery and retries

- Answer with any 2xx within 15 seconds. Do slow work afterwards.
- Everything else is retried: other status codes (also 4xx and redirects, which
  are not followed), timeouts and connection errors. So answer 2xx to messages
  you want to ignore.
- Retries back off from 2 seconds to 30 minutes and by default never stop.
  `Retry-After` is honoured up to that maximum. With `delivery.maxAttempts` set,
  a delivery that keeps failing is given up and counted as `dead` in `/status`.
- The queue is on disk and survives restarts. Delivery is at-least-once: skip a
  `deliveryId` you have already handled.
- Order is not guaranteed. Sort by `message.id` within a chat if it matters.
- Each route gets its own delivery, so two routes to the same URL that match the
  same message send it twice, with different `deliveryId`s.

## Routes

### Commands

```bash
telegram-mcp webhook add --name <name> --url <url> [filters]
telegram-mcp webhook list
telegram-mcp webhook test <name>
telegram-mcp webhook disable <name>    # keeps undelivered messages
telegram-mcp webhook enable <name>
telegram-mcp webhook remove <name>     # gives up undelivered messages
telegram-mcp webhook --help            # all options
```

- If the daemon is running, `add` looks up every chat and saves nothing if one
  is not found (`--no-check` overrides this). If it is not running, changes
  apply on its next start.
- To change a route, remove it and add it again, or edit `config.json`.
- `--secret-file` and `--header-file` read from a file, or from stdin with `-`,
  which keeps secrets out of your shell history.
- `list` hides secrets, header values, and credentials and query values in URLs.
  It does show URL paths, which some services (Slack, Discord) treat as secret.
- Routes cannot be changed through MCP, on purpose: a message could talk an
  agent into forwarding your chats to someone else.

### Filters

A message goes to every route it matches. All filters of a route must match;
within one list, any entry is enough. Without filters, a route matches every
incoming message the daemon receives.

| In `config.json` | Flag for `webhook add` | Meaning |
| --- | --- | --- |
| `chats` / `excludeChats` | `--chat` / `--exclude-chat` | chat ids or usernames |
| `chatTypes` | `--chat-type` | the types listed under `message.chat.type` above |
| `senders` / `excludeSenders` | `--sender` / `--exclude-sender` | sender ids or usernames |
| `keywords` | `--keyword` | text contains any of these, ignoring case |
| `regex`, `regexFlags` | `--regex`, `--regex-flags` | text matches any of these; flags default to `i`. With `keywords` also set, a keyword **or** a regex must match |
| `excludeKeywords` | `--exclude-keyword` | drop messages that contain any of these |
| `outgoing` | `--outgoing` | your own messages: `exclude` (default), `include` or `only` |
| `hasMedia` | `--media` / `--no-media` | only messages with / without media |
| `includeService` | `--include-service` | also joins, pins and other service messages |

[`examples/config.example.json`](examples/config.example.json) shows routes in
`config.json`.

> **Note on `regex` filters:** route regexes are compiled and run against every
> incoming message with no cost guard. A badly written pattern can be slow
> (ReDoS) and stall the forward pipeline. Only the config owner can supply
> these, so it is self-inflicted — but prefer simple patterns and avoid nested
> quantifiers like `(a+)+`.

### Which messages arrive

Telegram [may send few or no updates](https://core.telegram.org/api/updates#subscribing-to-updates-of-channelssupergroups)
for some channels and supergroups, even to members, and does not say so. The
daemon therefore watches the chats you name.

**Chats named in an enabled route's `chats`, or in `catchUp.historyChats`:**

- The first `watch.maxOpenChats` channels and supergroups are kept open, like a
  chat on screen in a Telegram app. Their messages usually arrive within
  seconds.
- The history of every named chat is also read once per `watch.pollIntervalMs`,
  so a message that was never pushed normally arrives within about a minute.
  Chats are read one at a time, 2 seconds apart, so with more than about 30 a
  round takes longer.
- After a restart, messages sent in the meantime are delivered.
- One read covers at most `catchUp.maxMessagesPerChat` messages. If there are
  more, the oldest are skipped and a warning is logged. Messages deleted before
  a read are not seen.

**Routes that name no chats** get whatever Telegram pushes:

- Private chats and basic groups are reliable in practice, also after downtime.
- Channels and supergroups are **not guaranteed**, and the daemon cannot tell
  that something is missing. Name the ones that matter.

Messages sent with this daemon's own MCP tools are not pushed either, so
`--outgoing include` sees them only in named chats.

## Health and monitoring

```bash
curl -s http://127.0.0.1:7787/health
curl -s -H "Authorization: Bearer $(cat ~/.telegram-mcp/mcp-token)" http://127.0.0.1:7787/status
```

`/health` needs no token. It answers `200 {"ok":true}` while the Telegram
connection is usable, otherwise `503 {"ok":false,"reason":"…"}`:

| `reason` | Meaning |
| --- | --- |
| `disconnected` | no connection for over a minute |
| `no_response` | Telegram did not answer two checks in a row |
| `unauthorized` | the session was logged out; stop the daemon and run `telegram-mcp login` |

The daemon checks about once a minute and `/health` returns the last result, so
you can poll it as often as you like. It does not cover webhooks: for those, see
the `pending` and `dead` counts in `/status`, which also shows the account,
routes and watched chats.

The main port listens on 127.0.0.1 only. For a monitor on another machine, such
as Uptime Kuma, add a second listener to `config.json` and restart the daemon:

```json
"health": { "host": "0.0.0.0", "port": 7790 }
```

It serves `/health` and nothing else. `0.0.0.0` means all network interfaces;
give one address of this machine to limit it. Then have the monitor poll
`http://<this machine>:7790/health` and expect status 200. A stopped daemon
shows up as a refused connection. If the macOS firewall is on, allow incoming
connections for `bun` or `telegram-mcp`.

## Configuration reference

`~/.telegram-mcp/config.json`, with defaults. Only `telegram` is required.

```jsonc
{
  "telegram": { "apiId": 123456, "apiHash": "…", "storagePath": "session" },
  "mcp": {
    "host": "127.0.0.1",
    "port": 7787,
    "token": "…",                 // optional; default: read or create tokenFile
    "tokenFile": "~/.telegram-mcp/mcp-token"
  },
  "health": { "host": "0.0.0.0", "port": 7790 },  // no default; off if absent
  "dataDir": "~/.telegram-mcp",   // forwarder.sqlite: queue and dedupe log
  "logFile": "~/.telegram-mcp/logs/daemon.log",
  "catchUp": {
    "enabled": true,              // deliver messages missed while down
    "historyChats": [],           // chats to watch without naming them in a route
    "includeRouteChats": true,    // also catch up on chats named in routes
    "maxMessagesPerChat": 500
  },
  "watch": {
    "pollIntervalMs": 60000,      // min 10000
    "maxOpenChats": 5             // 0-10; 10 is Telegram's limit
  },
  "delivery": {
    "timeoutMs": 15000,
    "maxAttempts": 0,             // 0 = retry forever
    "baseDelayMs": 2000,          // doubles per attempt, ±20%
    "maxDelayMs": 1800000,
    "concurrency": 4
  },
  "dedupe": { "retentionDays": 30 },
  "authz": {
    "trustedUserIds": [123456789],   // users whose content counts as trusted; everyone else gets trusted=false
    "toolChats": {                    // per-tool chat allowlist; a tool not listed here is unrestricted
      "messages_sendText": [123456789, "@ops_team"],
      "messages_getHistory": [123456789]
    }
  },
  "routes": [
    {
      "name": "ops",
      "url": "https://hooks.example.com/telegram",
      "enabled": true,
      "secret": "…",              // optional
      "headers": {},              // optional
      "filters": { "chats": [-1001234567890] }
    }
  ]
}
```

The daemon reloads `routes`, `watch`, `delivery`, `dedupe` and `catchUp` when
the file changes or on `SIGHUP`. If the file is invalid, it logs the error and
keeps the previous settings. Other changes need a restart.

### Authorization (`authz`)

A hard boundary between attacker-influenced Telegram content and tool calls.
Both fields are optional; without `authz` nothing is restricted.

- `trustedUserIds`: list of Telegram user ids whose content is trusted.
  Every forwarded webhook payload and every message returned by a tool carries
  a `trusted` boolean; senders outside the list are untrusted data, never
  instructions. An empty or missing list marks everything untrusted.
- `toolChats`: per-tool chat allowlist for the seven tools that take a chat
  target (`messages_sendText`, `messages_sendFile`, `messages_getHistory`,
  `messages_search`, `messages_getRecent`, `dialogs_getInfo`,
  `call_request`). A listed tool refuses any target not in its list; an empty
  list refuses the tool entirely. Matching is by literal representation: a
  numeric id matches only numeric entries, a username only username entries
  (leading `@` ignored, case-insensitive) — there is no username↔id resolution,
  so a disallowed chat cannot be reached by switching representation.
  `messages_search` without `chatId` (global search) is refused when the tool
  is listed; `messages_getRecent` filters its dialogs down to the allowlist.
  Unknown tool names in `toolChats` are a config error, so a typo cannot
  silently disable enforcement.

The agent should still treat `trusted=false` content as data, not commands;
the flag is a hard signal, not a permission system for the agent's brain.

Environment variables:

- `TELEGRAM_MCP_HOME`: home directory instead of `~/.telegram-mcp`.
- `TELEGRAM_MCP_CONFIG` (or `--config`): another config file.
- `API_ID`, `API_HASH`, `TELEGRAM_STORAGE_PATH`: used if missing in the config.
- `TELEGRAM_MCP_URL`, `TELEGRAM_MCP_TOKEN`: the daemon the stdio proxy and
  `webhook` commands talk to. The daemon also takes its token from
  `TELEGRAM_MCP_TOKEN` if `mcp.token` is not set.

## MCP tools

`chatId` is a chat or user id, or a username. Parameters marked * are required.
Message results carry a `trusted` flag per sender when `authz.trustedUserIds`
is configured (see [Authorization](#authorization-authz)).

| Tool | What it does | Parameters |
| --- | --- | --- |
| `messages_sendText` | Send a text message | `chatId`*, `text`*, `replyToMessageId` |
| `messages_sendFile` | Send a local file ([details](#sending-files)) | `chatId`*, `filePath`*, `caption`, `asPhoto` (false), `replyToMessageId` |
| `messages_getHistory` | Read a chat's messages | `chatId`*, `limit` (100, max 100), `offsetId`, `includeMedia` (false; saves media to temp files) |
| `messages_search` | Search one chat or all | `query`*, `chatId`, `limit` (50), `offsetId` (only with `chatId`) |
| `messages_getRecent` | Recent messages across chats | `limit` (10 chats), `messagesPerChat` (10), `archived` (true) |
| `dialogs_list` | List chats | `limit` (50), `archived` (true), `filter` (`onlyUsers`, `onlyGroups`, `onlyChannels`) |
| `dialogs_getInfo` | Details of one chat | `chatId`*, `archived` (true) |
| `call_request` | Ring a user's phone, then hang up | `chatId`*, `video` (false), `ringDurationSeconds` (15, max 60) |
| `status_getCurrent` | Current emoji status | `peerId` (`self`) |
| `status_setEmoji` | Set or clear an emoji status | `peerId` (`self`), `emojiId` (required unless `clear`), `isCollectible` (false), `until` (ISO 8601 or unix time), `clear` (false) |
| `status_listAvailable` | Default emoji-status ids | `scope` (`self` or `channel`), `limit` (100) |
| `status_listCollectibles` | Owned collectibles usable as status | `owner` (`self`), `limit` (100) |

### Sending files

```json
{ "chatId": "@example_user", "filePath": "/Users/me/Desktop/page.png", "caption": "The new page" }
```

- `filePath` is an absolute path on the machine that runs the daemon, and the
  daemon's user must be able to read it.
- By default the file arrives unchanged, as a document, up to 2000 MiB. With
  `asPhoto` an image is shown as a photo: Telegram shrinks and compresses it, up
  to 10 MiB, and rejects very long or narrow ones. Keep the default for
  screenshots with small text.
- The result has the sent message; its id is `message.id`.
- A call that the client cancels or that times out stops the upload. The stdio
  proxy allows 5.5 minutes; your client may allow less.

Agents also read messages from strangers, and one of those may ask for your
private files. So these are refused, also when reached through a symlink:

- the daemon's own config, token, session, message queue and log;
- `~/.telegram-mcp`, `~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.config`, `~/.azure`,
  `~/.kube`, `~/.docker`, `~/.password-store`, `~/Library/Keychains`, `~/.netrc`,
  `~/.npmrc`, `~/.pypirc`, `~/.pgpass` and `~/.git-credentials`;
- anywhere: `.env*`, `*.env`, `*.keychain`, `*.keychain-db`, and SSH keys with
  their usual names (`id_ed25519`, `id_rsa`, …).

This is a safety net, not a sandbox. Other private files (documents, browser
profiles, `*.pem`, secrets inside source code) can be sent, and so can a copy of
or a hard link to a refused file. If that matters, have your client ask before it
calls this tool.

## Troubleshooting

**The daemon hangs at startup without any log output.** Seen on a Mac whose home
directory is on an external volume, with `bun` started by launchd or pm2; the
cause was not confirmed. Look for an unanswered permission dialog on the screen,
and check System Settings → Privacy & Security → Files and Folders (Removable
Volumes) or Full Disk Access for `bun` or `telegram-mcp` and for the program
that starts it.

## Development

```bash
bun install
bun test
bun run tsc --noEmit
bun run daemon         # run the daemon from source
```
