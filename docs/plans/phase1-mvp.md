# Mailtrix Phase 1 MVP: Locked Plan

Status: locked for Stage 2. Baseline `origin/main` @ `286346c34c239610296f001c05b331f1ae5361a1`. Tier: high-risk, full TDD.

Section 1 is copied verbatim from the approved brief and is not open for reinterpretation. Everything after it is the design that implements it.

## 1. Approved scope (verbatim)

### Goal & User Scenario

Build a background daemon, CLI, and read-only MCP server (TypeScript / Node.js 26 ESM + local SQLite) with zero dependency on Spark or any specific desktop mail client. Whenever new emails arrive, Mailtrix proactively sanitizes content, wraps untrusted email fields against prompt injection, extracts static security signals, runs a lightweight sandboxed LLM/rule triage engine against user-aligned rules, triggers deduplicated tiered macOS notifications, catalogs subscriptions into a local digest, and exposes read-only MCP tools so external agents can inspect mail, manage rules, and collaborate with the user.

### Locked Decisions

1. Product Positioning & Stack: Headless background daemon + CLI + MCP Server in TypeScript / Node.js (ESM) + local SQLite; strictly client-agnostic (zero Spark dependency); mail providers and local SQLite are the sources of truth.
2. Phased Stacked PR Roadmap: This PR delivers Phase 1 MVP only. Phase 2 (PR 2) adds Gmail/Outlook OAuth2, advanced subscription organization, and optional IM Bot channels. Phase 3 (PR 3) adds write capabilities (drafts, intent-to-reply copy generation, whitelist label/archive/junk quarantine), a hard human-in-the-loop approval gate for send/forward/delete, full write audit logs, and Kenotex calendar/todo integration.
3. Provider Architecture & Phase 1 Connectors: Define an extensible MailProviderAdapter interface and implement a generic standard IMAP connector (supporting custom host/port, SSL/STARTTLS, configurable self-signed certificate trust, UIDVALIDITY/UID incremental cursors, reconnect/backoff, delete/move reconciliation, and per-account fault isolation) covering both Enterprise IMAP mailboxes and iCloud (App-specific password).
4. Proactive Agent Brain + MCP Collaboration: Implement a lightweight sandboxed LLM Runner (supporting OpenAI-compatible, Anthropic, Gemini, and local Ollama providers with per-account cloud-egress privacy controls, automatically falling back to a deterministic rule engine when no model is configured) plus a persistent user rulebook (structured rules + natural-language preferences). Every email passed to LLMs or MCP outputs MUST wrap untrusted fields (subject, body, sender display name, attachment names) in explicit structural prompt-injection boundaries (e.g., <untrusted_email>...</untrusted_email>). Expose a read-only stdio MCP server (list_accounts, list_unread, search_emails, get_thread with token truncation, classify_and_summarize, plus rulebook/digest inspection) and CLI.
5. Proactive Delivery & Extensible Channels: Define a NotifierChannel plugin interface and implement Phase 1 macOS native system notifications (with severity tiering and per-message/per-thread deduplication) and a local subscription digest catalog.
6. Credential Isolation & Strict Read-Only Phase 1 Boundary: Store all mailbox and LLM credentials exclusively in macOS Keychain (never plaintext on disk, never in logs, errors, or agent prompts). Phase 1 is strictly read-only toward mailboxes (no send, forward, delete, move, or draft writes).

### Non-Goals (Explicitly Excluded from PR 1)

- No Gmail API or Microsoft Graph / Outlook OAuth2 connectors (deferred to PR 2).
- No Exchange/EWS connector (only keep MailProviderAdapter extensible).
- No mailbox write operations: no create_draft, apply_label, archive_email, junk move, send, forward, or delete execution or approval queue UI (deferred to PR 3).
- No desktop mail reader UI, Spark integration, IM Bot channels (Telegram/Feishu/etc.), or Kenotex integration (deferred to PR 2/PR 3).
- No dynamic malware sandbox detonation (Phase 1 performs static security signal extraction — SPF/DKIM/DMARC auth headers, suspicious URL/attachment metadata — and defines an extensible SecurityAnalyzer interface).

### Remaining Assumptions

- Runtime defaults to Node.js 26 + TypeScript (ESM) + SQLite, official @modelcontextprotocol/sdk, and mature IMAP/MIME parsing libraries (e.g. imapflow / mailparser).
- Default polling interval is configurable (1-5 minutes) with isolated per-account scheduling so one failing account never blocks others.
- CR Tier is high-risk due to credential handling, email parsing, incremental sync integrity, and prompt-injection isolation.

### Completion evidence

1. TypeScript build and full automated unit/integration/adversarial test suite pass cleanly at the final commit SHA.
2. Normalized SQLite schema stores accounts, messages, sync cursors, user rules, triage results, notification dedup log, subscription digest entries, and audit log with migration/idempotency tests.
3. macOS Keychain credential store abstraction passes unit/integration tests verifying zero plaintext credential persistence on disk and strict redaction in logs, errors, and MCP/LLM payloads.
4. Standard IMAP adapter (supporting Enterprise IMAP custom host/port/TLS/self-signed cert allowlist and iCloud App-specific password) verifies UIDVALIDITY/UID incremental sync, backoff retries, delete/move reconciliation, and per-account fault isolation.
5. HTML-to-text denoising, quote/signature stripping, static security signal extraction (SPF/DKIM/DMARC, suspicious link/attachment metadata), and structural prompt-injection isolation (`<untrusted_email>` boundary wrapping) pass adversarial test cases.
6. Proactive triage pipeline verifies both mocked/pluggable LLM Runner (with per-account cloud-egress privacy gating) and deterministic rule-engine fallback, tiered macOS notification delivery with message/thread deduplication, and local subscription digest cataloging.
7. Read-only MCP server (list_accounts, list_unread, search_emails, get_thread with token truncation, classify_and_summarize, plus rulebook/digest read tools) and CLI pass end-to-end tests confirming read-only enforcement and zero mailbox write paths.
8. Multi-model high-risk CR loop converges with zero blocking findings and PR targeting main is published on kenxcomp/Mailtrix.

## 2. Interpretations made while planning

These settle wording in the brief that allows more than one reading. None changes a locked decision.

- **"Manage rules" vs read-only MCP.** Decision 4 locks MCP to rulebook *inspection*. Rules are changed only through the CLI. An agent that has just read hostile mail must not hold a tool that can rewrite the rulebook, because that would turn one injected email into a persistent instruction. An agent collaborates by proposing a rule; the user runs the CLI command.
- **`classify_and_summarize` never calls a model.** It returns the stored triage result with current user rules applied. If there is none, it computes a deterministic rule-engine result on the spot without saving it. The MCP process therefore needs no credentials, no network and no database write access. The daemon does all model work.
- **"Sources of truth".** The provider owns message existence and flags. SQLite owns rules, triage, notifications and digest. Local removal is always a reversible tombstone.

## 3. Verified technical facts

Checked on the target machine (macOS, Node 26.3.0, TypeScript 7.1.2) in throwaway directories:

