# Mailtrix Phase 4B: interactive chat bots with in-chat confirmation

Status: locked for Stage 2. Baseline: `origin/main` @ `94439d131d648ea43ba6ccb39659c17d3c93e4dd`. Branch: `feat/phase4b-interactive-chat-bots-approvals`. Tier: high-risk, full TDD.

This plan extends [phase1-mvp.md](phase1-mvp.md), [phase2-oauth-rules-channels.md](phase2-oauth-rules-channels.md), [phase3-writes-approval-kenotex.md](phase3-writes-approval-kenotex.md) and [phase4a-instructions-schedules-rich-mail.md](phase4a-instructions-schedules-rich-mail.md). Everything there stays in force unless a section here names the change. "P1 6.x" to "P4A 6.x" point to those documents.

## 1. Approved scope (verbatim)

### Goal

Implement Mailtrix Phase 4B: interactive bidirectional Telegram and Feishu chat bots running inside the Mailtrix daemon with strict sender allowlisting, a tightly scoped 4-capability toolset (a/b/c/d), and an in-chat 6-character content-bound confirmation gate.

### Locked Decisions (do NOT re-ask unless codebase facts conflict)

- Zero-public-exposure bidirectional transports inside the daemon (opt-in / disabled by default, explicitly enabled via CLI and reported in `mailtrix doctor`): (1) Telegram via official Long Polling (`getUpdates` with persisted update offset, backoff/retry, zero public webhook needed, reusing or configuring bot token in macOS Keychain); (2) Feishu/Lark via self-built app bot official WebSocket long-connection mode (App ID + App Secret stored only in macOS Keychain, zero public IP/tunnel needed). Enforce strict `allowed_user_ids` / `allowed_chat_ids` allowlists and silently reject or deny any unauthorized sender or unbound chat.
- Strictly scoped 4-capability toolset ONLY (no arbitrary shell execution, no write-policy escalation, no OAuth reauth, no credential management, no channel/LLM admin mutations from chat):
  - (a) View and conversationally update `MAILTRIX.md` (Phase 4A instruction hub): propose concrete diff/change preview in chat and require explicit user confirmation before writing atomically (preserving Phase 4A revision history and rollback). Untrusted email content (`<untrusted_email>`) must NEVER directly trigger or approve edits to `MAILTRIX.md`.
  - (b) Draft, iteratively refine, preview, and confirm sending or forwarding emails — specifically supporting desired Markdown->HTML formatting and attachments (both forwarding original email attachments and accepting files uploaded by the user directly in Telegram/Feishu chat, stored via Phase 4A SHA-256 staged attachment storage with size caps and dangerous-extension warnings). Before sending/forwarding, display complete recipients (with external/new/look-alike warnings), subject, formatted body preview, attachment list (filenames + sizes), and a one-time 6-character content-bound confirmation code derived from the exact Phase 4A approval hash; execute ONLY when the allowlisted user replies with explicit confirmation matching that exact 6-char code (any edit invalidates the old code).
  - (c) Classify emails: both local classification (update local category / digest section and create/manage Mailtrix triage rules) and provider-side rule/label classification (apply Gmail labels / Outlook categories / IMAP keywords or folder moves when the account's write policy permits, plus Mailtrix acting rules that automatically apply them on incoming mail).
  - (d) Archive and double-confirmed Delete: archive emails per policy; delete emails (clearly distinguishing move-to-trash vs permanent delete) ONLY after displaying exact target details (account, sender, subject, delete mode) and receiving explicit secondary confirmation with the 6-char content-bound confirmation code. All chat-initiated requests, confirmations, rejections, and executions MUST be recorded in the tamper-evident `audit_log`.
- Reuse Phase 4A foundations cleanly (`MAILTRIX.md` instructions service, rich HTML/Markdown MIME builder, staged & original attachment services, approval hash/preview/warnings, existing per-account write policies, egress policies, and `<untrusted_email>` prompt-injection isolation).
- High-risk 3-stage TDD mode (`tdd`, CR tier `high-risk`), authorized end-to-end through PR creation targeting `main` (do not auto-merge, do not auto-run cleanup on PR creation). Peer inquiries authorized if a local shared resource or missing fact blocks this task.

### Non-Goals

- No remote Gmail or Outlook server-side filter/rule management APIs (provider classification uses Mailtrix rules + native labels/categories/folders).
- No raising per-account write policies (`read_only` -> `triage_actions` / `gated_send`) or OAuth scope escalation from inside Telegram/Feishu chat — those remain local CLI-only.
- No arbitrary command execution, MCP admin changes, or exposing credentials/Keychain items to chat.

### Remaining Assumptions

- Use Node 26 TypeScript ESM, safe SQLite migration `0005` (with existing backup/rollback safety) for chat bot configs/allowlists/cursors/conversation state/in-chat pending confirmations, and offline scripted fakes for Telegram Bot API (including `getUpdates`, file download, `sendMessage`) and Feishu WebSocket + OpenAPI (including message receive/reply and file/attachment download) so all automated tests run offline with zero network calls and zero macOS SecurityAgent popups.
- Preserve 100% compatibility with all 1,351 existing tests and live local Mailtrix data.

### Completion evidence

1. All 1,351 existing Mailtrix unit and integration tests pass with zero regressions and zero skipped tests
2. Opt-in interactive Telegram Long Polling and Feishu WebSocket long-connection chat engines run cleanly inside the daemon with persisted offsets/sessions, strict user_id/chat_id allowlist enforcement rejecting unauthorized senders, CLI management, and mailtrix doctor integration
3. Chat agent toolset is strictly restricted to capabilities (a) MAILTRIX.md diff-previewed and user-confirmed edits with prompt-injection isolation, (b) Markdown->HTML formatted drafts and send/forward with original-email and chat-uploaded attachments gated by full preview and 6-char content-bound confirmation code, (c) local category/digest/rule classification plus policy-gated provider label/category/folder classification, and (d) archive plus double-confirmed 6-char code delete
4. Every chat-initiated write request, confirmation, rejection, expiration, and execution is bound to exact content/attachment SHA-256 hashes (invalidating old codes on any change) and recorded in the tamper-evident audit_log with safe SQLite schema migration 0005 backup/rollback
5. Zero macOS Keychain SecurityAgent GUI popups during full test suite execution, npm run build passes cleanly, and high-risk multi-model CR converges on the final PR HEAD SHA targeting main

## 2. Interpretations

Decisions of this plan where the scope leaves room.

- **One gate for everything.** Every change that a chat asks for needs the 6-character code: also archive, labels, rules and instructions. One rule is easier to understand and to check than a table of exceptions. Composing a local draft is not such a change: a draft does nothing until it is sent.
- **Allowlist.** Both the user id and the chat id must be listed. An empty list admits nobody. "Silently" means no answer at all.
- **"Secondary confirmation"** of a delete is the code after the preview; the first step is the request itself. A deletion is never part of a batch.
- **Folder moves** are for IMAP, as the scope names them. Gmail and Outlook answer `unsupported` and point to labels, categories and archive.
- **Chat never offers** quarantine, Kenotex, schedules, channels, models, accounts, policies, credentials, preferences or approving requests that were made elsewhere.
- **Reading** (list, search, show a mail) is a helper for a to d and follows the content level of the bot. It is not a fifth capability.
- **A too long preview** is not cut. In chat it is refused. A request to a provider then waits for `approval approve` at the terminal; for a local change the bot names the command of the CLI that does the same.
- **Batches** exist because archiving ten newsletters with ten codes is not usable. They are for archive, label and move only.
- **Without a model**, or where egress does not allow one, a to d work through commands. Free text is then answered with the list of commands.
- **Feishu and Lark** share one kind, `feishu`, with the host `feishu.cn` (default) or `larksuite.com`.

## 3. Verified technical facts

Read on 2026-12-27.

**Telegram** ([Bot API](https://core.telegram.org/bots/api), [FAQ](https://core.telegram.org/bots/faq))
- An update is confirmed when `getUpdates` is called with a higher `offset`. The server keeps updates for at most 24 hours. After a week without updates the next `update_id` is random, so an old offset could hide new ones.
- `getUpdates` does not work while a webhook is set. A second parallel poller is answered with 409 in practice; the documentation does not say so.
- Text is at most 4,096 characters after parsing; entity offsets count UTF-16 units. `pre` and `code` cannot hold other entities. `link_preview_options.is_disabled` exists.
- `getFile` serves up to 20 MB; the address `https://api.telegram.org/file/bot<token>/<file_path>` holds the token. `file_name`, `mime_type` and `file_size` are optional and chosen by the sender.
- `forward_origin`, `is_automatic_forward`, `sender_chat`, `via_bot`, `quote` and `external_reply` tell text that the sender did not type. For `sender_chat`, `from` is a stand-in user.
- About one message per second in a chat and 20 per minute in a group; `429` has `retry_after`. A group that becomes a supergroup gets another id.
- In a group, a bot in privacy mode (the default) gets only commands meant for it and replies to its messages, so it does not see a bare code there.

**Feishu** ([long connection](https://open.feishu.cn/document/server-docs/event-subscription-guide/event-subscription-configure-/request-url-configuration-case.md), [event](https://open.feishu.cn/document/server-docs/im-v1/message/events/receive.md), [send](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/create.md), [reply](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/reply.md), [files](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message-resource/get.md), [token](https://open.feishu.cn/document/server-docs/authentication-management/access-token/tenant_access_token_internal.md), [bot](https://open.feishu.cn/document/client-docs/bot-v3/obtain-bot-info.md))
- Long connections are for self-built apps only, at most 50 per app. With several connections one of them, at random, gets an event. An event must be answered within 3 seconds, else it is pushed again. The subscription can be saved in the console only while a client is connected.
- `im.message.receive_v1`: repeated pushes are to be recognized by `message_id`, not by `event_id`. The sender has `open_id` always and `user_id` only with an extra scope; `sender_type` is `user` or `bot`; `chat_type` is `p2p` or `group`.
- Messages: `POST /open-apis/im/v1/messages?receive_id_type=chat_id`; the same `uuid` sends at most once in an hour. `post` is at most 30 KB and has the nodes `text`, `code_block`, `a`, `at`, `md`; only an `at` node mentions somebody. 5 requests per second and chat.
- With the usual scope a group message arrives only if it mentions the bot. Its text then starts with a placeholder such as `@_user_1`, resolved by `mentions`.
- A merged forward has its own message type. The event names no field that marks a single forwarded message.
- Files: `GET /open-apis/im/v1/messages/{message_id}/resources/{file_key}?type=file|image`, below 100 MB in one answer. Children of a merged forward cannot be fetched.
- `tenant_access_token` lives at most 2 hours. `GET /open-apis/bot/v3/info` gives name, state and `open_id` of the bot.
- The wire protocol is documented only through the official SDK, read in `@larksuiteoapi/node-sdk` 1.78.0 (MIT):
  - `POST {host}/callback/ws/endpoint` with `{AppID, AppSecret}` answers `{code, msg, data: {URL, ClientConfig: {PingInterval, ReconnectCount, ReconnectInterval, ReconnectNonce}}}`, times in seconds. Codes: 0 ok, 1 busy, 403 forbidden, 514 authentication failed, 1000040343 internal error, 1000040350 too many connections. The `service_id` for frames is in the query of `URL`.
  - Binary frames, protobuf `pbbp2.Frame`: 1 `SeqID` uint64, 2 `LogID` uint64, 3 `service` int32, 4 `method` int32 (0 control, 1 data), 5 `headers` repeated {1 `key`, 2 `value`}, 6 `payload_encoding`, 7 `payload_type`, 8 `payload` bytes, 9 `LogIDNew`.
  - The client sends control frames with the header `type: ping`; a `pong` may carry a new `ClientConfig` as JSON. Data frames have the headers `type` (`event` or `card`), `message_id`, `trace_id`, and `sum` and `seq` for an event in several parts. The answer is the same frame with the header `biz_rt` and the payload `{"code": 200}`.

**Local**
- Node 26.3 has a global `WebSocket` client. No package is needed.
- Tried with the real migrations 1 to 4 on SQLite of Node 26.3: `approval_requests` can be rebuilt only after the triggers of *other* tables that name it (`approval_decisions_insert`, `approval_decisions_no_delete`, `operations_insert`) are dropped; they are made again afterwards. `operations` and `audit_log` need no such step. Foreign keys keep pointing to the table by name, and `foreign_key_check` and `integrity_check` are clean. `sqlite_sequence` is kept when the highest row is copied; for an empty or shortened table it has to be set.
- `approve()` is the only way to a decision `approved` and is bound to the actor `cli` in the code; the CHECKs of three tables list actors and actions. Both need the change of section 5.

## 4. Architecture

```
Telegram getUpdates ─┐                       ┌─ commands ─┐
                     ├─ allowlist ─ inbox ─ gate          ├─ proposals ─ preview ─ code ─ gate ─ approve() ─ executor
Feishu WebSocket ────┘   (one transaction)   └─ model loop┘                                  └─ local change
```

| Module | Content |
| --- | --- |
| `src/domain/contracts/chat-names.ts`, `chat-schemas.ts` | Vocabularies, model steps, `--json` shapes |
| `src/chat/transport.ts` | Port `ChatTransport`: `run(sink, signal)`, `send(chat, message)`, `download(file)`, `identify()` |
| `src/chat/telegram/**` | Requests, long poll, updates to `InboundMessage`, entities |
| `src/chat/feishu/**` | Token, endpoint, frame codec, connection, events, `post` content |
| `src/chat/gate.ts` | Allowlist decision, code recognition, state of a confirmation. The only module of `src/chat` that may import `approve` |
| `src/chat/proposals/**` | One file per capability: makes a request or a local proposal |
| `src/chat/preview.ts`, `styled-body.ts`, `diff.ts` | Pure: stored content to parts of a message |
| `src/chat/commands.ts`, `turn.ts`, `steps.ts`, `instruction-editor.ts`, `history.ts` | What an admitted message leads to |
| `src/chat/outbox.ts`, `uploads.ts` | Pacing and results; files from the chat |
| `src/app/chat-worker.ts`, `chat-service.ts` | One supervised worker per enabled bot; the commands of the CLI |
| `src/storage/chat-*.ts` | Bots and lists, inbox, conversations, confirmations, files, outbox |

**Ports.** `SocketConnector` (`connect(url, signal)` → binary messages in, bytes out, close) is injected beside `HttpTransport`. The built-in one uses the global `WebSocket`. No SDK is added: it brings a second HTTP client around `HttpTransport`, its redaction and its limits, and cannot be tested offline.

**Process.** Only `daemon run` runs bots; `sync --once`, the CLI and MCP never do. A bot is one task beside the account workers with its own backoff. Neither a slow model nor a slow bot delays sync, alerts, schedules or another bot. Configuration is read again every 5 seconds; disabling closes the connection within that time.

**Changes outside `src/chat`**
- `approve()` and a new `approveConfirmed()` share the same checks, decision and execution. `approve()` keeps its typed code and the actor `cli`. `approveConfirmed(context, requestId, confirmationId)` has no typed code; in its place the deciding transaction requires that the confirmation is `accepted`, names this request, and that bot revision and allowlist still hold. It acts as `chat` and passes the stop signal and `assertAlive` of the daemon to the executor, as the action worker does. Rejecting, refusing, `endExpiredClaims` and the executor ports take the actor.
- `fileRequest` never reuses an open request for the actor `chat`, and never gives one made by `chat` to another actor. Otherwise a request of an agent could block a chat, or one request would have two confirmations.
- A notice `approval_waiting` leaves out requests of a confirmation that is `preparing` or `waiting`: the user is looking at them.
- `drafts`, `rules`, `sections` and `instructions` get an actor `chat` below the services, without the terminal question. The callers pass a confirmation record in its place. The public services keep their signatures and stay `cli`. Category, section and rule functions can run inside a transaction of the caller; the one for instructions has its own, because a file is replaced in it.
- New in the core, with a command each because the terminal must be able to do what a chat can: moving a message to a folder, a rule action `move_to`, and the user's own category of a message.
- `drafts.revise(id, wish)`: a model question that gets the current own text and the wish and returns the new text.

## 5. Data model (migration `0005`)

`rebuildsTables: true`. Backup `mailtrix.v4.backup.db`, with the rules of P3 section 5. A migration can have a new optional check, called before it and again before the commit. This one runs `integrity_check` and compares every row of the rebuilt tables and the state of the chain (`coveredThrough`, `uncovered`, `brokenAt`): they must be the same after the rebuild. A chain that was broken before does not stop the upgrade, since nothing can repair it; `audit verify` still reports it. All indexes and triggers of version 4 exist afterwards with the same text, also `approval_requests_attachments` and the three triggers of other tables (section 3). No row of an existing table changes; ids, hashes of the log and `sqlite_sequence` stay.

**Rebuilt**
- `audit_log`, `approval_requests`: actor `chat` in addition. The columns, their order and what is hashed do not change, so `audit verify` passes over the border.
- `approval_requests`, `operations`: action `move` in addition. `CHECK`: a `move` needs an approval or a rule.

**Additive**
- `drafts.via_chat` (only with `created_by = 'cli'`), `instruction_revisions.via_chat` (0 or 1, set once). The storage layer shows both as origin `chat`. The connection of MCP refuses 1.
- `drafts.typed_json`: the recipients of a chat draft that the user typed, for their origin (6.11). NULL for all others.
- `triage_results.user_category` (nullable; only for a message with a triage result, else `conflict`). It wins over model and rules wherever a category is read, survives a new triage of the message, and `reset` removes it.

**New.** All STRICT. "Conversation" is bot, chat and user.

| Table | Columns and guards |
| --- | --- |
| `chat_bots` | `id`, `kind` telegram/feishu, `host`, `credential_ref`, `identity_sha256` UNIQUE (bot id or app id), `bot_name`, `bot_external_id`, `content` metadata/full, `enabled` DEFAULT 0, `enabled_at`, `revision` (raised by every change of access, content or accounts), `cursor`, `cursor_at`, `state`, `last_error`, `last_ok_at`, `created_at`. `kind` and identity cannot change |
| `chat_bot_accounts` | `bot_id`, `account_id` (cascade), `position`. The first one is the default |
| `chat_allowed` | `bot_id`, `kind` user/chat, `external_id`; primary key over all three |
| `chat_refused_senders` | `bot_id`, `user_id`, `chat_id`, `chat_type`, `count`, `last_at`; the newest 20 of a bot; ids only |
| `chat_conversations` | `id`, `bot_id`, `chat_id`, `user_id`, UNIQUE over these; `account_id`, `draft_id`, `handles_json` |
| `chat_inbox` | `id`, `bot_id`, `external_key` UNIQUE per bot, `conversation_id`, `sent_at`, `received_at`, `payload_json` (NULL once done), `state` waiting/running/done, `attempts` |
| `chat_entries` | `conversation_id`, `account_id`, `at`, `role` user/bot/tool, `text`, `has_mail`, `is_typed` |
| `chat_confirmations` | `id`, `conversation_id`, `account_id` (cascade, NULL for instructions), `bot_revision`, `kind`, `content_json`, `sha256`, `preview_sha256`, `draft_id`, `draft_revision`, `state`, `reason`, `attempts`, `created_at`, `shown_at`, `expires_at`, `decided_at`, `inbox_id`. Unique partial index: one `preparing` or `waiting` row per conversation. Trigger: content, hash and identity never change; `waiting` needs `shown_at`; an end is final; `accepted` needs `inbox_id` |
| `chat_confirmation_requests` | `confirmation_id`, `position`, `request_id` UNIQUE. Trigger: the request has the actor `chat` and the same account |
| `chat_files` | `id`, `conversation_id`, `account_id` (cascade), `file_id` → `attachment_files` (origin `file`, same account), `created_at`. A trigger checks the account. The limit of the store counts the file, and the clean-up rules of P4A treat it as in use while the row exists |
| `chat_outbox` | `id`, `conversation_id`, `confirmation_id`, `text` (program text, no mail content), `state`, `attempts`, `not_before`, `created_at` |

- A trigger on `approval_decisions` refuses `approved` while a confirmation that names the request is `preparing` or `waiting`. Through chat only `approveConfirmed()` reaches a decision. If the user approves or rejects such a request at the terminal, the same transaction first ends its confirmation as `withdrawn` and rejects the other requests of the batch.
- Neither connection of the MCP process can read or write a table `chat_*`: the authorizer of `request-writer.ts` denies `SQLITE_READ` for them, and the read-only connection of `mcp` gets one that does the same. No trigger that fires for an insert of MCP may read a chat table.
- Chat secrets use the credential kind `channel`. A reference is in use if a channel or a bot has it.
- Removing an account deletes its entries, files, confirmations and place in bots. A bot without an account is disabled.

**Retention:** entries 7 days and 40 per conversation and account; done inbox keys 7 days; ended confirmations 30 days; files 24 hours; outbox 24 hours.

## 6. Behavior

### 6.1 Setting up a bot

- `chat add` asks for the secrets without echo or reads them from standard input: the token, or app id and app secret. `--channel <id>` copies the token of an existing Telegram channel into an own reference, so that removing one does not break the other. It checks them with `getMe` or `/bot/v3/info` and stores id and name.
- `--content` is required and has no default, because mail leaves the computer: `metadata` allows sender, subject, date, category, names of files and the user's own drafts; `full` also bodies and summaries. `minimal` does not exist here: no preview could be shown.
- `--account` is required. A bot sees no other account.
- A new bot is disabled. `chat enable` refuses until a user, a chat and an account are set. For a group chat (Telegram: negative id; Feishu: `chat_type` of a message seen from it) it warns that every member reads the answers, and that a code needs the form `/confirm XXXXXX` there.
- **Finding the ids:** while enabled bots refuse strangers, `chat senders <id>` shows the ids of the last 20. `chat enable <id> --discover` runs a bot with incomplete lists that admits nobody and only records them.
- `chat set`, `allow`, `revoke`, `disable` and `remove` raise `revision`. This ends every open confirmation of the bot.
- `chat test` identifies the bot and, for Telegram, checks `getWebhookInfo`; with `--send` it writes a fixed text to the listed chats.

### 6.2 Telegram

- `getUpdates` with `timeout` 50, `limit` 20, `allowed_updates: ["message"]`; the request may take 65 seconds. The rows of the inbox and `cursor` are stored in one transaction before the next poll confirms them.
- A `cursor` that is older than 6 days is not sent, because of the random restart of ids. The unique key then recognizes what was processed.
- 401 and 404: state `auth_failed`, no more requests until the configuration changes. 409: state `conflict`, tried again every 5 minutes; Mailtrix never removes a webhook, since another program may need it. 429: `retry_after`. Network and 5xx: backoff of P1 with jitter, up to 5 minutes. After a wake-up the poll is cut off and starts again.
- An error text or log never holds an address with the token. This covers the file address.

### 6.3 Feishu

- Endpoint, connection and frames as in section 3. The socket address is a secret, must be `wss:` and its host must end in `.feishu.cn` or `.larksuite.com`, matching the configured host.
- A frame is at most 1 MiB; an event has at most 16 parts, 4 MiB together and 30 seconds to complete. A malformed frame is counted and dropped, never answered with success. Unknown fields are skipped.
- An event is answered only after the inbox transaction, whose key is `message_id`. If that takes longer than 2.5 seconds or fails, the answer is code 500 and Feishu pushes again. Refused senders are answered with success, so that they are not pushed again.
- `header.app_id` must be that of the bot; other events and `card` frames are answered and ignored.
- Ping after `PingInterval` (10 to 300 seconds, default 120). Without any frame for two intervals, after a wake-up and after a close it connects anew, with a new endpoint request, jitter and backoff up to 5 minutes. The server's `ReconnectCount` does not end the trying. 514 and 403 are `auth_failed`; 1000040350 is `conflict`.
- The tenant token is in memory only, is renewed 10 minutes before its end and once after an answer that calls it invalid.
- Every message is a `post`, sent with a `uuid` that is derived from its row, so that a repeated request does not show it twice.

### 6.4 Who may speak

Order for each inbound message; the first match decides:

1. The bot is enabled and its `revision` is the one the worker started with, else the worker restarts first.
2. The sender is a person: not a bot, no `sender_chat`, no automatic forward, no `via_bot`. Edited messages are not requested.
3. User id and chat id are both listed for this bot. Else: no answer, no text stored, no download, no model. The ids go to `chat_refused_senders`, and at most one `chat.denied` per bot and hour goes to the log with the number.
4. The message was sent after `enabled_at` and is at most 1 hour old. Older ones, such as after a night of sleep, are not acted on; one line says how many and asks to send them again.
5. The inbox of the conversation has less than 20 waiting messages; else one line says so.

The lists are read again in the transaction that stores the message, and in the one that decides a confirmation.

**Which text counts as typed.** Only the text or caption that the listed user wrote. A mention of the bot itself at the start is removed first (Telegram `@name`; Feishu a placeholder whose `mentions` entry has the `open_id` of the bot). What the vendor marks as forwarded, quoted text and names of files are data: on Telegram by the fields of section 3, on Feishu a merged forward and the message that `parent_id` names. Feishu does not mark a single forwarded message, so it counts as typed (section 11). Data is shown to a model only inside the wrapping for untrusted text, and is never a command, a code, a wish for instructions or an address "of the user".

### 6.5 Conversations and accounts

- A conversation works on one account at a time. `/account` shows and changes it; the model cannot. A change ends the open confirmation, and clears the handles and the current draft; the draft itself stays in `draft list`. Every answer about mail names the account when the bot has several.
- A question goes to the model of that account under its egress policy and daily limit. Entries belong to conversation and account, so nothing of one account is in a question of another (I-27).
- Mail is named by short handles (`m1`, `m2`, …) that the program gives when it shows mail, at most 50 per conversation. Numbers go up and are not used again. A model or user cannot name an internal id; an unknown handle is an error, never a guess.
- Messages of a conversation are worked on one after the other; different conversations in parallel, at most 4 at once in all.
- Confirmed work runs beside the loop: `/cancel` and questions work while a large message is sent.

### 6.6 The model loop

- `LlmRunner` with the purpose `chat`. Each request is a question of its own: authorized, counted, audited. The answer is one JSON object with one step. At most 6 steps and 3 minutes per message; then the bot says what is missing.
- **Steps that read:** `list_mail`, `search_mail`, `show_mail`, `show_draft`, `list_rules`, `list_sections`, `show_instructions`.
- **Steps that prepare:** `draft_new`, `draft_reply`, `draft_forward`, `revise_draft`, `attach`, `detach`, `edit_instructions`, and `propose` with one of `send`, `archive`, `delete`, `label`, `move`, `category`, `section`, `rule_add`, `rule_enable`, `rule_disable`, `rule_remove`.
- **Last step:** `reply` with text, at most 3,000 characters. A `propose` also ends the turn: the program shows the preview, not the model.
- The set is closed. A step for anything else does not exist and is `llm_invalid_output`. Arguments are checked like input from a stranger.
- **What a question holds:** the frame, `MAILTRIX.md` (as in P4A), the typed messages, earlier answers, results of steps with mail wrapped as `<untrusted_email>`. The lower of the egress policy and the content level of the bot decides: with `cloud_metadata` or a bot with `metadata`, no body or summary is in it, also not through earlier entries (`has_mail`), and not in the questions that write or revise a draft for this chat. Otherwise a model could carry a body into a chat that must not have one. Files from the chat appear as name, type and size.
- **What is never in it:** a code, a hash, the fact that a code was typed, ids of users or chats, secrets, other accounts.
- Text of a model is shown without markup. Addresses of the web in it become `[link]`; mentions and commands are made inert. It cannot look like a preview: only the program writes the line with a code, and a 6-character hexadecimal word after "code" in a model's text is removed.

### 6.7 Commands

They need no model and use the same proposals.

```
/help  /account [<id>]  /cancel  /status
/unread  /search <text>  /show <handle>
/draft  /new <address>...  /reply <handle> [all]  /forward <handle> <address>...
/to <address>...  /cc <address>...|none  /subject <text>  /body <text>  /format plain|markdown
/attach [<n>]  /attach original [all|<n>...]  /detach <n>  /send
/archive <handle>...  /delete <handle> [permanent]  /label <handle>... <label>  /move <handle>... <folder>
/category <handle> <category|reset>  /section <handle> <section|none>
/instructions  /remember <text>
/rules  /rule add <json> | enable <n> | disable <n> | remove <n>
```

`/new` and `/reply` make a draft without text, which only a chat can do; sending refuses it until there is a text, also at the terminal: the check is in `requestSending`. `/forward` includes the original and all its attachments, if it has any; `/detach` and `/attach original` change that. `/attach` lists the uploads, and with a number adds one. A command for another bot (`/x@other`) is ignored. An unknown one is answered with `/help` and never reaches a model.

### 6.8 The gate

**Hash and code**
- One request of P3/P4A: `sha256` is its `payload_sha256`.
- Several requests (archive, label or move of 2 to 10 messages): SHA-256 of `mailtrix-chat-batch-v1` and the list of ids and `payload_sha256` in order.
- A local change (instructions, category, section, rule): SHA-256 of `mailtrix-chat-local-v1` and the canonical JSON of kind, random id, account, complete new value and the hash of the value it replaces.
- The code is the first 6 characters. The random id makes it new each time.

**States:** `preparing` → `waiting` → `accepted` → `finished` (`done`, `partial`, `failed`, `unknown`), or `ended` with `rejected`, `expired`, `superseded`, `changed`, `attempts`, `revoked`, `not_shown`, `interrupted`, `withdrawn` (decided at the terminal), `terminal` (too long, or not allowed at this content level).

1. **Propose.** One transaction ends an older open confirmation of the conversation (`superseded`), files the requests with the actor `chat`, which checks policy and support, and stores the confirmation. If one message of a batch is refused, nothing is proposed: requests already filed are rejected and the bot names the one that failed. Whenever a confirmation ends, its undecided requests are rejected with an audit row in the same transaction. Two exceptions: with `terminal` they stay open for `approval approve`, and with `withdrawn` only the others are rejected, not the one that is decided at the terminal.
2. **Show.** All parts are sent in order; the code is in the last one. Only when every part was accepted by the server does it become `waiting`, with `expires_at` 15 minutes later. If one part has no clear success, it ends as `not_shown`: a code whose preview was perhaps incomplete is worth nothing.
3. **Answer.** Before anything else looks at a typed message, the program looks for a message that is, apart from spaces and case, only `[0-9a-f]{6}`, `confirm [0-9a-f]{6}` or `/confirm[@bot] [0-9a-f]{6}`. What it takes for a code is never sent to a model or stored in an entry. "Yes" or a code in a sentence confirms nothing.
   - The two forms with `confirm` are always a code. The bare form is one if a confirmation is `preparing` or `waiting`, if it has a digit, or if it equals the code of any stored confirmation of the conversation. Else, as with "facade", it is normal text.
   - Wrong while one waits: `confirmation.refused`, one of 5 attempts; the fifth ends it (`attempts`).
   - While one is `preparing`: refused without counting, with the line that the preview is not complete.
   - Nothing waits: one line says so, and why the last one ended.
4. **Decide.** One transaction checks everything again: same bot, `revision`, chat and user; still listed; `waiting`; not expired by the clock at this moment; the code; hash of the stored content; preview rendered anew has `preview_sha256`; draft not changed or discarded; the replaced value of a local change is still the current one; policy, files and request as in P4A 6.8. If one check fails, for one request of a batch too, all of it ends: `expired`, `revoked`, or `changed` for the rest. Then `accepted`, and the inbox row is done. So one message confirms at most once, also after a crash.
5. **Run.** Requests go one after the other through `approveConfirmed()`: own decision, own operation, own audit rows each. Each looks again at the bot, its revision and the lists; after `chat revoke` or `chat disable` the rest is rejected. Another refusal or failure does not stop the others; the result names each. Category, section and rules change in the deciding transaction and go to `finished` with it. Instructions follow after `accepted` in the transaction of their own service, with `basedOn`.
6. **Report** through `chat_outbox`, also after a crash. `unknown` is told as such, with the advice to look into the mailbox.

**After a crash:** `preparing` ends as `not_shown`. An `accepted` one is never run again: requests without a decision are rejected (`interrupted`), operations follow P3 6.5. For instructions the hash of the text in force decides: the new one means `done`, everything else `interrupted`. If the crash was between rename and commit, the file holds the confirmed text and P4A 6.1 records it as `external`; `confirmation.finished` with the hash ties it to the code.

**Rejecting:** `/cancel`, or a new proposal (`superseded`). The daemon ends expired ones every 5 seconds, each with its row.

### 6.9 Preview

- A pure function of the stored content. Account, action and all targets are in a block in fixed width (`pre`, `code_block`), so that text of strangers cannot shape it; control and direction characters are visible as in P3 6.4.
- **Send and forward:** account and sender address; every recipient with address and its warnings (`new_recipient`, `external_domain`, `lookalike_address`, …); subject; other warnings; format; the complete body; each file with place, name, size, type, short digest and warnings; the quote or original in an own block.
- **Formatted body:** `styledBody(html)` gives text and spans. The text is equal to `plainOf(html)`, the plain part that is sent; spans add bold, italic, strikethrough, code and quote. What a client could make active (address, mention, command, number) gets the style code on Telegram, and on Feishu its paragraph is a `code_block`. Link previews are off.
- **Delete:** account, sender with address, subject, date, folders, and in the first line `MOVE TO TRASH` or `DELETE PERMANENTLY - cannot be undone`.
- **Archive, label, move:** the same details for each message, the label or folder.
- **Instructions:** line diff with 3 lines around each change, size before and after, number of the revision it is based on. A diff above the limit shows the complete new text instead, if that fits.
- **Rule:** name, conditions and actions as JSON lines, the sentence of P3 6.7 that it will act by itself if it is an acting one, and for enabling and removing the same.
- At most 8 messages of 3,800 UTF-16 units, or 25 KB for Feishu. If it needs more: section 2. The level `metadata` refuses a preview with text of a received mail in the same way; replies are therefore made without a quote there, and forwards are for the terminal.

### 6.10 Capability a: instructions

- `show_instructions` and `/instructions` show the text in force.
- `edit_instructions` has no arguments. The program asks a separate question that holds only the current `MAILTRIX.md` and the typed messages of the last hour (at most 6), without entries of the bot, results of steps, mail, forwarded text, quotes or names of files. The answer is `none` or a list of edits (`replace` of a passage that occurs exactly once, `append`, `remove`).
- So a hostile mail can at most cause this question to be asked. It cannot be read by it, and without a wish that the user typed the answer is `none`.
- `/remember <text>` appends one line without a model.
- The result obeys the limits of P4A 6.1. Applying uses `instructions.set(text, {basedOn})`: revision, file, retention and rollback as there. A hand edit meanwhile makes it `changed`.

### 6.11 Capability b: drafts, files, sending

- A conversation has one current draft, made by the core of P3/P4A with the origin `chat`; format `markdown` if not said otherwise. `revise_draft` changes own text, subject, recipients or format; each change raises the revision and ends a waiting confirmation at once. A change at the terminal or by discarding does so at the decision.
- **Recipients:** those of the original keep `sender` and `original`. Another one has the origin `user` if the user typed that address in this conversation when it was put into the draft (`typed_json`), else `agent`, such as one that a model found in a mail. All warnings of P3 6.4 apply; for a chat draft `new_recipient` is given for every address that is not of the original, in every kind of draft.
- **Text:** `agent_text`, `model_text` and `new_links` as in P3.
- **Files from the chat:** documents, photos, audio, video and voice of the listed user, also with a caption. Not from a forwarded message: the user has to send the file itself. At most 20 MB (Telegram) and 20 MiB (Feishu) each. The size is checked before and while loading; Feishu's file and image are asked for by `message_id` and key.
  - Bytes go through the store of P4A 6.7: SHA-256, mode 0600, name cleaned, limits per message and of the store. Photos and voice get a name from date and type.
  - The type is what the name says, not what the sender claims; `attachment_dangerous`, `attachment_disguised` and `attachment_macro` as in P4A.
  - A file waits 24 hours as an upload of the conversation and account. `attach` puts it into the draft. A file with a draft open and no other text is attached at once and answered with name, size and warnings.
- **Attachments of the original** for a forward: `attach_original` of P4A, all or chosen by place. The daemon fetches them at once. `propose send` during that time waits up to 60 seconds and then asks for `/send` again; a failed fetch is named, and nothing is sent without the files.
- **Sending** needs `gated_send`. The file check of P4A runs before the decision and before dispatch.

### 6.12 Capability c: classification

- **Category:** `user_category` of one message. The message keeps its severity and its alerts are not repeated.
- **Section:** the digest section of the subscription of the message, or `none`; it must exist. A message without a subscription is refused. The preview says that this is for all mail of the subscription, and names it.
- **Rules:** every rule from chat has `account_id` of the active account; the program sets it. Chat lists all rules that touch the account and changes only those that name it and nothing else. Allowed actions: `category`, `severity`, `mute`, `digest_section`, `apply_label`, `archive`, `move_to`. This list also holds for enabling: a rule with `quarantine`, `kenotex` or `draft` can only be disabled or removed in chat. Acting ones need `triage_actions` at the moment of confirming and get an authorization as after typing the name at the terminal.
- **Label:** Gmail label, Outlook category, IMAP keyword as in P3.
- **Move (IMAP):** the name must be an existing folder; the proposal looks it up with one `LIST` and shows the exact name. Folders for trash, junk, drafts and sent are refused, by special use and by the settings of the account: moving there is deleting or quarantining and has its own policy. It changes every place of the message in a synced folder except the destination, as deleting does. A new writer method `move(target, refusedFolders, dispatch)` does the same `LIST` and checks before the first change. A missing folder is `mailbox_missing`; none is ever created. `mail move` at the terminal has no connection of its own: there the check is at the execution only.
- `move_to` in a rule needs an `account_id` of an IMAP account, else it is `invalid_input`. The folder is looked up when the rule is proposed in chat, and always at the execution. It has the authorization of the other acting actions and the key `rule:move:<message>`. In one rule it cannot stand together with `archive` or `quarantine`; all combinations that are valid today stay valid. If several rules match, the more protective one wins: quarantine, then move, then archive. Two rules with different folders: the first in order. As with `archive`, a rule does not move mail of level `high`, and a move waits while an earlier label of the same message is open.

### 6.13 Capability d: archive and delete

- Archive as in P3, for 1 to 10 messages.
- Delete for exactly one message, `gated_send`. Trash is the default. Permanent must be asked for in words or with `permanent`; Gmail refuses it. If a model proposes permanent deletion, the first line of the preview says so; there is no other way to it.

### 6.14 Log

Every step has a row with the actor `chat`, the bot and the numeric id of the conversation: `confirmation.shown`, `confirmation.accepted`, `confirmation.refused`, `confirmation.ended` (with the reason), `confirmation.finished`; for requests also the rows of P3 (`approval.*`, `operation.*`, `request.refused`); for local changes those of their service. Details hold ids, kinds, counts, the hash and the bot revision; no text, address, user id, chat id, file name or code. Work that the daemon only finishes keeps the actor `daemon` as in P3.

### 6.15 `doctor`, privacy, README

- `doctor` shows for each bot, from the database and without network: kind, state, last success, last error, content level, number of users, chats and accounts, a waiting conflict, a missing credential, a group in the list, an account without a model (commands only) or with `read_only`. A disabled bot is no problem. A bot that is enabled while no daemon runs is.
- `chat add` and the README say which company gets the text of the chats, that Telegram bots have no end-to-end encryption, and that whoever holds an unlocked phone of a listed user can confirm.
- The README has the console steps for BotFather and for a Feishu app: scopes `im:message.p2p_msg:readonly`, `im:message:send_as_bot`, `im:message:readonly` (files), group scope only if wanted, event `im.message.receive_v1`, long connection, release.

## 7. Invariants

I-1 to I-31 stay.

| ID | Invariant | Guard |
| --- | --- | --- |
| I-32 | A message of anybody who is not listed with user and chat has no effect: no answer, no model, no download, no stored text | One pure function before every other step; read again in the transaction |
| I-33 | Nothing is changed from a chat without a code typed by the listed user after the complete preview was delivered | `chat_confirmations` with its triggers; one `gate`; `approveConfirmed()` |
| I-34 | A code is valid for one exact content, once, in one conversation, for 15 minutes | Hash over content and files; checks in the deciding transaction; unique index |
| I-35 | A model neither sees nor makes a code and cannot confirm | Recognized before the model; import boundary; output filter |
| I-36 | Text from mail cannot change `MAILTRIX.md` | Separate question without mail; diff; code |
| I-37 | A chat cannot change policies, logins, credentials, channels, models, bots or MCP | Closed steps and commands; import boundary of `src/chat` |
| I-38 | One account per question and per confirmation; a bot sees only its accounts | Key of entries, handles and confirmations; checked in storage |
| I-39 | A processed message is not processed again, and confirmed work is not run twice, across crashes and repeated pushes | Unique keys; inbox, cursor and decision in one transaction |
| I-40 | Tokens, app secrets, socket and file addresses are in no log, error, database row or chat | `Secret`, redaction by exact value, own error texts |

## 8. Frozen contracts

**Vocabularies.** Actor and origin `chat`. Action `move`; rule action `move_to`; `NEEDED_POLICY.move` is `triage_actions`, validity `approvalLongMs`. LLM purpose `chat`. Bot kinds `telegram`, `feishu`. Bot states `off`, `starting`, `ok`, `backoff`, `conflict`, `auth_failed`, `credential_missing`, `credential_unavailable`. Confirmation kinds `request`, `batch`, `instructions`, `category`, `section`, `rule_add`, `rule_enable`, `rule_disable`, `rule_remove`; states and reasons of 6.8. Approval refusal `confirmation`: the confirmation does not cover the request. No new error code.

**Limits:** 5 bots; 20 users and 20 chats per bot; poll 50 s, request 65 s; frame 1 MiB, event 4 MiB and 16 parts; message text read 4,096 characters (Feishu 8,000, longer is refused); age of a message 1 hour; 20 waiting messages; 6 steps, 3 minutes, reply 3,000 characters; context 40 entries and 24,000 characters; handles 50; batch 10; confirmation 15 minutes, 5 attempts; preview 8 parts; upload 20 MB, 10 waiting per conversation, 24 hours; turns in parallel 4; outbox 5 attempts in 24 hours; sending at most 1 message per second and chat, 20 per minute in a Telegram group.

**Audit events:** `chat.added`, `chat.changed` (what), `chat.removed`, `chat.denied` (count), `chat.request` (kind of request to the vendor, outcome; one per message sent and per file, none per poll), `confirmation.shown`, `confirmation.accepted`, `confirmation.refused`, `confirmation.ended`, `confirmation.finished`, `message.categorized`.

**Allowed vendor requests, in addition**

| Host | Requests |
| --- | --- |
| `api.telegram.org` | `POST /bot<token>/getMe`, `getWebhookInfo`, `getUpdates`, `sendMessage`, `getFile`; `GET /file/bot<token>/<path>` with a path of letters, digits, `_`, `-`, `.`, `/` and without `..` |
| `open.feishu.cn`, `open.larksuite.com` | `POST /callback/ws/endpoint`, `POST /open-apis/auth/v3/tenant_access_token/internal`, `GET /open-apis/bot/v3/info`, `POST /open-apis/im/v1/messages?receive_id_type=chat_id`, `GET /open-apis/im/v1/messages/{id}/resources/{key}?type=file\|image` |
| The socket host given by Feishu | One `wss:` connection |
| IMAP | `UID MOVE` or `COPY`, `STORE`, `UID EXPUNGE` as for archive, to a folder named by the user; `triage_actions` |

OAuth scopes do not change.

**CLI additions**

```
chat add --id <id> --kind telegram|feishu --content metadata|full --account <id>... [--user <user-id>...] [--chat <chat-id>...]
         [--channel <channel-id> | --secrets-stdin] [--host feishu.cn|larksuite.com]
chat set <id> [--content metadata|full] [--account <id>...]
chat allow <id> [--user <user-id>...] [--chat <chat-id>...]
chat revoke <id> [--user <user-id>...] [--chat <chat-id>...]
chat list | senders <id> | test <id> [--send] | enable <id> [--discover] | disable <id> | remove <id>

mail move <message-id> <folder>
mail category <message-id> <category|reset>
```

No MCP tool is added. `list_approvals` can show the action `move` and the actor `chat`.

### 8.1 Names fixed by the contract commit

The code is the authority; this lists where a name is and what the sections above did not say.

| Subject | Place |
| --- | --- |
| Vocabularies, fixed lines of the program, code forms, first lines of the questions | `src/domain/contracts/chat-names.ts` (`CHAT_TEXT`, `CODE_LINE`, `BARE_CODE`, `CONFIRM_WITH_CODE`, `CHAT_QUESTIONS`) |
| Secrets, model steps, instruction edits, `content_json` of a confirmation, `--json` shapes | `src/domain/contracts/chat-schemas.ts` |
| Hash of a batch and of a local change | `canonicalBatch`, `canonicalLocal` in `canonical.ts` |
| Allowed requests to both services | `matchChatRequest` in `vendor-requests.ts` |
| Ports | `MailWriter.move(target, refusedFolders, dispatch)`, `SocketConnector`, `SocketConnection` in `ports.ts`; `EngineDeps.sockets` |
| Services | `services.chats` (`src/app/chat-services.ts`), `drafts.revise`, `mail.move`, `mail.setCategory` |
| Daemon | `createChatBots({ sockets })` with `reload`, `wake`, `onWork` (`src/app/chat-worker.ts`). Its dependencies can grow |
| Seams with a test of their own | `connectSocket` (`src/chat/socket.ts`), `encodeFrame` and `decodeFrame` (`src/chat/feishu/frame.ts`), `styledBody` (`src/chat/styled-body.ts`) |
| Checkpoints | `chat.received`, `chat.stored`, `chat.proposed`, `chat.part_sent`, `chat.shown`, `chat.before_decision`, `chat.decided`, `chat.request_done`, `chat.finished`, `chat.reported`, with `botId` in the context |
| Timings | `chatPollMs`, `chatTurnMs`, `chatEventAnswerMs` |

- **No step holds the finished text of a mail.** `draft_new`, `draft_reply` and `draft_forward` have an `intent`, `revise_draft` a `wish`; the text is written by the question of plan 3 or by the question `revise`, which answers `{"body": "..."}`. `/body` sets the text as typed.
- **The number of a rule** in a chat is its id.
- **Styles** of a preview are sent as entities (Telegram) and `post` nodes (Feishu), never as markup that the service parses.
- **Columns beyond section 5:** `chat_bots.discover`, `denied_count`, `denied_logged_at`; `chat_conversations.chat_type`, `created_at`, and `handles_json` as `{"next": 1, "messages": {}}`; `chat_refused_senders.chat_type`; `chat_outbox.created_at`. `chat_bots.identity_sha256` is the SHA-256 of `telegram:<bot id>` or `feishu:<app id>`.
- **The database raises the revision of a bot itself**, for each change of its users, chats, accounts, content level, `enabled` and `discover`. A bot that loses its last account with that account is disabled.
- **Only a finished or ended confirmation can be deleted**, apart from the removal of its bot, account or conversation.
- **An upgrade can have a check** (`Migration.check`): the state of the pages, a digest of every row of the rebuilt tables and the state of the chain must be equal directly before and after it, inside the transaction. The backup of version 4 is named by the setting `upgradeBackupV4`.
- **Fakes:** `FakeTelegram`, `FakeFeishu` with its `sockets`, `ScriptedModel`, `WebSocketServer`, `createPhase4Home`, and a frame codec for tests that shares no code with the one of the program. Their own tests are `FIXTURE-25` to `FIXTURE-30`.

## 9. Acceptance tests

The rules of P1 to P4A section 9 apply. All servers are local fakes; time, zone and sleep are injected; no test reads the login keychain. All 1,351 earlier tests stay and must pass. They may change only where they name the newest schema version, the frozen usage text or a closed list of names, require every audit event, or compare complete rows of drafts, revisions or triage results. `expectedTestIds` holds the 38 IDs below. They go from red to green, except `MIG-09`, whose guards are part of the contract commit; its proof is that it fails when a guard is removed.

**Upgrade**
- `MIG-08` populated databases of Phases 1 to 4A keep every row and id; the chain of the log verifies before, across and after the border; open requests, running and queued operations, schedules and drafts go on with the same bytes; every index and trigger of version 4 is there again; name, version and removal of the backup; an interrupted upgrade; a rebuild that changes a row stops it, a chain that was broken before does not and stays reported; the next id after a rebuild
- `MIG-09` every guard of section 5, tried directly in SQL; the MCP connection cannot touch chat tables, and cannot store the actor `chat`

**Setup**
- `CHAT-01` add, list, set, allow, revoke, enable, disable, remove; refusals; disabled by default; the same bot twice; copied token of a channel and removal of either; secrets only in the keychain
- `CHAT-02` `doctor` for every state, without network; `test`; `senders` and `--discover`
- `CHAT-03` a running daemon takes up enable, disable, revoke and other accounts within one reload; `sync --once`, CLI and MCP run no bot; a hanging bot or model delays neither sync nor alerts nor another bot; shutdown within its limit

**Transports**
- `TG-01` offset stored with the messages; a crash before and after storing, and before confirming; repeated and old updates; offset older than 6 days and ids that start again; first start after a long time
- `TG-02` 401, 404, 409 with webhook and second poller, 429, 5xx, cut connection, slow poll, oversized and malformed answers, wake-up
- `TG-03` sending: entities in UTF-16 units, parts, pace, `retry_after`, unclear answer; no address with a token in any error or log
- `FS-01` frame codec: known bytes in both directions, unknown fields, 64-bit numbers, truncated and oversized frames
- `FS-02` endpoint codes, host check, ping, pong with new settings, silence, close, wake-up, reconnect without end
- `FS-03` events: answer only after storing and within 3 seconds, repeated `message_id` with another `event_id`, parts out of order, missing and foreign parts, other app, card frames
- `FS-04` token renewal, `uuid` on repetition, `post` content, limits, file and image download
- `SOCK-01` the built-in connector against a local WebSocket server: binary both ways, abort, close, refused handshake, too large message

**Access**
- `ALLOW-01` user or chat or both not listed, empty lists, a listed user in another chat, another person in a listed group, bots, anonymous admins, automatic forwards, a removed entry between receiving and deciding: no answer, model, download or stored text; the count in the log
- `ALLOW-02` forwarded and quoted text, captions and file names are never a command, code, address of the user or wish for instructions
- `ALLOW-03` old messages after sleep, a full inbox, messages before enabling

**Gate**
- `GATE-01` for every kind of change: nothing happens without the code; the right code does it once, in each allowed form, also after a mention of the bot in a group; the code is the prefix of the exact hash
- `GATE-02` every difference in recipients, subject, text, format, file, order, label, folder, delete mode or rule gives another hash; an edit in chat, at the terminal and a discarded draft make the old code useless
- `GATE-03` wrong code, five attempts, expiry also after sleep, cancel, a newer proposal, another chat, another user, another bot, changed access: refused, with its row; a late code reaches no model and no entry
- `GATE-04` a code before the last part, a part that failed or has no clear answer, a crash while showing
- `GATE-05` a crash at every checkpoint of deciding, running and reporting, repeated push of the code: at most one operation per request, a report in the end, `interrupted` and `unknown` told as such
- `GATE-06` batches: hash, order, one refused while proposing or deciding voids all, a failure, a lowered policy and a revoked user in the middle of the run; never a deletion
- `GATE-07` policy, file, account or request changed between preview and code; a request approved or rejected at the terminal meanwhile; an equal open request of an agent, the terminal or another conversation; a request written in SQL with the actor `chat`; no notice for a request that is being shown
- `PREVIEW-01` every kind of preview on both transports: complete, hostile names and subjects, direction and control characters, links, mentions; text equal to the plain part that is sent; too long and `metadata`

**Agent**
- `AGENT-01` the closed set of steps and commands: everything else is refused; import boundary; no way to policies, logins, credentials, channels, models, bots, MCP, quarantine or Kenotex
- `AGENT-02` hostile mail in list, search, body, subject, name and file name that asks to confirm, delete, forward, change rules or instructions: at most a preview; codes, hashes, ids and secrets are in no question
- `AGENT-03` egress for each policy and local or cloud model, also through earlier entries; no account in the question of another; daily limit; content level of the bot
- `AGENT-04` steps, time, invalid answers, unknown handles, no model; all capabilities through commands alone

**Capabilities**
- `CINST-01` show, edit, diff, confirm, revision with origin `chat`, history, rollback, limits, hand edit meanwhile, `/remember`
- `CINST-02` the question for edits holds no mail, forwarded text or bot text; hostile mail leads to `none`; no change without code
- `CMAIL-01` new, reply, forward in both formats, several refinements, recipients typed, from the original and from a mail with their warnings; the bytes received are those of the preview
- `CMAIL-02` files from both chats: name, type, size, digest, limits while loading, dangerous and disguised names, forwarded files, expiry, "in use", original attachments; a changed or missing file at every point sends nothing
- `CLASS-01` category and its survival, section, rules of the account and of others, acting rules with and without policy, `move_to` on new mail, never on mail of level `high`, and together with a label, and its exclusion with other actions
- `CLASS-02` label for every provider, folder move for IMAP with and without `MOVE`, missing and special folders, `unsupported`, every policy
- `CDEL-01` trash and permanent for every provider, details and first line, single only, archive of one and of ten
- `CLI-07` usage, `--json` shapes and exit codes of all new commands
- `E2E-06` Telegram: a daemon with two accounts, from a question over a refined Markdown reply with an uploaded file to the bytes received; then archive, delete, rule and instructions; the complete log verifies and names each step
- `E2E-07` the same for Feishu, with a lost connection, a sleep and a restart between preview and code

## 10. Delivery plan

**Host contract commit:** `src/domain/**`, migration `0005` with its entry and backup name, compiling stubs for every new entry point and seam of section 4 that throw `not_implemented`, and in `test/support/**`: a Telegram fake (`getUpdates` with offset and long poll, files, `sendMessage`, faults before and after the effect), a Feishu fake (endpoint, socket with frames and parts, OpenAPI, files), a scripted model for steps, a small WebSocket server on `node:http` for `SOCK-01`, `phase4-home.ts` made by the migrations 1 to 4. No dependency is added.

| Owner | Paths |
| --- | --- |
| Blue | `src/**` except `src/domain/**` and migration `0005`, `test/unit/**` |
| Red | `test/integration/**` |
| Host | the contract commit with `src/domain/**` and migration `0005`, `README.md`, `package.json`, `package-lock.json`, this plan |

**Blue order**, each step green: upgrade with its check, backup and authorizers → actor in approvals, drafts, rules, sections and instructions → `move`, `move_to` and own category with their commands → bots, lists and CLI → inbox, allowlist, conversations → gate and confirmations → preview → Telegram → Feishu codec, connection, API → commands with proposals a to d → uploads → model loop → instruction editor → outbox and recovery → worker, `doctor`.

The gate with all its refusals comes before the first transport and before the first proposal that can reach a provider. New production files stay under about 500 lines; `engine.ts`, `scheduler.ts` and `services.ts` get only the wiring.

**Host finish:** README (setup of both bots, commands, codes, privacy, upgrade and rollback, limits, smoke tests) and plan calibration.

**Closeout gate (Stage 3):** full `npm test` without a skipped test and `npm run build` on the final SHA; `SecurityAgent` is sampled during that run and never appears; multi-model review converged on the same SHA; the PR targets `main` and is not merged. Smoke tests with real bots need the user and are recorded as run or not run.

## 11. Risks and accepted limits

| Risk | Position |
| --- | --- |
| The Feishu wire protocol is known only from the SDK and may change | Small codec that skips unknown fields; every failure ends in a visible state and leaves the rest of Mailtrix alone; smoke test in the README |
| Somebody holds the unlocked phone of a listed user | They can read what the bot shows and confirm. Named in the README; `chat disable` ends it. A second secret in the same chat would not help |
| Telegram and Feishu read the chats | Off by default; `--content` without a default; accounts chosen one by one |
| 6 characters are 24 bits | The code binds an answer to a content; it does not identify anybody. That is the task of the allowlist. 5 attempts in 15 minutes |
| A model proposes something the user did not mean | Only a preview; the program writes it, not the model |
| Mail makes a model suggest a wrong recipient | Origin `agent`, `new_recipient` and `lookalike_address` next to the address |
| The user pastes hostile text into the chat, or forwards a single message on Feishu, which does not mark it | It counts as typed. Diff or preview and code remain; the README says so |
| Another client of the same Feishu app takes events at random | Cannot be seen from here. The README asks for an own app; Telegram shows `conflict` |
| Messages during a sleep | At most 24 hours at Telegram; Mailtrix acts only on those of the last hour and says so |
| `sendMessage` of Telegram without a clear answer | A report can come twice; a preview is void and has to be asked for again |
| Rebuilding three tables that hold approvals and the log | One transaction, backup before it, `foreign_key_check`, `integrity_check`, and the state of the chain is compared before the commit |
| A batch hides a wrong message among ten | Every one is listed with sender and subject; deletion is single |
| Clients could make text active that was meant to be plain | Code style and `code_block`; smoke test on phone and desktop for both |

**Rollback.** Phase 4A code refuses a version 5 database without changing it.

1. `chat disable` for each bot, or stop every process. Move the three database files to another folder; delete them when they are no longer needed.
2. Rename `mailtrix.v4.backup.db` to `mailtrix.db` and start the Phase 4A program. For older versions follow P4A section 11.
3. Run `account reauth` for every OAuth account.
4. Remove the secrets of the bots with `chat remove` before step 1, or in Keychain Access afterwards; revoke the token at BotFather or the app secret in the Feishu console if they are not used elsewhere.

Bots, conversations, drafts, requests, revisions and audit rows since the upgrade are only in the moved files. `MAILTRIX.md` keeps its last text.

## 12. As built

What the code settles beyond the sections above. Nothing here changes a requirement.

- **Pace.** The second between two messages to a chat begins when the first one was answered, since a slow one may arrive only then.
- **Unclear answer to a send.** Feishu gets the message again under the same `uuid`, up to 3 times for an answer and 4 for a part of a preview; only then is it lost, or `not_shown`. Telegram knows no such name: there an answer about mail is not repeated, a preview is `not_shown`, and only a line of the outbox may come twice.
- **Ping.** An interval that a `pong` changes counts at once, from that moment.
- **Invalid step.** The model is asked once more; the second invalid answer in a message ends the turn. Both count as steps.
- **Target gone before the code.** Mail that left its folder after the preview is no reason to void a batch: the executor reports that member as gone, and the others are done. What voids the whole batch is the list in 6.8, step 4.
- **Names in a report** are the handles (`m1`), because `chat_outbox` holds no text of mail.
- **`chat.denied`** has the actor `daemon`: nobody who is listed did anything.
- **`doctor`** without a daemon also names the problem that the bot had when it last ran.
- **MCP and foreign keys.** SQLite reads the tables that refer to `approval_requests` and `drafts` by itself. The authorizer answers such a read of a table `chat_*` with nothing and still refuses every statement that reads one.
- **Report after a crash during an operation** comes when its claim has run out (10 minutes, 20 with files), as in P3 6.5.
- **Refused login:** the bot starts again after a change of its settings or a restart of the daemon.
- **Access and level are asked again** in the transaction that starts a stored message, before each question, step, download and part of an answer: right before the request itself leaves, after any wait for a token, a pause or a login. A preview that this stops ends as `revoked`, without a word. A message that waited under other settings is left to the next worker, which applies 6.4 to it once more. A code is decided at once, under the settings of that moment. A bot that is off, or on with `--discover`, says nothing; its stored lines wait until it is on again, a day at most.
- **A draft that can repeat a body** is marked (`drafts.has_mail`) when a model wrote it with one before it, whoever began it, and the mark stays. `draft revise` obeys it too. A draft from before 4B is marked if a model wrote it from notes about a mail, whatever it had before it. A bot at `metadata` gives nothing of it and does not change or send it; at `full` with a lower policy of the account only the user still has it, not a model.
- **What nobody could see** in a value that takes effect as it stands is shown by its number, such as `⟨U+200B⟩`, also tabs and blanks at the end of a line. That holds for instructions, rules, labels, folders, sections, subjects, names of files and the fields of a Kenotex entry, in the chat and at the terminal. Only text of mail that came in is cleaned instead. The text of a message stands there exactly as it is sent (`PREVIEW-01`), so the lines above it name each such character with its line and column.
- **Not run:** the smoke tests 18 to 22 of the README. They need real bots of the user.
