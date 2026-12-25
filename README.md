# Mailtrix

Mailtrix is a local-first, read-only email agent for macOS. A background daemon syncs your IMAP accounts into a local SQLite database, sorts new mail with rules and, if you allow it, a language model, and sends macOS notifications for what matters. A read-only MCP server lets local AI agents list, search and read that mail.

It never changes your mailbox: it cannot send, move, delete, draft or mark mail as read.

## Requirements

- macOS
- Node 26 or later
- An IMAP account that accepts a password or an app-specific password. OAuth-only accounts, such as most Gmail and Microsoft 365 accounts, are not supported yet.

## Install

```sh
npm ci
npm run build
npm link            # puts `mailtrix` on PATH
```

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

Then check the connection and run a first sync:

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
mailtrix doctor             # checks permissions, Keychain, lock, node path and account errors
mailtrix daemon uninstall
```

Accounts are polled every 2 minutes. Set `--poll-seconds` to between 60 and 300 when you add an account. Notifications appear under the name Script Editor; allow them in System Settings > Notifications.

If a server rejects the password, Mailtrix stops trying, so your account is not locked, and notifies you once. Run `mailtrix account set-password <id>`, or `mailtrix account resume <id>` if the password was right.

## Rules and preferences

Your rules always win over the model and the built-in defaults. They run in order, and for each field the first matching rule that sets it wins.

```sh
mailtrix rule add --name "Boss is urgent" --match '{"from_address":"boss@example.com"}' --action '{"severity":"urgent"}'
mailtrix rule add --name "Mute CI" --match '{"from_domain":"ci.example.com"}' --action '{"mute":true}'
mailtrix pref add "Invoices are important; conference invitations are not."
```

Match fields: `account_id`, `from_address`, `from_domain`, `subject_contains`, `body_contains`, `is_bulk`, `has_attachment`, `min_security_level`. Action fields: `category`, `severity`, `mute`. Preferences are plain text that is given to the model.

| Severity | What happens |
| --- | --- |
| `urgent` | Notification with sound |
| `important` | Silent notification |
| `normal`, `low` | No notification; listed in `unread` and `digest` |

Without a model, bulk mail is `low`, mail addressed directly to you is `important`, and the rest is `normal`.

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

Tools: `list_accounts`, `list_unread`, `search_emails`, `get_thread`, `classify_and_summarize`, `list_rules`, `get_digest`, `list_subscriptions`. Agents can read rules but not change them, so a hostile email cannot talk an agent into rewriting your rulebook.

**Your privacy policies do not apply to the agent.** They control what Mailtrix itself sends to a model. If you connect an agent that uses a cloud model, the mail it reads goes to that model.

**Hostile mail.** Everything that comes from an email is wrapped in `<untrusted_email>…</untrusted_email>` and escaped, so it cannot be mistaken for structure. That does not guarantee how an agent reacts to what it reads. Be careful with agents that can also run commands or send data.

## Security signals

Mailtrix marks failed sender authentication, misleading or odd links, spoofed display names, dangerous or disguised attachments, macros and hidden text. A signal can only raise the warning level. Attachment names and types are recorded, but attachments are not saved or scanned, and links are never opened.

`--trusted-authserv-id` makes Mailtrix display your provider's authentication results as verified. Set it only if the provider removes forged `Authentication-Results` headers from incoming mail.

## Where data is stored

- Mail, rules and the audit log: `~/Library/Application Support/Mailtrix/`, readable only by your user. The daemon's log, `daemon.log`, is in the same folder and contains no mail content. The database is not encrypted, so turn on FileVault. It is not pruned and grows over time.
- Passwords and API keys: macOS Keychain, service `com.mailtrix.credentials`.
- `mailtrix account remove <id>` deletes an account's mail and password. The audit log is kept.

To remove everything, run `mailtrix daemon uninstall`, remove each account and model (`account remove`, `llm remove`), then delete the folder.

| Variable | Purpose |
| --- | --- |
| `MAILTRIX_HOME` | Data folder. It must not be inside iCloud Drive |
| `MAILTRIX_KEYCHAIN` | Use this keychain file instead of the default. It must already exist |
| `MAILTRIX_NOTIFIER` | `macos` (default), `none`, or `file:<absolute path>` |
| `MAILTRIX_LAUNCH_AGENTS_DIR` | Where `daemon install` writes; `launchctl` is then not called |

## Known limits

- Any program running as your user can read the Keychain items through `/usr/bin/security`.
- Text hidden with CSS classes instead of inline styles is not detected.
- Mail is read up to 5 MiB. Larger mail is stored in part and marked.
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

Tests use a scripted IMAP server, a mock model server and a throwaway keychain. They never touch your accounts, your Keychain or `~/Library/LaunchAgents`. The design is in [docs/plans/phase1-mvp.md](docs/plans/phase1-mvp.md).

### Manual smoke test

These need a real account and are not automated:

1. `account add` and `account test` with a real iCloud account and an app-specific password.
2. The same with a server that uses a self-signed certificate and `--trust-cert`.
3. `daemon install`, then send yourself a mail that a rule marks as `urgent`. Expect one notification with sound within the polling interval.
4. Put the Mac to sleep for 5 minutes, wake it, and check that `mailtrix account list` shows a new sync.
5. Register the MCP server in an agent and ask for unread mail.
6. Check in another mail client that nothing was marked as read or moved.