| Fact | Consequence |
| --- | --- |
| `node:sqlite` bundles SQLite 3.53.2 with FTS5 and the `trigram` tokenizer, and CJK substring match works | No native database dependency; search works for Chinese |
| A `readOnly: true` connection reads a WAL database, sees later commits, and rejects writes, with or without a live writer | MCP read-only is enforced by SQLite, not by convention |
| `BEGIN EXCLUSIVE` on a dedicated lock database blocks a second process | Single-daemon lock released by the kernel on crash |
| Node runs `.ts` directly, including inside `worker_threads`; `tsc` rewrites `.ts` import specifiers for `dist` | `node:test` needs no test framework or loader. The worker file extension must be chosen at runtime (`import.meta.url`) |
| A hung worker is stopped by `terminate()` | Hostile MIME cannot stall the daemon |
| `security -i` reads commands from stdin; a value passed with `-X <hex>` round-trips. A 1900-character value (3800 hex digits) works, 2500 (5000 hex digits) fails (line buffer) | Secrets never appear in `argv`. Secret size must be capped |
| `security -i add-generic-password` with a keychain path that does not exist exits 0 and writes to the login keychain instead (confirmed in independent review) | A configured keychain path must be checked before every call |
| FTS5 `trigram` silently ignores terms under 3 characters inside a longer query (confirmed in independent review) | Short terms need their own `LIKE` condition |
| `security find-generic-password` exits 44 when the item is missing | Reliable not-found detection |
| `osascript -l JavaScript` with a fixed script can read text from stdin | Mail text enters neither script code nor process arguments |
| Self-signed leaf as `ca` + `allowPartialTrustChain` + a fingerprint-aware `checkServerIdentity` accepts only that certificate, even with a mismatched hostname. A different certificate and no pin both fail the handshake | Self-signed trust without `rejectUnauthorized: false` |
| `imapflow` 2.15 opens with `EXAMINE` when `readOnly` is set, fetches with `BODY.PEEK`, supports partial source fetch, and has size and token caps. `doSTARTTLS: true` fails closed; unset, it silently continues in cleartext | Always set `doSTARTTLS: true` for STARTTLS accounts |
| `imapflow` returns fetched rows without an error when the server omits one, returns `false` for a refused search unless handled, reports a temporary login refusal as `authenticationFailed`, and drops the connection on an oversized `ENVELOPE` (confirmed in independent review) | Compare requested and returned UIDs, use strict search, classify by response code, never request `ENVELOPE` |
| A deferred SQLite transaction that reads then writes fails immediately after another process commits, despite `busy_timeout` (confirmed in independent review) | Every write uses `BEGIN IMMEDIATE` |

Not verifiable automatically: a real iCloud login, and whether macOS actually displays a notification (`osascript` reports success even when notifications are disabled). README documents a manual smoke test for both. No report may claim them as tested without a recorded run.

## 4. Architecture

```
            writes                                   reads only
 IMAP --> daemon process ----> SQLite (WAL) <------ MCP process (stdio)
             |   ^                  ^
             |   | Keychain         | rules, accounts, reads
             v   |                  |
   LLM / macOS notifications       CLI process ---> Keychain (set/delete)
```

| Process | Database | Keychain | Network |
| --- | --- | --- | --- |
| daemon (`mailtrix daemon run`), `mailtrix sync --once` | read/write, single instance | read; delete leftover items | IMAP, LLM |
| other CLI commands | read/write | write/delete; read for `account test` and `llm test` | only `account test`, `llm test`, and model details for `llm add --local` |
| MCP (`mailtrix mcp`) | `readOnly: true` | none | none |

### Modules and dependency direction

`domain` imports nothing from other modules. Feature modules import `domain` and their own files. Only `app` (composition), `cli`, `mcp` and `daemon` wire modules together.

```
src/
  domain/       types, ports, frozen contracts, branded text types
  content/      parse worker, HTML to text, quote stripping, untrusted boundary
  security/     auth results, url and attachment signals, StaticSecurityAnalyzer
  credentials/  Secret, KeychainCredentialStore, redactor
  storage/      database open/migrate, repositories, search
  providers/imap/  ImapMailProvider, read-only session facade, TLS policy, error mapping
  sync/         sync engine, reconciliation, backoff, per-account scheduler
  triage/       rule engine, LLM runner, egress gate, prompt, triage worker
  triage/llm/   openai-compatible, anthropic, gemini, ollama clients
  notify/       dispatcher (tiering, dedup, storm control), macOS channel
  digest/       subscription detection and catalog
  app/          config, paths, logger, composition root
  daemon/       run loop, launchd install, single-instance lock
  mcp/          server, tool definitions, output DTOs
  cli/          entry point and commands
```

### Runtime dependencies

`imapflow`, `mailparser`, `htmlparser2`, `tldts` (public suffix list), `@modelcontextprotocol/sdk`, `zod`. Dev: `typescript`, `@types/node`, `@types/mailparser`. LLM calls use built-in `fetch`; arguments use `node:util` `parseArgs`; SQLite and tests are built in. `package-lock.json` is committed. npm is used because the approved test command is `npm test` on Node.

`npm test` runs the type check and then `node --test "test/**/*.test.ts"`. `npm run build` emits `dist` and `bin.mailtrix`.

`htmlparser2` is used as a streaming parser, without building a document tree. It replaces `html-to-text`, whose dependencies had open denial-of-service advisories for deeply nested HTML when the dependencies were installed. The streaming parser itself also slows down badly on extreme nesting, so parsing must stop at the depth limit instead of only ignoring deeper elements.

### Ports (`src/domain/ports.ts`)

```ts
interface MailProviderAdapter {
  readonly kind: string;                       // 'imap'
  connect(account: AccountConfig, credential: Secret, signal: AbortSignal): Promise<MailSession>;
}
interface MailSession {                        // no mutating method exists on this type
  openMailbox(path: string): Promise<MailboxSnapshot>;       // uidValidity, uidNext, exists
  searchUids(q: { fromUid: number; toUid?: number; since?: Date }): Promise<number[]>;
  fetchMetadata(uids: number[]): Promise<Map<number, MessageMeta>>;   // size, receivedAt, seen, flagged
  fetchSource(uid: number, maxBytes: number): Promise<Uint8Array | null>;
  close(): Promise<void>;                      // LOGOUT, bounded; then destroy
  destroy(): void;                             // drops the socket immediately
}
interface CredentialStore {
  set(ref: CredentialRef, secret: Secret): Promise<void>;
  get(ref: CredentialRef): Promise<Secret>;    // throws credential_missing | credential_unavailable
  delete(ref: CredentialRef): Promise<void>;   // missing is success
}
interface NotifierChannel { readonly id: string; deliver(n: NotificationPayload, signal: AbortSignal): Promise<'sent' | 'unknown'> }
interface LlmClient { complete(req: LlmRequest, signal: AbortSignal): Promise<string> }   // text in, text out, no tools
interface SecurityAnalyzer { analyze(m: ParsedMessage, ctx: SecurityContext): SecuritySignals }
interface Clock { now(): Date }
```

Session contract:

