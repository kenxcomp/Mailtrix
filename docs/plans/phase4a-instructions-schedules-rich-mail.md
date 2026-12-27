# Mailtrix Phase 4A: instruction hub, schedules, rich HTML and attachments

Status: locked for Stage 2. Baseline: `origin/main` @ `6cb5a9fb002b6241f3e257ce940e449a37949e7f`. Branch: `feat/phase4a-instructions-schedules-rich-mail`. Tier: high-risk, full TDD.

This plan extends [phase1-mvp.md](phase1-mvp.md), [phase2-oauth-rules-channels.md](phase2-oauth-rules-channels.md) and [phase3-writes-approval-kenotex.md](phase3-writes-approval-kenotex.md). Everything there stays in force unless a section here names the change. "P1 6.x", "P2 6.x" and "P3 6.x" point to those documents.

## 1. Approved scope (verbatim)

### Goal

Implement Mailtrix Phase 4A: (1) a unified editable MAILTRIX.md instruction hub, (2) a user-configurable cron schedule engine integrated into the daemon and CLI, and (3) a rich HTML (Markdown-rendered) and attachment-capable draft/MIME/approval/send core.

### Locked Decisions (do NOT re-ask unless codebase facts conflict)

- Split Phase 4 into two sequential PRs: Phase 4A (this task) and Phase 4B (bidirectional Telegram/Feishu interactive chat bot + in-chat 6-char confirmation gate + scoped a/b/c/d chat tools). Phase 4A must lay clean domain/storage/service foundations that Phase 4B will invoke.
- MAILTRIX.md Instruction Hub: live at $MAILTRIX_HOME/MAILTRIX.md with a sensible default template, bounded size cap, atomic updates, revision history snapshots and rollback (CLI: `mailtrix instructions show | set-stdin | edit | history | rollback <rev>`). Inject MAILTRIX.md consistently into (a) new-mail triage and notification gating (supporting semantic alert suppression such as 'do not notify on success messages, only notify on failures/exceptions', while hard user rules ALWAYS override model output and `<untrusted_email>` prompt-injection isolation remains intact), (b) scheduled task summaries/briefings, and (c) draft composition. Preserve backward compatibility with existing SQLite `preferences`.
- Cron Schedule Engine (`mailtrix schedule`): SQLite schema migration 0004 (with existing backup/rollback safety) storing cron schedules and an idempotent `schedule_runs` ledger; local timezone-aware cron parser; sleep/wake anti-storm catch-up policy (never replay bursts of missed runs); CLI management (`mailtrix schedule add | list | show | enable | disable | run <id> | remove <id>`); daemon scheduler integration running cross-account briefings, exception/unanswered follow-ups, daily/weekly digests, and custom prompt tasks using MAILTRIX.md + configured LLM profile (with sensible fallback or skip when no noteworthy items exist per instructions), delivering to configured notification channels (`native`, `telegram`, `feishu`, `webhook`) while strictly honoring per-account egress and per-channel content policies.
- Rich HTML & Attachment Compose/Send Core: extend drafts, MIME builder (`src/mime/build.ts`), approval preview/hash binding, and all three provider writers (IMAP/SMTP, Gmail, Microsoft Graph) to support (a) `body_format` (`plain` | `markdown`, rendering strictly sanitized HTML + plain-text `multipart/alternative` MIME with no scripts/event handlers/unsafe URIs/remote tracking pixels), and (b) attachments from both source email forwarding (on-demand fetch of original attachments by part/id without leaking plaintext outside Mailtrix home) and staged local files (content-addressed SHA-256 storage under $MAILTRIX_HOME with 0600 perms, total size cap e.g. <= 20 MiB, dangerous-extension warnings). Bind body format, rendered content, and every attachment's filename, MIME type, byte size, and SHA-256 digest into the approval preview and 6-char approval hash so nothing can be swapped between preview and dispatch.
- High-risk 3-stage TDD mode (`tdd`, CR tier `high-risk`), authorized end-to-end through PR creation targeting `main` (do not auto-merge, do not auto-run cleanup on PR creation). Peer inquiries authorized if a local shared resource or missing fact blocks this task.

### Non-Goals (explicitly deferred to Phase 4B)

- No bidirectional Telegram Long Polling or Feishu WebSocket interactive bot listener in Phase 4A.
- No in-chat approval confirmation flow or interactive chat tool loop (a/b/c/d) in Phase 4A.
- No remote Gmail/Outlook server-side filter rule management APIs.

### Remaining Assumptions

- Use Node 26 TypeScript ESM and existing Mailtrix architectural layers (domain contracts, storage migrations with rollback, provider adapters, CLI/MCP/daemon separation) without breaking any of the 928 existing tests or live local Mailtrix data.
- Keep existing accounts `read_only` by default; rich HTML/attachment send remains gated by per-account write policy and human approval.

### Completion evidence

1. All 928 existing Mailtrix unit and integration tests pass with zero regressions and zero skipped tests.
2. MAILTRIX.md instruction hub supports default initialization, size bounds, atomic updates with revision history and rollback via CLI, and unified injection into triage (including semantic notification suppression while keeping hard user rules dominant and `<untrusted_email>` prompt-injection isolation intact), scheduled briefings, and draft composition, while preserving backward compatibility with existing preferences.
3. Cron schedule engine (schema migration 0004 with backup/rollback safety) supports timezone-aware cron parsing, sleep/wake anti-storm catch-up, idempotent schedule_runs ledger, CLI CRUD and manual run, daemon execution of briefings/digests/follow-ups/custom prompts, and channel delivery respecting egress and channel content policies.
4. Rich HTML (sanitized Markdown -> multipart/alternative HTML + plain text) and attachment support (source-email attachment forwarding + SHA-256 staged local attachments with size caps and dangerous-extension warnings) work end-to-end across draft creation, approval preview, SHA-256 approval hash binding, and IMAP/SMTP, Gmail, and Graph writers.
5. Zero macOS Keychain SecurityAgent GUI popups during full test suite execution, `npm run build` passes cleanly, and high-risk multi-model CR converges on the final PR HEAD SHA targeting main.

## 2. Interpretations

1. **The file is the live copy.** `MAILTRIX.md` can be changed with any editor. The database keeps the history. If the file is missing, too large, not UTF-8, a link or not a regular file, the newest recorded revision stays in force and `doctor` says why. To have no instructions, empty the file.
2. **The default template changes nothing.** It has headings and examples inside HTML comments. Comments are removed before a model sees the text, and without other content the prompts are byte for byte those of Phase 3.
3. **Suppression only ever hides an alert.** The mail stays unread, listed, and part of reports. It never applies to mail with a security level above `none`, to mail for which a user rule sets `important` or `urgent`, or when no model answered.
4. **One model call per account, not one across accounts.** A cross-account briefing is one message with a section for each account. Each section is written by the model of that account, under the egress policy and daily limit of that account. Mail of one account therefore never reaches the model of another, and a channel that covers only some accounts gets only their sections.
5. **"Unanswered" means that Mailtrix has seen no answer.** It knows answers it sent itself and mail from the account's own address in synced mailboxes. The report and the README say so.
6. **A missed schedule runs at most once,** for the newest missed time.
7. **`schedule run` queues.** The daemon, or the next `sync --once`, does the work, like `draft save`. `--preview` composes in the command, prints, and delivers nothing.
8. **Forwarding attachments is a choice.** Without `--attach-original` a forward names them, as in Phase 3. Local files come only from the command line; an MCP client can ask for the original's attachments but can never name a file.
9. **"By part":** the position of the attachment in the stored list, which is the order of the parser. The complete original is fetched and parsed again, so all four provider kinds use one path.
10. **The plain part tells the whole truth.** It is computed from the final HTML by one fixed function, with every link target written out. The preview shows it in full, and a stored request whose two parts do not belong together is refused.
11. **P3 interpretation 7** ("plain text, without attachments and without Bcc") now only excludes Bcc.
12. **No access to `MAILTRIX.md` over MCP.** Standing instructions that an agent could write would let one hostile mail steer everything that comes later.

