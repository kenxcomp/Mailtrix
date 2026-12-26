# Mailtrix Phase 2: OAuth mailboxes, tiered rules, digest catalog and notification channels

Status: locked for Stage 2. Baseline: `origin/main` @ `2af43056dab2f8335473f905b0753165cd997f1e`. Branch: `feat/phase2-oauth-providers-rules-channels`. Tier: high-risk, full TDD.

This plan extends [phase1-mvp.md](phase1-mvp.md). Everything there stays in force unless a section here names the change. "P1 6.x" points to that document.

## 1. Approved scope (verbatim)

### Goal

Build Mailtrix Phase 2 (PR 2 of the 3-phase stacked PR roadmap on origin/main, building on merged Phase 1 MVP at 2af43056dab2f8335473f905b0753165cd997f1e): complete the 4-provider mailbox matrix (adding Gmail API OAuth2 and Outlook/Hotmail Microsoft Graph OAuth2 alongside existing Enterprise & iCloud IMAP), harden OAuth2 token refresh and Keychain locked-state handling (eliminating macOS SecurityAgent GUI password popups during daemon runs and npm test), upgrade tiered notification filtering and subscription digest cataloging, and add extensible NotifierChannel adapters.

### Goal & User Scenario

Users simultaneously manage Enterprise IMAP, iCloud IMAP, Gmail, and Outlook/Hotmail in one local-first, client-agnostic proactive email agent (zero Spark dependency). Phase 2 connects Gmail and Outlook/Hotmail with minimal read-only OAuth2 scopes, normalizes all 4 providers into the existing SQLite schema with incremental cursors and resilient token refresh, enriches tiered notification filtering and subscription digest organization (custom catalog/folder grouping for later reading), adds pluggable external notification channels (e.g. Webhook/Telegram/Feishu-compatible) alongside macOS notifications, and fixes a macOS UX bug discovered in Phase 1 where testing/accessing a locked keychain triggered an orphaned macOS SecurityAgent password popup.

### Locked Decisions

