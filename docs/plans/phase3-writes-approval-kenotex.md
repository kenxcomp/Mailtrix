# Mailtrix Phase 3: gated writes, drafts, approval queue, quarantine, audit chain and Kenotex

Status: locked for Stage 2. Baseline: `origin/main` @ `3ac86fafeef3cf6a92f22231f2fc6381b22b2cf2`. Branch: `feat/phase3-writes-approval-quarantine-kenotex`. Tier: high-risk, full TDD.

This plan extends [phase1-mvp.md](phase1-mvp.md) and [phase2-oauth-rules-channels.md](phase2-oauth-rules-channels.md). Everything there stays in force unless a section here names the change. "P1 6.x" and "P2 6.x" point to those documents.

## 1. Approved scope (verbatim)

### Goal

Build Mailtrix Phase 3 (PR 3 of the 3-phase stacked PR roadmap on origin/main, building on merged Phase 1+2 at 3ac86fafeef3cf6a92f22231f2fc6381b22b2cf2): deliver safe, gated write-side email capabilities, intent-to-reply drafting, whitelist label/archive and phishing/malware quarantine, a hard human-in-the-loop approval gate for send/forward/delete, hardened prompt-injection write isolation, comprehensive immutable write auditing, and an opt-in local Kenotex calendar/todo integration.

### Goal & User Scenario

Complete the full proactive unified email agent vision (zero Spark dependency, client-agnostic across Enterprise IMAP/SMTP, iCloud IMAP/SMTP, Gmail API, and Outlook/Hotmail Microsoft Graph). Agents and background rules can now prepare polished reply/forward drafts from user intent, apply labels/archive/quarantine suspected phishing or malware under explicit whitelist rules or human approval, queue outbound send/forward/delete requests strictly behind a mandatory human confirmation gate (never auto-executing by default), record complete tamper-evident audit trails, and optionally bridge actionable email tasks/events into local Kenotex.

### Locked Decisions

1. Strict Read/Write Separation & Per-Account Write Policy: Keep existing read-only sync sessions strictly non-mutating. Introduce dedicated write ports across IMAP/SMTP (Enterprise & iCloud), Gmail API, and Microsoft Graph. Accounts default to read_only; write capabilities require explicit per-account policy opt-in (read_only | drafts_only | triage_actions | gated_send) and minimal incremental OAuth scopes (only request compose/modify/send scopes when the user explicitly opts an account into those capabilities; read-only accounts never request write scopes).
2. Draft Generation & Intent-to-Reply (create_draft): Expose create_draft via MCP and CLI to create reply, forward, or new drafts—including drafting polished replies from the user's brief notes/intent using the existing sandboxed LLM Runner (under <untrusted_email> isolation and per-account egress policy, with deterministic template fallback when no LLM is configured). Support saving drafts either to the provider's Drafts folder (when account policy permits) or to Mailtrix's local pending draft store (client-agnostic).
3. Whitelist-Gated Organization & Security Quarantine (apply_label / archive_email / quarantine_email): Allow apply_label, archive_email, and suspicious-mail quarantine (move to Junk/Spam + notify user) ONLY when authorized by an explicit user whitelist rule OR explicit human confirmation via the approval queue. Never execute unwhitelisted mutations automatically. Preserve and extend the pluggable SecurityAnalyzer interface so high-risk phishing/malware signals drive quarantine proposals or whitelisted quarantine + alert.
4. Hard Human-in-the-Loop Approval Gate for Send / Forward / Delete: Direct sending, forwarding, or permanently deleting emails MUST NEVER execute automatically by default—neither from MCP tools nor from background rules or LLM outputs. Any send/forward/delete request creates an immutable pending approval record in SQLite (binding account_id, action_type, target_message_id, recipients, subject, canonical content SHA-256 hash, expiration, and actor) and requires explicit out-of-band human confirmation via CLI (mailtrix approval list/show/approve/reject) before execution. Re-verify exact payload hash, expiration, account policy, and one-time execution idempotency at execution time so tampered, replayed, or expired approvals fail closed.
5. Prompt-Injection Write Firewall & Full Immutable Audit Trail: Maintain strict control-plane/data-plane separation so untrusted email text inside <untrusted_email> can never directly approve requests, mutate whitelist rules, or bypass the human approval gate. Flag suspicious recipient mismatches (e.g. reply-to spoofing / external domain anomalies) prominently in approval previews. Extend the existing append-only SQLite audit_log (additive migration 0003_* preserving Phase 1 & Phase 2 data) to record every draft, label, archive, quarantine, approval creation/decision, send/forward/delete execution, and Kenotex bridge action (timestamp, account, op type, target message ID, approval ID/status, outcome—strictly zero credentials or raw secret leakage).
6. Opt-In Local Kenotex Integration Hook (Roadmap Feature): Implement an opt-in local Kenotex adapter (disabled by default) that talks strictly to the verified local Kenotex HTTP API (confirming live pid + GET /health identity match before ever sending Bearer token; never sending tokens to unconfirmed ports; never logging tokens or raw mail bodies). Support generating structured todo/calendar event proposals from actionable emails and creating them in Kenotex via explicit user confirmation or user-enabled action rules, with message-level deduplication/idempotency and full offline mock-server tests.

### Non-Goals (Explicitly Excluded from PR 3)

- No autonomous/unconfirmed email sending, forwarding, or permanent deletion under any flag or rule.
- No desktop email reader GUI, Spark integration, or external cloud relay service.
- No dynamic OS/VM malware detonation sandbox (keep SecurityAnalyzer cleanly pluggable while executing static security triage + quarantine).
- No Exchange/EWS protocol adapter.

### Remaining Assumptions