- `searchUids` resolves only on a complete, successful answer. A refusal, an unreadable answer or a missing result throws. An empty array therefore always means "the server says none". With `imapflow` that means `strict: true`, `false` is an error, and a reported message limit is handled by searching smaller ranges until the whole range is covered, or by failing.
- `fetchMetadata` and `fetchSource` may omit rows even when the server reports success. The caller must compare requested and returned UIDs.
- `openMailbox` throws `protocol_error` without `UIDVALIDITY`. Without `UIDNEXT` it derives one from a search for the highest UID.
- When the signal aborts, the socket is destroyed and every pending call rejects. An `error` listener is always attached to the IMAP client, since an unhandled `error` event would end the daemon.

Errors that cross a module boundary are `MailtrixError { code, retryable, safeMessage }`. Library errors are never rethrown, logged raw or attached as `cause` outside the module that caught them, because `imapflow` and `fetch` errors can carry server text or request data.

## 5. Data model

Location: `~/Library/Application Support/Mailtrix/` (override `MAILTRIX_HOME`). Directory `0700`; database, WAL and SHM `0600`. If the home resolves inside iCloud Drive (`~/Library/Mobile Documents`), startup refuses, because syncing a live WAL database corrupts it.

Database rules:

- Pragmas: `journal_mode=WAL`, `foreign_keys=ON`, `synchronous=FULL`, `busy_timeout=2000`.
- Every write uses `BEGIN IMMEDIATE`. A deferred transaction that reads and then writes fails at once when another process commits in between, regardless of `busy_timeout`.
- No `await`, Keychain, network or process call happens inside a transaction. Contention beyond the timeout retries with bounded asynchronous backoff.
- Migrations are ordered, each in one transaction that re-reads `PRAGMA user_version` first, so two processes can start together. A newer schema than the binary supports is refused untouched. Only the daemon and CLI migrate; MCP reports `schema_not_ready`.

Times are UTC epoch milliseconds. All tables are `STRICT` except FTS. Tables owned by an account cascade on delete, except `audit_log`. `accounts.llm_profile_id` becomes null when its profile is removed, and `triage_results.profile_id` is plain text, so a used profile can be deleted.

| Table | Key columns and constraints |
| --- | --- |
| `accounts` | `id` PK (`[a-z0-9-]{1,64}`), `generation` (random), `credential_ref`, `label`, `provider`, `address`, `host`, `port`, `tls_mode` (`tls`/`starttls`), `trusted_cert_pem` nullable, `username`, `poll_seconds` 60–300 (default 120), `trusted_authserv_ids` JSON, `egress_policy` (`local_only` default / `cloud_metadata` / `cloud_full`), `llm_profile_id` nullable FK, `enabled` |
| `account_status` | `account_id` PK FK, `state` (`ok`/`backoff`/`auth_failed`/`credential_missing`/`credential_unavailable`), `error_code`, `failures`, `next_attempt_at`, `last_success_at` |
| `credential_refs` | `ref` PK (random UUID), `kind` (`imap`/`llm`), `state` (`creating`/`active`/`deleting`), `updated_at`. No secret |
| `mailboxes` | `id` PK `AUTOINCREMENT`, `account_id` FK, `path`, `current_epoch_id` nullable, `error_code`, `last_success_at`, UNIQUE(`account_id`,`path`) |
| `mailbox_epochs` | `id` PK, `mailbox_id` FK, `uid_validity`, `last_uid`, `backfill_through`, `since`, `live_after`, `is_first`, `state` (`building`/`active`), `created_at`. This is the sync cursor |
| `uid_failures` | (`epoch_id`,`uid`) PK, `failures` |
| `threads` | `id` PK, `account_id` FK, `last_message_at` |
| `messages` | `id` PK, `account_id` FK, `content_key`, `thread_id` FK, `message_id_header`, `subject`, `from_name`, `from_address`, `to_json`, `cc_json`, `sent_at`, `received_at`, `size`, `body_text`, `body_main`, `parse_status` (`ok`/`partial`/`failed`), `origin` (`live`/`backfill`), `is_bulk`, `security_json`, UNIQUE(`account_id`,`content_key`) |
| `message_locations` | (`epoch_id`,`uid`) PK, `message_id` FK, `seen`, `flagged`, `removed_at` nullable |
| `message_refs` | (`account_id`,`ref`,`message_id`) PK. Message-IDs this message references, at most 64. Its own ID is only in `messages` |
| `attachments` | `message_id` FK, `position`, `filename`, `mime_type`, `size`. Metadata only |
| `messages_fts` | FTS5 trigram over subject, from, body. Rows are removed with their message |
| `rules` | `id` PK, `position` UNIQUE, `name`, `enabled`, `match_json`, `action_json` |
| `preferences` | `id` PK, `text` (≤ 500 chars, ≤ 50 rows) |
| `rulebook_meta` | single row, `version`. Bumped in the same transaction as any rule or preference change |
| `llm_profiles` | `id` PK, `generation`, `credential_ref` nullable, `provider`, `base_url`, `model`, `runs_locally`, `daily_limit` (default 500) |
| `llm_usage` | (`day`,`account_id`,`profile_id`) PK, `calls` |
| `triage_jobs` | `message_id` PK FK, `state` (`pending`/`running`/`done`), `starts` |
| `triage_results` | `message_id` PK FK, `engine` (`llm`/`rules`), `category`, `severity`, `summary`, `reason`, `fallback_reason`, `rulebook_version`, `profile_id`, `created_at` |
| `notifications` | `id` PK, `dedup_key` UNIQUE, `account_id` FK, `message_id` FK nullable, `thread_id` nullable, `kind` (`message`/`storm`/`system`), `severity`, `channel`, `state` (`pending`/`sending`/`sent`/`suppressed`/`failed`), `reason`, `attempts`, `crash_retried`, `storm_exempt`, `suppressed_count`, `not_before`, `created_at`, `sent_at` |
| `subscriptions` | `id` PK, `account_id` FK, `list_key`, `display_name`, `sender_address`, `has_unsubscribe`, UNIQUE(`account_id`,`list_key`). Counts and dates are derived from `digest_entries` |
| `digest_entries` | `message_id` PK FK, `subscription_id` FK, `received_at` |
| `audit_log` | `id` PK, `at`, `actor` (`daemon`/`cli`), `event`, `account_id` (plain text, not FK), `detail_json`. `UPDATE` and `DELETE` are blocked by triggers |

Audit events: account and credential lifecycle, egress policy changes, rulebook changes, and every LLM request attempt (message id, profile, host, policy, byte count). Audit detail never contains secrets, addresses or mail content.

**Message identity.** A location is identified by mailbox epoch and UID. Content is identified by `content_key`:

| Case | `content_key` |
| --- | --- |
| Complete source | `sha256(source)` |
| Source cut at the size limit | `sha256(prefix)`, size and `INTERNALDATE` |
| Placeholder (could not be fetched) | mailbox, `UIDVALIDITY` and UID |

`Message-ID` is chosen by the sender, so using it as identity would let an attacker hide a mail by reusing a known ID. Raw bytes and `INTERNALDATE` survive an IMAP move, so a move resolves to the same message, including for large mail. Two complete copies with identical bytes, including their `Received` headers, are the same delivery and count as one message with two locations.

**Generations.** `accounts.generation` changes on add, `set-password`, `resume` and `remove`. Every daemon write for an account (mail, cursor, status, triage, notification) checks the generation it started with inside the same transaction, and discards the work if it differs. Host and username cannot be edited; changing them means remove and re-add. The scheduler re-reads accounts every 5 seconds and aborts a cycle whose generation changed.