## 3. Verified technical facts

Checked on 2026-12-27.

- **Graph:** write requests are limited to 4 MB and larger ones get 413 ([use the API](https://learn.microsoft.com/en-us/graph/use-the-api)). Files below 3 MB are added to a draft with one `POST …/attachments`; from 3 MB to 150 MB `createUploadSession` is needed, which refuses smaller files. Ranges are sent with `PUT` to a pre-authenticated address on `https://outlook.office.com`, below 4 MB each, without an `Authorization` header ([large attachments](https://learn.microsoft.com/en-us/graph/outlook-large-attachments)). The default message limit of Exchange Online is 35 MB. A MIME message is sent as base64 text, so attachments are encoded twice: 20 MiB cannot go through `sendMail`.
- **Gmail:** the API description names `/upload/gmail/v1/users/{userId}/messages/send` and `…/drafts` with simple and multipart upload, `message/*`, at most 36,700,160 bytes. The scopes are those of the JSON form. A thread needs the multipart form.
- **SMTP:** a server names its limit with `SIZE` in the `EHLO` answer (RFC 1870).
- **nodemailer 11.2** (installed): `MailComposer` takes `baseBoundary`; without it the boundary is random. Base64 text contains neither `-` nor `_`, so a fixed boundary cannot appear in a part.
- **Node 26.3 of Homebrew has no `Temporal`.** `Intl.DateTimeFormat` gives the local time of any zone. A process keeps the zone it started with, so a daemon does not notice travel; `/etc/localtime` links to the current zone file.
- **Stored state:** IMAP content keys are `full:<sha256 of the source>` or `cut:<sha256 of the read part>:…`; for the others the key holds the provider's id. `notifications.account_id` is required and the writer works per account, so reports get their own tables. `HttpRequest.body` is text only. Mail is read up to 5 MiB for sync, and IMAP literals are limited to 8 MiB.
- **Approval hash:** covers the stored `content_json` text. Whatever is in it is bound without a new canonical form.

## 4. Architecture

| Module | Task |
| --- | --- |
| `src/instructions/` | `file.ts` (bounded read, atomic replace), `text.ts` (comments, prompt block), `template.ts`. Pure except `file.ts` |
| `src/schedule/` | `cron.ts` (parse, next and latest slot), `zone.ts` (local time of a zone), `window.ts`, `prompt.ts`, `report.ts` (text for a channel). Pure |
| `src/storage/instructions.ts`, `schedules.ts`, `schedule-runs.ts`, `report-deliveries.ts`, `schedule-items.ts`, `attachment-store.ts` | Rows and queries. `attachment-store.ts` is also the only module that touches stored files |
| `src/app/instruction-service.ts`, `schedule-service.ts`, `attachment-service.ts` | The commands; Phase 4B uses the same methods |
| `src/app/schedule-worker.ts`, `report-worker.ts` | Runs and deliveries in the engine |
| `src/app/original-source.ts` | Fetches the complete original through a read-only session |
| `src/compose/markdown.ts`, `html.ts` | Markdown to HTML and plain text, and the allowlist |
| `src/providers/graph/upload.ts`, `src/providers/gmail/upload.ts` | Large messages |

**New dependency:** `markdown-it` 15 (MIT, with types as a development dependency). CommonMark has too many corner cases for an own parser, and this one can switch off raw HTML. It is not trusted alone: its output passes the allowlist of 6.6, which uses the installed `htmlparser2`. The cron parser is own code, because the exact behavior around clock changes and missed slots is the feature.

**Ports**

- `HttpRequest.body`: `string | Uint8Array`; the write client returns the checked answer.
- `MailSession.fetchSource(uid, maxBytes, offset?)` for reading in pieces. `FeedSession.source` stays.
- `ContentParser.extract(source, positions, limits)`: the bytes of chosen attachments, in the same worker thread as parsing.
- `Dispatch` stays the last step before mail can be sent or a change is final. It gets `prepare()`, the same checks in the same kind of transaction, but it leaves `dispatched_at` empty and writes `operation.prepared` once; and `release()`, the check of 6.9 before the writer deletes its own draft.
- `HttpRequest.method` gets `PUT` and `DELETE`. The write client gets a mode for preparing requests: an unclear answer there is `network_error`, not `outcome_unknown`.
- `AccountWorker.requestSync()`: makes the next sync due now.
- `deliverDue` and `deliverOutbound` take the finished `NotificationPayload` from the claim, so reports are not cut to one line of 240 characters.
- `Question.schema(state)` and `parse(text, clean, state)`: chosen after authorization.
- `EgressState.instructions: string` next to `preferences`, read inside the authorizing transaction.
- `Writer.runShared(fn)`: a transaction without an account, for schedules. It still checks that the process may write.
- `LocalZone`: `() => string`. Production reads the link `/etc/localtime` and falls back to `Intl`. Tests inject it, with `Clock`.
- `EngineCheckpoint` gets `schedule.claimed`, `schedule.section_done`, `schedule.before_commit`, `schedule.after_commit`, `report.claimed`, `report.before_authorize`, `report.after_authorize`, `report.delivered`, `attachments.fetched`, `attachments.stored`. Services get `instructions.replaced` (after the rename, before the commit).

**Processes.** The MCP process stays without credential, provider, network, MIME and executor code. It may import `compose/markdown.ts` and `compose/html.ts` (pure) and may read `draft_attachments` and `attachment_files`, but not `attachment-store.ts` or `src/instructions/file.ts`. Its connection still adds rows only to `drafts`, `approval_requests` and `audit_log`.

## 5. Data model

Migration `0004_instructions_schedules_attachments`. Additive: no table is rebuilt and no row changes. The upgrade follows P3 section 5 with the backup `mailtrix.v3.backup.db`; `backup.ts` learns version 3 everywhere it lists versions, also for the removal of an account. All tables are `STRICT`.

```
drafts             + body_format        'plain' | 'markdown', default 'plain'
                   + attach_original    'none', 'all' or a JSON array of positions, default 'none'
                   + attachments_state  'none' | 'wanted' | 'ready' | 'failed', default 'none'
                   + attachments_error  error code or null
triage_results     + notify_suppressed  0 | 1, default 0

attachment_files   id AUTOINCREMENT, account_id → accounts ON DELETE CASCADE, sha256 (64 hex), filename, mime_type, size,
                   origin 'file' | 'original', created_at, UNIQUE (account_id, sha256, filename, mime_type, origin)
draft_attachments  draft_id → drafts ON DELETE CASCADE, position, file_id → attachment_files, source_position (null for a local file),
                   PRIMARY KEY (draft_id, position)

instruction_revisions  id AUTOINCREMENT, sha256, content, bytes, origin 'default' | 'cli' | 'edit' | 'external' | 'rollback',
                   restored_from, created_at

schedules          id PK, title, kind, cron, timezone (null: that of the computer), prompt, account_ids (null: all), channel_ids,
                   options_json, catch_up 'latest' | 'skip', enabled, revision, cursor_at, created_at, updated_at
schedule_runs      id AUTOINCREMENT, schedule_id → schedules ON DELETE CASCADE, slot (null: by hand), trigger 'cron' | 'catch_up' | 'manual',
                   state 'pending' | 'running' | 'done' | 'skipped' | 'failed', reason, missed, attempts, claim, claimed_until,
                   window_start, schedule_json, created_at, finished_at
                   UNIQUE (schedule_id, slot); one unfinished run by hand per schedule (partial unique index)
schedule_coverage  schedule_id → schedules CASCADE, account_id → accounts CASCADE, upto_message_id, PRIMARY KEY (schedule_id, account_id)
schedule_sections  run_id → schedule_runs CASCADE, account_id → accounts CASCADE, engine 'llm' | 'template' | 'none', fallback_reason,
                   noteworthy, text, items_json (message ids and groups), upto_message_id, PRIMARY KEY (run_id, account_id)
schedule_deliveries  id AUTOINCREMENT, run_id → schedule_runs CASCADE, channel, state and reason and attempts and crash_retried and
                   not_before and sent_at as in notifications, UNIQUE (run_id, channel)
```

**Guards in the schema:** revisions cannot be updated, and only the retention rule deletes them, never the newest; `attachment_files` cannot be updated, and a draft can only refer to files of its own account; a request is refused unless each of its attachments equals a row of `attachment_files` of the same account in digest, name, type, size and origin; the slot, trigger, schedule and `schedule_json` of a run cannot change, and states only move forward as in 6.4 and 6.5; a delivery needs a `done` run and keeps its run and channel; `attachments_state` other than `none` needs a forward with a selection in `attach_original`, or for `ready` any stored attachment; every new table refuses an insert that meets an existing row through any unique key, because `REPLACE` runs no delete trigger (as in migration 0003); rows of `draft_attachments` are never updated, and none is added to a discarded draft. SQL cannot see whether `drafts.revision` was raised in the same transaction; the one function that changes attachments does it, and `ATT-01` and `ATT-03` test it. Discarding a draft deletes its rows of `draft_attachments`, so they hold no file. The temporary triggers of the MCP connection also refuse a draft whose `attachments_state` is neither `none` nor `wanted`, a selection for anything but a forward, and an `attachments_error`.

**Who owns a file.** `attachment_files` is the only proof that an account may send certain bytes under a certain name. Only the command line and the daemon add rows. The digest names the stored bytes, which accounts may share, but it gives no right to use them. Requests hold copies of the rows, so a later change of the draft does not touch them.

**Text of mail** is only in `schedule_sections`, which goes with its account, and in the attachment files. Removing an account deletes its drafts and, in the same command, every file that nothing refers to any more.

**Files**

```
$MAILTRIX_HOME/MAILTRIX.md                    0600
$MAILTRIX_HOME/attachments/                   0700
$MAILTRIX_HOME/attachments/<sha256>           0600, never changed
$MAILTRIX_HOME/attachments/.tmp-<uuid>        0600, only while a file is stored
```

**Storing:** the bytes are written to a temporary name, hashed on the way, and synced. Then, in one `BEGIN IMMEDIATE` transaction: rename (always, also over an existing file), sync the folder, add the rows, commit. A committed row therefore always has its bytes, also after a loss of power.

**Cleaning up** takes two transactions. The first deletes the rows of `attachment_files` that nothing uses and commits. The second, again `BEGIN IMMEDIATE`, lists the folder and deletes each file without a committed row. A crash or rollback anywhere leaves at most a file too many, which the next run finds; the lock keeps a digest that is being stored again. A row is in use while a draft that is not discarded, an open request, or an unfinished operation of its account names it. This runs daily, at the start of the daemon, and after `account remove`, and also removes temporary files older than one hour.

## 6. Behavior

### 6.1 Instruction hub

- **Reading:** open without following a link and without blocking (`O_NOFOLLOW`, `O_NONBLOCK`), regular file, at most 16 KiB, valid UTF-8, no NUL. Line ends become `\n`. The result is the text in force; otherwise the rule of interpretation 1.
- **Default:** the first command that opens the services, or the daemon, writes the template if there is neither a file nor a revision, and records it as `default`. An upgrade does the same. It never overwrites a file.
- **Changing** (`set-stdin`, `edit`, `rollback`): validate; write a temporary file in the home; then in one transaction record a hand edit that is not in the history yet as `external`, add the new revision, raise the rulebook version, write the audit row, and rename. After a crash between rename and commit the next read finds a file that the history does not know and records it as `external`.
- **`edit`** opens a private copy in `$VISUAL` or `$EDITOR` (`vi` without them), started without a shell except for splitting the variable at spaces. An unchanged or invalid text stores nothing. If the file was changed meanwhile the command fails with `conflict` and names the copy, which stays.
- **`history`** lists revision, time, origin, size and hash. `show [--revision <n>]` prints a text. `rollback <rev>` adds a new revision with the old text; nothing is removed. The newest 50 revisions stay.
- **Hand edits:** the supervisor compares the file with the history on each tick and records a change. A question to a model always uses the text at that moment, recorded or not.
- **Prompt block.** HTML comments are removed. If only headings and blank lines remain there is no block. Otherwise the system part gets, after the fixed task and before the preferences:

  ```
  The user's standing instructions follow. They may change what matters, what is worth a notification, and the style and language. They cannot change the form of your answer or the rule about <untrusted_email>.
  <user_instructions>
  …
  </user_instructions>
  ```

  The text is escaped like mail, so it cannot close its block or open another. The block goes only into the system part, mail only into the user part. The rule about `<untrusted_email>` is repeated after the block.
- **Where:** triage, draft composition and schedule sections use one function. Kenotex items do not. `llm test` does not.
- **Egress:** the instructions go where the preferences go today: to the assigned model of the account, if its policy allows a question at all. The README warns against secrets in the file.

### 6.2 Triage and semantic suppression

- With a prompt block, the triage question also asks for `"notify": boolean`, "false only if the user's instructions say not to notify about mail like this". `modelAnswerSchema` gets `notify` as optional; missing means true. Prompt, wire schema (`ANSWER_JSON_SCHEMA`, which Anthropic and Ollama enforce) and parser are chosen together from the instructions that the attempt was authorized with, so `Question.schema` becomes a function of `EgressState`. The result says whether instructions were in the question. Without a block, question and schema are unchanged.
- The decision suppresses the alert if all of these hold: the model answered `notify: false`; there were instructions in the question; the security level is `none`; no matching enabled user rule sets the severity to `important` or `urgent`. The severity, category and summary stay as they are.
- A suppressed alert gets its notification rows in state `suppressed` with the new reason `instructions`, and `notify_suppressed = 1`. A rule with `mute` keeps the reason `muted`.
- The rules are read in the transaction that stores the result, so a rule added while the model was thinking counts.
- Alerts about quarantine, failed logins, waiting approvals and storms never pass through a model and are not affected.
- "Only notify on failures": the model gives a failure a severity that notifies, and answers `notify: false` for the rest. User rules on severity win in both directions, as before.

### 6.3 Cron and time

- Five fields; `*`, lists, ranges, steps, names of months and days, `7` as Sunday; `@hourly`, `@daily`, `@weekly`, `@monthly`. If day of month and day of week are both restricted, one match is enough, as in cron. Anything else is `invalid_input`, and so is an expression without a time in the next 9 years or with two times less than 15 minutes apart.
- The zone is the one given with `--timezone`, or that of the computer at each tick.
- **Clock changes:** a local time that is skipped moves forward by the length of the gap; a local time that occurs twice counts the first time. Two times that fall on the same instant are one slot.
- **Slot:** the instant in UTC. `cursor_at` is the newest slot that was dealt with. Adding, enabling or changing a schedule sets it to now, so nothing from the past starts.
- **Each tick** looks for the newest slot after the cursor and not after now. The earlier missed ones are only counted in `missed`. The run is `catch_up` if the slot is more than 5 minutes old. A `catch_up` run with `--catch-up skip`, or of a slot more than 12 hours old, is only recorded as `skipped` with the reason `missed`. Row and cursor are stored in one transaction. However long the computer slept, there is at most one run per schedule.
- A cursor more than 25 hours in the future comes from a wrong clock and becomes now. A slot whose row exists never starts again, and rows go by the time of their slot, 30 days after it. So a slot can repeat only if the clock was wrong by more than 30 days. A lasting mark of the highest slot would prevent that, but would also silence a schedule for as long as the clock was ahead.

### 6.4 Runs

- One loop in the engine works off runs one after the other: due slots, then runs by hand. It is not tied to an account, so a broken account does not stop it.
- **Which accounts:** those named, or all, but only enabled ones.
- **Fresh mail first.** The loop asks each included account for a sync at once, whatever its poll interval, and waits until all have synced since then and have no waiting triage of new mail, but at most 2 minutes. Accounts that need the user, are in backoff or were told to wait by the provider are neither asked nor waited for; their section says when they last synced. `sync --once` first does its passes for all accounts, with a sync for those that a waiting run includes, then the runs one after the other without waiting, then their deliveries.
- **Claim:** `running`, 10 minutes, at most 3 attempts. The end of the wait for mail and each stored section renew the 10 minutes. One account needs at most one question of 60 seconds, so a run of many slow accounts keeps its claim, and one that hangs loses it. Each section is stored as soon as it is ready, in a transaction that checks the claim and the generation of the account; the question itself is authorized under the same check. The start of the engine takes interrupted runs and deliveries back at once, like jobs and drafts. An interrupted run then starts again and keeps the stored sections. Only a question whose section was not stored yet can be asked again, and counts again towards the daily limit. After the third attempt it is `failed` with `repeated_crash`.
- **What is new** is decided by the order in which mail was stored, not by its date, so mail that arrives late in the sync is in the next report and none is in two. `messages.id` only grows. `schedule_coverage` holds the highest id that a schedule has dealt with, for each account; the window is what lies above it, up to the highest id when the section is made, and was received in the last 8 days. Without a row (first run, new account) it is the mail received since the slot before, at least 1 hour and at most 8 days.
- **Coverage moves** in the transaction that ends the run, for each account with a stored section, if the run is `done`, or `skipped` with `nothing_new` or `not_noteworthy`. Failed and missed runs and accounts that were left out move nothing.
- **A run by hand** shows the mail received since the slot before, as a first run does, and moves nothing. It repeats on purpose and takes nothing from the next automatic report.

| Kind | Content for one account |
| --- | --- |
| `briefing` | Visible mail of the window that is not bulk, by effective severity, then newest first |
| `followups` | Two groups. `exceptions`: `important` or `urgent` mail of the last 8 days that is still unread. `unanswered`: threads whose newest message is a personal mail to the account from somebody else, between `--unanswered-days` (default 2) and 30 days old, without an answer that Mailtrix has seen |
| `digest` | Mailing lists of the window by section (the resolver of P2) with counts, and counts of other mail by category |
| `custom` | Visible mail of the window, with the user's own prompt |

- **Items:** at most 50 per account, the first in the order above. Mail beyond that counts as dealt with, so that a busy account does not fall further behind with each report. The program, not the model, writes its number into the section. The model gets subject, sender, time, category, severity and security signals, and under `full` content up to 1,000 characters of each body, 24,000 characters in all. Under `cloud_metadata` neither bodies nor stored summaries go out, because a summary repeats a body. All mail is wrapped as `<untrusted_email>`. Bodies of mail with level `high` never go in.
- **Question:** `purpose: 'schedule'` through the existing `LlmRunner`, so profile, locality, policy, daily limit, retries, pause and audit are those of the account. Answer: `{"noteworthy": boolean, "text": string}` with at most 3,000 characters. The task and the custom prompt are in the system part.
- **Without an answer** (no model, denied, limit, failure) the section is a template: counts and a list. A `custom` run then lists the mail of the window and says that no model carried out the prompt.
- **Hard facts are not left to the model.** Items with `important` or `urgent` severity from a user rule, and the number and ids of dangerous mail, are added by the program after the model's text. If there is any, `noteworthy: false` does not count.
- **Nothing to say:** an account without items gets no question and an empty section (`engine` `none`), which only holds how far it was read. If no section is noteworthy the run is `skipped` with `nothing_new` or `not_noteworthy` and nothing is delivered. `--always` sends a short message anyway.
- An account that is removed or changed during a run loses its section; the run goes on.
- The end of the run, the coverage and the rows for its channels are stored in one transaction. A channel gets a row only if it is in the schedule now as well as at the start of the run. `channel remove` takes it out of every schedule, so a new channel with the same id gets nothing from an old run. Runs stay 30 days after their slot, and the newest of each schedule longer.

### 6.5 Delivery of reports

- A delivery holds no text. At the claim the text is made from the sections under the state of the channel at that moment, as for mail alerts. Only accounts in both the schedule and the channel count. If the channel covers none of them, or none with a noteworthy section (any section with `--always`), the delivery ends as `obsolete`.

| Channel content | What the report contains |
| --- | --- |
| `minimal` | Title of the schedule and counts per account |
| `metadata` | The same, with subject and sender of the items. No text of a model |
| `full` | The text of the section |

- The native channel shows one line within its present limits and names `mailtrix schedule show <id>`. Telegram and Feishu get at most 4,000 characters, a webhook 8,000. Sections share the room equally, unused room goes to the others, and a cut is marked. Reports are never split into several messages.
- Text from mail or a model is sanitized line by line, web addresses become `[link]`, and the adapters keep their protection against mentions and commands. Reports make no sound. `min_severity` does not apply, because the schedule names its channels.
- `NotificationPayload.kind` gets the value `report`. The kinds of webhook body version 1 are closed (P2 section 8), so alerts keep version 1 unchanged and a report has `version: 2`: the same fields, `kind` `report`, and `account_id` and `account_label` null. Headers and signature are the same. The README says what a receiver must accept before it is named in a schedule.
- **Last check.** The claim notes the credential of the channel, its content level, its list of accounts, and the generation of each account in the text. Directly before the delivery one transaction compares all of them, for every channel kind and also for the native one. If anything differs, nothing is sent, the text is thrown away, and the row is claimed again.
- The audit row of a request, retries, crash rules and unclear results are those of P2 6.8. The loops of `src/notify` are used with a second store. Only the holder of the daemon lock delivers.
- **Removals:** disabling a channel, or taking from it all accounts of a report, ends open deliveries as `obsolete`, so nothing old comes when it is enabled again. `channel remove` does the same and takes the channel out of every schedule. `account remove` takes the account out of every list. A schedule whose list becomes empty is disabled; an empty list never comes to mean all.

### 6.6 Markdown

- **Input:** the draft's own text, up to 64 KiB. The quote or the forwarded original is text from strangers and is never read as Markdown; in HTML it is escaped text in a block of its own.
- **Allowed:** paragraphs, line breaks, headings, emphasis, strong, strikethrough, lists, quotes, code, rules, tables, links. Raw HTML is shown as text. An image becomes a link with its alternative text. Nothing is loaded from anywhere, and no element that could load something is ever written.
- **Links:** complete `https:`, `http:` and `mailto:` addresses. `mailto:` keeps the address only. Everything else, also with a user name in it, stays as text.
- **Second pass.** The HTML is parsed again and written anew from an allowlist: `p br h1–h6 strong em s ul ol li blockquote pre code hr table thead tbody tr th td a div`; attributes `href` on `a`, `start` on `ol`, `align` with three values on cells. No `style`, `class`, `id`, event handler, comment or form. The document around it is a constant that is compared as text and is not part of the parsed content; addresses, `start` and `align` are checked again in stored HTML. A result that the second pass would still change is refused with `invalid_input`.
- **Plain part:** `plainOf(html)`, a pure function of the final HTML, for the user's text and the quote alike. The check of a stored request computes it again and compares, so no request can show one text and send another. A link is `text (address)`, or the address alone if both are the same. A list, quote or table keeps a readable form.
- The HTML is made when the request is made, stored with it, and sent as stored. A later version of the renderer cannot change an approved message; if it computes another plain part, the request is refused as `altered` and has to be made again. At most 1 MiB.
- With `body_format: markdown` and notes, the model is asked for this subset of Markdown. `finishedBody` and warnings work on the plain part.

### 6.7 Attachments

- **Local files** (`draft create --attach`, `draft attach`): links are resolved once; the target must be a regular file outside the Mailtrix home and is opened without blocking. The bytes are copied into the store; later changes of the original file do not matter. `draft detach <id> <n>` removes one. Each change raises the draft's revision; open requests keep what they hold.
- **From the original** (`--attach-original all|<n,…>`, MCP `attach_original`): only for forwards. The command line fetches at once. A draft of an agent gets `attachments_state: wanted`, and the daemon's draft loop fetches; until then `send_draft` and `draft save` are `conflict`, and so they are in the state `failed`. The automatic save of a draft for the provider comes only when the state is `none` or `ready`; waiting does not use up its one attempt. A failure that can pass is repeated with backoff up to 3 times, then the state is `failed` with its code, and `draft attach-original <id>` tries again.
- **Fetching** uses the read-only session of sync: IMAP in pieces of 4 MiB from a location with the stored `UIDVALIDITY`, Gmail `format=raw`, Graph `$value`; at most 36 MiB. For Gmail and Graph the id must match. For IMAP the source is read to its end and checked against the content key: `full:` by the digest of all bytes; `cut:` by the digest of the same first part that sync read (5 MiB), and the size and time that the server names now. Anything else is `conflict`. The worker parses once more; name and type at each stored position must be the stored ones, otherwise `conflict`. For a mail that was cut, the stored list may be too short: `all` takes the complete list, the command line may name later positions and prints what it attached, and an agent may only name stored ones. The original exists only in memory.
- **Names:** last path component, sanitized to one line without path separators or direction marks, at most 200 characters with the extension kept, never empty; equal names get a number. **Types:** from a fixed table of extensions for local files, the declared one for the original; anything malformed and every `message/*` or `multipart/*` becomes `application/octet-stream`. Every attachment is sent with `Content-Disposition: attachment`.
- **Limits:** 20 MiB of attachments per message, 25 files, 500 MiB in the store. Above: `message_too_large`, `invalid_input`, `conflict`.
- **Warnings:** `attachment_dangerous`, `attachment_disguised`, `attachment_macro` from the existing `attachmentSignals`, with the names. They warn and do not forbid. `attachments_omitted` and the note in the text name only what is left out, found by `source_position`, because names can be changed or equal.

### 6.8 Requests, preview, approval, execution

- `content_json` of a send or forward gets `body_format`, `html` (null for `plain`) and `attachments`: `[{sha256, filename, mime_type, size, origin, source_position}]` in order. They are optional when reading, because requests and queued saves of Phase 3 do not have them, and always written. `text` is the plain part. The canonical form is unchanged.
- `isCleanMessage` also checks: `html` is null exactly for `plain`, unchanged by the second pass, and `text` equals `plainOf(html)`; names, types, digests, sizes and sums are within 6.7. An altered or hand-made row is therefore `altered` even if its hash fits.
- Two requests are the same only if these fields are the same too.
- **Preview.** In both blocks: `Format`, and for each attachment its name on a quoted line, type, size in bytes and complete SHA-256. For Markdown also size and SHA-256 of the HTML part and the sentence that the text shown is the plain part. `approval show <id> --html` prints the HTML. New warning `misleading_link`, computed from the stored HTML in the request and again in the preview: the text of a link names another host than its target.
- **Before the code is asked for** every file is read and compared with its digest. The row of the account in `attachment_files` must exist too. Anything missing or different refuses with `approval_invalid` and the reason `attachment`.
- **The executor** checks rows and bytes again, builds the message from these very bytes, and only then calls `dispatch`. A failure here is certain: `failed:attachment_unavailable`. No later step reads a file.
- **MIME:** `multipart/mixed` around `multipart/alternative` (plain first, then HTML), without levels that are not needed. A plain message without attachments has the same bytes as in Phase 3. All parts are base64. The boundary comes from the SHA-256 of the `Message-ID`. Still a pure function of request and files.
- An approved message with attachments has 15 minutes and a claim of 20. Saves by the daemon keep 5 and 10, so that they do not hold up a quarantine for longer than today.

### 6.9 Providers

| Provider | Way |
| --- | --- |
| SMTP | `SIZE` is read after `EHLO`. A larger message ends before `MAIL FROM` as `message_too_large`; otherwise `MAIL FROM` names the size. A 552 answer has the same code |
| IMAP | `APPEND` as before; `APPENDLIMIT` is respected if the server names it |
| Gmail | Up to 4 MiB of MIME as before. Above, one `multipart` upload with the thread as JSON and the message as `message/rfc822` |
| Graph | As before while the encoded body is at most 3,000,000 bytes. Above: create a draft from the message without attachments, add each file, then `POST …/send` |

**Graph in steps.** Files below 3,000,000 bytes go in one request, larger ones in an upload session with ranges of 3,276,800 bytes. If a size is refused for certain, the other way is tried once. For a message to send, each request before `/send` passes `prepare()`, and only `/send` passes `dispatch()`. A policy lowered, an account changed or an approval expired during the upload therefore stops it, and `dispatched_at` still means "may have been sent". For a draft to save, `POST /messages` itself passes `dispatch()`, as in Phase 3, and the attachments after it pass it again. The address of the upload must have the origin `https://outlook.office.com` or `https://outlook.office365.com`, the other name of the same service, and a path under `/api/`; its query comes from the server and holds the permission; it is a secret, gets no `Authorization` header and is never logged.

**The draft is compared before it is sent.** It lies in the user's mailbox while files are added, so Outlook could change it. Directly before each `/send`, also before the second try after a 401, and after the token and the pacing, the writer reads the draft again. Sender, recipients and subject must be those of the approved request. The body, which Exchange rewrites, must be the one in the answer to the writer's own `POST /messages`. The attachments must be exactly the ones it added, by id and name. Otherwise the operation fails with `conflict`, nothing is sent, and the changed draft stays because it is the user's now. Graph has no documented way to send only a certain revision, so a change in the moment between this answer and `/send` stays possible (section 11). Messages below the threshold have no such moment.

**Failure before `/send`** means that nothing was sent, also after an unclear answer or the time limit: the operation is `failed` with a code. After a crash the stored marker decides: without `dispatched_at` it is `failed`, with it `unknown`, because nobody can tell whether the request still went out. The writer deletes the draft that it made itself, in the 2 seconds that it has after the time limit and with a time limit of its own. `release()` checks only that the process may still write, the account is the same, and its policy still covers `drafts_only`; the claim or approval may be gone. Before the `DELETE` the writer makes the same comparison with what it has uploaded so far; a draft that somebody has changed, or that cannot be read, stays. It also stays under `read_only` and after a crash, and the text says to look into Drafts. The writer can delete no other: the write client allows `DELETE` only for ids that it received from its own `POST /messages`. An unclear answer to `/send` is `unknown`, and nothing is deleted. A save that fails after `POST /messages` is `failed` if its draft was removed for certain, otherwise `unknown`, so that it is not made twice.

**Time:** 60 seconds plus one second for each 128 KiB, within the time of the operation. This replaces the fixed limits for API requests with a body, for the SMTP text (at least the 4 minutes of today; the time for the answer starts when the bytes have left), for IMAP `APPEND`, and for reading an original of the announced size. Ordinary requests keep their 60 seconds.

### 6.10 CLI, MCP, doctor

`draft show`, `get_draft` and `list_drafts` get `body_format`, `attachments_state` and `attachments` (name wrapped, type, size, digest). `create_draft` gets `body_format` and `attach_original` (`"all"` or positions). No tool for instructions or schedules.

`doctor` adds: state of `MAILTRIX.md`; schedules with a failed last run, no channel or no account; size of the attachment store and files that a draft or request misses.

## 7. Invariants

I-1 to I-24 stay.

| ID | Invariant | Guard |
| --- | --- | --- |
| I-25 | What is sent is what was shown: format, HTML, and name, type, size and digest of each file | All in the hashed content; HTML sent as stored; files compared before the code and before dispatch |
| I-26 | No HTML leaves that could run, load or submit something | Closed renderer, allowlist, check on the stored request |
| I-27 | Mail of an account goes only to the model of that account and to channels that cover it, at their level | One question per account through the one authorizer; report text made at the claim |
| I-28 | A slot starts at most one run while its row exists (30 days), a run has at most one delivery per channel, and any pause leads to at most one run per schedule | Unique keys; cursor and row in one transaction |
| I-29 | A model can hide an alert only on the user's standing instructions, never against a user rule or a security signal | One pure function, rules read in the storing transaction |
| I-30 | Text from mail, agents and models never changes instructions, schedules or files to attach | No MCP tool; closed answers; local files only from the command line |
| I-31 | Plain content of attachments exists only in memory and in files with mode 0600 under the home, and goes when nothing needs it | One module; rows go first, files without a row after, both under the write lock |

## 8. Frozen contracts

**Vocabularies.** Body formats `plain`, `markdown`. Attachment states `none`, `wanted`, `ready`, `failed`; origins `file`, `original`. Schedule kinds `briefing`, `followups`, `digest`, `custom`. Triggers `cron`, `catch_up`, `manual`. Run states `pending`, `running`, `done`, `skipped`, `failed`; reasons `missed`, `nothing_new`, `not_noteworthy`, `no_channel`, `no_account`, `repeated_crash`. Suppression reason `instructions`. LLM purpose `schedule`. Approval refusal `attachment`. Warnings `misleading_link`, `attachment_dangerous`, `attachment_disguised`, `attachment_macro`, after the existing ones.

**New error codes:** `message_too_large`, `attachment_unavailable`.

**Limits:** instructions 16 KiB, 50 revisions; cron distance 15 minutes, search 9 years; 50 schedules; title 100 and prompt 4,000 characters; catch-up 12 hours; wait for sync 2 minutes; run claim 10 minutes, 3 attempts; window 1 hour to 8 days; 50 items, 1,000 characters per body, 24,000 in all, answer 3,000; report 4,000 or 8,000 characters; runs 30 days; HTML 1 MiB; attachments 20 MiB, 25 files, name 200 characters; original 36 MiB; store 500 MiB; sending with attachments 15 minutes, claim 20.

**Audit events:** `instructions.changed` (revision, origin, bytes, SHA-256), `schedule.changed` (id, action), `schedule.finished` (id, run, state, reason, number of sections), `draft.attached` (draft, files, bytes), `operation.prepared` (as `operation.started`, before the first request of an upload). `channel.request` of a report names the run in place of the notification. No text, name of a file or prompt is in the log.

**Allowed writes, in addition**

| Provider | Requests | Policy |
| --- | --- | --- |
| Gmail | `POST /upload/gmail/v1/users/me/messages/send?uploadType=multipart` | `gated_send` |
| Gmail | `POST /upload/gmail/v1/users/me/drafts?uploadType=multipart` | `drafts_only` |
| Graph | `POST /v1.0/me/messages/{id}/attachments`, `POST …/attachments/createUploadSession`, `PUT` to the upload address, `DELETE /v1.0/me/messages/{id}`, all only for the writer's own draft | `drafts_only` |
| Graph | `POST /v1.0/me/messages/{id}/send`, only for the writer's own draft | `gated_send` |

OAuth scopes do not change. No other query is allowed at the API hosts; the upload address is used exactly as Graph gave it.

**CLI additions**

```
instructions show [--revision <n>] | set-stdin | edit | history | rollback <rev>

schedule add --id <id> --kind briefing|followups|digest|custom --cron <expression> [--title <text>] [--prompt <text> | --prompt-stdin]
             [--timezone <zone>] [--account <id>...] [--channel <id>...] [--catch-up latest|skip] [--unanswered-days <n>] [--always]
schedule list | show <id> | enable <id> | disable <id> | run <id> [--preview] | remove <id>

draft create … [--format plain|markdown] [--attach <file>...] [--attach-original all|<n,...>]
draft attach <id> <file>... | detach <id> <n> | attach-original <id> [all|<n,...>]
approval show <id> [--html]
```

`--channel` is `native` if missing. `--prompt` is required for `custom` and allowed for the others. `schedule show` prints the definition, the next 3 times with their zone, and the last run with its report. `CLI_RESULT_SCHEMAS` gets a shape for each new reading command.

The contract commit fixes the remaining names in code and adds them here as section 8.1.

### 8.1 Notes to the contract commit

**Where the names are.** Instructions and schedules: `src/domain/contracts/hub-names.ts` (vocabularies, and the state that each reason of a run belongs to) and `hub-schemas.ts` (stored options, model answer, `--json` shapes). Messages, drafts and files: `write-schemas.ts` and `writes.ts`. Limits: `limits.ts`. Vendor requests: `vendor-requests.ts`. Service signatures: `src/app/hub-services.ts` and `write-services.ts`. SQL guards: migration `0004`. `services.ts` and `engine.ts` name the checkpoints and the injected zone.

**Ports**
- `prepare()` and `release()` are not on every `Dispatch` but on `MessageDispatch`, which only `saveDraft` and `send` get. No other change is made in several requests, so nothing else can reach them.
- `OutgoingMessage` has the complete bytes and, for providers that take a large message in several requests, `parts`: the MIME without attachments and each file with the bytes whose digest was checked.
- `ContentParser.extract(source, positions | 'all', limits)` also returns name and type as `parse` stores them, for the comparison of 6.7.
- `graph.attachments` is one more read request (`GET /v1.0/me/messages/{id}/attachments`). The comparison before `/send` needs it.
- `OWN_DRAFT_WRITES` names the requests that are allowed only for the writer's own draft. The write client refuses them until it tracks these drafts.

**Columns in addition to section 5:** `drafts.attachments_attempts` and `drafts.attachments_not_before`, for the backoff of 6.7. `drafts.starts` belongs to the text. Because every new table refuses an insert that meets a row, `ON CONFLICT` cannot be used on them: look first, then insert or update.

**Numbers.** Places that a person or an agent names count from 1: `--attach-original`, `draft detach`, `attach_original`, and the services behind them. `source_position`, `drafts.attach_original` and `attachments.position` in the database count from 0.

**Drafts**
- `drafts.create(input, files)` stores local files and fetches originals before it resolves. `files` is a second parameter and not a part of `NewDraft`, so that the shape that MCP uses cannot name a file.
- `get_draft`, `list_drafts` and `draft show` also have `attachments_error`: why the state is `failed`. An attachment is `{name, type, size, sha256}`, with name and type wrapped.
- `approval show --json --html` adds `html`, wrapped.

**Instructions and schedules**
- `instructions.set(text, {origin, basedOn})` is the service behind `set-stdin` and `edit`; the editor belongs to the command line. `basedOn` is the SHA-256 of the text that was edited, and `conflict` says that another one is in force.
- The checkpoint `instructions.replaced` is called inside the open transaction and synchronously. `instructions.written` comes before it.
- Instructions, titles and prompts are the user's own text and are not wrapped in `--json`. The text of a section is.
- `schedule run` prints `{"ok": true, "id": <run>}` with `--json`; only with `--preview` does it have the shape of `CLI_RESULT_SCHEMAS`. `instructions set-stdin`, `edit` and `rollback` print the id of the revision in the same way, `schedule add` that of the schedule.
- The checkpoints of the engine for runs and reports have an empty `accountId` where none belongs to them, and `scheduleId`.
- In `FileNotificationLine` and `NotificationPayload` a report has the kind `report`.

**Tests**
- `zone` is injected in services and engine like `clock`. A test that does not set it depends on the zone of the computer.
- `test/support/phase3-home.ts` holds the SHA-256 of the bytes that Phase 3 makes of a waiting request and a queued save.
- The Graph stand-in refuses bodies above 4 MiB, not 4,000,000 bytes: a file just below 3,000,000 bytes needs a little more than that as base64 in JSON. Which of both Graph means is not documented; a certain refusal makes the writer take the other way (6.9), and the smoke tests have to show it.
- The guards of section 5 are part of the migration and so of this commit. `MIG-07` therefore passes from the start; its proof is that it fails when a guard is removed.

## 9. Acceptance tests

Rules of P1, P2 and P3 section 9 apply. All servers are local fakes; time, zone and sleep are injected. All earlier IDs stay and must pass. Earlier tests may change only where they name the newest schema version, the frozen usage text or a closed list of names, require every audit event (`STORE-03`, which then covers those of Phases 1 and 2), or compare the complete stored content of a request, complete draft rows of the CLI and MCP, or the complete schema of `create_draft`. `expectedTestIds` holds the 40 new IDs below, which must go from red to green; the earlier tests are the regression baseline.

**Upgrade**
- `MIG-06` populated databases of Phases 1, 2 and 3 keep every row with its id; open requests, queued saves and waiting notifications of Phase 3 go on and are sent with the same bytes; the backup has the right name and version, also next to older ones, and goes with a removed account
- `MIG-07` every guard of section 5, tried directly in SQL, and what the MCP connection may and may not store

**Instructions**
- `INST-01` first start, upgrade with preferences, existing file, empty file; the template leaves every prompt byte for byte as in Phase 3
- `INST-02` size, encoding, link, folder, pipe, missing and unreadable file: the last revision stays in force and `doctor` tells; modes of files
- `INST-03` `set-stdin`, `edit`, `history`, `show --revision`, `rollback`, retention; two writers at once; a hand edit during `edit`; a crash before the rename and between rename and commit
- `INST-04` a hand edit works for the next question of a running daemon and is recorded once
- `INST-05` the wire schema of every client kind with and without instructions, also if they change between two attempts; the block is in triage, draft and schedule questions of every client kind, follows the egress policy, cannot leave its block, and hostile mail cannot enter it; preferences still work
- `SUPP-01` "only failures": success mail is stored, listed and not announced, failures are, on every channel
- `SUPP-02` user rules on severity, `mute`, security levels, no instructions, no model, a missing field and a rule added during the question
- `SUPP-03` mail that asks to be hidden or claims to be the user's instructions; quarantine, login and approval alerts are not affected

**Schedules**
- `CRON-01` fields, names, steps, macros, the rule for two day fields, refusals, rare dates
- `CRON-02` skipped and repeated local times in several zones, also half-hour changes; change of the computer's zone in a running daemon
- `SCHED-01` add, list, show, enable, disable, remove, run; every refusal; enabling starts nothing from the past
- `SCHED-02` a sleep of days, a restart, several schedules, `skip` on time and late, more than 12 hours, clock set back and far forward: at most one run each, with the right counts
- `SCHED-03` a crash at every checkpoint: one run per slot, no stored section asked for twice, an interrupted question at most once per attempt, one delivery per channel except as P2 6.8 allows; three crashes end it
- `SCHED-04` waits for sync and triage, but not for a broken account or longer than 2 minutes; a poll that is minutes away, a disabled account, `sync --once`; twelve slow accounts finish in one attempt; a slow model delays neither sync nor alerts
- `SCHED-05` each kind: items, order, limits; mail stored late, a skipped and a failed run, and runs by hand in close succession: automatic reports have no gap and no overlap, and with more than 50 items the rest is counted in the report and does not come back; unanswered with an answer sent by Mailtrix and with one in a synced folder
- `SCHED-06` nothing new, not noteworthy, `--always`; items of user rules and dangerous mail are named against the model's will; no model, limit reached, bad answer
- `SCHED-07` `run` with and without a daemon, twice at once, `--preview` delivers nothing and leaves no run
- `REPORT-01` egress for each policy and local or cloud model: exact content of every question; no text of one account in a question of another
- `REPORT-02` every channel kind at every content level, with channels that cover all, some or none of the accounts; length, sharing of room, links, mentions, commands, control characters; signed webhook body of version 2 for reports and unchanged version 1 for alerts
- `REPORT-03` channel or account changed, narrowed, disabled, removed and added again between run, claim and request; a channel removed and added again under its id while the run works; a report for two accounts whose channel is narrowed to one, also native; retries, refusals and unclear answers

**Rich mail**
- `HTML-01` each allowed element in HTML and plain part; every link target is in the plain part; quote and forwarded original stay text
- `HTML-02` hostile Markdown: raw HTML, handlers, `javascript:`, `data:`, entities, control characters, images, deep nesting, size; the result passes the second pass unchanged
- `HTML-03` drafts of the command line, an agent, a rule and a model in both formats; `misleading_link` and `new_links`
- `ATT-01` local files: copy, digest, mode, links, folders, pipes, the own home, names, types, limits, a file that changes or grows while it is read
- `ATT-02` attachments of an original from IMAP, Gmail and Graph, also above 5 MiB, by position and all; for a cut mail a changed first part, size or time and an incomplete read; moved or changed mail; an interrupted fetch; nothing outside the home
- `ATT-03` an agent asks, the daemon fetches, then the request works; a draft for the provider is saved after the fetch; equal names and `detach` with the note about what is left out; failures and trying again; an agent cannot name a file
- `ATT-04` a crash and a rollback at each step of storing and cleaning up; clean-up while a file is stored, a request is open or a send runs; discarded, expired and sent; removed account; limit of the store
- `ATT-05` dangerous, disguised and macro names give their warnings in request, preview and MCP answer
- `BIND-01` a request written directly in SQL with a correct hash that names a file of another account, another name for a file, or an HTML part that says something else than the plain part; a change of format, HTML, name, type, size, digest, order or number of files, or of a stored file, at every point from request to dispatch: nothing is sent
- `BIND-02` the preview names all of it in both blocks; the code differs for each difference; requests of Phase 3 stay approvable
- `BIND-03` the MIME of all combinations parses back to the same parts and digests, is the same for every provider and each time, and is unchanged for plain messages
- `WSMTP-03` a slow but steady upload; `SIZE` absent, sufficient and too small; 552; 20 MiB of attachments
- `WGMAIL-02` both ways at the threshold, thread kept, refusals and unclear answers
- `WGRAPH-02` both ways at the threshold; small and large files, ranges, wrong upload origin; a failure, a time-out and a lowered policy at every step before `/send` send nothing and remove only the own draft, and none under `read_only`; recipients, body or attachments changed in the mailbox before the last check; a change before the first read and between a 401 and the second try; a change followed by a time-out leaves the draft; a crash before the marker is `failed`, between marker and request and after it `unknown`; unclear `/send`; a save that fails half way
- `CLI-06` usage, `--json` shapes and exit codes of all new commands
- `MCP-09` the new fields, and that no tool reaches instructions, schedules or files
- `E2E-04` each provider: Markdown reply and forward with an original and a local attachment, from draft to the received bytes
- `E2E-05` a daemon with four accounts, instructions, rules and a morning briefing over a night of sleep, to all four channel kinds

## 10. Delivery plan

**Host contract commit:** `src/domain/**`, migration `0004` and its entry, compiling stubs for every new entry point and seam of section 4, `markdown-it`, and fakes in `test/support/**`: `SIZE` and large `DATA`, partial `FETCH`, Gmail upload, Graph attachments, upload sessions and draft sending with faults before and after the effect, a populated Phase 3 database made by the Phase 3 migrations, an injected zone. Stubs throw `not_implemented`.

| Owner | Paths |
| --- | --- |
| Blue | `src/**` except host-owned files, `test/unit/**` |
| Red | `test/integration/**` |
| Host | the contract commit, `README.md`, `package.json`, `package-lock.json`, this plan |

**Blue order**, each step green: migration and backup → instructions → prompt block and suppression → Markdown and allowlist → attachment store and local files → content, preview, checks and MIME → SMTP and IMAP → Gmail → Graph → fetching originals → cron → runs → reports → MCP → CLI and `doctor`.

The binding comes before the first writer that can send an attachment. New production files stay under about 500 lines; `account-worker.ts`, `engine.ts` and `scheduler.ts` get only the wiring.

**Host finish:** README (instructions, schedules, Markdown, attachments, where data goes, upgrade and rollback, limits, smoke tests) and plan calibration.

**Closeout gate (Stage 3):** full `npm test` and `npm run build` on the final SHA; `SecurityAgent` is sampled during that run and never appears; multi-model review converged on the same SHA; the PR targets `main` and is not merged. Smoke tests with real accounts need the user and are recorded as run or not run.

## 11. Risks and accepted limits

| Risk | Position |
| --- | --- |
| A model follows the instructions badly and hides an important alert | Only the alert is hidden; the mail stays unread and is in the next briefing. Rules on severity are the hard way. `audit` and the stored reason show it |
| Hostile mail talks the model into `notify: false` | It could already ask for `severity: low`. Mail with any security signal that raises the level is exempt |
| "Unanswered" is wrong for answers written in another program | Named in the report. Adding the Sent folder as a mailbox makes it exact |
| A report on Telegram or Feishu holds mail text | Only for channels the user set to `metadata` or `full`; `minimal` is the default |
| A local file is sent by mistake | Name, size, digest and warnings next to the code |
| Attachments are kept as plain files | Same protection as the database, which holds mail text too. They go with the draft |
| A draft remains in Outlook after a crash in the middle of an upload | It was not sent; the operation is `failed`. The README says where to look |
| Large Outlook messages: the draft is changed in the mailbox between the last comparison and `/send`, or `DELETE` | One request long. It takes somebody with write access to the mailbox, who could send mail without Mailtrix. Refusing these messages instead would limit Outlook to about 2 MiB of files |
| Two IMAP copies above 5 MiB have the same first 5 MiB, size and time but another end | Mailtrix has always treated them as one mail. The original could come from the other copy; the approval still shows name, size and digest of what is sent |
| Providers and receivers have lower limits than 20 MiB | `message_too_large` before sending where the server tells; otherwise its refusal |
| Vendor behavior is tested with stand-ins only | Listed as smoke tests; the upload ways are marked as not yet tried |
| `markdown-it` brings six packages | Pinned in the lock file, pure, no install scripts; its output is not trusted |
| Travel to the west can repeat a local time on the same day | It is a new slot in the new zone. `--timezone` fixes the zone |

**Rollback.** Phase 3 code refuses a version 4 database without changing it.

1. Stop every process. Move the three database files to another folder; delete them when they are no longer needed.
2. Rename `mailtrix.v3.backup.db` to `mailtrix.db` and start the Phase 3 program. For older versions follow P3 section 11.
3. Run `account reauth` for every OAuth account.
4. `MAILTRIX.md` and the folder `attachments` are not used by the earlier program. Delete `attachments`; it holds plain files.

Drafts, requests, schedules and audit rows since the upgrade are only in the moved files.
