# Mailtrix

Mailtrix is a local-first, read-only email agent for macOS. A background daemon syncs your IMAP, Gmail and Outlook accounts into a local SQLite database, sorts new mail with rules and, if you allow it, a language model, and notifies you about what matters: on your Mac and, if you set it up, through a webhook, Telegram or Feishu/Lark. A read-only MCP server lets local AI agents list, search and read that mail.

It never changes your mailbox: it cannot send, move, delete, draft or mark mail as read.

## Requirements

- macOS
- Node 26 or later
- An IMAP account that accepts a password or an app-specific password, or a Gmail or Outlook/Microsoft 365 account with your own free [OAuth app registration](#gmail-and-outlook)

## Install

```sh
npm ci
npm run build
npm link            # puts `mailtrix` on PATH
```

### Upgrade from an earlier version

1. Run `mailtrix daemon uninstall`, and end running `mailtrix` commands and agents that use the MCP server. An old process and the upgrade must not write at the same time.
2. Install and build the new version.
3. Run `mailtrix sync --once`, which upgrades the database, then `mailtrix doctor` and `mailtrix daemon install`.

Before the upgrade, Mailtrix writes a copy of the old database to `mailtrix.v1.backup.db` in the data folder. It is deleted after 14 days, or as soon as you remove an account that it contains. To go back within that time:

1. Remove the Gmail and Outlook accounts and the channels, so that their secrets leave the Keychain.
2. Stop everything that uses Mailtrix, as in step 1 above.
3. Delete `mailtrix.db`, `mailtrix.db-wal` and `mailtrix.db-shm` together, and rename `mailtrix.v1.backup.db` to `mailtrix.db`.
4. Install the earlier version. A password or model key that you changed after the upgrade has to be entered again.

## Add an account

Passwords are typed at a hidden prompt, or read from stdin with `--password-stdin`. They are stored only in the macOS Keychain. Passing one as an argument is refused.

**iCloud** needs an [app-specific password](https://support.apple.com/102654):

```sh
mailtrix account add --id icloud --address you@icloud.com --preset icloud
```

**Any other IMAP server:**

```sh
mailtrix account add --id work --address you@example.com --host imap.example.com
```

The defaults are implicit TLS on port 993. For STARTTLS use `--tls starttls` (port 143). There is no unencrypted mode. Use `--username` if the login name differs from the address, and `--mailbox <path>` (repeatable) to sync more than `INBOX`.

**Self-signed or private certificates.** Export the server's certificate as PEM, check its fingerprint with your administrator, and pin it for that account:

```sh
openssl s_client -connect imap.example.com:993 -showcerts </dev/null | openssl x509 -outform PEM > server.pem
openssl x509 -in server.pem -noout -fingerprint -sha256
mailtrix account add --id work --address you@example.com --host imap.example.com --trust-cert server.pem
```

The pinned certificate replaces the system roots for that account only. Certificate checks are never turned off.

### Gmail and Outlook

These accounts use OAuth instead of a password. Mailtrix asks only for read access (`gmail.readonly`, or `Mail.Read` with `offline_access`) and refuses a login that grants more. There is no shared Mailtrix app, so you register your own once and pass its client id. A client id is not a secret.

**Gmail**

1. In the [Google Cloud console](https://console.cloud.google.com/), create a project and enable the Gmail API.
2. Set up the OAuth consent screen, add the scope `https://www.googleapis.com/auth/gmail.readonly`, and add your address as a test user.
3. Create an OAuth client of the type **Desktop app**.

```sh
mailtrix account add --provider gmail --id gmail --address you@gmail.com --client-id <client id>
```

The client secret is typed at a hidden prompt, or read from stdin with `--client-secret-stdin`. Use `--no-client-secret` if your client has none. While the Google app is in the status "Testing", its logins end after 7 days, and you have to run `account reauth` each time. Change the publishing status to avoid that.

`--mailbox` takes a label, by name or id. Trash, spam and drafts are never synced.

**Outlook, Hotmail and Microsoft 365**

1. In the [Microsoft Entra admin center](https://entra.microsoft.com/), register an app and choose which kinds of accounts it supports.
2. Under Authentication, add the platform **Mobile and desktop applications** with the redirect URI `http://localhost`. For `--device-code`, also allow public client flows. Do not create a client secret.
3. Under API permissions, add the delegated Microsoft Graph permission `Mail.Read`. An organization may require an administrator to approve it.

```sh
mailtrix account add --provider outlook --id outlook --address you@outlook.com --client-id <client id>
```

`--tenant` is `common` by default. Use `consumers`, `organizations` or your tenant's id if the app supports only those accounts.

**Choose the right Microsoft account in the browser.** With read access to mail only, Mailtrix cannot see which address you logged in with, so it does not notice a wrong account at the first login. Later logins with another account are refused.

**Login.** Your browser opens, and the login has to be finished within 5 minutes on the same computer. `--no-browser` only prints the address. `--device-code` (Outlook only) shows a code that you enter on any device. If a login expires or is revoked, Mailtrix notifies you once. Run `mailtrix account reauth <id>`; your mail stays.

### First sync

Check the connection and run a first sync:

```sh
mailtrix account test work
mailtrix sync --once
mailtrix unread
```

The first sync loads the last 14 days, up to 500 messages per mailbox, without notifications and without sending anything to a model.

## Run in the background

```sh
mailtrix daemon install     # LaunchAgent, starts at login
mailtrix daemon status
mailtrix doctor             # checks permissions, Keychain, daemon, backup, channels, node path and accounts
mailtrix daemon uninstall
```

Accounts are polled every 2 minutes. Set `--poll-seconds` to between 60 and 300 when you add an account. Notifications on your Mac appear under the name Script Editor; allow them in System Settings > Notifications.

If the Keychain is locked, syncing waits until you unlock it. Mailtrix checks this first, so that the background daemon does not open a password dialog.

If a server rejects the password, Mailtrix stops trying, so your account is not locked, and notifies you once. Run `mailtrix account set-password <id>`, or `mailtrix account resume <id>` if the password was right.

## Rules and preferences

Your rules always win over the model and the built-in defaults. They run in order, and for each field the first matching rule that sets it wins.

```sh
mailtrix rule add --name "Boss is urgent" --match '{"from_address":"boss@example.com"}' --action '{"severity":"urgent"}'
mailtrix rule add --name "Mute CI" --match '{"from_domain":"ci.example.com"}' --action '{"mute":true}'
mailtrix pref add "Invoices are important; conference invitations are not."
```

| Match field | Meaning |
| --- | --- |
| `account_id`, `from_address` | Exactly this account or sender |
| `from_domain` | This domain and its subdomains |
| `from_name_contains`, `subject_contains`, `body_contains` | Contains this text |
| `keywords_any` | A list; subject or body contains one of them |
| `category` | The category that the mail got from another rule, the model or the defaults |
| `is_bulk`, `has_attachment`, `thread_flagged` | `true` or `false`. `thread_flagged`: you flagged a mail of the thread |
| `list_key` | Exactly this mailing list: `list_key` in `mailtrix subscriptions --json`, without the `<untrusted_email>` tags |
| `priority` | `high`, `normal` or `low`, as the sender claims |
| `min_thread_severity` | An earlier mail of the thread has at least this severity |
| `min_security_level`, `security_codes_any` | Security signals of the mail |

All given fields have to match. Action fields: `category`, `severity`, `mute`, `digest_section`. A rule that matches on `category` cannot set it. Preferences are plain text that is given to the model.

| Severity | What happens |
| --- | --- |
| `urgent` | Notification with sound |
| `important` | Silent notification |
| `normal`, `low` | No notification; listed in `unread` and `digest` |

Without a model, bulk mail is `low`, mail addressed directly to you is `important`, and the rest is `normal`.

### Digest sections

`mailtrix digest` shows the newsletters and mailing lists of a day. You can sort them into sections, by hand or with a rule:

```sh
mailtrix section add --id news --title "News"
mailtrix subscriptions                      # shows the subscription ids
mailtrix section assign 12 news             # `none` removes the assignment
mailtrix rule add --name "Dev lists" --match '{"from_domain":"lists.example.com"}' --action '{"digest_section":"news"}'
mailtrix digest --section news
```

An assignment by hand wins over rules. Otherwise the newest mail of a subscription decides.

## Notify other places (optional)

Besides your Mac, notifications can go to a webhook, Telegram or Feishu/Lark. **These messages leave your computer.** The privacy policy of an account does not apply to them; each channel has its own content level:

| `--content` | What is sent about a mail |
| --- | --- |
| `minimal` (default) | The account's label and "New urgent mail" or "New important mail", nothing from the mail |
| `metadata` | Sender and subject |
| `full` | Sender, subject and summary |

```sh
mailtrix channel add --id phone --kind telegram --chat-id 123456789
mailtrix channel add --id team --kind feishu --min-severity urgent
mailtrix channel add --id hook --kind webhook --content metadata --account work
mailtrix channel test phone
```

URLs, bot tokens and signing secrets are typed at a hidden prompt, or read from stdin as one JSON object with `--secrets-stdin`: `{"url":"…","secret":"…"}`, or `{"token":"…"}` for Telegram. They are stored only in the Keychain.

- A channel covers all accounts until you name some with `--account` (repeatable). `metadata` and `full` need `--account` or `--all-accounts` in the same command.
- `channel update`, `enable`, `disable` and `remove` also withdraw what is waiting and no longer allowed. Lowering the content withdraws all waiting mail. A request that was already sent cannot be recalled.
- The channel `native` is your Mac. You can change and disable it, but not remove it.
- A failed delivery is tried up to 3 times. `mailtrix doctor` shows how the last one of each channel ended.

**Webhook.** Mailtrix sends a JSON `POST` with `version`, `id`, `kind`, `severity`, `account_id`, `account_label`, `title`, `body` and `created_at`. Any 2xx answer counts as success. A message may arrive twice with the same `id`. With a signing secret, `X-Mailtrix-Signature` is `v1=` and the hex HMAC-SHA256 of the `X-Mailtrix-Timestamp` header, a dot and the exact body.

The URL must use `https` and lead to a public address. `--allow-local-network` lifts the address check for this one webhook and allows `http` on `127.0.0.1` and `[::1]`.

## Use a language model (optional)

```sh
# Local
mailtrix llm add --id local --provider ollama --base-url http://127.0.0.1:11434 --model <model> --local --no-key
mailtrix llm assign work local

# Cloud
mailtrix llm add --id cloud --provider anthropic --base-url https://api.anthropic.com --model <model>
mailtrix llm assign work cloud
mailtrix account set-policy work cloud_metadata
```

Providers: `openai-compatible`, `anthropic`, `gemini`, `ollama`. `mailtrix llm test <id>` sends fixed synthetic text, never your mail.

Each account has a privacy policy, which starts as `local_only`:

| Policy | A local model gets | A cloud model gets |
| --- | --- | --- |
| `local_only` (default) | Full content | Nothing; rules are used instead |
| `cloud_metadata` | Full content | Subject, sender, security signals and attachment names |
| `cloud_full` | Full content | Full content |

A model counts as local only if its address is on this computer and you declared it with `--local`. Ollama models that run in Ollama's cloud count as cloud. `--local` explains this and asks for confirmation. Declare a service local only if you know that it does not pass requests on, because Mailtrix cannot detect that.

A policy change applies to every request that starts after it. A request that was already sent cannot be recalled. Every attempt is written to the local audit log, without mail content.

## Connect an AI agent (MCP)

The MCP server runs over stdio:

```json
{
  "mcpServers": {
    "mailtrix": { "command": "mailtrix", "args": ["mcp"] }
  }
}
```

If the client does not find the command, use the full path that `which mailtrix` prints. Use `["mcp", "--account", "work"]` to expose only some accounts. The server opens the database read-only and has no access to the Keychain or your mail server.

Tools: `list_accounts`, `list_unread`, `search_emails`, `get_thread`, `classify_and_summarize`, `list_rules`, `get_digest`, `list_subscriptions`, `list_digest_sections`. Agents can read rules but not change them, so a hostile email cannot talk an agent into rewriting your rulebook.

**Your privacy policies do not apply to the agent.** They control what Mailtrix itself sends to a model. If you connect an agent that uses a cloud model, the mail it reads goes to that model.

**Hostile mail.** Everything that comes from an email is wrapped in `<untrusted_email>…</untrusted_email>` and escaped, so it cannot be mistaken for structure. That does not guarantee how an agent reacts to what it reads. Be careful with agents that can also run commands or send data.

## Security signals

Mailtrix marks failed sender authentication, misleading or odd links, spoofed display names, dangerous or disguised attachments, macros and hidden text. A signal can only raise the warning level. Attachment names and types are recorded, but attachments are not saved or scanned, and links are never opened.

`--trusted-authserv-id` makes Mailtrix display your provider's authentication results as verified. Set it only if the provider removes forged `Authentication-Results` headers from incoming mail.

## Where data is stored

- Mail, rules and the audit log: `~/Library/Application Support/Mailtrix/`, readable only by your user. The daemon's log, `daemon.log`, is in the same folder and contains no mail content. The database is not encrypted, so turn on FileVault. It is not pruned and grows over time.
- Passwords, OAuth logins, API keys and channel secrets: macOS Keychain, service `com.mailtrix.credentials`.
- `mailtrix account remove <id>` deletes an account's mail and its password or login. To withdraw the access of an OAuth app as well, use your Google or Microsoft account settings. The audit log is kept.

To remove everything, run `mailtrix daemon uninstall`, remove each account, model and channel (`account remove`, `llm remove`, `channel remove`), then delete the folder.

| Variable | Purpose |
| --- | --- |
| `MAILTRIX_HOME` | Data folder. It must not be inside iCloud Drive |
| `MAILTRIX_KEYCHAIN` | Use this keychain file instead of the default. It must already exist |
| `MAILTRIX_NOTIFIER` | How the channel `native` shows notifications: `macos` (default), `none`, or `file:<absolute path>` |
| `MAILTRIX_LAUNCH_AGENTS_DIR` | Where `daemon install` writes; `launchctl` is then not called |

## Known limits

- Any program running as your user can read the Keychain items through `/usr/bin/security`.
- Text hidden with CSS classes instead of inline styles is not detected.
- Mail is read up to 5 MiB. Larger mail is stored in part and marked.
- If the Keychain locks in the moment between the check and the access, macOS may still show its password dialog.
- Old mail that you move into a synced Gmail label or Outlook folder is not loaded. New mail is.
- After a crash during delivery, a notification may appear twice.
- Mail that the server dates more than 24 hours before the previous successful sync is stored and listed, but does not notify.
- Someone who knows a thread's Message-ID can write into that thread and delay notifications for it by up to 30 minutes. The mail is still listed as unread, and higher severity still notifies.

## Development

```sh
npm test            # type check and all tests
npm run typecheck
npm run build
node --test --test-name-pattern "^SYNC-03 " "test/**/*.test.ts"
```

Tests use a scripted IMAP server, offline fakes of Google, Microsoft, Telegram and Feishu, a mock model server and a throwaway keychain. They never touch your accounts, your Keychain or `~/Library/LaunchAgents`. The design is in [docs/plans/phase1-mvp.md](docs/plans/phase1-mvp.md) and [docs/plans/phase2-oauth-rules-channels.md](docs/plans/phase2-oauth-rules-channels.md).

### Manual smoke test

These need a real account and are not automated:

1. `account add` and `account test` with a real iCloud account and an app-specific password.
2. The same with a server that uses a self-signed certificate and `--trust-cert`.
3. `daemon install`, then send yourself a mail that a rule marks as `urgent`. Expect one notification with sound within the polling interval.
4. Put the Mac to sleep for 5 minutes, wake it, and check that `mailtrix account list` shows a new sync.
5. Register the MCP server in an agent and ask for unread mail.
6. Add a real Gmail account and a real Outlook account, the latter once with `--device-code`. Run `account test`, a sync and `account reauth` for each.
7. Add a Telegram, a Feishu and a webhook channel and run `channel test` for each.
8. Lock the Keychain while the daemon runs. Expect no password dialog, and a sync after you unlock it.
9. Check in another mail client that nothing was marked as read or moved.