**Threads.** A message joins the thread of its nearest known reference: `References` from last to first, then `In-Reply-To` unless `References` names it too. If none is known, stored messages reference this message, and no stored message already has its Message-ID, it joins the earliest of their threads. Otherwise it starts one. Mail that only reuses a known Message-ID therefore gets its own thread and cannot be silenced by that thread's cooldown. Existing threads never merge, so a hostile mail cannot join two conversations. Matching is per account.

**Visibility and unread.** A location is live when `removed_at` is null. A message is visible when it has a live location in any epoch, and unread when none of its live locations is `seen`. When a message has locations in several epochs of one mailbox, only the newest epoch counts. Lists never repeat a message that is in two mailboxes.

## 6. Behavior

### 6.1 Sync

Each account has its own loop, connection and parse worker. Nothing is shared between accounts except the database, so there is no global slot to exhaust. Cycles of one account never overlap. The default mailbox is `INBOX`; more are added with `--mailbox` or `account mailbox add`.

**Epochs.** A mailbox epoch is one `UIDVALIDITY` value and its cursor. First sync and a `UIDVALIDITY` change use the same steps:

1. On the first `EXAMINE` of an unknown `UIDVALIDITY`, insert a `building` epoch and make it current. All bounds are fixed at this point: `backfill_through = UIDNEXT - 1`, `since`, `live_after`, `is_first` (no epoch of this mailbox was ever active), and `last_uid` just below the first UID to load.
   - First sync: `since` is 14 days ago, newest 500 messages at most.
   - Changed `UIDVALIDITY`: `since` is the older of 14 days ago and the oldest visible stored message of that mailbox, with no count limit.
2. Load mail as in the incremental steps below. Up to `backfill_through`, the search is also limited by `since`. When a complete search of that range has no unhandled UID left, including when it finds nothing, set `last_uid = backfill_through`.
3. When `last_uid` reaches `backfill_through`, one transaction makes the epoch `active` and deletes every older epoch of the mailbox with its locations. Until then all older locations stay, so known mail never disappears during a rebuild.

A crash resumes from the stored epoch. If `UIDVALIDITY` changes again before that, a further epoch starts and the unfinished one is kept as an older epoch.

**Incremental steps:**

1. Search UIDs above `last_uid` and drop any not greater than it (`n:*` returns the last message even when nothing is new). Sort ascending.
2. Fetch metadata, then sources, in batches of at most 25 messages and 10 MiB. Only `UID`, `FLAGS`, `INTERNALDATE`, `RFC822.SIZE` and a partial `BODY.PEEK[]` are requested. `ENVELOPE` and `BODYSTRUCTURE` are never requested, because a sender can make them large enough to break the connection. Headers come from the source.
3. Commit each batch in one transaction: messages, locations, refs, attachments, FTS, digest entries, triage jobs and the cursor. All inserts are idempotent.
4. The cursor advances only across UIDs that are stored or confirmed absent. For a UID that was listed but not returned, search again: if absent, skip it; if present, fetch it alone. A source shorter than the announced size (or than the size limit, if that is smaller) is read a second time. Two equal reads are accepted, because some servers announce only approximate sizes; different ones are a failure.
5. When a message fails, the messages before it are committed, and the next cycle fetches it alone. A refused metadata request for several UIDs is taken apart in the same cycle. Only failures of a UID fetched alone count, and a stopped daemon never does:
   - Source: connection dropped, timeout, or a refused, unstable or oversized answer.
   - Metadata: only a refused or missing answer, and only if the same session then returns metadata for a neighboring message, stored or newer, inside or outside the backfill range. A server that refuses everything for a while therefore costs no mail.

   After 3 such failures, and only once a new session has again listed the UID, it is stored as a placeholder with `parse_status = 'failed'` and the cursor moves on. If its metadata is out of reach too, the placeholder is unread, has size 0 and the current time as receive time.

A cycle handles at most 500 messages or 200 MiB, then runs again at once. Its deadline is 10 minutes of wall-clock time. Each batch keeps its progress, so a slow link still advances.

**Live or backfill.** A message is `backfill` if it belongs to the first sync (`is_first` and `uid <= backfill_through`) or if `received_at` is before the epoch's `live_after`. Otherwise, new content is `live`. `live_after` starts as 24 hours before the mailbox's last successful sync, or before the epoch's creation if there was none, and moves to 24 hours before each later successful sync. This keeps old mail that was moved into a folder from notifying as new.

**Reconcile.** After every reachable mailbox of the account has been ingested, open the mailbox again, search the tracked UID range and fetch its metadata. The range spans all locations of the epoch, including removed ones. If `UIDVALIDITY` changed since ingest, skip the mailbox until the next cycle.

- Existence comes only from the complete search: set `removed_at` when it does not list a UID. This is committed even if the metadata fetch fails afterwards.
- Flags come only from metadata rows that were returned. A missing row changes nothing. If the server refuses the request, the flags stay as they are and the mailbox is marked with an error, without blocking the others.
- Clear `removed_at` when a UID is listed again. A wrong tombstone therefore repairs itself.
- A failed or incomplete search changes nothing.
- A mailbox reported as missing by the server is marked with an error and does not block the others.

A message moved between two synced mailboxes may be hidden for at most one cycle. It keeps its identity and is not notified again.

A source is fetched up to 5 MiB. Beyond that the message is `partial`.

### 6.2 Failures

| Failure | Behavior |
| --- | --- |
| Network, timeout, TLS, protocol | Exponential backoff with full jitter, base 30 s, cap 30 min. Reset on success |
| Login refused with `AUTHENTICATIONFAILED`, or 3 consecutive refusals without a code | `auth_failed`: stop polling and notify once. Resumes after `account set-password` or `account resume`. Repeated attempts could lock an enterprise account |
| Login refused with `UNAVAILABLE`, `INUSE`, `LIMIT` or `SERVERBUG` | Backoff, like a network failure |
| Keychain item missing | `credential_missing`: handled like `auth_failed`, including the single notice |
| Keychain locked, denied or timed out | `credential_unavailable`, retried with backoff, never treated as a wrong password |
| Wake from sleep (wall clock jumps more than 2 minutes past the expected tick) | Destroy open sessions, clear network backoff, sync now |

Timeouts: connect 30 s, greeting 15 s, socket idle 60 s. Each account has its own triage and notification loop, so a slow model delays neither sync nor other accounts.

### 6.3 IMAP transport security

- Modes are `tls` and `starttls`. There is no cleartext mode. `starttls` always sets `doSTARTTLS: true`.
- `minVersion` TLS 1.2. `rejectUnauthorized` is always true.
- `--trust-cert <pem>` stores a certificate for that account only and replaces system roots for it. Hostname checks still apply unless the presented leaf is exactly a stored certificate.
- `logger: false`, `disableCompression: true`, `disableAutoIdle: true`, `maxLiteralSize` 8 MiB, `maxResponseSize` 32 MiB.
- iCloud preset: `imap.mail.me.com:993`, `tls`, with a hint that an app-specific password is required.
- Mailboxes are opened with `EXAMINE`. Sessions end with `LOGOUT` or a dropped socket, never `CLOSE`, which can expunge.