1. Client-Agnostic Local-First Architecture: Extend the existing TypeScript / Node.js 26 ESM + SQLite + macOS Keychain architecture from Phase 1 (additive migration 0002_* preserving backward compatibility with existing Phase 1 SQLite databases, IMAP accounts, rules, messages, and append-only audit_log).
2. Fix macOS Locked-Keychain GUI Popup Bug (Production + Tests): Ensure neither the background daemon nor npm test ever triggers a macOS SecurityAgent GUI unlock modal dialog (such as 'Enter password for keychain test'). Detect locked keychain state non-interactively before invoking secret-reading security subcommands (failing fast with credential_unavailable without popping up GUI dialogs) and fix CRED-04 in test/integration/storage-credentials.test.ts so running the full test suite in a logged-in macOS GUI session produces zero system popups.
3. Gmail API OAuth2 Connector (Read-Only in Phase 2): Implement OAuth2 PKCE loopback onboarding (minimal scope: https://www.googleapis.com/auth/gmail.readonly), store token bundle (access token, refresh token, expiry, granted scopes, client metadata as needed) strictly in macOS Keychain (never plaintext on disk, logs, errors, or prompts), implement Gmail API incremental sync via historyId cursor (with safe fallback resync on 404/expired historyId, delete/label/trash reconciliation, 429/5xx backoff, and per-account fault isolation), and normalize Gmail messages/threads/labels/attachments into the existing SQLite schema.
4. Outlook / Hotmail Microsoft Graph OAuth2 Connector (Read-Only in Phase 2): Implement OAuth2 PKCE loopback + Device Code onboarding (minimal scopes: Mail.Read offline_access, supporting configurable tenant: common / consumers / organizations / explicit tenant ID for enterprise/consumer tenant policy compatibility), store token bundles strictly in macOS Keychain, implement Microsoft Graph incremental sync via @odata.deltaLink cursor (with expired delta token fallback, move/delete reconciliation, Retry-After/429 backoff, single-flight token refresh deduplication, fail-closed auth_failed state on revoked/invalid_grant refresh tokens without lockouts, and per-account fault isolation), and normalize Graph messages/conversations/folders/attachments into SQLite.
5. Upgraded Tiered Notification Rules, Subscription Digest Catalog & Extensible NotifierChannels: Extend rulebook matching (including thread importance/priority, sender/domain/keyword/category/security filters, and rule-assigned digest catalog sections/topics for organizing subscriptions for later reading) and expose read access via CLI & read-only MCP tools. Extend NotifierChannel with configurable multi-channel routing: keep macOS native notifications and add extensible outbound channel adapters (generic JSON Webhook + Telegram / Feishu-compatible adapters) with channel secrets stored in macOS Keychain, strict URL/TLS validation, per-severity routing, deduplication, and zero secret leakage.
6. Strict Phase 2 Read-Only Mailbox Boundary: Keep Phase 2 strictly read-only toward all 4 mail providers (no create_draft, apply_label, archive_email, junk move, send, forward, or delete mutations yet — all write capabilities, hard human-in-the-loop approval gate, security quarantine execution, and Kenotex integration belong cleanly to Phase 3 / PR 3).

### Non-Goals (Explicitly Excluded from PR 2)

- No mailbox write operations: no create_draft, reply/forward sending, label/folder mutation, archive, junk quarantine, or deletion (deferred to PR 3).
- No human-in-the-loop write approval queue UI or Kenotex todo/calendar API integration (deferred to PR 3).
- No Exchange/EWS protocol adapter or desktop mail reader UI.
- No dynamic malware sandbox detonation (preserve and extend static SecurityAnalyzer signals only).

### Remaining Assumptions

- Reuse existing Node.js 26 + TypeScript ESM + SQLite + @modelcontextprotocol/sdk + Zod stack; avoid unnecessary heavy OAuth SDK bloat when direct standards-compliant OAuth2 PKCE / Device Code + fetch over the existing HttpTransport port is cleaner, testable, and has zero redirect/SSRF surprises.
- Provide deterministic fake/local HTTP test servers for Gmail API, Microsoft Graph API, OAuth2 token/auth endpoints, and Webhook/Telegram/Feishu notifier endpoints so every sync, token-refresh, fallback, and security path is fully verified offline without real external credentials.
- CR Tier is high-risk due to OAuth2 PKCE/Device Code security, Keychain token lifecycle, provider normalization, SSRF/URL validation for notifier channels, and non-interactive Keychain lock handling.

### Completion evidence

- TypeScript build, typecheck, and full automated test suite (all retained Phase 1 tests plus comprehensive Phase 2 unit/integration/adversarial tests) pass cleanly at the final commit SHA with zero regressions.
- macOS Keychain locked-state handling fails fast with credential_unavailable without triggering macOS SecurityAgent GUI unlock dialogs in both daemon runtime and npm test (CRED-04 updated and verified non-interactive).
- Additive SQLite migration 0002_* upgrades Phase 1 databases cleanly without losing existing IMAP accounts, messages, rules, or append-only audit_log entries.
- Gmail API OAuth2 adapter passes end-to-end tests against a local mock Gmail/OAuth2 server covering PKCE loopback onboarding, minimal gmail.readonly scope enforcement, Keychain token storage and redaction, historyId incremental sync, expired historyId fallback resync, delete/label reconciliation, token refresh single-flight locking, invalid_grant fail-closed handling, and per-account fault isolation.
- Outlook / Hotmail Microsoft Graph OAuth2 adapter passes end-to-end tests against a local mock Graph/OAuth2 server covering PKCE loopback and Device Code flows, configurable tenant (common/consumers/organizations/explicit), minimal Mail.Read offline_access scopes, @odata.deltaLink incremental sync, expired delta fallback, Retry-After backoff, token refresh resilience, and per-account fault isolation.
- All 4 mailbox types (Enterprise IMAP, iCloud IMAP, Gmail, Outlook/Hotmail) normalize identically into SQLite and are seamlessly searchable/readable across existing read-only MCP tools and CLI commands.
- Upgraded tiered notification rules, subscription digest catalog grouping, and extensible NotifierChannel adapters (macOS + Webhook / Telegram / Feishu-compatible with Keychain-stored secrets, URL validation, severity routing, and deduplication) pass unit, integration, and secret-redaction tests.
- Strict Phase 2 read-only boundary verified across all 4 providers (no mailbox writes); multi-model high-risk CR loop converges with zero blocking findings and PR #2 targeting main is published on kenxcomp/Mailtrix.

## 2. Interpretations

These settle details that the scope leaves open. None of them changes a locked decision.

1. **Users bring their own OAuth client.** `gmail.readonly` is a restricted scope, and an open-source client id shared by everyone would need vendor verification. The user registers a desktop app and passes its client id. The README explains both registrations and that a Google app in "Testing" loses its refresh token after 7 days.
2. **"Additive migration"** means that no user data or meaning is lost. SQLite cannot relax a `CHECK` or `NOT NULL`, so two tables are rebuilt with identical content (section 5).
3. **Labels and folders** become tracked mailboxes, as in Phase 1. `INBOX` is the default, more can be added. The labels `UNREAD` and `STARRED` become the read and flagged state. Other labels on a message are not stored.
4. **"Thread importance/priority"** covers three separate facts: the highest severity of earlier mail in the thread, the user's own star or flag in the thread, and the priority header that the sender claims. The last one is untrusted, so only a user rule can act on it, and no default or model does.
5. **A digest section is the catalog folder or topic.** There is one concept, not two. It groups subscriptions (list mail). Ordinary mail does not enter the digest.
6. **Channel content is separate from the model egress policy.** `local_only` decides what a model may see. What a channel sends is chosen per channel, starts at `minimal` (no text from mail), and anything more must name its accounts explicitly.
7. **National clouds, shared mailboxes and service accounts** are not supported.

## 3. Verified technical facts

Checked on 2026-12-26 against vendor documentation, or locally where marked "tested".

| Area | Fact | Consequence |
| --- | --- | --- |
| Keychain | `SecKeychainGetStatus` through JXA reports 7 for unlocked, 2 for locked and an error for a missing file, in about 45 ms, with no dialog (tested) | Used as the preflight |
| Keychain | `security default-keychain` prints the default path without a dialog (tested) | Every item command names one keychain file |
| Keychain | `security show-keychain-info` reads keychain settings; whether it prompts on a locked file is not established | Not used, and never run in tests |
| SQLite | A table rebuild fails with foreign keys on, even when deferred; `PRAGMA foreign_keys=OFF` inside a transaction does nothing; switched off before `BEGIN` the rebuild works and `foreign_key_check` is clean (tested) | Migration runner change in section 5 |
| SQLite | `VACUUM INTO` keeps data, version and FTS, creates the file with mode 0644 and refuses an existing file (tested) | Create under a private temporary name, `chmod 0600`, then rename |
| SQLite | While one connection holds `BEGIN IMMEDIATE`, a second read-only one can run `VACUUM INTO`, and other writers get "locked" (tested) | Backup and upgrade form one step that no other writer can enter |
| Network | A fake-IP proxy resolves public names to `198.18.0.0/15` (tested on this machine) | The address guard allows that range for resolved names |
| Network | Node calls a custom `lookup` only for names, never for a literal address (tested by two reviewers) | Literal addresses are checked separately |
| Google OAuth | Desktop clients use a loopback redirect `http://127.0.0.1:<port>` and PKCE; the client secret is documented as optional, but reviewers report that the token endpoint asks for it; the user may grant only some scopes; the answer lists the granted ones | Granted scopes are checked. The CLI asks for the secret and allows none |
| Google OAuth | Refresh tokens end after 7 days for "Testing" apps, 6 months without use, or a password change | `invalid_grant` is a normal event with a clear message |
| Gmail | `history.list` returns changes after `startHistoryId` in order, at most 500 per page; an old id gives 404 and requires a full sync; the last page's `historyId` is the next start | Cursor rules in 6.5 |
| Gmail | `messages.list` returns ids only, newest first; `q=after:<epoch seconds>` is documented; `q` is refused only for the `gmail.metadata` scope | First window |
| Gmail | `format=raw` returns the RFC 2822 source as base64url; message ids never change; `format=minimal` promises only id and labels | The Phase 1 parser is reused; the id is the content key; missing fields are fetched with `full` and a field mask |
| Gmail | 6,000 quota units per user and minute: `history.list` 2, `messages.list` 5, `messages.get` 20 or 60 for `raw`/`full`; errors 401, 403 with a rate-limit reason, 429, 5xx | Local pacing with these weights |
| Microsoft OAuth | v2.0 endpoints under `/{tenant}`; redirect `http://localhost`, where the port is ignored but the path counts; public clients must not send a secret; refresh tokens last 90 days, each refresh returns a new one and does not revoke the old | Root path; a lost refresh race is harmless |
| Microsoft OAuth | Device code answers `authorization_pending`, `authorization_declined`, `bad_verification_code`, `expired_token`; RFC 8628 adds `slow_down` | All five are handled |
| Graph delta | Works per folder; `$filter` limits a result to 5,000 messages; `@removed` stands for deletion and for a move; an updated item may carry only the changed fields; an expired token gives 410 or a 40x with `syncStateNotFound` | No filter; an incremental item is only a hint to read the message's current state |
| Graph delta | Microsoft's examples return links as `/me/mailfolders('<id>')/messages/delta`, although the request used `/me/mailFolders/<id>/…`; items come in no promised order and may repeat | Both forms are accepted; order never decides |
| Graph | Folder ids are constant, message ids only with the immutable-id header | The inbox id identifies the mailbox (6.3) |
| Graph | `Prefer: IdType="ImmutableId"` works with delta and keeps an id across folder moves; applies per request; support for personal accounts is not stated | Sent on every request, and nothing breaks if ids change (6.5) |
| Graph | `/me/messages/{id}/$value` returns MIME; 10,000 requests per 10 minutes and 4 concurrent; 429 carries `Retry-After` | One request at a time per account |
| Telegram | `POST https://api.telegram.org/bot<token>/sendMessage`, 1 to 4096 characters, `parameters.retry_after` on 429 | The token is part of the URL, so the whole URL is a secret |
| Feishu/Lark | Hosts `open.feishu.cn` and `open.larksuite.com`, path `/open-apis/bot/v2/hook/<token>`; optional `timestamp` and `sign`; success needs `code` 0 in a 200 answer; `<at user_id="all">` in text mentions everyone | The answer body is checked and `<` `>` are replaced |

## 4. Architecture

Phase 1 layers and directions stay. New or changed parts:

| Module | Responsibility |
| --- | --- |
| `src/credentials/` | Lock preflight, multi-part items, redactor slots |
| `src/oauth/` | Protocol only: PKCE, authorization URL, loopback receiver, device code, token endpoint, token bundle schema. Knows no database and no mail |
| `src/app/token-source.ts` | Loads a bundle, refreshes once for all callers, stores the result |
| `src/providers/gmail/`, `src/providers/graph/` | One `FeedProviderAdapter` each. The only places that know a vendor's JSON or URLs |
| `src/sync/feed/` | Change-feed engine for cursor-based providers. The IMAP engine is not touched |
| `src/storage/feed-store.ts` | Epoch cursors and `remote_items` |
| `src/notify/channels/` | Native, webhook, Telegram and Feishu adapters |
| `src/app/http.ts`, `src/app/address-guard.ts` | Byte and truncated answers; refusal of private addresses |
| `src/digest/sections.ts` | Section resolution, a pure function |

Why a second engine: the Phase 1 engine reasons in contiguous UID ranges and complete searches. Gmail and Graph give opaque cursors and explicit removals. Forcing them behind `searchUids` would fake completeness that the server never stated. Both engines end in the same tables, so visibility, triage, digest, search and MCP need no provider knowledge.

### Ports

```ts
interface FeedProviderAdapter {
  readonly kind: 'gmail' | 'outlook';
  connect(account: OAuthAccountConfig, tokens: AccessTokens, signal: AbortSignal): FeedSession;
}
interface AccessTokens {
  /** A token that is valid for at least the refresh margin. */
  get(signal: AbortSignal): Promise<Secret>;
  /** After a 401 for exactly this token. Refreshes once, however many callers report it. */
  replace(rejected: Secret, signal: AbortSignal): Promise<Secret>;
}
/** Read-only by construction: no mutating method exists. */
interface FeedSession {
  /** Stable remote id of the label or folder. Throws `mailbox_missing`. */
  resolveMailbox(path: string): Promise<string>;
  /** Fixes the point from which changes count, before anything is listed. `serverTime` is the HTTP `Date` header, else the clock. */
  begin(mailboxId: string, since: Date): Promise<{ cursor: string; serverTime: Date }>;
  /** One page of the listing, newest first if the provider orders it, or of the changes. Throws `cursor_expired`. `done`: the listing is complete, or no newer change is known. */
  page(mailboxId: string, cursor: string): Promise<{ items: FeedItem[]; next: string; done: boolean }>;
  /** The message as it is now. Null when it no longer exists. */
  state(id: string): Promise<FeedState | null>;
  /** Null when the message no longer exists. */
  source(id: string, sizeHint: number | null, maxBytes: number): Promise<{ bytes: Uint8Array; complete: boolean } | null>;
}
interface FeedState {
  threadId: string | null; receivedAt: Date; size: number | null; seen: boolean; flagged: boolean;
  /** Labels or folder it is in. Empty for drafts and, with Gmail, for spam and trash. */
  mailboxIds: string[];
}

/** `state` only in a listing, for a complete item. Otherwise the id is a hint and the engine asks for the state. */
type FeedItem = { id: string; state: FeedState | null };
```

The cursor is opaque to the engine. The `next` of a listing's last page starts the changes.

`NotifierChannel.deliver` keeps its signature; `NotificationPayload` gains `accountId`, `accountLabel` and `createdAt`. `HttpRequest` gains optional `onLimit: 'fail' | 'truncate'` and `guard: 'public'`; `HttpResponse` gains optional `bytes` and `truncated`. `MailtrixError` gains optional `retryAfterMs` and `requestSent` (whether the request had been written completely). `LogFields` and the logger's list of string fields gain `channelId`.

### Processes

As in Phase 1. The MCP process still opens the database read-only and imports no Keychain, OAuth, provider, HTTP or channel code. Each account worker keeps its own sync and triage loops, and now has one delivery loop per channel, so a slow webhook delays neither macOS notifications nor another account.

## 5. Data model

Migration `0002_oauth_channels_digest.ts`:

| Table | Change |
| --- | --- |
| `credential_refs` | Rebuilt. `kind` in `imap, llm, oauth, channel`; new `parts INTEGER NOT NULL DEFAULT 0` (0: one item named by the ref, as before) |
| `accounts` | Rebuilt. `provider` in `imap, gmail, outlook`; `host`, `port`, `tls_mode`, `username` nullable; new `oauth_client_id`, `oauth_tenant`. A `CHECK` requires the connection fields exactly for `imap`, the client id exactly for the OAuth providers and the tenant exactly for `outlook`. New nullable `remote_identity`: the Gmail address or the Outlook inbox folder id |
| `account_status` | New nullable `retry_after_until` |
| `mailbox_epochs` | New nullable `cursor`, `remote_mailbox_id`, `round` (number of the current or last listing), `listing` (`reading`, `choosing` while the backfill of a first listing is not chosen yet, `done`). A feed epoch is `active` from the start and uses a random `uid_validity` and 0 for both UID bounds |
| `messages` | New nullable `provider_thread_id` with an index on `(account_id, provider_thread_id)`; new nullable `priority` in `high, normal, low` |
| `remote_items` | New: `epoch_id`, `remote_id`, `uid`, `received_at`, `size`, `thread_key`, `seen`, `flagged` (state fields nullable), `state` in `check, pending, stored, absent, skipped`, `round` (last listing that named it), `position` (its first place in that listing, stored with the page), `failures`. Primary key `(epoch_id, remote_id)`, unique `(epoch_id, uid)`, cascades with the epoch. `uid` is a local number, given in the order of arrival, that links to `message_locations` |
| `notifications` | `channel` becomes `native` in every existing row. Keys follow: `message:<id>:native`, and `:native` is appended to `auth` and `storm` keys. If two rows of a message meet because `MAILTRIX_NOTIFIER` was changed in the past, a `sent` one wins |
| `notifier_channels` | New: `id`, `kind` in `native, webhook, telegram, feishu`, `credential_ref`, `enabled`, `min_severity` in `important, urgent`, `content` in `minimal, metadata, full`, `account_ids` (JSON list, null for all, `[]` for none), `config_json` (no secrets: chat id, topic id, display host, `allow_local_network`). One row `native` is inserted, enabled, `important`, `full`, all accounts: exactly the Phase 1 behavior |
| `digest_sections` | New: `id` (slug), `title`, `position` |
| `subscriptions` | New nullable `section_id`, `ON DELETE SET NULL` |

**Runner.** `Migration` gains `rebuildsTables`. For such a migration the runner switches foreign keys off before `BEGIN IMMEDIATE`, runs `PRAGMA foreign_key_check` before the commit, rolls back on any row, and always switches them on again. A rebuild creates the new table under a temporary name, copies, drops the old one, renames the new one and creates its indexes again. The old table is never renamed, because SQLite would then rewrite the references of its children.

**Upgrade locks.** Upgrading a non-empty older database needs the existing daemon lock from before the backup until after the commit.
- The daemon and `sync --once` already hold it and say so when they open the database.
- Any other writer takes it for the upgrade. If it is held, the writer waits up to 30 seconds and looks at the version again: another process may just be upgrading. If the version is still old, it fails with `daemon_running` and asks for a daemon restart.
- A Phase 1 daemon that starts meanwhile finds the lock taken and ends, as it does today.
- A new, empty database needs no lock, as in Phase 1.
- Phase 1 commands do not know this lock. The upgrade therefore also keeps SQLite's write lock from before the backup until its commit: one connection starts `BEGIN IMMEDIATE`, reads the version again, a second read-only connection writes the backup, then the first one migrates and commits. A Phase 1 command that writes meanwhile waits or fails as "busy". The README asks to end running commands before an upgrade.

**Backup.** Under both locks the runner writes `mailtrix.v1.backup.db` with `VACUUM INTO` under a temporary name in the home, mode 0600, and renames it. If that fails, nothing is migrated. The daemon deletes the backup after 14 days. `account remove` deletes it if that account is in it, because it holds the account's mail, and does so *before* it deletes the account. A crash in between costs the backup and never leaves the mail of a removed account. A Phase 1 command that had the database open before the upgrade can still remove an account afterwards and does not know the backup. Therefore every Phase 2 writer, when it opens the database, and the daemon once a day delete the backup if the audit log has an `account.removed` for an account in it that is newer than the backup's own last audit row. An account that was added again under the same id does not hide the removal. `doctor` reports it without calling it a problem.

**MCP** reports `schema_not_ready` for an older database. It reads the version the way `inspectDatabase` does, so the attempt creates no WAL files next to it.

**Audit.** New events: `account.reauthorized`, `credential.refreshed`, `channel.added`, `channel.changed`, `channel.removed`, `channel.request`, `digest.changed`. A refresh writes `credential.refreshed` instead of `credential.stored`, and the usual `credential.deleted` when the old item is gone; the lookup of a deleted ref's account considers both. `channel.request` is written in the transaction that authorizes an outbound attempt (6.8), with channel id, kind, content level and notification id, and never with an address. Removing an account also removes its id from every channel's list, in the same transaction, so a later account with that id inherits nothing.

## 6. Behavior

### 6.1 Keychain without dialogs

1. Before **every** start of the `security` tool for an item, a preflight runs: a constant JXA script in `/usr/bin/osascript`, with the keychain path as an argument. It disables user interaction for its own process and reads the status. The parts of a bundle are written by one `security -i` run and therefore need one preflight.
2. Without `MAILTRIX_KEYCHAIN`, the path comes from `security default-keychain`. All item commands then name that file explicitly, so `security` never searches other keychains, one of which could be locked.
3. Only a status with the unlocked bit lets an item command start. Locked, missing, failed, unreadable or timed out means `credential_unavailable`, and no item command runs. The account retries with backoff, as in Phase 1.
4. The probe and the tool paths are injectable, so tests can drive every outcome.
5. **Limit:** if the keychain locks in the moment between a preflight and its command, `security` can still prompt. The timeout ends the command, but the dialog may stay. Running the item operation inside the probe's process would close this gap, but existing items trust `/usr/bin/security` only, so every Phase 1 credential would become unreadable without a dialog. Locked decision 2 asks for exactly this preflight. Documented.

**Tests.** No test runs an item command of the real tool on a locked keychain. `CRED-04` locks a throwaway keychain, runs the store through a wrapper that records each call and refuses item commands, and asserts the error code and an empty list of item commands. The support code offers no other way to get a locked keychain.

### 6.2 Secrets larger than one item

`security -i` limits a line, so Phase 1 caps a secret at 1024 bytes. Token and channel bundles are larger.

- A bundle is JSON, checked by a schema, at most 16 KiB. The stored text is `v1`, a line break, the hex SHA-256 of `<ref>`, a zero byte and the JSON, a line break, and the JSON. This text is cut into parts of at most 1024 bytes, named `<ref>-0` to `<ref>-<n-1>`. Binding the ref detects a part or bundle copied from another one.
- `parts` is stored in `credential_refs` before the first write, so cleanup removes every part after a crash. Deletion of a missing part is success.
- After writing, the bundle is read back and compared before the ref becomes `active`. A missing part or a wrong hash is `credential_missing` and never a partial secret.
- A new bundle always gets a new ref. An existing one is never overwritten, so a crash leaves either the old or the new one complete.
- User-entered passwords and model keys keep the 1024-byte limit and the Phase 1 item format.

**Redaction.** Every secret inside a bundle is registered on its own: access token, refresh token, client secret, authorization code, verifier, device code, channel URL, its token part and the signing secret. Registration uses named slots with the current and the previous value, so hourly refreshes do not grow the list. Phase 1 registers only what passes through the credential store of the CLI. The redactor therefore becomes a dependency of the OAuth code, the token source, the channel loader, the engine and the services, and each registers a secret as soon as it is created, received or read.

### 6.3 OAuth

**Endpoints** are constants in the code. Tests pass other endpoints and transports in process. There is no setting for them.

**Loopback flow (both providers)**
1. Create `state` (256 bit) and a PKCE verifier with `S256`. Listen on `127.0.0.1`, random port. The redirect is `http://127.0.0.1:<port>/` for Google and `http://localhost:<port>/` for Microsoft; for the latter, `::1` is bound to the same port when available.
2. Print the URL and open it with `/usr/bin/open`, or only print it with `--no-browser`. The URL holds no secret.
3. Accept one `GET /` with a matching `Host`, the right `state` (constant-time comparison) and exactly one `code` or `error`. Anything else gets a 400 and the wait goes on, so another local program cannot end the login. Answers are fixed text with no request content.
4. Close the listener after success, a declared error, 5 minutes or an abort. Section 8 lists the exact parameters.
5. Exchange the code. Google gets the client secret if one is configured. Microsoft never gets one.

**Device code (Microsoft, `--device-code`)**: show only the code and the address, not the vendor's message, after checking the address against the host list in section 8. Poll at the given interval, 5 seconds if none is given. `slow_down` adds 5 seconds; a network error or timeout doubles the interval. `authorization_declined`, `bad_verification_code`, `expired_token` and any unknown error end the login. The deadline is the vendor's `expires_in`, at most 15 minutes; the 5 minutes of the loopback flow do not apply.

**Checks before anything is stored**, for `account add` and `account reauth`
- The granted scopes contain the needed one and nothing outside the list in section 8, compared without regard to case and without the prefix `https://graph.microsoft.com/`. A list of allowed scopes also stops write scopes that nobody thought of. The error names the extra scopes.
- Google: `getProfile` returns the given address, compared without regard to case.
- Microsoft: the mailbox address cannot be read with `Mail.Read`, so a *first* login with a different account is not detected. `login_hint` and the account picker reduce that risk, the README states it. The inbox folder id is stored as the account's identity.
- `reauth`: the identity must equal the stored one. Another mailbox is refused, and the account stays as it was.
- A refresh token is present.

Otherwise `oauth_scope_missing` or `oauth_failed`, and nothing is stored.

`account reauth <id>` repeats the login for the stored client and tenant. For Gmail it reuses the stored client secret, or asks for it when the bundle is lost or `--client-secret-stdin` is given. It creates a new generation, clears `auth_failed` and keeps mail and cursors. It compares only the generation when it stores, because a refresh may have changed the ref during the login.

**Access tokens at run time**
- The account's current ref is read from the database each time. The value a worker was built with is not used, because a refresh changes the ref but not the generation, and only a new generation builds a new worker.
- Another process can retire a bundle while it is being read. If a read fails or is incomplete, the ref is read again; if it changed, the new bundle is read, up to 3 times. If it did not change, the store's own error stands: `credential_unavailable` for a locked or failing keychain, which is retried, and `credential_missing` only for a missing or damaged bundle.
- `get` refreshes when less than 5 minutes remain. Within a process all callers for one account share one refresh.
- The network request runs without a lock. Storing runs under the existing credential lock: write the new bundle, then in one transaction make its ref active, put it into the account and retire the old ref, only if generation and ref are still those the refresh started from. Cleanup follows under the same lock, so items do not pile up. The generation stays, so running work continues.
- If the comparison fails, the result is discarded and the current bundle is read. Two processes can therefore refresh at once without harm, because neither provider revokes the older refresh token on use. A permanent error is recorded under the same condition: if the ref has changed meanwhile, the refresh starts again with the current bundle. In the other order, a successful swap clears an `auth_failed` of the same generation and suppresses its waiting notices as `obsolete` in the same transaction.
- A missing `refresh_token` in the answer keeps the old one. A missing `scope` keeps the old list. A returned list must pass the scope check above, otherwise `auth_failed`.
- If the bundle cannot be stored or the lock is not free within 30 seconds, the cycle fails with `credential_unavailable` and the old bundle stays valid.

**Failures**

| Answer | Result |
| --- | --- |
| Token endpoint: a 4xx other than 408 and 429 with any OAuth `error` except `temporarily_unavailable`, for example `invalid_grant`, `invalid_client`, `interaction_required`, `invalid_scope` | `auth_failed`: no more requests until `reauth` or `resume`, one notice per generation and channel. For OAuth accounts the notice names `account reauth` |
| Token endpoint: 408, 429, 5xx, network, `temporarily_unavailable`, unreadable answer | Backoff; the bundle is kept |
| API 401 | One forced refresh and one repeat. A second 401 counts like an uncoded IMAP login refusal: `auth_failed` after three |
| API 403 with a rate reason, or 429 | `rate_limited` |
| API 403 for missing scope or a disabled API | `auth_failed` with an explanation |

**Backoff.** The next attempt is the later of the Phase 1 backoff and `Retry-After` (seconds or date, capped at 24 hours). The latter is stored in `retry_after_until`, and a wake from sleep clears only the part that Phase 1 computed. A cycle that committed work before the limit starts the backoff at its first step.

### 6.4 Change-feed engine

**Principle.** A change feed only says *which* messages to look at. What is stored comes from reading the message's current state. Order, repetition, partial items and conflicting items on different pages therefore do not matter. The only shortcut is a listing: a complete item that this listing names for the first time is used as it is, because every later change is still ahead in the feed.

**One epoch.** Each mailbox has one epoch, which stays for as long as its path means the same remote label or folder. A lost cursor does not replace it, it only starts a new listing *into the same epoch*. Nothing that is visible has to be built up again, so there is no moment of switching over. If a path resolves to another remote id, the epoch, its items and its locations are replaced in one transaction, because the user's path now means another folder.

**One cycle.** Every step is stored, so the next cycle continues after a crash or a limit.

1. **Intake.** For every mailbox, read pages and store each page's items together with the next cursor in one transaction, at most 50 pages per mailbox and cycle.
   - In the changes, every named id becomes `check`, except `skipped` ones.
   - In a listing, an item without state, or one that this listing already named, becomes `check`. A complete one updates a stored message, or becomes `pending`.
   - A stored message keeps its location and stays visible in every case.
2. **End of a listing.** The transaction that stores the last page also sets `listing` to `choosing` for a first listing, otherwise to `done`, and turns every `stored` or `pending` item that this listing did not name into `check`, with its failure count. A page read later can therefore never be mistaken for a part of the listing.
3. **Check.** Read `state` for each `check` item. One transaction then settles the message in **all** tracked mailboxes of the account:
   - in every mailbox that the state names and that has a visible location: update read and flagged;
   - in every other mailbox that the state names, known or not, including one it had left before: `pending`, subject to the window rule;
   - in every mailbox that the state does not name but that has an item: `absent`. The same for all of them if the message is gone.
4. **Load.** Take `pending` items, **oldest first**, in batches of 25 and within the Phase 1 cycle budget. If the account already has the content key, the message is linked without a download, and a former location becomes visible again. One transaction writes message, location, flags, item state, digest entry and triage job.
5. **Publish removals.** An `absent` item gets `removed_at`, unless the same message is `check` or `pending` in another mailbox of the account. A move between tracked mailboxes, there or back, is thus never hidden in between, whichever folder was read first. A missing mailbox does not hold back removals in others.

Steps 3 to 5 run in every cycle, also while a listing is not complete, except that backfill of a first listing waits (below). Items that cannot be settled do not hold back intake.

**First listing.** `begin` fixes the change point before the listing, so mail that arrives meanwhile is seen twice rather than never. The listing covers 14 days. Mail received at or after `serverTime` (`live_after` of the epoch) is `live`; the rest is `backfill` with no model call and no notification. Live mail is always taken, and known live mail is loaded even while the listing is still running. Backfill waits for the end of the listing. Then the newest 500 are taken, by `position` or receive time from the stored rows, so a crash only repeats the choice. `listing` becomes `done` when it is finished:
- Where the listing gave receive times (Graph), they decide, and all other backfill becomes `skipped`.
- Where it gave only ids, newest first (Gmail), states are read in the order of `position`. When 500 messages are confirmed as backfill, the ids *after* the last of them, which are older, become `skipped`. An id before it whose state could not be read stays `check` and follows the rules for failures.

A `skipped` item stays skipped when its state changes and in later listings, unless it is seen in another tracked mailbox, where the window rule decides.

**Window rule.** An unknown message older than the epoch's `since` is ignored, for example when an old message is only marked as read, unless the account already has it. This includes an old message that the user moves into the mailbox (documented). An unknown message inside the window is loaded; it is `live` if received at or after `live_after`.

**Expired cursor.** `cursor_expired` calls `begin` again and starts the next listing.
- Its `since` is the earliest of 14 days ago, the oldest visible message of the mailbox, and 24 hours before the mailbox's last success. Items that are `check` stay so, whatever their age, and every `pending` one becomes `check`: it may have left the mailbox, so its state is read again before it is loaded. There is no limit of 500.
- `live_after` becomes 24 hours before the mailbox's last success, as in Phase 1.
- If the first listing never became `done`, the new one is again a first listing, with its limit.
- Until the mailbox has had its first success, the original `since` and `live_after` stay.
- Known messages are neither downloaded nor notified again.
- At most one new listing per mailbox and cycle; a second expiry is an account failure with backoff.

**Endless feeds.** A cursor that this process already used in the same listing or run of changes counts as expired. One run, meaning one `sync --once` or one poll of the daemon, starts no further cycle for a feed account after 30 minutes. The cursor is kept, triage and deliveries follow, and the next run continues.

**Mailbox success** is the time of the last cycle in which the mailbox's changes were read to the end and `listing` was `done`.

**Failures of one message.** A failed `state` or `source` of one item does not stop the others. Items that failed before are tried last and one at a time. Login problems and limits (401, 403, 429) end the cycle and never count. Any other failure, including a broken connection, counts for the item only if the same kind of request succeeded for another message in the same cycle. If there was none, the engine tries one stored message of the account and discards the answer. Without such proof nothing is counted, and the cycle ends with backoff after all its steps. Intake still runs in every cycle, so mail that arrives later is found and can be that proof. After the third counted failure an item that is not stored becomes a placeholder as in Phase 1, and a stored one is left as it is. A 404 is an answer and not a failure: the message is gone.

**Isolation.** As in Phase 1, there is no queue or slot between accounts. A missing mailbox marks only that mailbox.

**Normalization**

| | Gmail | Graph |
| --- | --- | --- |
| Content key | `gmail:<message id>` | `graph:<message id>` |
| Thread | `threadId` | `conversationId` |
| Read, flagged | no `UNREAD`; `STARRED` | `isRead`; `flag.flagStatus = flagged` |
| Received | `internalDate` | `receivedDateTime` |
| Source | `format=raw` | `/$value` |
| Mailboxes | tracked labels; none with `TRASH`, `SPAM` or `DRAFT` | `parentFolderId`; none with `isDraft` |

Bodies, attachments, authentication headers and security signals come from the same MIME parser as IMAP. For feed accounts the provider's thread id alone decides the thread.

### 6.5 Provider details

**Gmail.** `begin` reads the profile's `historyId`; the listing is `labelIds=<label>&q=after:<seconds>`, 500 ids a page, newest first. Changes come from `history.list` without a label filter, 100 records a page. The next start is the last page's `historyId`; a crash in the middle continues from the page token, and if that token is refused, from the stored start. `state` uses `format=minimal`; if a needed field is missing, it asks again with `format=full` and a `fields` mask of the needed fields. Label names are resolved by `labels.list`. `TRASH`, `SPAM` and `DRAFT` are refused as mailboxes. A local limiter counts the weights of section 3 and waits on the injected clock, so that an account stays under 5,000 units a minute.

**Graph.** Each folder uses `/me/mailFolders/{id}/messages/delta` with `$select`, `Prefer: odata.maxpagesize=100` and no filter. The first round is the listing, its `deltaLink` starts the changes. `state` reads the message by id with the same fields and `parentFolderId`. `INBOX` maps to the well-known name `inbox`; other paths are display names joined by `/`, or `id:<folder id>`.

A `nextLink` or `deltaLink` is used, unchanged, only if it has the origin of the configured Graph endpoint, no user info, and names this folder's delta: `/v1.0/me/mailFolders/{id}/messages/delta` or `/v1.0/me/mailFolders('{id}')/messages/delta`, fixed segments without regard to case, the decoded id exactly. Otherwise it is a `protocol_error` and no request is sent. In production the endpoint is the constant `https://graph.microsoft.com`.

If message ids turn out not to be immutable for an account, a move looks like one removal and one new message; content is downloaded again and a recent message may notify a second time.

**Large messages.** The source is cut at 5 MiB as in Phase 1. For Gmail the JSON answer is requested with only the `raw` field and decoded up to the cut.

**Requests.** All go through `HttpTransport`: `GET` for mail, `POST` only for the token and device endpoints, no redirects, bearer token only to the vendor's API host. A list of allowed method and path patterns per provider is a frozen contract and is checked on the fake servers' logs.

### 6.6 Rules

New match fields; all given fields must match, as before:

| Field | Matches |
| --- | --- |
| `from_name_contains` | Sender name, case-insensitive substring |
| `keywords_any` | 1 to 20 texts; any one in the subject or the body text, case-insensitive, like `body_contains` |
| `category` | The message's effective category |
| `security_codes_any` | Any of the listed signal codes |
| `list_key` | Exact list id, case-insensitive |
| `min_thread_severity` | An earlier message in the thread has a stored triage result of at least this severity |
| `thread_flagged` | A visible message in the thread is flagged by the user |
| `priority` | The sender's priority header: `high`, `normal`, `low` (section 8). Mail without one matches none |

New action: `digest_section`, the id of an existing section; an unknown one is `invalid_input`.

**Order.** First, rules without a `category` condition decide the user's category. The effective category is that one, else the model's, else the default. Then all rules are applied in position order for the other fields, and the first match that sets a field wins. A rule with a `category` condition cannot set `category`. "Earlier" means a lower receive time, then a lower id. Earlier mail without a result yet does not count; loading oldest first makes that rare, because triage follows the order of storage.

The same evaluation serves triage, the mute check before a delivery, `classify_and_summarize` and section resolution. After triage the stored category stands in for the model's, as in Phase 1. The subject record that all of them load gains sender name, priority, list id, thread severity and thread flag.

Existing rules keep their meaning. Defaults, the model's limits and the `high` cap do not change, and none of the new facts is sent to a model.

### 6.7 Digest catalog

- The user creates sections with an id, a title and a position. `none` is not allowed as an id.
- A subscription's section is its manual assignment, else the section that the rules give its newest visible list message (by receive time, then id, over all dates), else none. Every command and tool uses this one definition. It is resolved when read, so a rule change applies at once to old mail.
- `get_digest` and `list_subscriptions` gain `section` in each subscription and an optional `section` filter, where `none` selects unsorted ones and an unknown id is `not_found`. The filter applies before pagination.
- The digest is ordered by section position, then section id, unsorted last, then as before.
- New read-only tool `list_digest_sections`. It obeys `--account` like all others.
- A section used by a rule cannot be removed (`conflict`). Removing an assigned one unassigns its subscriptions.
- Titles are the user's own text and are not wrapped. List names stay wrapped.

### 6.8 Notifications and channels

**Identity.** The native channel is always stored as `native`. `MAILTRIX_NOTIFIER` selects only how it is shown. Dedup and cooldown therefore survive a change of that setting and the upgrade.

**Routing.** When a triage result is stored, one row is written per channel that is enabled, includes the account and accepts the severity. Only `important` and `urgent` notify, as before. Account problems go to every enabled channel that includes the account, whatever its minimum severity.

**Per channel:** dedup key, thread cooldown, storm window and summary, crash recovery, the claim of the next row and the time when the next one is due. The checks before delivery (muted, read, visible) are those of Phase 1.

**Changes while the daemon runs.** Each claim reads the channel's current settings, content level and ref. Loading the secret takes time, so a second transaction directly before the request authorizes it: the row is still `sending`, the ref and content level are unchanged, and every routing condition still holds (enabled, account, minimum severity). It writes the `channel.request` audit row. Otherwise nothing is sent, and the row is claimed again or suppressed. A change that is committed after this transaction does not recall that one attempt. The daemon finds new and changed channels with the same 5-second reload as accounts. A command that disables, removes or restricts a channel sets its waiting and interrupted rows for the affected accounts to `suppressed` / `obsolete` in its own transaction. A delivery that ends later changes only a row that is still `sending`. A new channel with an old id therefore never gets old mail.

`sync --once` delivers to all channels side by side and leaves rows that are not due yet.

**Outcomes for outbound channels.** The adapter decides, not the dispatcher's general timeout.

| Result | Action |
| --- | --- |
| Success as each service defines it | `sent` |
| No answer within 10 seconds after the request was written completely | Counted as sent, not repeated |
| No connection, broken connection or timeout before that; 5xx | Retry after 30, then 120 seconds |
| 429 | Retry after the longer of that and `Retry-After` or Telegram's `parameters.retry_after` |
| Other 3xx or 4xx, a service error code, or an address refused by the guard | `failed`, no retry (`channel_rejected`) |
| Keychain unavailable | Back to waiting for 60 seconds, not counted as an attempt |
| Secret missing | `failed`, no retry |

At most 3 attempts, plus the one repeat after a crash of Phase 1. The waiting time is stored in `not_before`, so a restart does not shorten it. The native channel keeps the short retries of Phase 1. A connection that breaks after the request was written can lead to a second delivery with the same id.

**Content.** `minimal` contains no text from mail, `metadata` adds sender and subject, `full` adds the summary. Section 8 has the exact texts. `channel add` and `channel update` accept `metadata` or `full` only together with `--account` or `--all-accounts` in the same command, so a channel that covers all accounts by default cannot silently be widened.

**Adapters**
- **Webhook:** `POST` JSON, optionally signed. Success is any 2xx.
- **Telegram:** fixed host, plain text without `parse_mode`, link previews off, at most 4096 characters, silent for `important`. `@` becomes `＠` and a `/` at the start of a word becomes `／`, so that mail cannot mention people or name commands. Success needs `ok: true`.
- **Feishu/Lark:** URL limited to the two hosts and the documented path; text message; optional signature; `<` and `>` replaced by full-width forms so that mail cannot mention everyone. Success needs `code: 0`.

**URL rules.** `https` only, no user info or fragment, at most 2048 characters, TLS 1.2 or newer with normal certificate checks, no redirects.

For the generic webhook, the target address must be public:
- A literal address in the URL is checked when the channel is added (`invalid_input`) and again before each connection, because Node does not call the lookup for it.
- A name is checked inside the socket's own lookup, on every address it returns, so a second DNS answer cannot bypass the check. One refused address fails the request.
- Refused: loopback, private, link-local, carrier-grade NAT, `0.0.0.0/8`, documentation, benchmarking, multicast and reserved IPv4; for IPv6 everything outside `2000::/3`, and `2001::/23`, `2001:db8::/32` and `2002::/16`. IPv4-mapped and NAT64 (`64:ff9b::/96`) forms are judged by the IPv4 address inside. Zone suffixes are refused.
- Exception: a *name* may resolve to `198.18.0.0/15`, because fake-IP proxies answer with it. A literal address in that range is refused.

`--allow-local-network` lifts the address check for that one channel and permits `http` for literal loopback addresses only. The generic webhook always connects directly and ignores proxy settings; the fixed hosts of Telegram and Feishu use them like model requests do.

**Secrets.** URLs, tokens and signing secrets are in the Keychain. The database holds the host for display. Errors and logs contain a channel id and a code, never a URL or an answer text.

### 6.9 CLI and MCP

New commands are listed in section 8. OAuth progress goes to stderr, so `--json` output stays clean. `account test` works for all providers and stores nothing except a refreshed bundle. `channel test` sends one fixed text with no mail content. `doctor` keeps its check of every stored credential, now through the preflight and including bundles and channels, and also reports the lock state, the backup and each channel's last result. A last result of `failed` is a failed check; the backup is not. The refusal of secrets as arguments also recognizes `--client-secret`, `--bot-token`, `--signing-secret` and `--webhook-url`.

## 7. Invariants

Phase 1 invariants I-1 to I-10 stay. I-4 and I-5 speak of UIDs and complete searches and apply to IMAP; I-14 and I-15 take their place for feed accounts. I-9 now holds per channel, with the exception named in 6.8. New ones:

| ID | Invariant | Guard |
| --- | --- | --- |
| I-11 | No code path starts a Keychain item command on a keychain not known to be unlocked | Single private function for item commands behind the preflight; recording wrapper in tests |
| I-12 | A bearer token goes only to its vendor's fixed host; a client secret or refresh token only to the token endpoint | Fixed hosts; link validation; request log checks |
| I-13 | No request can change a mailbox | No mutating port method; scope check; allowlist checked on the wire |
| I-14 | A cursor is stored only together with the items it covers, and an item is settled only by a state read, a complete listing item or a placeholder | One transaction; crash injection |
| I-15 | Expiry, limits and errors never hide mail | A new listing changes no location by itself; a removal only after the message's current state was read |
| I-16 | A refresh never overwrites a newer login | Generation and ref comparison in the swap |
| I-17 | A channel gets only what its content level and accounts allow | Checked in the transaction directly before each attempt |

## 8. Frozen contracts

**Provider kinds:** `imap`, `gmail`, `outlook`. **Tenants:** `common` (default), `consumers`, `organizations`, a tenant UUID or a domain name (letters, digits, hyphens and dots, at least one dot, at most 253 characters).

**OAuth**

| | Google | Microsoft |
| --- | --- | --- |
| Requested scope | `https://www.googleapis.com/auth/gmail.readonly` | `https://graph.microsoft.com/Mail.Read offline_access` |
| Also accepted in an answer | `openid`, `email`, `profile`, `https://www.googleapis.com/auth/userinfo.email`, `…/userinfo.profile` | `offline_access`, `openid`, `email`, `profile`, `User.Read` |
| Authorization, both | `response_type=code`, `client_id`, `redirect_uri`, `scope`, `state`, `code_challenge`, `code_challenge_method=S256`, `login_hint=<address>` | same |
| Authorization, own | `access_type=offline`, `prompt=consent` | `response_mode=query`, `prompt=select_account` |
| Code exchange, form body | `grant_type=authorization_code`, `code`, `redirect_uri`, `client_id`, `code_verifier`, `client_secret` if set | the same without a secret, plus `scope` |
| Refresh, form body | `grant_type=refresh_token`, `refresh_token`, `client_id`, `client_secret` if set | the same without a secret, plus `scope` |

Hosts for the device-code address, `https` without port or user info: `microsoft.com`, `www.microsoft.com`, `login.microsoftonline.com`, `login.microsoft.com`.

**New error codes:** `rate_limited` (retryable), `cursor_expired` (internal, never shown as an account's error), `oauth_failed`, `oauth_scope_missing` (also for scopes that are not allowed), `channel_rejected`. A declined login is `oauth_failed`, an expired wait is `timeout`.

**New limits:** bundle 16 KiB; part 1024 bytes; refresh margin 5 minutes; loopback wait 5 minutes, device code 15 minutes; 50 pages per mailbox and cycle; 30 minutes per run of a feed account; Gmail 5,000 units a minute; `Retry-After` cap 24 hours; channel timeout 10 seconds, 3 attempts, 30 and 120 seconds, 60 seconds for an unavailable keychain; URL 2048 characters; 20 keywords of 200 characters; 100 sections; backup 14 days.

**Allowed requests**

| Provider | Requests |
| --- | --- |
| Gmail | `GET /gmail/v1/users/me/` + `profile`, `labels`, `history`, `messages`, `messages/{id}` |
| Graph | `GET /v1.0/me/` + `mailFolders`, `mailFolders/{id}`, `mailFolders/{id}/childFolders`, `mailFolders/{id}/messages/delta` or `mailFolders('{id}')/messages/delta`, `messages/{id}`, `messages/{id}/$value` |
| Login | `POST` to the token endpoint of each provider and to Microsoft's `devicecode` |

Fixed path segments are compared without regard to case. The link check of 6.5 and the check of the request logs use the same matcher.

**Priority header.** The first header with a known value decides: `Importance` (`high`, `normal`, `low`), then `X-Priority` (1 or 2 `high`, 3 `normal`, 4 or 5 `low`, text after the digit ignored), then `Priority` (`urgent` `high`, `normal`, `non-urgent` `low`). Otherwise the value is null.

**Notification text**

| Content | Title | Body |
| --- | --- | --- |
| `minimal` | `Mailtrix: <account label>` | `New urgent mail` or `New important mail` |
| `metadata` | As in Phase 1: warning prefix and sender | The subject, or `(no subject)` |
| `full` | As in Phase 1 | As in Phase 1: subject and summary |

Storm summaries and account problems are the same at every level. Telegram and Feishu send title, line break, body.

**Webhook request.** Body: `version` (number 1), `id` (string, the same for every attempt), `kind` (`message`, `storm`, `system`), `severity`, `account_id`, `account_label`, `title`, `body`, `created_at` (epoch milliseconds). `channel test` uses kind `system` and account fields null. Headers: `X-Mailtrix-Id` (equal to `id`), `X-Mailtrix-Timestamp` (Unix seconds of the attempt), and with a signing secret `X-Mailtrix-Signature: v1=<hex HMAC-SHA256>` with the secret as key over the timestamp, a dot and the exact body bytes.

**Telegram request.** `POST /bot<token>/sendMessage`, JSON: `chat_id`, `text`, `link_preview_options: {"is_disabled": true}`, `disable_notification` (true unless `urgent`), and `message_thread_id` with `--topic-id`.

**Feishu/Lark request.** JSON: `msg_type: "text"`, `content: {"text": …}`, and with a signing secret `timestamp` (Unix seconds as a string) and `sign`: Base64 of HMAC-SHA256 with the key `<timestamp>\n<secret>` over an empty message.

**`list_digest_sections`.** Input: optional `account_id`. Result: `sections`, ordered by position and id, each with `id`, `title`, `position`, `subscription_count`, `unread_count`, including empty ones; and `unsorted` with the two counts. `subscription_count` is the number that `list_subscriptions` returns for that filter over all pages; `unread_count` is the number of visible unread list messages in them. In other results `section` is `{id, title}` or null.

**CLI additions**

```
account add --provider gmail --id <id> --address <email> --client-id <id> [--client-secret-stdin | --no-client-secret]
            [--no-browser] [common account options]
account add --provider outlook --id <id> --address <email> --client-id <id> [--tenant <tenant>]
            [--device-code | --no-browser] [common account options]
account reauth <id> [--device-code | --no-browser] [--client-secret-stdin | --no-client-secret]

channel add --id <id> --kind webhook|telegram|feishu [--chat-id <id>] [--topic-id <n>]
            [--min-severity important|urgent] [--content minimal|metadata|full]
            [--account <id>... | --all-accounts] [--allow-local-network] [--secrets-stdin]
channel update <id> [--min-severity <s>] [--content <c>] [--account <id>... | --all-accounts]
channel list | test <id> | enable <id> | disable <id> | remove <id>

section add --id <id> --title <text> [--position <n>]
section list | rename <id> <title> | remove <id> | assign <subscription-id> <section-id|none>
subscriptions [--account <id>] [--section <id|none>] [--limit <n>] [--cursor <c>]
digest [--date <yyyy-mm-dd>] [--account <id>] [--section <id|none>]
```

Without a client secret option there is a hidden prompt, for `reauth` only if none is stored. `--provider imap` is the default, so every Phase 1 command line keeps working. `--secrets-stdin` reads one JSON object: `{url, secret?}` for `webhook` and `feishu`, `{token}` for `telegram`. Without it there are hidden prompts. `native` is a reserved channel id that can be updated, enabled and disabled only. An IMAP option with an OAuth provider, or the reverse, is a usage error. `account set-password` on an OAuth account points to `reauth`.

**MCP.** Additive fields and the new tool as in 6.7. Existing inputs stay valid. `list_rules` shows the new fields.

### 8.1 Notes to the contract commit

These settle names and observable details that the sections above leave open. Types and comments in `src/domain/**`, `src/app/{services,engine,login,token-source}.ts`, `src/credentials/{keychain,redactor}.ts`, `src/app/http.ts` and `src/storage/database.ts` are part of the contract.

**Injection.** Vendor addresses are constants (`contracts/oauth.ts`). Tests replace only the `HttpTransport` (`http` of the services and the engine), and for the address guard the `lookup` of `createHttpTransport`. All requests to vendors and channels go through that transport.

**Time.** Everything scheduled uses the injected `Clock`: login waits and deadlines, device-code polls, token expiry, Gmail pacing, backoff, `Retry-After`, the 30-minute run limit, channel retries and the daily backup check. Real timers limit single requests only (`EngineTimings`; `channelTimeoutMs` for channels).

**Checkpoints.** `sync.before_commit` and `sync.after_commit` enclose every transaction of the feed engine, so a test can stop at the n-th one. A checkpoint that throws ends the engine as in Phase 1. `openDatabase` takes `OpenOptions` as its fourth argument; its checkpoint is synchronous.

**Keychain.** Items of a bundle are named `<ref>-0`, `<ref>-1`, … A single item keeps the plain ref. `CredentialStore.setParts` writes all parts of a bundle in one call.

**Notifications.** Dedup keys: `message:<message id>:<channel>`, `auth:<account>:<generation>:<channel>`, `storm:<account>:<window start>:<channel>`. `reason` of a `failed` row: `delivery_failed` (attempts used up), `crash_exhausted`, `channel_rejected`, `credential_missing`. A row that waits is `pending` with `not_before`.

**Audit.** `detail_json` of `channel.request` is `{"channel", "kind", "content", "notification"}` with the row id of the notification; `account_id` is set. `channel test` writes the row with `notification` null and no account. `credential.refreshed` and `credential.stored` carry `{"ref", "kind"}`. `digest.changed` covers adding, renaming, removing and assigning sections.

**Errors of the services.** An id that exists already is `conflict`; an unknown account, channel, section, subscription or profile is `not_found`; a wrong value, an operation that does not fit the kind of account or channel, and `TRASH`, `SPAM` or `DRAFT` as a Gmail mailbox are `invalid_input`; a label or folder that the vendor does not know is `mailbox_missing` (at sync and `accounts.test`, not when it is added). `channels.test` rejects with `channel_rejected` for a definite refusal and with the retryable code otherwise.

**Backup age** is the clock's time minus the modification time of the file.

**CLI.** The login URL or device code is a line of its own on stderr. `channel list --json` prints `{"channels": [{"id", "kind", "enabled", "min_severity", "content", "accounts", "host"}]}` with `accounts` null for all and `host` null where there is none. `section list` prints the result of `list_digest_sections`, `subscriptions` that of `list_subscriptions`. `account list` is unchanged.

## 9. Acceptance tests

Rules of P1 section 9 apply. All servers are local fakes. The 57 Phase 1 IDs stay and must pass; `CRED-04` is rewritten as in 6.1, `STORE-03` also triggers the new audit events, and `MCP-02` also forbids the new modules. No other Phase 1 integration test changes its meaning. The fake servers take the `Date` header from the test clock and return Graph links in the parenthesized form. `expectedTestIds` is the Phase 1 list plus the following.

**Keychain and bundles**
- `KEY-01` for a locked, missing or unreadable keychain and for a failing or slow probe, `get`, `set` and `delete` give `credential_unavailable` and start no item command; every item command follows its own preflight, so a lock between two commands stops the second; an unlocked one works; a daemon cycle recovers after the unlock without `auth_failed`
- `KEY-02` without a configured keychain every item command names the default keychain file
- `KEY-03` bundles from one byte to the limit round trip, one more byte is refused; a missing, swapped or foreign part is an error; a crash after any part leaves the old bundle usable and no orphan after recovery
- `KEY-04` canary scan: access and refresh tokens, client secret, code, verifier, device code, channel URL, bot token and signing secret are absent from arguments, files under the home, logs, errors, MCP output and model prompts, including servers that echo them

**Migration**
- `MIG-01` a populated Phase 1 database keeps every account, message, rule, notification and audit row, its search index and its sync cursor; `foreign_key_check` is clean; indexes, cascades and audit triggers still work; IMAP sync continues without a new download or notification; a waiting message and a waiting account notice are delivered once, and a recent delivery still counts for the cooldown
- `MIG-02` a failure in the middle rolls back; the backup is private, has the old version and can be used, also with two upgraders at once; a Phase 1 writer cannot commit between backup and upgrade; the backup survives the removal of an account that is not in it, goes before one that is, also with a crash between the two steps, and ends after 14 days; an account removed by a Phase 1 process that was open during the upgrade takes the backup with it at the next Phase 2 start
- `MIG-03` a running older daemon blocks the upgrade by the CLI; a daemon that starts during an upgrade does not use the database; a new daemon upgrades under its own lock; MCP reports `schema_not_ready` without changing or adding a file

**OAuth**
- `OAUTH-01` loopback login for both providers: exact authorization parameters, `S256`, redirect host, verifier at the token endpoint, a secret only for Google
- `OAUTH-02` wrong state, wrong host, wrong path, repeated parameters and foreign requests do not end the wait or appear in an answer; decline, timeout and abort close the port and store nothing
- `OAUTH-03` device code: pending, slow down, decline, expiry, unknown error, network error, deadline, and a verification address on a foreign host; the vendor's message is not shown
- `OAUTH-04` missing scope, each kind of scope outside the list in any spelling, missing refresh token and a different Gmail address store nothing; `reauth` with another mailbox is refused for both providers and changes nothing; each tenant form reaches the right URL and an invalid one is refused
- `OAUTH-05` many parallel callers cause one refresh; a rotated refresh token is stored; an answer without one keeps the old; running work continues
- `OAUTH-06` a refresh that ends after `reauth`, removal or another process's refresh changes nothing, whether it succeeded or failed; of two refreshes, one failing and one succeeding, the account works in either order and no notice remains; a `reauth` during which a refresh happens succeeds; a bundle retired while it is read is read again; a crash at each step leaves a usable login and no orphan
- `OAUTH-07` every permanent error gives `auth_failed`, one notice per channel and no further request; temporary errors back off and recover; one 401 refreshes once; `reauth` recovers and keeps mail and cursor

**Gmail**
- `GMAIL-01` first sync: window, limit, no notification or model call for old mail, mail arriving during the listing is live, a crash between any two steps gives the same result; a live message whose state cannot be read at first is not lost behind 500 older ones; ids already known through another tracked label do not change which 500 are taken
- `GMAIL-02` additions, deletion, also between the history page and the read, trash, spam, label removal and return, read and star changes, repeated and reordered history records, several history pages
- `GMAIL-03` a 404 for the cursor lists again without hiding, downloading again or notifying known mail, finds mail that arrived in the gap, also after three weeks with an empty mailbox and when the cursor expires with items not loaded yet, and finds what was deleted or moved in the gap; expiry during the first listing neither turns old mail into live mail nor loses live mail; a second expiry backs off; expiry right after the first listing keeps live mail live; a message that was not loaded yet and left the mailbox in the gap does not appear in it; expiry while the 500 are being chosen keeps the limit
- `GMAIL-04` 429, 403 with a rate reason and 5xx back off with `Retry-After`; pacing stays under the limit; a disabled API is `auth_failed`
- `GMAIL-05` threads, attachments, labels as mailboxes, oversized mail; a message whose state or source always fails, by status or by a broken connection, becomes a placeholder while other mail arrives, also when it was the only message at first; an outage of all sources creates none

**Graph**
- `GRAPH-01` first sync over several pages with the cases of `GMAIL-01`, the newest message on the last page, more than 500 live messages, and a change to a skipped message; the immutable-id header is on every request
- `GRAPH-02` read and flag changes with partial items; the same id as removed and present on different pages, with a crash between them; deletion; move between tracked folders and back, in both reading orders and across an expired cursor, with a crash at each step, without a hidden moment or second notification; move to an untracked folder; a missing folder does not hold back removals; drafts
- `GRAPH-03` 410 and `syncStateNotFound` rebuild with the cases of `GMAIL-03`; a message that always fails, as in `GMAIL-05`
- `GRAPH-04` a `nextLink` or `deltaLink` to another host, port, scheme, folder or path gets no request and no token; both documented path forms work; links that repeat, directly or in a circle, and a listing or a change feed that never ends do not stop live mail already found, triage, deliveries or `sync --once`
- `GRAPH-05` `Retry-After` in both forms; a folder that is missing, renamed or replaced; nested folders

**All providers**
- `PROV-01` an enterprise IMAP account, one with the iCloud preset's settings (except for the address of the fake server), a Gmail and a Graph account with the same mail give the same MCP and CLI rows apart from ids and account
- `PROV-02` one hanging, one rate-limited and one revoked OAuth account do not delay healthy Gmail, Graph and IMAP accounts
- `PROV-03` over all provider tests, every request is on the allowlist and every token went only to its host
- `PROV-04` hostile mail through Gmail and Graph stays inside the boundary and yields the same security signals as through IMAP

**Rules, digest, channels**
- `RULE-01` every new field with matching and non-matching cases, combined with old ones
- `RULE-02` category order, refused combinations, a mute rule on a category that a model chose; the thread severity of a reply that arrives together with the earlier mail; Phase 1 rules give unchanged results
- `RULE-03` a sender's priority header alone changes nothing and never reaches a model
- `DIG-02` manual, rule-based and missing sections; the same section in the dated digest and the list; order with equal positions, filter, removal, conflict, unknown ids; a rule change applies to old mail
- `DIG-03` `list_digest_sections` and the `section` filter over MCP and CLI, with `--account` scoping and pagination
- `CHAN-01` routing by severity, account and state; one row per channel; the default configuration behaves like Phase 1; a change of `MAILTRIX_NOTIFIER` repeats nothing
- `CHAN-02` exact requests of the three adapters, signatures included, and each service's own success and error answers
- `CHAN-03` retries, both forms of a retry time, no connection, timeout after sending, permanent failure, unavailable keychain and restart while waiting; a hanging or waiting channel does not delay or wake the native one; `sync --once` serves all channels
- `CHAN-04` refused URLs and addresses: literal IPv4 and IPv6, names that resolve to a private address, change between lookups, mix public and private answers or use mapped or NAT64 forms; no connection is attempted; redirects are not followed; the opt-in is limited to its channel
- `CHAN-05` exact text per content level, no mail text at `minimal`; more content needs an account choice in the same command; hostile text cannot mention, format or add fields; storm and account notices per channel
- `CHAN-06` disabling, removing or restricting a channel or lowering its content or raising its minimum severity stops waiting deliveries and one that is claimed but not yet authorized; a new channel or account with an old id gets nothing from before

**CLI and end to end**
- `CLI-04` account, channel and section commands with exit codes; secrets as arguments are refused; Phase 1 command lines still work
- `E2E-02` an IMAP, a Gmail and a Graph account in one engine: new mail in each leads to a native and a webhook notification, a digest entry in its section and MCP visibility

## 10. Delivery plan

**First step, before any full test run:** the host rewrites `CRED-04`. Until that commit exists nobody runs the Phase 1 version, because it opens a dialog on the user's screen.

**Host contract commit:** `src/domain/**`, `src/storage/migrations/**`, compiling stubs for each new public entry point, the `CRED-04` rewrite and safe keychain helpers, and fakes in `test/support/**`: OAuth server (both providers), Gmail server, Graph server and channel server with request logs, fault injection and the test clock's `Date`, a scripted keychain probe, and a populated Phase 1 database fixture made by the Phase 1 migration. Stubs throw `not_implemented`.

| Owner | Paths |
| --- | --- |
| Blue | `src/**` except host-owned files, `test/unit/**` |
| Red | `test/integration/**` except the rewritten `CRED-04` |
| Host | the contract commit, `README.md`, this plan |

**Blue order**, each step green: Keychain and bundles → migration runner → OAuth and token source → feed engine and store → Gmail → Graph → rules and digest → channels → CLI and MCP.

New production files stay under about 500 lines.

**Host finish:** README (both app registrations, 7-day limit, tenants, sections, channel setup and privacy, upgrade, backup and rollback, known limits) and plan calibration.

**Closeout gate (Stage 3):** full `npm test` and `npm run build` on the final SHA; during that run, in a logged-in GUI session, `SecurityAgent` is sampled and never appears; multi-model review converged on the same SHA; the PR targets `main`. Smoke tests with real Google, Microsoft, Telegram and Feishu accounts need the user's credentials and are recorded as run or not run.

## 11. Risks and accepted limits

| Risk | Position |
| --- | --- |
| Keychain locks between a preflight and its command | A dialog is possible in that moment, see 6.1. Documented |
| JXA or the `SecKeychain` functions disappear from macOS | The probe fails closed: `credential_unavailable`, no dialog. `doctor` names the cause |
| Users must register their own OAuth apps | Needed for a restricted scope without a vendor-verified product. README steps |
| A first login with the wrong Microsoft account is not detected | `Mail.Read` cannot read the address. More scope would break the locked minimum. `reauth` does detect it |
| Gmail can join a mail to a thread by headers and subject that a sender copied | Same position as in Phase 1: it can trigger the cooldown or a thread rule of the user, and a higher severity still notifies |
| Each tracked Gmail label reads the account history separately | A few units per poll. Sharing it would couple the cursors of the labels |
| Graph ids may not be immutable for some accounts | Worst case is a second download and one repeated notification after a move |
| First Graph sync lists the whole folder | Metadata only, resumable per page. A filter would cut results at 5,000 |
| Old mail moved into a tracked Gmail label or Graph folder is not imported | The current state says that a message is in the mailbox, not whether it was there before. Importing all such mail would load old messages whenever one is marked as read. Documented |
| More than one section rule matches a subscription over time | The newest message decides. Manual assignment is stable |
| A webhook name may resolve to `198.18.0.0/15` | Reserved for benchmarks and used by fake-IP proxies. Blocking it would push those users to the much wider opt-in |
| A webhook may be delivered twice after a broken connection or crash | Same id both times, so a receiver can discard it |
| Messages sent to Telegram, Feishu or a webhook leave the machine | Off by default, `minimal` by default, explicit accounts for more, one audit row per attempt |

**Rollback.** Phase 1 code refuses a version 2 database without changing it. To go back:

1. Remove OAuth accounts and channels with the Phase 2 CLI, so that their Keychain items are deleted. This keeps the backup, because they are not in it.
2. Stop every Mailtrix process: the daemon, running commands and all MCP clients.
3. Delete `mailtrix.db`, `mailtrix.db-wal` and `mailtrix.db-shm` together, and rename `mailtrix.v1.backup.db` to `mailtrix.db`. A WAL file left over from the newer database would damage the restored one.
4. Start the Phase 1 version. IMAP accounts continue from the cursor of the backup and load what arrived since.

A password or model key changed after the upgrade is missing after a rollback, because the backup points to the old, deleted item. The account shows `credential_missing` until `account set-password`; a model profile must be added again. After 14 days, or after removing a Phase 1 account, there is no backup, and a rollback means a new setup. Mailboxes need no rollback, because they are never changed.