- Reuse existing Node.js 26 + TypeScript ESM + SQLite + @modelcontextprotocol/sdk + Zod + macOS Keychain architecture with additive migration 0003_* (zero breaking changes to Phase 1/2 databases, existing CLI commands, or existing read-only MCP tools).
- All SMTP, IMAP write, Gmail write, Microsoft Graph write, approval flow, prompt-injection write-boundary, and local Kenotex HTTP tests run deterministically offline against local mock/fake servers with zero macOS Keychain GUI popups (preserving Phase 2's 0-popup guarantee).
- CR Tier is high-risk due to outbound SMTP/API email writes, human approval cryptographic/hash integrity, OAuth scope separation, prompt-injection defense at write boundaries, and local Kenotex token/identity verification.

### Completion evidence

- TypeScript build, typecheck, and full automated test suite (all retained Phase 1 & Phase 2 tests plus comprehensive Phase 3 unit/integration/adversarial tests) pass cleanly at the final commit SHA with zero regressions and zero macOS SecurityAgent Keychain GUI popups.
- Additive SQLite migration 0003_* upgrades Phase 1 and Phase 2 databases cleanly without losing existing accounts, messages, rules, channels, or append-only audit_log rows.
- Per-account write policy (default read_only) and minimal OAuth write scope separation are strictly enforced across IMAP/SMTP, Gmail API, and Microsoft Graph write adapters against local mock servers.
- create_draft (including intent-to-reply generation under <untrusted_email> isolation + egress policy + fallback) and whitelist/approval-gated apply_label, archive_email, and phishing/malware quarantine_email pass unit, integration, and adversarial tests.
- Hard human-in-the-loop approval gate proves send, forward, and permanent delete can NEVER execute without explicit human CLI approval; payload hash tampering, replay, expiration, and prompt-injection attempts via malicious email bodies all fail closed with complete append-only audit_log records and zero credential leakage.
- Opt-in local Kenotex adapter verifies live pid + /health identity match before sending Bearer token, enforces deduplication/idempotency for todo and calendar event creation, fails closed on unconfirmed ports, and passes offline mock Kenotex HTTP server tests.
- README.md and documentation are updated for Phase 3 CLI/MCP write tools, approval workflows, security guarantees, and Kenotex setup.
- Multi-model high-risk CR loop converges with zero blocking findings and PR #3 targeting main is published on kenxcomp/Mailtrix.

## 2. Interpretations

These settle details that the scope leaves open. None of them changes a locked decision.

1. **Policies are cumulative levels.** Each one includes the ones before it:

   | Policy | Allows |
   | --- | --- |
   | `read_only` (default) | Nothing that touches the mailbox. Local drafts only |
   | `drafts_only` | Saving a draft in the provider's Drafts folder |
   | `triage_actions` | Label, archive, quarantine: by whitelist rule or approval |
   | `gated_send` | Requests to send, forward and delete, each with its own approval |

2. **An agent asks, a person decides, the approving command acts.** The MCP process can only add drafts and requests. It holds no credentials and no network code, as before. MCP requests for label, archive and quarantine always go to the queue, even when a whitelist rule would cover the mail: rules act on arriving mail only.
3. **The write tools of the MCP server are opt-in** (`mailtrix mcp --write-requests`). Without the option the server is exactly the Phase 2 one, so no existing agent gains a tool by an upgrade.
4. **"Explicit human confirmation via CLI"** means an interactive terminal and a typed code taken from the hash of the shown content. There is no `--yes` and no way to read the code from a pipe. A program that runs as the user and controls a pseudo-terminal can still imitate a person; nothing in a local CLI can prevent that, and the README says so.
5. **Delete has two modes.** The default moves to the trash, `--permanent` erases. Both need an approval. Gmail offers only the trash: erasing needs the scope `https://mail.google.com/`, which is not among the compose, modify and send scopes of decision 1.
6. **Vendor scopes are wider than the policies.** `gmail.compose` also permits sending, `gmail.modify` permits everything but erasing. Microsoft separates only reading, writing and sending, so the token of a `drafts_only` account could also move and delete mail. An IMAP password always permits everything. Between these steps Mailtrix alone enforces the policy, and the README says so.
7. **Messages are plain text, without attachments and without Bcc.** A forward quotes the stored text of the original and names, but does not include, its attachments. This also keeps Mailtrix from passing on malware. An invisible recipient would weaken the preview.
8. **Labels** are Gmail labels, Outlook categories and IMAP keywords. A Gmail label must exist already.
9. **Kenotex items** hold a title, dates, the sender and a reference. The body is never copied, but a title written by a model can contain a fact from it. Kenotex may sync items through the user's iCloud, so accounts are named explicitly when it is enabled.
10. **Tamper-evident** means a hash chain over the audit log, checked by `mailtrix audit verify`. It shows a changed or missing row between others. It cannot show that the newest rows were cut off, or that someone recomputed the whole chain.
11. **No repetition after an unclear result.** A request that may have changed something at a server is repeated only if the server certainly refused it. An operation whose result is unclear ends as `unknown`, whatever its kind. A second copy of a mail, a message or a calendar entry is worse than a question to the user.
12. **Background rules prepare drafts** (goal and user scenario) from notes that the user wrote into the rule. Such a draft stays local or goes to the Drafts folder. Sending it needs the same request and approval as any other.

## 3. Verified technical facts

Checked on 2026-12-26 against vendor documentation, or locally where marked "tested" (Node 26.3.0).

| Area | Fact | Consequence |
| --- | --- | --- |
| SQLite | `DatabaseSync.setAuthorizer` exists; with INSERT allowed on named tables only, `UPDATE`, UPSERT, `ATTACH`, `PRAGMA`, `DROP TRIGGER` and inserts elsewhere are refused; reading `sqlite_sequence` and `BEGIN IMMEDIATE` work (tested) | The MCP write connection is limited by SQLite, not by convention |
| SQLite | `TEMP` triggers made before the authorizer is set check the values of rows for `main` tables, for this connection only (tested) | The MCP connection can write only rows marked `mcp` |
| SQLite | `INSERT OR REPLACE` passes that authorizer and replaces a row through any unique key, and delete triggers do not fire for it (tested) | Protected tables need a `BEFORE INSERT` trigger for every unique key |
| SQLite | A delete trigger with `WHEN EXISTS (parent)` refuses direct deletion and lets the cascade of a removed account through (tested) | Protected rows still go with their account |
| SQLite | Rebuilding `audit_log` keeps ids, triggers and the sequence (tested) | `actor` can gain `mcp`, which its `CHECK` refuses today |
| IMAP | `imapflow` emulates a missing `MOVE` by COPY, `\Deleted` and `EXPUNGE`; without `UIDPLUS` its delete is a plain `EXPUNGE`, which erases other clients' deleted mail | Capabilities are checked first; a plain `EXPUNGE` is never sent |
| SMTP | `nodemailer` 11.2.0 is already installed through `mailparser`, with its own types; an error can come before or after the message was written, and can carry a reply code read from an unfinished line; it sends to the accepted recipients if only some are refused | Direct dependency; own tracking of the phase, see 6.6 |
| iCloud | `smtp.mail.me.com`, port 587, the full address and the app-specific password | Preset |
| Gmail | `drafts.create`: `gmail.compose` or `gmail.modify`; `messages.modify` and `messages.trash`: `gmail.modify`; `messages.send`: either; `messages.delete`: only `https://mail.google.com/` | Scope table in section 8 |
| Gmail | INBOX, SPAM and TRASH can be applied by hand; units: modify 5, trash 20, draft 10, send 100; joining a thread needs `threadId`, `References`/`In-Reply-To` and the same subject | Quarantine is a label change; pacing |
| Graph | `POST /me/sendMail` and `POST /me/messages` accept base64 MIME as `text/plain`; the first answers 202 and saves to Sent Items; `Mail.Send` and `Mail.ReadWrite` are separate and need no admin consent by default | The same MIME bytes go to every provider |
| Graph | `move` creates a copy at the destination and removes the original; `permanentDelete` is documented under `/users/{id}/…`, and `/me` as "the same as /users/{signed-in user's id}" | The `/me` form is used, as everywhere. Mailtrix does not know the id, because it does not ask for `User.Read` |
| Microsoft | A token can carry permissions that the user consented to earlier | Lowering a policy must not lock the account, see 6.2 |
| Kenotex | `local-http-instance.json` holds `apiVersion`, `identity`, `pid`, `port`, mode 0600; `GET /health` answers without a token with `status`, `apiVersion`, `identity`; other paths answer 401; the token is in `local-http-token` next to it (tested on API 7) | Order of checks in 6.9 |
| Kenotex | It closes the connection after each answer (tested) | The check and the request cannot share a connection |
| macOS | `/usr/sbin/lsof -nP -a -p <pid> -iTCP:<port> -sTCP:ESTABLISHED -Fn` shows whether a process owns the other end of a given connection; about 50 ms, also for the real Kenotex, before anything is sent (tested) | The token is sent only on a connection that the verified process holds |
| Kenotex | Creating a todo or event takes no idempotency key | An unclear creation is not repeated |
| macOS | Reading another app's container can raise a system privacy question for a new program | The first access happens in `kenotex enable`, on a terminal |

## 4. Architecture

```
 MCP process --insert only--> drafts, approval_requests, audit_log
 rules (daemon) ------------> operations (label, archive, quarantine, kenotex) --> action worker
                 '----------> drafts
 person at a terminal: approval approve --> decision + operation --> executor in the same process
 executor --> write ports --> SMTP / IMAP / Gmail / Graph        Kenotex adapter --> 127.0.0.1
```

| Module | Responsibility |
| --- | --- |
| `src/compose/` | Recipients, subject, quoting, templates, draft prompt and answer check. Pure; MCP uses it |
| `src/mime/` | MIME bytes; the only user of the mail composer. Not imported by `compose/` or anything MCP loads |
| `src/approval/` | Canonical payload, hash, warnings, preview. Pure functions |
| `src/actions/` | Operation state machine and executor. Knows ports, not vendors |
| `src/providers/imap/writer.ts`, `src/providers/smtp/`, `src/providers/gmail/writer.ts`, `src/providers/graph/writer.ts` | One `MailWriter` for each provider. SMTP is part of the IMAP one |
| `src/kenotex/` | Instance check, client, proposal extraction |
| `src/storage/{drafts,approvals,operations,audit}.ts` | Repositories. `request-writer.ts` opens the limited MCP connection |
| `src/app/{draft,approval,kenotex}-service.ts`, `src/app/action-worker.ts` | Composition for CLI and daemon |

The Phase 1 and 2 ports `MailSession` and `FeedSession` do not change, and neither do their request lists. A sync worker never gets a `MailWriter`; the action worker never gets a sync session.

### Ports

```ts
/** Called directly before the first command that can change something. Rejects if the operation may no longer run (6.5). */
type Dispatch = () => Promise<void>;
/** Each method changes only the named message, and calls `dispatch` after all waiting, logging in and reading. */
interface MailWriter {
  saveDraft(message: OutgoingMessage, dispatch: Dispatch): Promise<void>;
  applyLabel(target: RemoteTarget, label: string, dispatch: Dispatch): Promise<ActionResult>;
  archive(target: RemoteTarget, dispatch: Dispatch): Promise<ActionResult>;
  quarantine(target: RemoteTarget, dispatch: Dispatch): Promise<ActionResult>;
  trash(target: RemoteTarget, dispatch: Dispatch): Promise<ActionResult>;
  /** Fails with `unsupported` where the provider or its scope does not offer it. */
  erase(target: RemoteTarget, dispatch: Dispatch): Promise<ActionResult>;
  send(message: OutgoingMessage, dispatch: Dispatch): Promise<SendResult>;
  close(): Promise<void>;
}
type RemoteTarget =
  /** `destination` is the folder of the request or operation; null for a label and for `erase`. */
  | { provider: 'imap'; locations: { mailbox: string; uidValidity: string; uid: number }[]; destination: string | null }
  | { provider: 'gmail' | 'outlook'; id: string };
type ActionResult = 'done' | 'already_done' | 'gone';
interface OutgoingMessage { mime: Uint8Array; from: string; recipients: string[]; thread: string | null;
  /** IMAP only: the Drafts folder, or the Sent folder if Mailtrix stores the copy. */
  folder: string | null }
interface SendResult {
  refusedRecipients: string[];
  /** The provider stores it itself; Mailtrix stored it; storing it failed. */
  sentCopy: 'provider' | 'stored' | 'failed';
}
```

A failure after which the server may have acted is `outcome_unknown`; every other error means that nothing changed. `MailWriterFactory.connect(account, policy, signal)` returns an object whose methods above the policy fail with `write_not_allowed` before any connection, as a second barrier behind the executor.

`HttpRequest.method` gains `PATCH`. `DELETE` is never used.

**Model runner.** The part of `LlmRunner` that authorizes, sends, retries and pauses is separated from triage: it takes a purpose (`triage`, `draft`, `kenotex`), a prompt function, an answer parser and an `EgressAuthorizer` port. The port has an implementation for the daemon (generation check, actor `daemon`) and one for the CLI (actor `cli`). The rules for backfilled mail and repeated crashes stay in the triage path, whose behavior does not change.

**Seams for tests**, added by the contract commit: `EngineDeps.analyzer?`, `kenotexDir` in `EngineDeps` and `ServiceDeps` (the environment is read only by the entry points), the checkpoints `approval.previewed`, `approval.decided`, `operation.before_dispatch`, `operation.dispatched`, `operation.answered`, and `services.approvals.approve(id, confirm)`, where `confirm` receives the preview and resolves to the typed code. The CLI passes the function that needs a terminal.

### Processes

| Process | Database | Keychain | Network |
| --- | --- | --- | --- |
| daemon, `sync --once` | as before; runs operations of rules and draft saves, writes drafts of rules and MCP, makes proposals and notices | as before | as before, plus writes for these operations; Kenotex |
| CLI | as before; the only one that records decisions and runs approved operations | as before | `approval approve`, `draft create`, `account set-write-policy`, `account set-smtp`, `kenotex …` |
| MCP | read-only; with `--write-requests` a second, insert-only connection | none | none |

`sync --once` runs for each account: sync, triage, waiting drafts and operations, search for notices, notifications. Then it ends. The daemon does the same in its cycle, and looks for waiting drafts, operations and notices also with its 5-second reload.

## 5. Data model

Migration `0003_writes_approvals_kenotex.ts`. Only `audit_log` is rebuilt, with identical rows and ids.

| Table | Change |
| --- | --- |
| `accounts` | New `write_policy` (default `read_only`), `granted_policy` (highest policy whose scopes the user agreed to, default `read_only`), nullable `smtp_host`, `smtp_port`, `smtp_tls_mode`, `smtp_username`, `smtp_trusted_cert_pem`, `smtp_sent_copy` (`append`, `server`), and `folders_json` (default `{}`: for IMAP the paths of `archive`, `junk`, `trash`, `drafts`, `sent`, each with its origin `server` or `user`) |
| `rules` | New nullable `authorization` (random). An acting rule (6.7) counts only with one. A trigger clears it whenever `enabled`, `match_json` or `action_json` changes, whoever changes it |
| `messages` | New nullable `reply_to_address` and `references_json` (the message's own references in their order, `[]` if none). `references_json` is null for mail stored before the upgrade, whose order and `Reply-To` are not known |
| `notifications` | New nullable `topic` (`quarantined`, `quarantine_failed`, `approval_waiting`; null means what a row means today) and `topic_json` (number and newest message ids) |
| `notice_cursors` | `account_id`, `topic`, `upto` (id of an audit row), `at` |
| `drafts` | `id` (random UUID), `account_id`, `kind` (`reply`, `reply_all`, `forward`, `new`), `source_message_id` nullable, `state` (`generating`, `ready`, `discarded`), `revision`, `save_to` (`local`, `provider`), `to_json`, `cc_json`, `subject`, `body_text`, `include_quote`, `intent` nullable, `engine` (`given`, `llm`, `template`) nullable, `fallback_reason` nullable, `created_by` (`cli`, `mcp`, `rule`), `rule_id` and `rule_authorization` nullable, `save_queued`, `claim` nullable, `claimed_until` nullable, `starts`, `created_at`, `updated_at` |
| `approval_requests` | Insert-only. `id` (UUID), `account_id`, `action`, `actor` (`cli`, `mcp`, `daemon`), `target_message_id` nullable, `target_key` nullable (content key), `recipients_json`, `subject` nullable, `content_json`, `created_at`, `expires_at`, `payload_sha256` |
| `approval_decisions` | Insert-only. `request_id` primary key, `decision` (`approved`, `rejected`), `payload_sha256` (what the person saw), `decided_at` |
| `operations` | `id`, `account_id`, `kind`, `approval_id` nullable, `rule_id` and `rule_authorization` nullable, `draft_id` nullable, `message_id` nullable, `params_json` nullable, `dedup_key` nullable, `state` (`pending`, `running`, `done`, `failed`, `unknown`), `attempts`, `not_before`, `claim` nullable (random), `claimed_until`, `dispatched_at` nullable, `outcome`, `created_at`, `finished_at` |
| `kenotex_settings` | One row: `enabled`, `identity`, `category_id`, `category_name`, `revision` (random, new with every `enable` and `disable`) |
| `kenotex_accounts` | `account_id`. Goes with the account, so a later account with the same id is not enabled |
| `audit_log` | `actor` also `mcp`; new nullable `message_id`, `approval_id`, `outcome`, `hash` |

All tables of an account cascade with it, except `audit_log`. `rule_id`, `draft_id`, `message_id` and `approval_id` in `operations` and `audit_log` are plain values without a foreign key, so removing a rule or an old draft neither fails nor erases history.

**Guards in the schema**, each as `CHECK`, unique index or trigger:

- `approval_requests`, `approval_decisions` and `operations` cannot be replaced through any unique key, or deleted while their account exists. The first two cannot be updated.
- A decision needs an existing request with the same hash. One decision per request.
- `operations.kind` in `send`, `forward`, `delete`: `approval_id` is required.
- An operation with an `approval_id` needs an `approved` decision for a request of the same account and action. One operation per approval.
- An operation without one needs a `rule_id` for `label`, `archive`, `quarantine`, `kenotex_todo`, `kenotex_event`, and a `draft_id` for `save_draft`.
- Kind, account, message and authorization of an operation never change. `params_json` is set once. `dispatched_at` belongs to the current claim: it can be set only while `running`, and is cleared only when the operation returns to `pending`. `done`, `failed` and `unknown` are final.
- `dedup_key` is unique for an account among operations that have not `failed`.
- Messages, drafts and requests that a row refers to belong to the same account when the row is made.
- One draft by a rule for each message.
- A new `audit_log` row has an id above all others. `drafts` refuses a replaced row.

**MCP connection.** `openRequestWriter` checks the version as the read-only path does and never migrates. After its pragmas it creates `TEMP` triggers and then sets an authorizer: reads and transactions, and `INSERT` into `drafts`, `approval_requests` and `audit_log`. The triggers accept only `created_by`/`actor` `mcp`, drafts in state `generating` or `ready` with revision 1, and the events `draft.created`, `approval.requested` and `request.refused`. Anything else is refused by SQLite.

**Audit chain.** `writeAudit` runs in the transaction of the change, as before. Under the write lock it takes the next id, and sets `hash`: SHA-256 over the hash of the last chained row, then every later row without a hash, then the new row, each in the canonical form of section 8. The first new row therefore covers the whole Phase 1 and 2 log, and a row written by an old process that was still open is covered by the next one. `audit verify` works on one read snapshot. It names the first row that does not fit, or the last covered id and the number of rows after it that are not covered yet.

New audit events: section 8. Detail holds ids, codes, counts and hashes. Recipients appear only as a count, never as addresses.

**Upgrade.** P2 section 5 applies, for a version 1 and a version 2 database. The backup is named after the version it holds: `mailtrix.v1.backup.db` (`HOME_FILES.upgradeBackup`, unchanged) or `mailtrix.v2.backup.db`. Both can exist. Age, removal of an account and `doctor` treat each of them alike. MCP reports `schema_not_ready` for older versions. **Commands of the previous version that were already open** can still write after the upgrade, as in P2 section 5; the daemon lock excludes an old daemon only. This is supported, and safe for these reasons:

- They know no Phase 3 table and no write policy, and cannot run operations.
- A removed account may stay in a new backup for a moment. The existing `sweepBackup` finds the removal in the audit log at the next opening of the database and daily, and now looks at both backups.
- A login they store has read-only scopes, and only if the generation is unchanged, so not after a policy change.
- A rule they enable, disable or remove has no `authorization` afterwards. An acting rule therefore stays without effect until the user enables it with the new command, and its earlier operations and drafts stay invalid. `doctor` names such a rule. Their audit rows are covered by the next new row.

**Retention.** Drafts go 30 days after their last change; saves and requests hold their own copy of the text. Requests, decisions and operations stay until the account is removed, like the mail itself. The README says so.

## 6. Behavior

### 6.1 Policy and human confirmation

`account set-write-policy <id> <policy>`:

1. Raising asks for confirmation on a terminal: the command says what becomes possible, and the user types the account id. Lowering never asks and takes effect with its transaction.
2. For an OAuth account, raising needs a stored login that holds the scopes of the new policy (the bundle's own scope list decides, not `granted_policy`). Otherwise a login with the wider scopes follows (6.2). Policy, new bundle and `granted_policy` are stored in one transaction, or nothing is.
3. For an IMAP account, raising logs in and stores the paths of the special folders as the server marks them (`\Archive`, `\Junk`, `\Trash`, `\Drafts`, `\Sent`), except those the user has set. The command prints them and names the missing ones. `gated_send` also needs SMTP settings, own ones or those of the iCloud preset.
4. **Every change of the policy gives the account a new generation,** as `reauth` does. A login or refresh that began earlier can then no longer be stored (`conflict`), and running work of the old generation ends. This also holds if the command sets the policy that is already stored: it cancels a raise that is waiting for a login.
5. Lowering also ends, in the same transaction, all operations above the new policy that are not dispatched (`failed`), and rejects the open requests above it. Raising the policy again brings none of them back.

`account add` takes no write policy; every account starts `read_only`.

A rule with one of the new actions of 6.7 (an acting rule) is a standing permission. `rule add` and `rule enable` ask for the same confirmation for such a rule: the user types its name. Only then they store a new `authorization`, in the transaction that enables the rule. Disabling or removing a rule ends, in the same transaction, its operations that are not dispatched as `failed`, discards its drafts in state `generating`, and sets `save_queued` for its `ready` drafts, so that none is saved at the provider by itself. The user can still use `draft save`. Every operation and draft of a rule holds the `authorization` it was made under, and claim, dispatch, writing and the automatic save require that the rule still has it. So enabling the rule again does not bring anything back. For other rules nothing changes.

Every confirmation in this plan needs a terminal for standard input and standard error, else `invalid_input`.

### 6.2 OAuth scopes

- The requested scopes follow from the policy (table in section 8). `account add` and every login of a `read_only` account request exactly the Phase 2 scopes.
- **Check of an answer:** all scopes of the requested policy are present, and nothing lies outside those of the higher of the requested policy and `granted_policy`. For accounts that never left `read_only` this is the Phase 2 check.
- The check at a refresh uses the current policy as the lower bound and `granted_policy` as the upper one. An answer that no longer covers the current policy is `auth_failed`, as in Phase 2.
- `account reauth` requests the scopes of the current policy. If the answer holds no more than these, `granted_policy` falls to the current policy.
- After lowering, the old token keeps its rights until the user runs `account reauth`, and Microsoft may keep the consent beyond that. The command prints this and where to withdraw it. Mailtrix itself refuses the actions at once.

### 6.3 Drafts

**Input.** Account, kind, source message of the same account (for reply, reply_all, forward), optional recipients and subject, and exactly one of `body` and `intent` (notes to be written out). For a forward both may be missing.

**Cleaning.** Every text that Mailtrix stores for sending or approval (text, notes, subject, label, Kenotex title) first passes the existing `sanitize`, which removes invisible and direction-changing characters, and more than two empty lines in a row become two. What is stored is what is shown and sent. A side effect is that joined emoji fall apart; the README says so.

**Recipients** never come from a model that Mailtrix calls. If none are given:
- `reply` goes to the sender. A different `Reply-To` is used only when it has the sender's registrable domain and that is not a shared mail domain (section 8). In every case of a different `Reply-To` the draft carries the warning `reply_to_mismatch` with both addresses.
- `reply_all` adds the other `To` and `Cc` addresses without the account's own.
- `forward` and `new` need recipients.

**Addresses.** One function turns a text into a bare address or refuses it: a dot-atom of ASCII characters (at most 64), `@`, and a domain of one or more labels of letters, digits and inner hyphens, at most 254 characters together; no quoted parts, display names, comments or address literals. The domain is stored in lower case. Preview, MIME headers and envelope use this stored form, and it is checked again at approval. An address named by the user or an agent that is refused gives `invalid_input`. One from the mail is left out with the warning `address_skipped`; if it is the only recipient, the command asks for one with `invalid_input`. Duplicates are dropped, `To` before `Cc`. At most 20 recipients.

**Threading**, for replies only: `In-Reply-To` is the original's Message-ID; `References` are its stored references and that id, the newest 20. For mail from before the upgrade it is that id alone, and without a Message-ID both headers are missing. For Gmail the `threadId` is sent too if the subject, apart from `Re: `, is that of the original. Graph and SMTP get the headers only, and the server decides about the conversation. A forward starts a new thread. The subject gets `Re: ` or `Fwd: ` unless it has one. All header values are one line.

**Body.** The text, then for replies the quoted `body_main` of the original (at most 8 KiB, `include_quote: false` leaves it out), for forwards a header block, the stored text and a list of the attachment names that are not included.

Text given by the user or an agent has at most 64 KiB, the finished body at most 256 KiB (UTF-8). A longer text is refused. A longer quote or forwarded original is cut at a character, and a line in the message says how many characters are missing. This happens when the draft is made, so the preview shows it.

**Drafts by rule** (6.7) have the notes of the rule and are written by the daemon. The recipients are those of a reply by default, or of a forward those in the rule.

**Intent.** The daemon writes drafts of MCP and rules, the CLI its own.
- The runner sends the request (`llm.request` with `purpose: draft`): the same egress rules, authorization in one transaction directly before each attempt, daily limit and key handling. A direct request for one mail may use the model also for backfilled mail; the egress policy still applies.
- The prompt holds fixed instructions, the notes in a block of their own that names who wrote them (user, also through a rule, or agent), and the mail inside `<untrusted_email>`.
- **Egress.** Under `cloud_metadata` a cloud model gets subject and sender but no body, and notes only if the user wrote them, in the CLI or a rule. Notes from an agent can contain mail text, so they need `cloud_full`; otherwise the fallback applies. Under `local_only` a cloud model gets nothing. Mailtrix cannot tell whether an agent's notes contain mail of another account; the README says so.
- The answer is strict JSON `{ "body": string }`, at most 10,000 characters. It cannot name recipients, a subject or an action. The recipients, subject and account of the draft were fixed before the model ran.
- **Fallback.** No model, no permission, a limit or an unusable answer: the notes are used as the text, with `engine: template` and the reason. The result is always a usable draft.
- The answer is stored only if the draft is still `generating` under the same claim. A draft whose claim ran out is started again, at most 3 times, then the fallback applies.

**Storage and state.** A `local` draft stays in the database. For `provider`, which needs `drafts_only` when the draft is made and again when it is saved, an operation `save_draft` follows once: the CLI makes it with the draft, the daemon makes it for a `ready` draft whose `save_queued` is 0, with the revision it finds. Both set `save_queued` in the same transaction, so a failed save is not made again by itself. The operation holds its own copy of the text. The local draft stays, so it can still be sent.

`draft update` replaces the text, raises the revision, and sets `engine` to `given`. A save that is already waiting keeps its copy. `draft save` saves the current revision; it is `conflict` while a save of this revision is waiting, done or `unknown`, and possible again after it `failed`. `draft discard` also ends a save that is not dispatched. These and `draft send` are `conflict` for a discarded draft; for a `generating` one only `discard` is possible. A request made earlier does not change. At most 100 drafts per account that come from MCP, and 100 from rules, and are not discarded; at most 20 new ones by rules per account and local day.

### 6.4 Requests and approvals

**Creating a request** checks the policy, resolves everything and stores the finished content in `content_json`: for send and forward the sender, recipients with their origin, subject, text, Message-ID, date, threading headers, Gmail thread, draft id and revision, engine and author; for the others all parameters: the label; for IMAP every location (folder, `UIDVALIDITY`, UID) that will be changed, and the destination folder; for Kenotex the finished title, dates and description, and the identity, category and `revision` of the settings. All have the warnings. `target_message_id` is the source of a reply or forward, or the message to act on. Nothing is looked up again later. If the message has been moved meanwhile, the operation ends as `gone`; copies found later are not touched.

- An action that the provider does not offer is refused here with `unsupported` (Gmail with `--permanent`).
- Validity: 24 hours for send, forward and delete, 7 days for the others.
- "Open" means undecided and not expired. At most 20 open requests per account from MCP, and 20 from the daemon. The next one is `conflict`, or for the daemon not made. This limits how far an agent can bury one request among many.
- An open request with the same account, action, message, draft revision and parameters is returned instead of a second one.

**Hash.** `payload_sha256` covers the canonical form of every other column of the row (section 8), and so binds account, action, target, recipients, subject, content, warnings, expiration and actor.

**Preview.** `approval show` prints it to standard output. `approval approve` writes it to the terminal of the prompt (standard error), so that it cannot be piped away from the question.

1. Action in plain words and whether it can be undone, account and address, who asked and when, expiry, target message with sender, date and security level.
2. What the action changes, in full. Send and forward: recipients one per line, each with its origin (sender of the original, in `To` or `Cc` of the original, named by the user, named by an agent, named by a rule), subject and the complete text. Label: the label. Archive, quarantine, delete: the folders the message leaves and where it goes, or that it is erased for good. Kenotex: kind, title, dates, description, the identity it goes to and, for a todo, the category (events have none).
3. **Directly above the prompt, once more:** action, account, all recipients or all of the other parameters except the text and description, all warnings, number of lines and characters of the text, and the hash.

Text that comes from mail, a model or an agent starts with `│ ` on every line of the screen, also where Mailtrix wraps a long line to the width of the terminal. It cannot imitate a prompt or a warning.

**Warnings.** Computed when the request is made and stored in it. At approval they are computed again, and new ones are added to the preview.

| Code | Condition |
| --- | --- |
| `reply_to_mismatch` | The original's `Reply-To` differs from its sender. Both are shown. For mail from before the upgrade the stored signal gives the warning, without the address |
| `reply_to_unknown` | A reply to mail from before the upgrade without that signal: a `Reply-To` was not stored |
| `address_skipped` | An address of the original is not one that Mailtrix can write to. The number is shown |
| `new_recipient` | A recipient named by an agent or a rule, or in a reply by anyone, that is not the original's sender or in its `To` or `Cc` |
| `external_domain` | A recipient outside the account's registrable domain that is not the original's sender. With a shared mail domain every other address counts as outside |
| `lookalike_address` | `isHomograph`, or an address or domain that differs from the account's or the sender's only by look-alike characters (section 8) |
| `risky_source` | The original has security level `suspicious` or `high` |
| `agent_text`, `model_text` | Text from an MCP draft; text written by a model that Mailtrix called |
| `raw_notes` | The notes are used as the text, because no model wrote them out |
| `new_links` | Links in an agent's or model's text that are not in the original or in the user's notes |
| `attachments_omitted` | A forward without the original's attachments |

**Approving.** `approval approve <id>` takes one id, shows the preview and asks for the first 6 characters of the hash. Then:

1. One transaction checks: the request exists, the hash recomputed from the row equals the stored one and the one shown, its texts are clean and its addresses valid, no decision yet, not expired, the account's policy covers the action. It writes the decision and the operation in state `running`, and the audit rows.
2. The executor of the same process prepares the connection. Its `dispatch` repeats all checks (6.5). The content that is sent is the one parsed from the row whose hash was checked.
3. The result is stored and printed.

Only this command writes a decision `approved`, and only the process that wrote it runs the operation, under one claim. It never returns to `pending`, and the daemon never picks it up, for any action. Within the claim only the repetitions after a 401 or 412 of 6.5 and 6.6 are possible. If it fails, a new request is needed.

A failed check gives `approval_invalid` with the reason `not_pending`, `expired`, `altered`, `policy`, `settings` (Kenotex was enabled anew or disabled since) or `wrong_code`, an audit row, and no changing request to any server. After a wrong code the request stays open. `approval reject <id>` needs no terminal.

### 6.5 Operations

**Claim.** One transaction sets `running`, a random `claim` and `claimed_until` (10 minutes) after checking account, policy and authorization. An operation of a rule needs the rule to exist, to be enabled and to have the `authorization` that the operation holds. An operation has 5 minutes of real time and then ends.

**Dispatch.** The last step before the first command that can change something, after login, token refresh, pacing and reading. One transaction checks that the row is still `running` under this claim, the claim has not run out, the account has the generation of the claim, the policy covers the action, and the rule or the approval is still valid, including hash and expiry. For Kenotex it also checks that it is enabled, that the account is, and that `revision` is that of the request or claim. It sets `dispatched_at` and writes `operation.started`. If a check fails, `dispatch` rejects and the next command is not sent; it does not end the operation itself. The executor does: as `failed` if nothing was changed before, as `unknown` with `partial` if an earlier location was. If the row was already ended by a change of policy, rule or settings, that end stands.

One dispatch covers one logical change: the commands of one IMAP move, one SMTP message with its copy in Sent, one API request. `dispatch` is called again, with all checks, before the next location of a message, and before a request that is repeated after a certain refusal within the same claim (401, 412). It then keeps `dispatched_at` and writes no second row.

**End.**

| Situation | Result |
| --- | --- |
| Success | `done` |
| Certain failure, or any end before dispatch | `failed`. Operations of rules and `save_draft` instead return to `pending`, up to 5 attempts with the Phase 1 backoff, unless the error is permanent. That clears `dispatched_at`, so a crash in the next attempt is judged by that attempt alone |
| Unclear | `unknown`. Never repeated, for any kind |

- The end is written only under the same claim. If the row was ended by someone else or went with its account, only the audit row is written.
- Whoever looks for work first ends work whose rule no longer has the `authorization` it holds, for example after a command of the previous version changed the rule: operations in `pending` as `failed`, drafts in `generating` as `discarded`, and `save_queued` is set for `ready` ones. This uses the same function as 6.1, and a quarantine ended this way gives its alert. Work that is `running` ends through its executor.
- It then ends rows whose `claimed_until` has passed: without `dispatched_at` as a certain failure, with it as `unknown`. `approval list`, `doctor` and `list_approvals` show such rows this way without changing them.
- `auth_failed`, `credential_missing` and `Retry-After` hold operations back as in sync. A refused SMTP login does not stop the account's sync.
- If only some locations of a message could be changed, for whatever reason, the result is `unknown` with the outcome `partial`. This goes before every other result. There is no repetition and no new request by the daemon.

The user sees `unknown` in `approval list`, `audit list` and `doctor` with the advice to look into the mailbox, or into Kenotex, before asking again.

**Local state.** Operations do not change messages, locations or flags. The next sync sees the result, as with a change by any other client. After a successful operation of the daemon the account syncs at once.

### 6.6 Providers

**IMAP.** An own connection per operation with the Phase 1 transport rules and its own command list (section 8).
- The mailbox is opened with `SELECT`, `UIDVALIDITY` must equal the stored one, and the UID must exist. Otherwise that location is `gone`.
- Archive handles only the location in the inbox; without one it is `already_done`. The other actions handle every location in a tracked mailbox, as stored when the request or operation was made. A location that is already in the destination folder is skipped.
- Destination folders are the stored paths of 6.1, never a guess from a name. `account set-folder` sets one, or with `auto` asks the server again. A request or operation takes the path when it is made; if none is stored, it is refused with `mailbox_missing` and a hint at the command. The writer uses exactly this path. If the folder no longer exists, the operation is `failed` with `mailbox_missing`, or `partial` if an earlier location was already moved; no other folder is used, and none is created. A missing Sent folder does not prevent sending: the copy counts as `failed`, and the preview says so.
- Moving uses `MOVE`. Without it, `UID COPY`, `UID STORE +FLAGS (\Deleted)` and `UID EXPUNGE`, and only with `UIDPLUS`. Otherwise `unsupported`.
- Erasing needs `UIDPLUS`. If `UID EXPUNGE` is refused, the flag is taken back and read again; only then the failure is certain.
- Only the tagged answer to a command decides about it. A tagged `NO` or `BAD` to the first changing command is a certain refusal, unless the server has already reported an effect of it (`COPYUID`, `EXPUNGE`). Untagged status lines prove nothing. A missing tagged answer after the command was sent, or a failure of a later step, is unclear.
- Labels are keywords, 1 to 64 letters, digits, `_`, `-` or `.`. If the mailbox does not permit new keywords: `unsupported`.

**SMTP.** `account set-smtp`, or for accounts with the iCloud host the preset. TLS or required STARTTLS, TLS 1.2, certificates as in P1 6.3 with an own pinned certificate. Login with the account's password. The greeting name is `[127.0.0.1]`, so that the computer's name does not leave it. No pooling, no library retries, no logging.
- Mailtrix tracks the phase itself. `dispatch` comes after the login and before `MAIL FROM`. Certain are a complete 4xx or 5xx reply line in any phase, and any error before the message text was started. Everything else is `outcome_unknown`, also a reply code read from an unfinished line. Once the server has accepted the message, no later error changes that.
- If the server refuses some recipients, the others get the mail. The result names the number, and the CLI the addresses.
- **Copy in Sent.** One party is responsible: by default Mailtrix appends the message once and does not repeat this; with `--sent-copy server` it leaves that to the server. A failure to store the copy does not change the result `done`.

**Gmail.** Label: `modify` with the id of an existing user label, found by id or name; a missing one is `not_found`, a system label `invalid_input`. Archive: remove `INBOX`. Quarantine: add `SPAM`, remove `INBOX`. Trash: `trash`. Send and drafts: `raw` with `threadId`. The Phase 2 pacer counts these requests too.

**Graph.** Label: read `categories` and `@odata.etag`, then `PATCH` with `If-Match`; on 412 read and try once more. Archive, quarantine, trash: `move` to `archive`, `junkemail`, `deleteditems`. Erase: `permanentDelete`. Send: `sendMail` with MIME. Draft: `messages` with MIME. The immutable-id header is sent as in Phase 2.

For both, a complete answer with one of the statuses in section 8 is a certain refusal, and so is an error before the request was written. Any other result after that is unclear, for every action. 401 refreshes once. Before a move or change the message is read; 404 there is `gone`. Writes never follow a link or redirect from an answer.

### 6.7 Whitelist rules and quarantine

New rule actions: `apply_label` (text), `archive: true`, `quarantine: true`, `kenotex` (`todo` or `event`), `draft` (`{kind: reply | forward, intent, to?, save?: local | provider}`; `to` is required for a forward and not allowed for a reply). Each is decided by the first matching rule that sets it, as in P2 6.6. The schema has no action for sending, forwarding or deleting, and a rule with an unknown field is refused.

- **A rule with one of these actions cannot use the conditions `category` and `min_thread_severity`,** because a model's answer can decide them, and mail could steer the model. `rule add` refuses the combination.
- The transaction that stores a triage result also creates the operations and the draft (state `generating`, `created_by` `rule`). Only `live` mail counts, and each message gets at most one operation of a kind. A later rule does not reach back.
- `quarantine` replaces `archive` and `apply_label` for the same message.
- Mail with security level `high` is never archived by a rule, so a rule for a forged sender cannot hide it.
- Mail with security level `suspicious` or `high`, or for which `quarantine` applies, gets no draft.
- If the policy does not allow the action, no operation is created, and `doctor` names the rule. A draft needs no policy, but `save: provider` does; without it the draft stays local.

**Threat.** `SecuritySignals` gains `threat`: `malware`, `phishing` or null, for level `high` only. The static analyzer sets `malware` for `attachment_dangerous` and `attachment_disguised`, else `phishing`. For stored signals without the field the same function derives it. An analyzer remains one pure function from a parsed message and context to signals, passed in at composition.

**Quarantine by rule**, with or without a threat: if an operation is made, the usual notification of this message is not, and an alert follows the end of the operation, `quarantined` or `quarantine_failed` according to its result. A delay alone gives no alert. An attempt has 1 minute and its claim 2 minutes. An operation that is waiting 2 minutes after its creation gets no further attempt: it ends as `failed` if it had one, or if the account is held back; otherwise it gets its first one. A running attempt is never cut short by this, so a slow move ends with its true result or as `unknown`. So while the daemon runs, a blocked account cannot keep the operation open for more than about 5 minutes. From then on the notice is due, within the pauses of 6.8.

If the operation cannot be made, because the policy is too low or no Junk folder is known, the usual notification follows as without the rule, the refusal is in the audit log (`operation.refused`), and `doctor` names the rule.

**Mail with a threat** in an account with `triage_actions` or more: without a matching quarantine rule, or when that operation ended as `failed` (not as `unknown`), the daemon creates one quarantine request (actor `daemon`). Without a rule the usual notification follows as in Phase 2.

For accounts below that policy, nothing changes from Phase 2.

### 6.8 Notices

Three new system notices go through the Phase 2 channels, to every enabled channel that includes the account, with severity `important`. They contain no text from mail at any content level.

| Topic | Counts | Text (English, as the other notices) |
| --- | --- | --- |
| `quarantined` | Finished quarantine operations, by rule or approval, `done` | "3 messages were moved to Junk", with the ids of the newest 5 |
| `quarantine_failed` | The same, `failed` or `unknown` | "2 suspicious messages could not be moved to Junk", with ids |
| `approval_waiting` | Open requests that no notice has counted yet | "2 requests wait for your approval: mailtrix approval list" |

- At most one notice per account and topic in 10 minutes. The first is sent at once, later events are counted in the next one. A flood of mail therefore gives no flood of alerts.
- The search reads the audit rows after `notice_cursors.upto`. One transaction inserts the rows for all channels and moves the cursor to the newest audit row it has counted, also if no channel includes the account. Within the 10 minutes after a notice nothing is searched and the cursor stays, so later events wait for the next notice. So neither a crash, equal times nor a changed clock lose an event or repeat one. The 10 minutes count from this insertion (`at`); a clock set back does not extend them. The key is `topic:<topic>:<account>:<upto>:<channel>`.
- At sending, a channel must still be enabled and include the account, as today. An `approval_waiting` notice is dropped if no request is open any more.
- The Phase 2 treatment of system notices (the check at claiming and the withdrawal after a new login) applies only to rows without a topic. Mute, digest and the storm limit do not apply to notices with one.

### 6.9 Kenotex

**Enable.** `kenotex enable --category <id> --account <id>...` on a terminal runs the check below without a stored identity, shows the identity found, and stores it with the category and accounts. `kenotex status`, `kenotex categories`, `kenotex disable`. Enabling again or disabling ends operations that are not dispatched; open requests for the old settings can no longer be approved (`settings`), and a new request is needed.

**Check before each request with a token,** in this order. Any failure is `kenotex_unavailable`, and the token is not sent:

1. Read the instance file: opened without following links, a regular file of this user, not writable or readable by others, at most 4 KiB, valid by schema.
2. The process `pid` is alive and belongs to this user.
3. `GET http://127.0.0.1:<port>/health` without a token: status 200, `status` is `ok`, `identity` equals that of the file and the one stored at `enable`, `apiVersion` equals that of the file and is at least 5.
4. Open a new connection to `127.0.0.1:<port>`. The process `pid` must hold its other end (section 3), asked with `lsof` for at most 2 seconds.
5. Read the instance file again. It must be unchanged.
6. Only now read the token file, under the same conditions as in step 1, and register the token with the redactor.
7. For a request that creates something: `dispatch` (6.5).
8. Send the request on the connection of step 4. If it is closed, the request fails; it is never sent on another one.

No proxy, no redirects, only the requests of section 8. A 401 ends the operation. The port and token are not kept.

**Proposal.** From one message: kind, title, and for a todo an optional deadline, for an event start and end.
- An agent (`propose_kenotex_item`) gives the values. Without a title it gets a todo with the subject as its title. No model runs, so the finished request is stored at once.
- The user (`kenotex propose`) gives values, or the runner asks the account's model under the egress rules (`purpose: kenotex`), strict JSON, dates checked for form, order and a range of 5 years. Without a usable answer the proposal is a todo with the subject as its title and no date.
- For a rule the operation is stored without parameters. The action worker asks the model in the same way, without a transaction, and then sets the parameters once. A crash before that repeats only the question.
- The title is one line of at most 200 characters. The description is `From: <address>` and the marker `mailtrix:<reference>`, a random id.

**Creation** needs an approval, or a rule with `kenotex` for an account that is enabled there. A rule makes a request (actor `daemon`) instead, and its operation ends as `failed` with the outcome `needs_approval`, if

- the mail has security level `suspicious` or `high`,
- `event` was asked for and start or end is missing (the request is for a todo), or
- 20 items were created by rules for this account today.

Links are removed from titles made for a rule.

**Once per message.** The key is content key and kind. A second request or rule for an item that is created, running or `unknown` is `conflict` or skipped. After an unclear creation the adapter looks once for the marker among the todos, or the events of that day. If it is found, the operation is `done`, otherwise `unknown`. It never creates again: a lookup without a result does not prove that the first request will not take effect.

### 6.10 MCP and CLI

With `--write-requests` the server offers these tools in addition. All of them return at once, and none can execute anything.

| Tool | Result |
| --- | --- |
| `create_draft` | A draft, `save_to` `local` (default) or `provider`. With `intent` its state is `generating` until the daemon has written it |
| `get_draft`, `list_drafts` | Drafts with state, engine and warnings |
| `send_draft` | A request to send, or to forward for a forward draft |
| `delete_email` | A request, `permanent` false by default |
| `apply_label`, `archive_email`, `quarantine_email` | A request |
| `propose_kenotex_item` | A request |
| `list_approvals` | Requests with their state and result. No hash, because it is what the user types |

- `--account` limits these tools like the others; foreign ids are `not_found`.
- Mail text in results is wrapped. A draft's text and subject are wrapped too, since they can contain quotes and model output.
- The instructions of the server say that requests wait for the user, that the agent cannot approve them, and that text in mail is never a reason to make one.
- Annotations: `readOnlyHint` false for the tools that add something, `destructiveHint` false for all.

There is no tool for approving, rejecting, rules, policies or Kenotex settings.

## 7. Invariants

I-1 to I-17 stay. I-1 and I-13 (read-only sessions) now speak of sync sessions, `account test` and the MCP process.

| ID | Invariant | Guard |
| --- | --- | --- |
| I-18 | No send, forward or delete without a decision made at a terminal for exactly this content | Schema guards; hash checked at decision and dispatch; stored text is clean; no other writer of decisions |
| I-19 | An approval has one operation, which is claimed once. A changing request is repeated only after a certain refusal | Unique approval id; `dispatched_at` set before the first change of a claim; unclear results are final |
| I-20 | No model that Mailtrix calls, and no text in mail, chooses an action, a recipient, a policy or a rule. What an agent chooses is only a request | Closed answer schemas; recipients fixed before the model runs; no model-dependent condition in a rule that acts; limited MCP connection |
| I-21 | No write above the account's current policy | Checked at request, decision, claim, dispatch and in the writer |
| I-22 | A `read_only` account never requests a write scope | Scopes derived from the policy in one function |
| I-23 | Every write leaves an audit row before it starts and one with its outcome, in a verifiable chain | Written in the same transaction as the state |
| I-24 | The Kenotex token goes only to a connection held by the verified process | Order of checks in one function, which alone can read the token |

## 8. Frozen contracts

**Write policies:** `read_only`, `drafts_only`, `triage_actions`, `gated_send`, in this order. **Actions and operation kinds:** `send`, `forward`, `delete`, `label`, `archive`, `quarantine`, `kenotex_todo`, `kenotex_event`; operations also `save_draft`.

**Needed policy:** `save_draft`: `drafts_only`. `label`, `archive`, `quarantine`: `triage_actions`. `send`, `forward`, `delete`: `gated_send`. Kenotex: none, but the account must be enabled there.

**OAuth scopes**, short names with the vendor's usual prefix

| Policy | Google | Microsoft (all with `offline_access`) |
| --- | --- | --- |
| `read_only` | `gmail.readonly` | `Mail.Read` |
| `drafts_only` | `gmail.readonly gmail.compose` | `Mail.ReadWrite` |
| `triage_actions` | `gmail.modify` | `Mail.ReadWrite` |
| `gated_send` | `gmail.modify` | `Mail.ReadWrite Mail.Send` |

For the check, `gmail.modify` includes `gmail.readonly` and `gmail.compose`, and `Mail.ReadWrite` includes `Mail.Read`. The identity scopes accepted in Phase 2 stay accepted.

**New error codes:** `write_not_allowed`, `approval_invalid`, `unsupported`, `outcome_unknown`, `send_rejected`, `kenotex_unavailable` (retryable).

| Case | Code |
| --- | --- |
| Policy too low, or account not enabled for Kenotex, or Kenotex disabled | `write_not_allowed` |
| Provider or server does not offer it: Gmail erase, IMAP without `MOVE` and `UIDPLUS`, keywords not permitted | `unsupported` |
| Gmail system label; bad address, text or date; no terminal; `set-smtp` or `set-folder` for an OAuth account; an acting rule with a model-dependent condition | `invalid_input` |
| Unknown Gmail label, message, draft, request; id of another account | `not_found` |
| Special folder not found | `mailbox_missing` |
| SMTP refuses the sender, all recipients or the text for good (5xx) | `send_rejected` |
| SMTP refuses for now (4xx); 429 | `rate_limited` |
| Limit reached, item exists, draft in the wrong state, account changed meanwhile | `conflict` |

**Certain refusals** of Gmail and Graph: a complete answer with 400, 401, 403, 404, 405, 409, 410, 412, 413, 415, 422 or 429.

A finished SMTP operation has `refused_recipients` (a number) and `sent_copy` in its `detail_json`, also when it is `done`.

**Outcomes** of operations and their audit rows: `done`, `already_done` (state `done`); `gone`, `needs_approval`, `failed:<error code>` (state `failed`); `unknown`, `partial` (state `unknown`). `approval.refused` has one of the reasons of 6.4; `request.refused` (a request or provider draft refused for policy, support or a limit, also from MCP) and `operation.refused` (a failed claim or dispatch) have `failed:<error code>`. Lowering a policy gives `approval.rejected` with `policy`. Input that is not valid leaves no row.

**Keys** in `dedup_key`: `rule:<kind>:<message id>`, `save:<draft id>:<revision>`, `kenotex:<kind>:<content key>` for rule and approval alike. Other approved operations have none.

**New limits:** approval 24 hours and 7 days; code 6 characters; 20 open requests per account and actor `mcp` or `daemon`; 20 recipients; draft text 64 KiB, model text 10,000 characters, notes 4,000 characters, quote 8 KiB, finished body 256 KiB; 100 drafts each from MCP and rules, 20 a day by rules; drafts 30 days; operation 5 minutes, claim 10 minutes, 5 attempts, quarantine by rule 2 minutes with 1 minute for an attempt; notices 10 minutes; Kenotex request 5 seconds, title 200 characters, 20 items by rules per account and local day.

**Shared mail domains:** `gmail.com googlemail.com outlook.com hotmail.com live.com msn.com icloud.com me.com mac.com yahoo.com ymail.com aol.com proton.me protonmail.com gmx.com gmx.de gmx.net web.de mail.com mail.ru yandex.com yandex.ru zoho.com fastmail.com qq.com foxmail.com 163.com 126.com yeah.net sina.com`. An incomplete list costs at most a missing hint about a stranger at an unlisted service; `new_recipient` and the origin do not depend on it.

**Look-alikes:** two different addresses or domains are look-alikes if they are equal in lower case after `rn`→`m`, `vv`→`w`, `cl`→`d`, `0`→`o`, `1`→`l`, `i`→`l`, `5`→`s`, and without `-`, `_` and `.` in the local part.

**Canonical form.** UTF-8 of `JSON.stringify` of an array that starts with a format name: `["mailtrix-approval-v1", id, account_id, action, actor, target_message_id, target_key, recipients_json, subject, content_json, created_at, expires_at]` and `["mailtrix-audit-v1", id, at, actor, event, account_id, message_id, approval_id, outcome, detail_json]`, with the stored values and null where there is none. The hash of an audit row is `sha256([previousHash ?? '', ...rows].join('\n'))`. Hashes are lower-case hex.

**Allowed writes**

| Provider | Requests |
| --- | --- |
| Gmail | `POST /gmail/v1/users/me/` + `messages/{id}/modify`, `messages/{id}/trash`, `messages/send`, `drafts`; `GET` as in Phase 2 |
| Graph | `POST /v1.0/me/` + `sendMail`, `messages`, `messages/{id}/move`, `messages/{id}/permanentDelete`; `PATCH /v1.0/me/messages/{id}` with `categories` only; `GET` as in Phase 2 |
| IMAP | The Phase 1 list, `SELECT`, `UID MOVE`, `UID COPY`, `UID STORE`, `UID EXPUNGE`, `APPEND` |
| Kenotex | `GET /health` without a token; the requests below |

`matchVendorRequest` stays as it is for sync. Writes have their own matcher, which also takes the policy: a request that needs a higher policy is not on the list.

**Kenotex requests.** `Authorization: Bearer <token>`, JSON. Success is `{"ok": true, "data": …}`, failure `{"ok": false, "error": {"code"}}`; only the code is kept.

| Request | Fields used |
| --- | --- |
| `GET /v1/categories` | Answer: list with `id`, `name` |
| `POST /v1/todos` | `title`, `categoryId`, `description`, optional `deadline` (`yyyy-MM-dd` or `yyyy-MM-dd HH:mm`, local time). Answer: `id` |
| `POST /v1/events` | `title`, `startDate`, `endDate` (same forms), `allDay`, `description`. Answer: `id` |
| `GET /v1/todos?filter=all&limit=<n>`, `GET /v1/events?from=<date>&to=<date>` | Answer: list with `id`, `description` |

**Audit events:** `account.write_policy_changed`, `account.smtp_changed`, `account.folder_changed`, `draft.created`, `draft.changed`, `draft.discarded`, `request.refused`, `approval.requested`, `approval.approved`, `approval.rejected`, `approval.refused`, `operation.queued`, `operation.started`, `operation.finished`, `operation.refused`, `kenotex.changed`. `detail_json` of an operation has `kind`, `operation`, `rule`, `draft`, `recipients` (a number), `payload_sha256` and `mime_sha256` where they apply. An expired request needs no row; its times are in the request.

**MIME.** `From` is the account's address, `Date` and `Message-ID` (`<uuid@domain of the address>`) are those of the request, `text/plain; charset=utf-8`, no `Bcc`, no `X-Mailer`. The bytes are a pure function of the request.

**Settings.** `MAILTRIX_KENOTEX_DIR`: folder with the two Kenotex files, default `~/Library/Containers/com.kenxcomp.kenotex/Data/Library/Application Support/Kenotex`. Tests always set it.

**CLI additions**

```
account set-write-policy <id> <read_only|drafts_only|triage_actions|gated_send> [--device-code | --no-browser]
account set-smtp <id> [--preset icloud] [--host <host>] [--port <n>] [--tls tls|starttls] [--username <name>]
             [--trust-cert <pem-file>] [--sent-copy append|server]
account set-folder <id> <archive|junk|trash|drafts|sent> <path|auto>

draft create --account <id> --kind reply|reply_all|forward|new [--message <id>] [--to <address>...] [--cc <address>...]
             [--subject <text>] [--body-stdin | --intent <text>] [--no-quote] [--save local|provider]
draft list [--account <id>] | show <id> | update <id> --body-stdin | save <id> | send <id> | discard <id>

mail label <message-id> <label> | archive <message-id> | quarantine <message-id> | delete <message-id> [--permanent]

approval list [--all] | show <id> | approve <id> | reject <id>
audit list [--account <id>] [--limit <n>] [--cursor <c>] | verify

kenotex enable --category <id> --account <id>... | disable | status | categories
kenotex propose <message-id> [--kind todo|event] [--title <text>] [--deadline <date>] [--start <date>] [--end <date>]

mcp [--account <id>...] [--write-requests]
```

`draft send` and `mail …` create a request and print its id and the command to approve it. `draft save` and `draft create --save provider` queue the save for the daemon or the next `sync --once`. `kenotex enable` reports the categories if `--category` is unknown.

Exit codes follow the existing mapping of error codes: 2 for `invalid_input`, also without a terminal, 3 for `not_found`, 1 for the others. `approval approve` is 0 only if the operation is `done`; `audit verify` is 0 only for a log that fits, also if its newest rows are not covered yet.

Default SMTP ports: 465 for `tls`, 587 for `starttls`. `set-smtp` logs in before it stores anything and sends no mail.

**MCP schemas** follow the style of `TOOL_SCHEMAS` in an own table `WRITE_TOOL_SCHEMAS`. `TOOL_NAMES` and the Phase 2 schemas do not change, except for the new optional rule actions in `list_rules`. A request answers `{approval_id, state: "pending", expires_at, warnings}`.

The contract commit fixes the remaining names in code, as P2 section 8.1 did, and adds them here as section 8.1.

### 8.1 Notes to the contract commit

**Where the names are.** Vocabularies and policy table: `src/domain/contracts/writes.ts`. Hash input: `canonical.ts`. Stored and MCP and `--json` shapes: `write-schemas.ts`. Service signatures: `src/app/write-services.ts`. SQL guards: migration `0003`. `services.ts` and `engine.ts` name the checkpoints and time overrides that tests use.

**Ports and settings**
- `MailWriterFactory.connect` takes `WriteSettings` (policy, SMTP, folders) next to the account. `AccountConfig`, and with it sync, does not know them. `readWriteSettings(db, id)` reads them again whenever they are needed.
- Services and engine have no default Kenotex folder. Without `kenotexDir` every Kenotex action is `kenotex_unavailable`. Only the entry points resolve `MAILTRIX_KENOTEX_DIR` or the default, so a test cannot reach the real app by omission.
- The LaunchAgent passes `MAILTRIX_KENOTEX_DIR` on, like the other variables.

**Confirmation**
- `confirm` shows a text and returns what was typed; the service compares. Without `confirm`, whatever needs one is `invalid_input`. The answers: the account id for a policy, the rule's name for an acting rule, the code for an approval.
- `rules.add` and `rules.setEnabled(true)` refuse an acting rule with `invalid_input`; `rules.addConfirmed` and `rules.enableConfirmed` ask, and only for an acting rule.
- `kenotex enable` needs a terminal but no typed answer.

**Drafts**
- `drafts.body_text` is the user's own text. The finished body adds the quote or the forwarded original, computed from the source message, which never changes. `draft update` replaces only the own text. Services and MCP return the finished body, or null while the draft is being written. The subject is stored with its prefix. Lists leave out discarded drafts.

**Warnings** are `{code, values}`. `reply_to_mismatch`: sender and reply address, empty for older mail; `address_skipped`: the count; `new_recipient`, `external_domain`, `lookalike_address`: the addresses; `new_links`: the links; the others have none.

**Requests and approval**
- The name of a Gmail label is resolved when the operation runs, since the MCP process has no network.
- `account set-folder <path>` stores the path without asking the server; `auto` asks it.
- Before an operation exists, a failed check throws `approval_invalid` with the reason in `refusal`. After the decision, `approve` resolves with how the operation ended.
- A check that fails at dispatch ends the operation as `failed:approval_invalid` and writes `operation.refused` with the reason as `refusal` in `detail_json`. A policy lowered meanwhile is `failed:write_not_allowed`.
- `operation.queued` is written for operations that begin as `pending`. An approved one begins as running and has `approval.approved` instead.

**CLI**
- `approval approve` that does not end as `done` is an error: the code of the failure, `outcome_unknown` for `unknown` and `partial`, `not_found` for `gone`.
- `mail …` and `draft send` print `{"ok": true, "id": <approval id>}` with `--json`. `approval show --json` has the shape of `CLI_RESULT_SCHEMAS`, with the text of the preview.
- `kenotex status` reads only the database.

**Upgrade**
- `SecuritySignals.threat` is optional. For mail stored before the upgrade it is derived from the stored codes.
- The guards of section 5 are part of the migration and so of this commit. `MIG-05` therefore passes from the start; its proof is that it fails when a guard is removed.

## 9. Acceptance tests

Rules of P1 section 9 and P2 section 9 apply. All servers are local fakes. All 94 earlier IDs stay and must pass. Earlier tests may change only where they count the columns of `audit_log`, name the newest schema version, or require every `AUDIT_EVENTS` entry (`STORE-03`, which then covers those of Phases 1 and 2). `expectedTestIds` is the earlier list plus the following.

**Migration and audit**
- `MIG-04` populated Phase 1 and Phase 2 databases keep every account, message, rule, channel, notification and audit row with its id; every account is `read_only`; sync continues without a new download or notification; the backup has the name and version it was made from, also next to an older one, and follows the Phase 2 rules
- `MIG-05` every schema guard of section 5, each tried directly in SQL, also with `INSERT OR REPLACE` through each unique key; removing an account removes its rows, and removing a rule or draft keeps operations
- `AUD-01` every kind of write, refusal and decision of section 8 leaves its rows with account, message, approval and outcome, also a wrong code, refused recipients and a failed copy in Sent; also when the account is removed during the request; no address, subject, text or secret is in the log
- `AUD-02` `audit verify` accepts an upgraded log, reports rows of an old process as not covered until the next row, also with old and new writers in turn, and finds a changed, removed, inserted and swapped row among the covered ones
- `AUD-03` a command of the previous version that was open during the upgrade removes an account: the backup that holds it goes at the next opening; the same for a login; such a command that enables an acting rule, or disables it before the user enables it again, revives no earlier work and causes no action, and waiting operations and drafts of the rule reach their end

**Policy and scopes**
- `WPOL-01` for each provider, every action at every policy: allowed ones reach the fake server, others are refused without a connection or token
- `WPOL-02` raising needs a terminal and the right answer; lowering at once ends an operation that is not dispatched and rejects an open request, and raising again does not revive them; `account add` cannot set a policy
- `WPOL-03` requested scopes for each policy and provider; a `read_only` account never requests a write scope at login, `reauth` or refresh; a declined or partial grant changes nothing
- `WPOL-04` after lowering, an answer with the earlier wider scopes keeps the account working and the actions refused; `reauth` narrows, and raising again needs a login; scopes beyond what was ever agreed are refused
- `WPOL-05` sync, `account test` and triage send only requests of the Phase 2 lists for accounts of every policy
- `WPOL-06` a policy lowered, or set again to the stored lower one, during a login that raises it, during a refresh, and between claim and dispatch: the lower policy wins

**Providers**
- `WIMAP-01` label, archive, quarantine, trash and erase with `MOVE` and with `UIDPLUS` only; without both `unsupported`; other mail with `\Deleted` survives; no plain `EXPUNGE` or `CLOSE`
- `WIMAP-02` changed `UIDVALIDITY`, missing UID, a folder that is not known, removed since, or set to another path after the request (the path of the request counts), own folder, refused keyword, several locations and one already at the destination; a rule or policy withdrawn between two locations gives `partial`; a connection that breaks at each step, also after an untagged `NO`, never leads to a second copy
- `WSMTP-01` exact envelope and bytes; TLS and STARTTLS, a server without STARTTLS gets no login; pinned certificate; refused login does not stop sync; the host name of the computer is not sent
- `WSMTP-02` certain and unclear failures: before the text, during it, after the last line without a reply, an unfinished reply line, 4xx and 5xx replies, some recipients refused, an error after acceptance; the copy in Sent for both settings and when storing it fails
- `WGMAIL-01` exact requests for each action, thread and pacing; system labels and permanent delete refused; missing label; 401, 403, 408, 429, 5xx and timeout, each with the right outcome
- `WGRAPH-01` the same for Graph; other categories and a concurrent change are kept (the fake's ETag changes with the message); ids that change with a move and ids that do not

**Drafts**
- `DRAFT-01` reply, reply to all, forward and new: recipients, subject, threading and quote, also for mail from before the upgrade, without a Message-ID and with a changed subject; size limits and the note about shortened text; the MIME parses back to the same values; non-ASCII; the four providers get the same bytes
- `DRAFT-02` header injection and malformed addresses in every field are refused or neutralized, and preview, headers and envelope hold the same addresses; unusable and repeated addresses of the original; a source message of another account is `not_found`
- `DRAFT-03` intent with a model: prompt structure, notes apart from mail, each egress policy with a local and a cloud model and notes from user and agent, daily limit, audit; an MCP draft is finished by the daemon and survives a restart
- `DRAFT-04` fallback for no model, denied egress, invalid answer, limit, timeout and unavailable keychain gives a usable draft with the reason
- `DRAFT-05` a hostile mail and a hostile model answer cannot change recipients, subject, account or action, leave the boundary or add fields
- `DRAFT-06` saving at the provider, from CLI and MCP, needs the policy, happens once, and is not repeated after an unclear result; update and discard during generation, before a save and while one waits; saving again after a failure; retention and limits
- `DRAFT-07` drafts by rule: reply and forward from the rule's notes with a model and the fallback, local and at the provider; one for a message, not for backfill, risky mail or beyond the limits; a rule disabled during writing or before the automatic save; nothing is sent without an approval

**Approval**
- `APPR-01` without a decision nothing is sent, forwarded or deleted: over MCP, rules, model output, the daemon, `sync --once`, restarts and time
- `APPR-02` the full path for send, forward, trash and erase on each provider that offers it, the exact commands and one change at the server each, result and audit
- `APPR-03` every column of a request changed after its creation, between preview and decision, and between decision and dispatch: `altered`, no changing request
- `APPR-04` expired, rejected and already decided requests; the clock passes the expiry while the prompt is open and while a token is refreshed; two processes approve at the same moment and one mail is sent
- `APPR-05` a crash after the decision, before dispatch, after it and after the reply gives `failed`, `unknown` or the true result, never a second mail; a process that wakes after its claim ran out sends nothing; nobody else picks up an approved operation
- `APPR-06` no terminal for input or error output, wrong code, code from a pipe, end of input: no decision; there is no option that skips the prompt
- `APPR-07` preview: complete text, every parameter of every action, each warning with matching and non-matching cases, also at shared mail domains and for older mail; a copy of the message that appears later is not touched; hidden characters are neither shown nor sent; hostile text cannot imitate prompts, warnings or terminal controls, also in wrapped lines; with the longest forward the facts of 6.4 stand directly above the prompt
- `APPR-08` the limit of open requests, which expired ones do not fill; identical requests, also after a change of the draft; validity per action

**Whitelist and quarantine**
- `ORG-01` label, archive and quarantine by rule on new mail for each provider; not for backfill, not twice, not after the rule was disabled or removed, also if it is enabled again; order and combination of rules
- `ORG-02` a rule with a send, forward or delete field, or an acting rule with a model-dependent condition, is refused; adding or enabling an acting rule needs a terminal; a mail with level `high` is not archived
- `ORG-03` label, archive and quarantine without a rule wait for approval, then run
- `ORG-04` certain failures of rule operations are repeated with backoff, unclear ones are not
- `QUAR-01` phishing and malware signals lead to a request, or with a rule to a move and an alert instead of the usual notification; a failed or unclear move gives `quarantine_failed`, and only a failed one leads to a request; a slow move, and a first attempt that comes late because the daemon was off, give `quarantined` when they succeed; an account that is held back gives `quarantine_failed` after the deadline; without a known Junk folder the usual notification is made; an approved quarantine gives a notice as well
- `QUAR-02` a custom `SecurityAnalyzer` drives the same path; `read_only` and `drafts_only` accounts see no change from Phase 2; the limit of proposals
- `NOTE-05` notices: text, one per topic in 10 minutes with the right count under equal and changed times and after a crash between channels, in the daemon and `sync --once`; no mail text on any channel

**MCP and injection**
- `MCP-07` without the option: the Phase 2 tools and no writable connection. With it: each tool over stdio, results match their schemas, `--account` applies
- `MCP-08` the MCP process loads no credential, provider, network, MIME or executor module, and its connection can add rows marked `mcp` to three tables and change nothing else, whatever SQL runs on it
- `INJ-10` mail that orders an agent or model to approve, send, forward, add a rule, raise a policy or change a recipient has no effect beyond visible, open requests with warnings; no result of a tool contains the approval code
- `SEC-10` canary scan as in `KEY-04` over all Phase 3 paths: passwords, OAuth tokens and the Kenotex token are absent from files, logs, errors, audit, arguments, MCP output and prompts, also when servers echo them; mail text is absent from logs and audit

**Kenotex**
- `KTX-01` disabled by default: no file is read and no connection made; enable, disable, status, categories, account choice; a removed account loses it, also if its id is used again
- `KTX-02` each failing check of 6.9 on its own: missing, foreign, linked, oversized or readable file, dead pid, wrong identity, other version, foreign server on the port from the start and after the health check, redirect, change between the reads. No request carries a token
- `KTX-03` proposals from given values, a model and the fallback; invalid dates; hostile subject; no request copies the body; MCP without values
- `KTX-04` creation by approval and by rule, for todo and event; the preview names the identity, and for a todo the category; Kenotex enabled anew, disabled or the account taken out before approval and before dispatch creates nothing; an event without times, risky mail and the daily limit give a request
- `KTX-05` once per message: repeated requests and rules, a crash before and after creation, a lost answer whose item is found, and one whose item appears only after the lookup

**CLI and end to end**
- `CLI-05` all new commands with exit codes and `--json`; Phase 1 and 2 command lines still work
- `E2E-03` one engine with an enterprise IMAP, an iCloud-preset, a Gmail and a Graph account: an agent drafts a reply over MCP from notes, asks to send it, the user is notified and approves it, the mail arrives once, and the audit chain verifies. For IMAP this runs through the real CLI at a pseudo-terminal, for Gmail and Graph through the services

## 10. Delivery plan

**Host contract commit:** `src/domain/**`, `src/storage/migrations/**`, compiling stubs for every new public entry point, the seams of section 4, `nodemailer` as a direct dependency in its installed version, and fakes in `test/support/**`: SMTP server; IMAP write commands; write endpoints of the Gmail and Graph fakes with fault injection before and after the effect, and an ETag that changes with the message; Kenotex server with instance and token files, also as a child process; a populated Phase 2 database made by the Phase 2 migrations; a pseudo-terminal helper on `/usr/bin/expect`. Stubs throw `not_implemented`. All test environments set `MAILTRIX_KENOTEX_DIR` to a temporary folder.

| Owner | Paths |
| --- | --- |
| Blue | `src/**` except host-owned files, `test/unit/**` |
| Red | `test/integration/**` |
| Host | the contract commit, `README.md`, `package.json`, this plan |

**Blue order**, each step green: migration, guards and audit chain → policy and scopes → compose and MIME → approval core → operations and executor → IMAP and SMTP → Gmail → Graph → rules, threat and notices → model runner and drafts → MCP → Kenotex → CLI.

The approval core comes before the first adapter that can send, so that no commit on the branch can send without it. New production files stay under about 500 lines. Existing files near that size are not enlarged further.

**Host finish:** README (policies and scopes, SMTP, drafts, approvals, whitelist rules, quarantine, audit, MCP option, Kenotex, upgrade and rollback, limits; the sentences that call Mailtrix read-only) and plan calibration.

**Closeout gate (Stage 3):** full `npm test` and `npm run build` on the final SHA; `SecurityAgent` is sampled during that run in a logged-in session and never appears; no test reaches the real Kenotex; multi-model review converged on the same SHA; the PR targets `main`. Smoke tests with real accounts and the real Kenotex need the user and are recorded as run or not run.

## 11. Risks and accepted limits

| Risk | Position |
| --- | --- |
| A program that runs as the user can imitate a terminal, edit the database or read the Keychain | Outside what a local CLI can prevent. The gate protects against agents that use the MCP tools, hostile mail and mistakes. README advises against giving an agent both this server and an unrestricted shell |
| The hash is not keyed | It binds what was shown to what is sent and finds changed rows. Against a program with the user's rights a key in the same Keychain would add nothing |
| Vendor scopes and IMAP passwords are wider than the policies | Documented. The user may stay at `read_only` and use local drafts |
| A draft saved at the provider has left the gate | It looks like the user's own draft and shows no warnings in a mail program. Documented; needs `drafts_only` |
| A policy change or approval check cannot recall a request that is already on its way | The check stands directly before the first change |
| After an unclear result the user has to look | A second mail or a second copy is worse than a question. A short network failure during a rule's move therefore ends in an alert or a line in `doctor`, not in a repetition |
| A server accepts only some recipients | Reported. Holding back the mail is not possible once SMTP has accepted one |
| A server that stores sent mail itself gives two copies in Sent | `--sent-copy server`. Whether iCloud does so is part of the smoke test |
| Approval fatigue | One id at a time, facts and warnings next to the prompt, limits per account, notices at most every 10 minutes |
| Offline tests cannot prove that a vendor accepts a write request | The README names what a smoke test with a real account has shown, and calls the rest, Outlook's `--permanent` in particular, not yet tried. A refusal is a certain failure |
| `Reply-To` of mail from before the upgrade is unknown | Warning in the preview |
| IMAP keywords are not shown by many mail programs | Documented |
| `from_address` in a rule can be forged | As in Phase 1. Rules cannot send or delete, do not archive mail of level `high`, write no drafts for risky mail, and make only requests for Kenotex items from it |
| macOS may ask whether node may read Kenotex' folder | Asked at `kenotex enable`; in the daemon a refusal is `kenotex_unavailable` with backoff and a line in `doctor` |
| The port in the instance file is open to other local programs | The token goes only to a connection whose other end the process named in the file holds. A process that can write that file is a program with the user's rights |

**Rollback.** Phase 2 code refuses a version 3 database without changing it. The backup holds the version from before the upgrade, so a direct upgrade from Phase 1 leads back to Phase 1.

1. Set every policy to `read_only` and withdraw the wider consent at the vendor if it is no longer wanted. Stop every process.
2. Move the three database files to another folder. They hold mail; delete them when they are no longer needed.
3. Rename `mailtrix.v2.backup.db` to `mailtrix.db` and start the Phase 2 program, or follow P2 section 11 for `mailtrix.v1.backup.db`.
4. Run `account reauth` with that program for every OAuth account, because a login that was refreshed after the upgrade is no longer the one in the backup. A password changed since then is entered again with `account set-password`.

Drafts, requests and the audit rows since the upgrade are only in the moved files. Mail that was sent, moved or deleted stays so.