Commands a session may send. Anything else fails `SYNC-10`:

`CAPABILITY`, `ID`, `NOOP`, `STARTTLS`, `LOGIN`, `AUTHENTICATE`, `ENABLE`, `NAMESPACE`, `LIST`, `LSUB`, `EXAMINE`, `UID SEARCH`, `UID FETCH` (body access only as `BODY.PEEK`), `LOGOUT`.

### 6.4 Content processing

Parsing runs in the account's worker thread with a memory cap and a 10-second limit that starts when parsing starts. On timeout the worker is terminated and replaced, and the message is stored as `failed`. Attachment content is discarded while streaming; only its metadata is kept.

HTML to text removes comments, `script`, `style`, `head`, `template`, and elements hidden by attribute or inline style (`hidden`, `display:none`, `visibility:hidden`, `opacity:0`, zero font size or height, off-screen position). Limits: HTML 1 MiB, depth 100, stored text 256 KiB. Remote content is never fetched.

`body_text` is the full sanitized text. `body_main` additionally removes quoted history and signatures (English, Chinese and Outlook forms). If stripping would leave nothing, `body_main` equals `body_text`. Security signals always use the full content.

Sanitizing removes control characters (except newline and tab), zero-width and bidirectional controls, Unicode tag characters and supplementary variation selectors. This applies to every string taken from mail, including filenames.

### 6.5 Untrusted boundary

`wrapUntrusted(text)` sanitizes, then replaces `&`, `<`, `>` and their full-width and small-form equivalents with entities, then adds `<untrusted_email>` and `</untrusted_email>`. Because no angle bracket survives inside, content cannot close or forge the boundary.

The types enforce this. Text from mail is `UntrustedText`; LLM prompt builders and MCP/CLI-JSON DTOs accept only `WrappedText`, and `wrapUntrusted` is the only producer. The rule covers more than the four required fields: **any string that comes from headers, body, MIME structure, the mail server, or a model or rule-engine summary of mail is untrusted.** That includes addresses, attachment types, link domains, list names and keys, mailbox names, summaries and model-written reasons. A summary of hostile mail is still hostile.

Truncation happens before the closing tag is added and never splits an entity or a surrogate pair.

The boundary guarantees that mail cannot be mistaken for structure. It cannot guarantee how a receiving agent behaves. README says so.

### 6.6 Security signals

| Code | Level | Trigger |
| --- | --- | --- |
| `auth_fail` | `suspicious` | SPF, DKIM or DMARC failure in any `Authentication-Results` header |
| `auth_unverified` | `none` | No result from a trusted source |
| `link_mismatch` | `suspicious` | Visible domain differs from the target's registrable domain |
| `link_ip_host`, `link_credentials`, `link_scheme` | `suspicious` | IP-literal host, embedded credentials, non-HTTP(S) scheme other than `mailto`/`tel` |
| `link_homograph` | `suspicious` | Mixed-script host, raw or in punycode |
| `reply_to_mismatch` | `none` | `Reply-To` domain differs from `From` |
| `display_name_spoof` | `suspicious` | Display name contains a different address |
| `attachment_dangerous` | `high` | Executable or script extension, including double extensions |
| `attachment_disguised` | `high` | Type and extension mismatch hiding an executable, or bidirectional override in the raw name |
| `attachment_macro` | `suspicious` | Macro-enabled document |
| `hidden_text` | `suspicious` | Hidden HTML text was removed |
| `content_unchecked` | `suspicious` | Parsing failed, or text or HTML was cut at a limit |
| `attachments_unchecked` | `none` | The source was cut, but provably inside an attachment and after every text part was complete. In any other case the code is `content_unchecked` |

The message level is the highest of its signals. `auth_fail` together with `link_mismatch` or `display_name_spoof` is `high`.

`Authentication-Results` counts as verified only when its `authserv-id` is listed in `trusted_authserv_ids`, using the topmost such header per method. The list is empty by default, and README tells users to fill it only if their provider strips forged headers. Even a verified pass is only displayed: it never lowers a level or raises a severity, and is left out of model input, so forging one gains nothing. The model cannot remove a signal or lower the level.

### 6.7 Triage

Categories: `personal`, `work`, `transactional`, `security_alert`, `newsletter`, `promotion`, `social`, `spam_suspect`, `other`. Severities: `urgent`, `important`, `normal`, `low`.

Order of authority, field by field:

1. An explicit user rule wins for the fields it sets. Rules run in `position` order; the first match that sets a field wins.
2. The model fills the rest, if allowed.
3. Built-in defaults fill the rest: bulk mail is `newsletter`/`low`; mail addressed directly to the account is `important`; everything else is `normal`. Category defaults to `other`.

**What a model answer can do:** set category, severity and summary, nothing else. Its `reason` is stored and shown as explanation only. For mail at level `high` its severity is capped at `important`. It has no tools and cannot read or change rules.

**LLM runner.** Single request, no conversation, 30 s timeout, at most 2 retries on 429/5xx or network failure within 60 s total. The response is read up to 256 KiB. Output must be JSON matching a strict schema with length limits. Anything else falls back to the rule engine immediately and permanently for that message, with a recorded reason. The endpoint may send the request's key back, so the key and its encodings are removed from the answer before it is stored. When an account exhausts its retries on a profile, that account skips the profile for 5 minutes. `daily_limit` applies per account and profile and prevents runaway cost. Neither affects other accounts. The system prompt states that wrapped text is data, and carries the user's preferences; mail goes in the user message, wrapped.

**Egress gate.** Every attempt, including retries, is authorized separately. One `BEGIN IMMEDIATE` transaction reads the account policy, both generations and the profile, writes the audit row and counts the call. The request is built from those values and sent directly after the commit. A policy or profile change therefore applies to every attempt authorized after it commits. A request already authorized is not recalled, and README says so.

| Destination | `local_only` (default) | `cloud_metadata` | `cloud_full` |
| --- | --- | --- | --- |
| Local | full content | full content | full content |
| Cloud | rules only | subject, sender, signals, attachment names; no body | full content |

A destination is **local** only if all of these hold. Otherwise it is cloud:

- The host is literally `127.0.0.0/8`, `::1` or `localhost`.
- The user declared the profile with `llm add --local`, which explains that a loopback service can still relay mail and asks for confirmation.
- For Ollama, the model details from the local API show no remote host, and the name is not cloud-tagged (`:cloud`, `-cloud`). This is checked again right before each authorization. If details cannot be read, or do not name a format or family, it is cloud.

Requests to loopback connect directly and ignore proxy settings. Non-loopback endpoints must use HTTPS. Redirects are refused, so a key or mail cannot be forwarded to another host. Gemini keys go in a header, not the URL. `llm test` sends fixed synthetic text.

Backfilled mail is triaged by rules only and never sent to a model.

**Commit.** The triage result, the job's `done` state and the notification row are written in one transaction. On start, `running` jobs return to `pending`. A job started 3 times without finishing uses the rule engine only.

### 6.8 Notifications

| Severity | Delivery |
| --- | --- |
| `urgent` | Notification with sound |
| `important` | Silent notification |
| `normal`, `low` | None; visible in unread and digest |

Each account's notifications are handled one at a time, so checks and claims cannot race. Before sending, a row is checked against current state:

- **Skipped** when muted, already read, or no longer visible. `backfill` mail never gets a row.
- **Per message:** `dedup_key = message:<id>:<channel>`.
- **Per thread:** within 30 minutes of a sent notification, another message in the thread at the same or lower severity is suppressed as `thread_cooldown`. Higher severity goes through.
- **Storm control:** windows are fixed 10-minute slices of the clock. After 10 message notifications in a window, the rest are suppressed as `storm`. The same transaction creates or increments the window's summary row (`storm:<account>:<window start>`, `suppressed_count`), which is due when the window ends. Mail made `urgent` by a user rule is exempt; the triage commit records this as `storm_exempt`.
- **System notices:** `auth:<account>:<generation>`, so a later failure after a fix notifies again. It is suppressed as `obsolete` if the account has a new generation or has recovered by the time it is sent.

Delivery outcomes: a definite failure (nonzero exit) retries up to 3 times. A timeout may have been shown, so it is recorded as sent. If the daemon died while a row was `sending`, it is retried once (`crash_retried`). A second crash ends it as `failed` with reason `crash_exhausted`. A generation change mid-send counts as a crash, because the old worker can no longer record the outcome: the next worker of the account first takes over its `sending` rows and `running` triage jobs. A duplicate is therefore possible only in these windows. `pending` rows resume on start.

Text is sanitized, single-line and length-limited. A `suspicious` or `high` message carries a warning prefix. The macOS channel runs `/usr/bin/osascript` with a fixed script and passes text through stdin with a 10-second timeout, so mail appears neither in code nor in the process list.

### 6.9 Digest

Mail with `List-Id`, `List-Unsubscribe` or bulk precedence is cataloged under `list_key` (List-Id, otherwise sender address). The digest groups a local calendar day by subscription. Unsubscribe links are never opened, and only their presence is stored.

### 6.10 Credentials

- Keychain service `com.mailtrix.credentials`, account name = the random `credential_ref`. Two Mailtrix homes, or a removed and re-added account, never share an item.
- If `MAILTRIX_KEYCHAIN` is set, the file must exist before every call, otherwise `credential_unavailable`.
- Values are base64url-encoded, sent as hex to `security -i` over stdin, then read back and compared. Secrets are limited to 1024 UTF-8 bytes; the test covers exactly the limit and one more.
- Every credential operation, for accounts and LLM profiles alike, holds an exclusive lock on a separate lock database, like the daemon lock. The system releases it on a crash.
- Changing a secret: record a new ref as `creating`, write the item, then in one transaction check that the owner still has the generation and ref seen at the start, point it to the new ref, mark that `active`, change the generation and mark the old ref `deleting`. If the check fails, the new item is deleted and the command ends with `conflict`. Removal marks the ref `deleting` in the transaction that deletes the owner.
- Cleanup deletes the Keychain items of all `creating` and `deleting` refs, then the refs. It runs under the same lock at the start and end of every credential command and at daemon start (skipped if the lock is busy), so a failed deletion is retried and a slow command never loses its item. A crash can leave an unused item for a while but never a broken account.
- Entered through a hidden prompt or `--password-stdin`. Never accepted as an argument or environment variable.
- `Secret` prints `[REDACTED]` from `toString`, `toJSON` and `inspect`; `reveal()` is called only in the IMAP adapter, LLM clients and the Keychain store.
- The logger is an allowlist: event name, ids, codes, counts and durations. A redactor that knows the live secret values and their encodings filters output as a second layer.

### 6.11 MCP server

All tools are annotated `readOnlyHint: true`. Results are one JSON text block. Each call reads in a single transaction, so its data is consistent.

| Tool | Input | Result |
| --- | --- | --- |
| `list_accounts` | none | `accounts[]`: id, label, provider, state, last_success_at, unread_count |
| `list_unread` | `account_id?`, `min_severity?`, `limit?`, `cursor?` | `messages[]`, `next_cursor` |
| `search_emails` | `query`, `account_id?`, `from?`, `after?`, `before?`, `limit?`, `cursor?` | `messages[]`, `next_cursor` |
| `get_thread` | `thread_id`, `max_tokens?`, `include_quoted?` | `messages[]` with body, attachments, security; `truncated`, `omitted_messages`, `omitted_chars` |
| `classify_and_summarize` | `message_id` | category, severity, summary, reason, engine, security, `stale` |
| `list_rules` | none | `rules[]`, `preferences[]`, version |
| `get_digest` | `date?` (local day), `account_id?` | `subscriptions[]` with their messages |
| `list_subscriptions` | `account_id?`, `limit?`, `cursor?` | `subscriptions[]` with counts and dates, `next_cursor` |

- A message row is: id, thread_id, account_id, subject, from, received_at, unread, category, severity, summary, security level and codes.
- `limit` defaults to 20, maximum 100. Messages are ordered by `received_at` descending, then id; subscriptions by last message descending, then id. Cursors are opaque.
- Output limits, counted after escaping: subject 200 characters, names 100, addresses 320, summary 500, attachment names 100. At most 20 attachments per message, with `omitted_attachments`.
- Only visible messages are returned, including by id.
- `classify_and_summarize` returns the stored result with current user rules applied on top. `stale` is true when the rulebook changed since. Without a stored result it runs the rule engine and saves nothing.
- `get_thread` fills newest first. If the newest message alone is too large, its body is cut inside the boundary first, then attachments are omitted. The remaining fields can still exceed 1000 tokens in scripts such as Chinese, so they are shortened last: summary, address, name, then subject. At least one message is always returned. `max_tokens` (default 4000, min 1000, max 16000; outside that range is `invalid_input`) is an estimate over the complete result text: 1 token per 3 ASCII characters and 1 per other character.
- A query is split on whitespace and all terms must match. Terms of 3 or more code points become quoted FTS literals with `"` doubled; shorter terms, such as two-character Chinese words, become escaped `LIKE` conditions.
- `mailtrix mcp --account <id>` (repeatable) limits every tool to those accounts. Rules naming only other accounts are omitted. Preferences are global and always listed.
- stdout carries only protocol messages. The `mcp` command is loaded separately, so the process never imports Keychain, IMAP or LLM code.

### 6.12 CLI and daemon

```
mailtrix account add|list|test|set-password|set-policy|resume|remove
mailtrix account mailbox add|remove
mailtrix llm add|list|test|assign|remove
mailtrix rule add|list|enable|disable|remove      mailtrix pref add|list|remove
mailtrix sync --once    mailtrix unread|search|thread|digest    mailtrix doctor
mailtrix daemon run|install|uninstall|status      mailtrix mcp
```

- `account add` flags include `--preset icloud`, `--mailbox` (repeatable), `--trust-cert`, `--trusted-authserv-id` (repeatable), `--poll-seconds` and `--egress`.
- `doctor` checks home permissions, schema version, Keychain access, daemon lock state, the LaunchAgent's `node` path, and accounts in an error state. It changes nothing.
- Human output is sanitized text, so mail cannot send terminal escape codes. `--json` uses the same schemas and wrapping as MCP, because agents may call it.
- Exit codes: 0 success, 1 unexpected error, 2 usage, 3 not found, 4 daemon already running, 5 one or more accounts failed.
- `sync --once` takes the daemon lock, runs one full catch-up of every enabled account, finishes triage and due notifications, then exits.
- `daemon install` writes a LaunchAgent `com.mailtrix.daemon` with `RunAtLoad`, `KeepAlive` on failure, a 30-second throttle and no secrets. It uses the `node` path found on `PATH`, not the versioned target, and `doctor` checks that the path still works.
- SIGTERM stops new work, waits up to 10 s, then exits. Interrupted work resumes from the database.

## 7. Invariants

| ID | Invariant | Guard |
| --- | --- | --- |
| I-1 | The mailbox is never modified | No mutating method on `MailSession`; `imapflow` imported in one file; command and argument allowlist checked on the wire |
| I-2 | No secret reaches disk, logs, errors, prompts or MCP output | Canary-secret scan over all outputs and files |
| I-3 | Mail text reaches a model or agent only inside the boundary | Branded types plus adversarial tests on real outputs |
| I-4 | The cursor passes only UIDs that are stored or confirmed absent | Requested/returned comparison; crash-injection test |
| I-5 | Mail is hidden only after a complete search omits it, and returns if listed again | Reconcile rules in 6.1 |
| I-6 | One account never blocks another | No shared slots, workers or queues; test with 5 hanging accounts |
| I-7 | Cloud egress needs explicit per-account permission at the moment of sending | Gate before every attempt; default deny |
| I-8 | The MCP process cannot write, reach Keychain or use the network | SQLite `readOnly`; import-graph test |
| I-9 | A message notifies at most once, except for one retry after a crash or generation change mid-send | Unique `dedup_key`, `crash_retried` |
| I-10 | Work started for an old account generation is never committed | Generation check in every transaction |

## 8. Frozen contracts

The host contract commit turns these into zod schemas and enums in `src/domain/contracts/**`. Both teams import them; neither redefines them.

**Rule match** (all given fields must match): `account_id`, `from_address`, `from_domain` (includes subdomains), `subject_contains`, `body_contains` (case-insensitive substring), `is_bulk`, `has_attachment`, `min_security_level`. At least one is required. There are no regular expressions.

**Rule action** (at least one): `category`, `severity`, `mute: true`. Mute suppresses the notification only.

**Model answer:** `{ "category", "severity", "summary" (≤ 500 chars), "reason" (≤ 200 chars) }`, no other keys.

**Error codes:** `network_error`, `timeout`, `tls_error`, `tls_untrusted_certificate`, `starttls_unavailable`, `protocol_error`, `auth_failed`, `auth_temporarily_refused`, `mailbox_missing`, `conflict`, `credential_missing`, `credential_unavailable`, `credential_too_large`, `llm_unavailable`, `llm_invalid_output`, `llm_daily_limit`, `egress_denied`, `schema_not_ready`, `schema_too_new`, `daemon_running`, `not_found`, `invalid_input`, `unsafe_home`, `not_implemented`.

**Also frozen here:** severity, category and signal codes (6.6, 6.7), IMAP command list (6.3), MCP inputs and results (6.11), exit codes (6.12), notification keys and suppression reasons (`muted`, `already_read`, `not_visible`, `thread_cooldown`, `storm`, `obsolete`; 6.8).

**Settings for tests and spawned processes.** These are real, documented settings and hold no secrets:

| Variable | Effect |
| --- | --- |
| `MAILTRIX_HOME` | Data directory |
| `MAILTRIX_KEYCHAIN` | Keychain file used for every operation instead of the default |
| `MAILTRIX_LAUNCH_AGENTS_DIR` | Where `daemon install` writes. When set, `launchctl` is not called |
| `MAILTRIX_NOTIFIER` | `macos` (default), `none`, or `file:<path>`, which appends JSON lines to a `0600` file |

Every spawned-process test must set all four. In-process tests inject ports directly.

## 9. Acceptance tests

IDs are the leading token of each `node:test` name, so one can be run with `node --test --test-name-pattern "^SYNC-03 "`. Red owns `test/integration/**` and works from sections 5 to 9 through public entry points. The IDs below become `expectedTestIds`. Blue adds its own unit tests.

**Storage**
- `STORE-01` fresh migration creates the full schema; repeating it changes nothing; two processes migrating together both succeed
- `STORE-02` a failed migration rolls back; a newer schema version is refused untouched
- `STORE-03` every audit event in section 5 is written; audit rows cannot be updated or deleted; account removal keeps audit and removes mail and its search index
- `STORE-04` directory and file modes are private; a home inside iCloud Drive is refused
- `STORE-05` daemon and CLI writing at the same time both succeed

**Credentials**
- `CRED-01` round trip in a throwaway macOS keychain, including Unicode, quotes and newlines; exactly the size limit works and one more byte is refused; a missing keychain file is an error and never reaches the login keychain
- `CRED-02` the secret is absent from child process arguments and from every file under the Mailtrix home
- `CRED-03` canary secrets are absent from logs, errors, LLM payloads and MCP output, including failures that echo them
- `CRED-04` missing, locked and timed-out keychains give the right error code, and an unavailable keychain is retried without becoming `auth_failed`
- `CRED-05` interrupted add, change and remove recover; two homes with the same account id stay separate; a slow password change cannot overwrite a re-added account, and cleanup cannot remove its item

**IMAP and sync** (against a scripted fake IMAP server over real sockets)
- `SYNC-01` first sync stores a bounded backfill with no notifications and no model calls; mail arriving meanwhile is live; a crash between batches resumes with the same result; a range with an empty tail, or no mail at all, still completes
- `SYNC-02` incremental sync ingests only new UIDs, including the `n:*` edge case; the polling interval is configurable within 1–5 minutes
- `SYNC-03` a crash or disconnect mid-batch, a successful answer that omits a listed UID, or a search cut by a server message limit, loses and duplicates nothing
- `SYNC-04` a `UIDVALIDITY` change keeps known mail visible throughout, does not re-notify, treats recent unknown mail as live, resumes after a crash, and survives a second change before the first rebuild ends
- `SYNC-05` delete, move between mailboxes, flag change and reappearance reconcile correctly, including deleting the only tracked message while older mail remains
- `SYNC-06` a failed, refused or limited search removes nothing, and a missing metadata row alone removes nothing; a complete search still counts when the metadata fetch fails; a wrongly hidden message returns in the next cycle
- `SYNC-07` five hanging accounts, a failing one and one with parser-hanging mail do not delay a healthy account's sync, triage or notifications, including when they share a model profile; backoff grows and resets
- `SYNC-08` rejected authentication stops retries until the credential changes, with one notification per generation; temporary refusals retry
- `SYNC-09` a reused Message-ID with different content is a separate message and still notifies, even during the first message's thread cooldown; oversized messages with the same prefix but different size or receive time stay separate, and a moved oversized message stays one
- `SYNC-10` every command and body access seen by the server, including account test, mailbox switches and error teardown, is on the allowlist
- `SYNC-11` a message that always breaks the connection becomes a placeholder, and later mail still arrives; repeated daemon restarts do not turn a healthy message into one
- `SYNC-12` removing and re-adding an account, or changing its password, during a paused cycle leaves no old data, cursor or status
- `SYNC-13` a wake from sleep drops stale sessions, clears network backoff and syncs at once
- `SYNC-14` a missing mailbox does not stop sync or reconcile of the others
- `TLS-01` implicit TLS and STARTTLS work; a server without STARTTLS gets no credentials; the iCloud preset has the right values
- `TLS-02` a self-signed server fails without a pin, works with its own pin, and fails with another certificate; no credentials are sent on failure

**Content and security**
- `CONTENT-01` HTML denoising, hidden-text removal and its signal
- `CONTENT-02` quote and signature stripping in English, Chinese and Outlook forms, with the empty-result fallback
- `CONTENT-03` malformed, deeply nested or parser-hanging mail is stored as failed with `content_unchecked`, and later mail still syncs
- `CONTENT-04` mail over 5 MiB is stored as partial with the right signal; a server that ignores the size limit leads to a placeholder, not a stall
- `INJ-01` closing tags, entity, full-width, zero-width, tag-character and bidirectional tricks cannot escape the boundary, in every wrapped field
- `INJ-02` truncation at every length keeps the boundary closed and entities intact
- `SEC-01` authentication passes, including one forged with a trusted `authserv-id`, never lower a level, change severity or reach the model
- `SEC-02` every signal code and level in 6.6, with benign counterexamples

**Triage, notifications and digest**
- `TRI-01` without a model, rules produce a complete result
- `TRI-02` precedence of user rules, model and defaults, field by field
- `TRI-03` egress matrix, including undeclared loopback, remote Ollama and cloud-hosted Ollama models, checked on the actual HTTP request, with an audit row per attempt; an Ollama model that becomes remote after setup is treated as cloud
- `TRI-04` malformed, oversized or extra-field model output, timeouts, redirects and 5xx fall back to rules
- `TRI-05` a model that obeys hostile mail can change only category, severity and summary, within the `high` cap and user rules
- `TRI-06` each of the four providers sends a correct request and parses a correct answer (mock HTTP)
- `TRI-07` jobs survive a restart; the daily limit holds; a job that keeps crashing falls back to rules
- `TRI-08` a policy change to `local_only` committed before an attempt is authorized stops that attempt, including retries
- `NOTIF-01` tier mapping; hostile text is delivered as data and absent from process arguments
- `NOTIF-02` message and thread dedup, severity breakthrough, and skip when read or removed
- `NOTIF-03` storm control sends one summary with the right count, also after a crash during the storm, and exempts user-rule urgent mail
- `NOTIF-04` a crash around the triage commit loses nothing; a crash mid-send retries once and a second crash ends it; a timeout does not repeat; an outdated auth notice is not sent
- `DIG-01` subscriptions and daily digest are cataloged once per message, across a local-day boundary

**MCP and CLI** (spawned processes)
- `MCP-01` every tool works over stdio with clean stdout, matches its frozen schema, and exposes exactly the listed tools
- `MCP-02` the database is unchanged after calling every tool; a write through its connection fails; the module graph from the MCP entry has no Keychain, IMAP or LLM imports
- `MCP-03` `get_thread` respects `max_tokens` for ASCII and CJK and reports truncation, including one oversized message and the minimum budget with worst-case fields
- `MCP-04` `--account` hides other accounts in every tool, including lookup by id and rules
- `MCP-05` search treats FTS operators and `LIKE` wildcards as text, and finds short and Chinese terms, alone and combined with longer ones
- `MCP-06` `classify_and_summarize` keeps the stored summary after a rulebook change, applies the new rule and reports `stale`
- `CLI-01` account, mailbox, model, rule and preference lifecycle with the right exit codes; secrets are refused as arguments
- `CLI-02` human output has no terminal escapes; `--json` is wrapped
- `CLI-03` second daemon is refused; the lock is free after `SIGKILL`; LaunchAgent content is correct and secret-free
- `E2E-01` new mail on the fake server leads to one notification, a digest entry where relevant, and MCP visibility

## 10. Delivery plan

**Host contract commit:** `package.json`, lockfile, `tsconfig.json`, `.gitignore`, `src/domain/**` including the frozen contracts, `src/storage/migrations/**`, compiling stubs for each public entry point, and shared fixtures in `test/support/**` (scripted IMAP server with command log and fault injection, mock LLM server, throwaway keychain, fake clock, recording notifier). Stubs throw `not_implemented`, so Red tests fail on behavior and not on imports.

**Ownership after that:**

| Owner | Paths |
| --- | --- |
| Blue | `src/**` except host-owned files, `test/unit/**` |
| Red | `test/integration/**` |
| Host | everything in the contract commit, `README.md`, this plan |

**Blue order**, each step leaving the build green: storage → credentials → content and security → IMAP and sync → triage → notifications and digest → daemon → MCP and CLI.

**Host finish:** README (setup, iCloud, self-signed certificates, privacy policies, MCP registration, manual smoke test, limitations) and plan calibration.

**Closeout gate (host, Stage 3):** full `npm test` and `npm run build` on the final SHA with the result recorded; the multi-model review converged on that same SHA with no blocking finding; the PR targets `main` on `kenxcomp/Mailtrix` and its head equals that SHA; each manual smoke test is recorded as run or not run.

Provider request formats, and the Ollama fields that mark a remote model, must be checked against current vendor documentation during implementation. Model names are user configuration, so none is hardcoded.

## 11. Risks and accepted limits

| Risk | Position |
| --- | --- |
| Another program running as the same user can read Keychain items through `/usr/bin/security` | Accepted. Same-user malware is outside the Phase 1 threat model. Documented |
| Mail text is stored unencrypted in SQLite | Private file modes and FileVault. Documented |
| Text hidden through CSS classes is not detected | It is still inside the boundary. Documented |
| Wrapping lowers but does not remove injection risk in a model | The model has no tools, and its answer can change only three bounded fields |
| A service the user declares local can still relay mail | The declaration is explicit and explained. Ollama is checked further |
| A sender who knows a thread's Message-ID can join it and trigger the 30-minute cooldown | Suppressed mail remains unread and listed. Severity increases still notify |
| A sender can fill a storm window and push other mail into the summary | The summary still notifies, and user-rule urgent mail is exempt |
| A server that delivers mail with an `INTERNALDATE` more than a day before the mailbox's last successful sync | Stored, listed and triaged by rules, but not notified |
| Two mails over 5 MiB with the same first 5 MiB, size and receive time count as one | Accepted. The receiving server's own `Received` header, with its unique id, is in the compared part, so separate deliveries differ. Keying large mail by location instead would notify again on every move |
| A server that consistently lies about its contents | Cannot be detected by any client. Local tombstones are reversible |
| Notifications appear under Script Editor's name | Accepted for Phase 1. `NotifierChannel` allows a signed helper later |
| A `UIDVALIDITY` reset re-downloads the stored window | Rare, and safer than matching on sender-controlled headers |
| Database grows without pruning | Accepted for Phase 1. Documented |

**Rollback.** This is the first code in the repository, with no existing users or external contracts. Reverting the PR removes it. `daemon uninstall`, `account remove` and deleting the Mailtrix home remove all local state. Mailboxes need no rollback because they are never changed.
