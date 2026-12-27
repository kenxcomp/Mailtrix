# Mailtrix

Mailtrix is a local-first email agent for macOS. A background daemon syncs your IMAP, Gmail and Outlook accounts into a local SQLite database, sorts new mail with rules and, if you allow it, a language model, and notifies you about what matters: on your Mac and, if you set it up, through a webhook, Telegram or Feishu/Lark. It follows [standing instructions](#standing-instructions) that you write in plain language, and can send you [reports on a schedule](#scheduled-reports). From Telegram or Feishu/Lark you can also [talk to it](#talk-to-mailtrix-in-telegram-or-feishu) and confirm changes. An MCP server lets local AI agents list, search and read that mail.

**It changes nothing in your mailbox until you allow it.** Every account starts read-only. You can then [allow more, account by account](#let-mailtrix-write): drafts, labels, archiving and quarantine, and sending. An agent or a rule can prepare a mail, but nothing is sent, forwarded or deleted until you have read it and approved it, in a terminal or, if you set that up, with a code in your chat.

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

Before the upgrade, Mailtrix writes a copy of the old database to the data folder: `mailtrix.v4.backup.db`, or the one with the number of your version (`v3`, `v2`, `v1`) if you come from an older one. It is deleted after 14 days, or as soon as you remove an account that it contains. Write policies, rules, waiting requests and channels stay as they are. If you come from version 1 or 2, every account is read-only, as before.

To go back within that time:

1. Remove every chat bot with `chat remove`, so that its secret leaves the Keychain. If you come from version 1 or 2, set every account to `read_only` with `account set-write-policy`. If you come from the first version, also remove the Gmail and Outlook accounts and the channels, so that their secrets leave the Keychain.
2. Stop everything that uses Mailtrix, as in step 1 above.
3. Move `mailtrix.db`, `mailtrix.db-wal` and `mailtrix.db-shm` together to another folder, and rename the backup to `mailtrix.db`. The moved files contain mail, and the only record of drafts, approvals, schedules and chats since the upgrade; delete them when you no longer need them. If the earlier version is older than schedules and `MAILTRIX.md`, delete the folder `attachments` too: it holds plain files, and that version does not use it. `MAILTRIX.md` keeps its last text.
4. Install the earlier version. Run `account reauth` for every Gmail and Outlook account. A password or model key that you changed after the upgrade has to be entered again.

Mail that was sent, moved or deleted stays so.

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

These accounts use OAuth instead of a password. Mailtrix asks only for read access (`gmail.readonly`, or `Mail.Read` with `offline_access`) and refuses a login that grants more, until you [raise the account's write policy](#let-mailtrix-write). There is no shared Mailtrix app, so you register your own once and pass its client id. A client id is not a secret.

**Gmail**

1. In the [Google Cloud console](https://console.cloud.google.com/), create a project and enable the Gmail API.
2. Set up the OAuth consent screen, add the scope `https://www.googleapis.com/auth/gmail.readonly` (and those of the [write policy](#scopes) you want to use), and add your address as a test user.
3. Create an OAuth client of the type **Desktop app**.

```sh
mailtrix account add --provider gmail --id gmail --address you@gmail.com --client-id <client id>
```

The client secret is typed at a hidden prompt, or read from stdin with `--client-secret-stdin`. Use `--no-client-secret` if your client has none. While the Google app is in the status "Testing", its logins end after 7 days, and you have to run `account reauth` each time. Change the publishing status to avoid that.

`--mailbox` takes a label, by name or id. Trash, spam and drafts are never synced.

**Outlook, Hotmail and Microsoft 365**

1. In the [Microsoft Entra admin center](https://entra.microsoft.com/), register an app and choose which kinds of accounts it supports.
2. Under Authentication, add the platform **Mobile and desktop applications** with the redirect URI `http://localhost`. For `--device-code`, also allow public client flows. Do not create a client secret.
3. Under API permissions, add the delegated Microsoft Graph permission `Mail.Read` (and those of the [write policy](#scopes) you want to use). An organization may require an administrator to approve it.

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

All given fields have to match. Action fields: `category`, `severity`, `mute`, `digest_section`, and those that [change something](#rules-that-act). A rule that matches on `category` cannot set it. Preferences are plain text that is given to the model.

| Severity | What happens |
| --- | --- |
| `urgent` | Notification with sound |
| `important` | Silent notification |
| `normal`, `low` | No notification; listed in `unread` and `digest` |

Without a model, bulk mail is `low`, mail addressed directly to you is `important`, and the rest is `normal`.

### Standing instructions

`MAILTRIX.md` in the [data folder](#where-data-is-stored) holds what you want in plain language: what matters, what is worth a notification, and the style and language of texts. Mailtrix creates it with examples inside comments, which change nothing. Edit the file with any editor, or with these commands:

```sh
mailtrix instructions edit                          # opens $VISUAL or $EDITOR
mailtrix instructions show
mailtrix instructions set-stdin < instructions.md
mailtrix instructions history                       # the newest 50 versions
mailtrix instructions rollback 3
```

For example: "Do not notify me about successful builds and backups, only about failures." The mail is still stored and listed as unread; only the notification is left out.

- The instructions go into the questions for sorting mail, for drafts and for reports, so they need a [language model](#use-a-language-model-optional). A change works from the next question on.
- They never hide a notification for mail with a security warning, or for mail that a rule of yours makes `important` or `urgent`. To be certain about a sender, use a rule.
- **Write no secrets into the file.** Each account's model gets the text whenever it gets a question, also a cloud model.
- The file can have 16 KiB. If it is missing, too large or not readable, the last good version stays in force, and `mailtrix doctor` says why. To have no instructions, empty the file.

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

## Scheduled reports

```sh
mailtrix schedule add --id morning --kind briefing --cron "0 8 * * 1-5"
mailtrix schedule add --id open --kind followups --cron "0 16 * * *" --unanswered-days 3
mailtrix schedule add --id invoices --kind custom --cron "0 9 1 * *" --prompt "List invoices with amount and due date." --account work --channel phone
mailtrix schedule run morning --preview     # shows the report and delivers nothing
mailtrix schedule show morning              # next times, and the last report
```

| Kind | Content |
| --- | --- |
| `briefing` | New mail since the last report, the most important first, without bulk mail |
| `followups` | Important mail of the last 8 days that is still unread, and conversations that wait for your answer |
| `digest` | Newsletters and mailing lists by section, and counts of other mail |
| `custom` | New mail, treated as your `--prompt` says |

- `--cron` has the usual five fields, or `@hourly`, `@daily`, `@weekly` or `@monthly`. Two times must be at least 15 minutes apart. The time zone is that of your Mac, unless you give one with `--timezone`.
- **After sleep, a schedule runs once,** for the newest time that it missed, unless that is more than 12 hours ago. With `--catch-up skip` it waits for the next time. The daemon has to run.
- A report covers all accounts unless you name some with `--account`. It goes to your Mac unless you name channels with `--channel`. Each channel gets only the accounts it covers, and as much as its [content level](#notify-other-places-optional) allows; your Mac shows one line.
- Each account's part is written by the model of that account under its privacy policy, and counts towards its daily limit. Without a model the part is a list.
- A part names at most 50 mails and counts the rest. Mail that one of your rules makes important or urgent is also named separately, up to 50 of it. If a report is too long for a chat, the rest is cut first.
- Without news there is no report. `--always` sends a short one anyway.
- "Waits for your answer" means that Mailtrix has seen none. It knows the answers that it sent itself and mail from your address in the mailboxes it syncs. Add your Sent folder with `--mailbox` to make this exact.

`schedule run <id>` without `--preview` leaves the work to the daemon or the next `sync --once`. Such a report repeats what the last one may have shown and takes nothing from the next one.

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

**Webhook.** Mailtrix sends a JSON `POST` with `version`, `id`, `kind`, `severity`, `account_id`, `account_label`, `title`, `body` and `created_at`. Any 2xx answer counts as success. A message may arrive twice with the same `id`. [Scheduled reports](#scheduled-reports) have `version` 2 and `kind` `report`, with `account_id` and `account_label` `null`; `body` has up to 8,000 characters. Notifications about mail keep `version` 1. Before you name a webhook in a schedule, make sure that its receiver accepts both. With a signing secret, `X-Mailtrix-Signature` is `v1=` and the hex HMAC-SHA256 of the `X-Mailtrix-Timestamp` header, a dot and the exact body.

The URL must use `https` and lead to a public address. `--allow-local-network` lifts the address check for this one webhook and allows `http` on `127.0.0.1` and `[::1]`.

## Let Mailtrix write

Each account has a write policy. Every level includes the ones before it.

| Policy | Mailtrix may |
| --- | --- |
| `read_only` (default) | Change nothing. Drafts stay on this computer |
| `drafts_only` | Save drafts in the Drafts folder of your provider |
| `triage_actions` | Label, archive, move to a folder (IMAP) and move to Junk, by a rule of yours or after your approval |
| `gated_send` | Send, forward and delete, **each time only after your approval** |

```sh
mailtrix account set-write-policy work gated_send
```

Raising a policy asks you to type the account's id in a terminal. Gmail and Outlook then open a login for the wider access. Lowering takes effect at once: what is waiting is cancelled, and raising it again does not bring it back.

**Sending through your own server** needs SMTP settings. iCloud has them already.

```sh
mailtrix account set-smtp work --host smtp.example.com                # TLS on port 465
mailtrix account set-smtp work --host smtp.example.com --tls starttls # port 587
mailtrix account set-folder work junk "Spam"                          # if the server does not name its folders
```

The account's password is used, and `--trust-cert` works as for IMAP. Mailtrix stores a copy of each sent mail in Sent. If your server does that itself and you see two copies, use `--sent-copy server`.

### Scopes

| Policy | Gmail | Outlook |
| --- | --- | --- |
| `read_only` | `gmail.readonly` | `Mail.Read` |
| `drafts_only` | `gmail.readonly`, `gmail.compose` | `Mail.ReadWrite` |
| `triage_actions` | `gmail.modify` | `Mail.ReadWrite` |
| `gated_send` | `gmail.modify` | `Mail.ReadWrite`, `Mail.Send` |

**These permissions allow more than the policy does.** Google's `gmail.compose` also permits sending, Microsoft's `Mail.ReadWrite` also permits moving and deleting, and an IMAP password always permits everything. Between these steps only Mailtrix enforces your policy. After you lower a policy, the stored login can still do more until you run `mailtrix account reauth <id>`. Microsoft may keep the consent beyond that; you can withdraw it in your account settings.

### Drafts

```sh
mailtrix draft create --account work --kind reply --message 42 --intent "Yes to Tuesday, ask for the address"
mailtrix draft create --account work --kind new --to bob@example.com --subject "Minutes" --body-stdin < minutes.txt
mailtrix draft show <draft id>
mailtrix draft update <draft id> --body-stdin
mailtrix draft save <draft id>          # to the Drafts folder of your provider; needs drafts_only
mailtrix draft send <draft id>          # asks for your approval, sends nothing yet
```

`--kind` is `reply`, `reply_all`, `forward` or `new`. With `--intent` you give notes, and the account's model writes them out, under the same privacy policy as for sorting mail. Without a model, or if it may not see the mail, your notes become the text. A model never chooses recipients or the subject.

- With `--format markdown` your text is sent as HTML together with a plain version of it. Headings, emphasis, lists, quotes, tables, code and links work. Raw HTML is shown as text, and an image becomes a link, so nothing is loaded when the mail is opened. A quoted or forwarded original stays plain text.
- Invisible characters are removed, so emoji that are joined from several can fall apart.
- A draft is deleted 30 days after its last change.
- **A draft in your provider's Drafts folder is no longer under Mailtrix' control.** It looks like one of your own and shows none of the warnings below. Read it before you send it from another mail program.

#### Attachments

```sh
mailtrix draft create --account work --kind new --to bob@example.com --subject "Offer" --format markdown --attach offer.pdf --body-stdin < offer.md
mailtrix draft create --account work --kind forward --message 42 --to bob@example.com --attach-original all
mailtrix draft attach <draft id> second.pdf
mailtrix draft detach <draft id> 1
```

- Mailtrix copies a file when you attach it. Later changes to your file do not change the draft.
- A forward names the attachments of the original, but includes only those that you ask for: `all`, or their numbers, such as `1,3`. They are fetched from your provider.
- A message can have 25 files with 20 MiB in total. Many servers accept less.
- The copies are plain files in the [data folder](#where-data-is-stored), readable only by your user. They are deleted after no draft and no request needs them any more.
- **Outlook:** a message above about 2 MiB is first built as a draft in your mailbox and then sent. If that is interrupted, the draft can stay there. Look into Drafts after an error, and delete it yourself.

### Approve

`draft send`, `mail label`, `mail archive`, `mail move`, `mail quarantine` and `mail delete` only make a request. So does everything that an agent asks for. Nothing happens until you approve it:

```sh
mailtrix approval list
mailtrix approval approve <id>
mailtrix approval reject <id>
```

`approve` shows the complete text, the name, type, size and SHA-256 of each attachment, who chose each recipient, what will change and where, and warnings: for example a recipient that was not part of the conversation, a look-alike address, a `Reply-To` that differs from the sender, links that a model added or that show another address than they open, or a dangerous attachment. For a Markdown mail you see the plain version, which names every link target; `mailtrix approval show <id> --html` prints the HTML. You then type the 6-character code that is shown. It is the beginning of a hash of everything you saw, and the same content is checked again directly before it is sent. There is no option that skips this, and the code cannot come from a pipe. The only other place for a code is [a chat](#codes) that you set up.

A request to send, forward or delete is valid for 24 hours, others for 7 days. If a request turns out differently from what you want, reject it and make a new one.

`mail move <message id> <folder>` is for IMAP and needs a folder that exists. Use `mail delete` and `mail quarantine` for the trash and Junk. `mail category <message id> <category>` corrects how Mailtrix sorted a mail; that changes nothing in your mailbox and needs no approval.

`mail delete` moves to the trash. `--permanent` erases for good; Gmail does not offer that to Mailtrix.

**If the result is `unknown`,** the connection broke at a moment when the server may already have acted. Mailtrix does not try again, because a second mail is worse than a question. Look into your mailbox before you ask again.

### Rules that act

These action fields change something without asking each time. Such a rule is a standing permission, so `rule add` and `rule enable` ask you to type its name in a terminal.

| Action field | Effect on new mail |
| --- | --- |
| `apply_label` | A Gmail label that exists, an Outlook category or an IMAP keyword. Many mail programs do not show IMAP keywords |
| `archive`, `quarantine` | `true`: move to the archive, or to Junk |
| `move_to` | The name of a folder that exists, for a rule with an `account_id` of an IMAP account. Not together with `archive` or `quarantine` |
| `kenotex` | `todo` or `event`: see [Kenotex](#kenotex-optional) |
| `draft` | Prepare a reply or forward from your notes: `{"kind":"reply","intent":"…"}`, or `{"kind":"forward","to":["…"],"intent":"…"}`. With `"save":"provider"` it goes to the Drafts folder |

```sh
mailtrix rule add --name "File receipts" --match '{"from_domain":"shop.example.com"}' --action '{"apply_label":"Receipts","archive":true}'
```

No rule can send, forward or delete. An acting rule cannot use the conditions `category` and `min_thread_severity`, because mail could influence them through the model. Mail with a high security level is never archived by a rule.

### Suspicious mail

In an account with `triage_actions` or more, mail that looks like phishing or malware leads to a request to move it to Junk. With a rule like this one it is moved at once, and you get a notice instead of the usual notification:

```sh
mailtrix rule add --name "Quarantine" --match '{"min_security_level":"high"}' --action '{"quarantine":true}'
```

### Audit log

```sh
mailtrix audit list
mailtrix audit verify
```

Every request, decision and change is written to a local log, without addresses, subjects or text. Each entry contains a hash over the ones before it, so `audit verify` finds entries that were changed or removed. It cannot find out that the newest ones were cut off, or that someone recalculated the whole log.

### Kenotex (optional)

Mailtrix can turn a mail into a todo or an event in the Kenotex app on the same Mac. Start Kenotex and turn on its Local API first (Settings > Local API).

```sh
mailtrix kenotex categories
mailtrix kenotex enable --category <id> --account work
mailtrix kenotex propose 42 --kind todo --deadline 2026-07-01
```

A proposal needs your approval. A rule with `kenotex` creates items directly, up to 20 a day for each account; for suspicious mail it only makes a request. An item contains a title, dates, the sender's address and a reference, never the text of the mail, though a title written by a model can mention a fact from it. **Kenotex may sync its items through iCloud**, so you name the accounts that may use it.

Mailtrix sends Kenotex' access token only after it has checked that the running app is the one you enabled. macOS may ask once whether `node` may read the data of Kenotex.

## Talk to Mailtrix in Telegram or Feishu

With a chat bot you can ask about your mail from your phone, write and refine a reply, attach files, sort, archive and delete. The daemon connects to the service, so your Mac needs no public address and no open port. A bot is off until you enable it.

**The chat leaves your computer.** Telegram can read everything that you and the bot write: chats with bots have no end-to-end encryption. The same is true for Feishu (ByteDance) and the administrators of your organization there. Whoever holds an unlocked phone of a listed user can read the answers and confirm changes; `mailtrix chat disable <id>` ends that within seconds.

What a bot may show has no default, you choose it with `--content`:

| `--content` | In the chat |
| --- | --- |
| `metadata` | Sender, subject, date, category, names of files, and your own drafts. Replies have no quote, and forwards are for the terminal |
| `full` | Also bodies and summaries |

The write policy of each account still decides what can be changed at all: `triage_actions` to label, archive and move, `gated_send` to send and delete. A chat can never change policies, logins, channels, models, bots or the MCP server.

### Set up Telegram

1. In Telegram, write `/newbot` to [@BotFather](https://t.me/BotFather) and copy the token. Use a bot that no other program polls, and that has no webhook.
2. Add the bot. It asks for the token at a hidden prompt; `--channel phone` takes the one of a Telegram [channel](#notify-other-places-optional) instead.

   ```sh
   mailtrix chat add --id tg --kind telegram --content full --account work
   mailtrix chat enable tg --discover     # answers nobody, only notes who writes
   ```

3. Write something to the bot, then list yourself and enable it:

   ```sh
   mailtrix chat senders tg               # shows the ids of user and chat
   mailtrix chat allow tg --user 123456789 --chat 123456789
   mailtrix chat test tg --send
   mailtrix chat enable tg
   ```

### Set up Feishu or Lark

1. In the [developer console](https://open.feishu.cn/app) (Lark: [open.larksuite.com](https://open.larksuite.com/app)) create a custom app (企业自建应用) only for Mailtrix, and add the bot capability. If another program uses the same app, each event reaches only one of the two.
2. Give it the scopes `im:message.p2p_msg:readonly`, `im:message:send_as_bot` and, for files, `im:message:readonly`. Only for groups: `im:message.group_at_msg:readonly`.
3. Publish a version, with yourself in its range of users.
4. Add the bot with the app id and the app secret. For Lark add `--host larksuite.com`. Then start it, because the console saves the next step only while a client is connected:

   ```sh
   mailtrix chat add --id fs --kind feishu --content full --account work
   mailtrix chat enable fs --discover
   ```

5. Under Events & Callbacks (事件与回调) choose the long connection (使用长连接接收事件) and add the event `im.message.receive_v1`. Publish again if the console asks for it.
6. Write to the bot, then continue with `chat senders`, `chat allow` and `chat enable` as above. The ids begin with `ou_` and `oc_`.

The daemon has to run. `mailtrix doctor` shows the state of each bot.

### Who may speak

Only a listed user in a listed chat. Everybody else gets no answer, and of their messages only the ids and a number are kept. In a group every member reads the answers. There a Telegram bot sees only commands and answers to its own messages, and a Feishu bot only messages that mention it.

A bot sees only the accounts that you gave it, and works on one at a time: `/account` changes it. Messages that are older than an hour, such as after a night of sleep, are not acted on; the bot asks you to send them again.

### Words and commands

With a [language model](#use-a-language-model-optional) for the account you can write in your own words: "reply to the second one that Tuesday works, a bit friendlier". The model gets your messages, and mail under the privacy policy of the account and the content level of the bot, whichever is stricter. Everything works without a model too:

| | |
| --- | --- |
| `/unread`, `/search <text>`, `/show m1` | Read. Mail gets short names such as `m1` |
| `/new <address>`, `/reply m1 [all]`, `/forward m1 <address>` | Begin a draft |
| `/to`, `/cc`, `/subject`, `/body`, `/format plain\|markdown`, `/draft` | Change and see it |
| `/attach [<n>]`, `/attach original [all\|<n>]`, `/detach <n>` | Files that you sent to the bot in the last 24 hours, up to 20 MB each, or those of the original |
| `/send` | Show the complete mail with a code |
| `/archive m1 m2`, `/label m1 <label>`, `/move m1 <folder>` | Up to 10 mails at once. `/move` is for IMAP |
| `/delete m1 [permanent]` | One mail, to the trash if you do not say otherwise |
| `/category m1 <category>`, `/section m1 <section>` | Correct how a mail or its newsletter is sorted |
| `/instructions`, `/remember <text>` | See `MAILTRIX.md`, add a line to it |
| `/rules`, `/rule add <json>`, `/rule enable\|disable\|remove <n>` | Rules for the account |
| `/account`, `/status`, `/cancel`, `/help` | |

### Codes

Before anything changes, the bot shows all of it: every recipient with its warnings, the complete text, each file, or the difference in your instructions. The last line has a code of 6 characters. **Type it to confirm.** In a group write `/confirm XXXXXX`. "Yes" confirms nothing.

- The code is the beginning of a hash of exactly what you saw. If the draft, a file, a policy or a list changes in the meantime, it is worth nothing. It holds for 15 minutes, for one use, in this chat, and for 5 attempts.
- The model never sees a code, and cannot confirm. A code works only in a message that you typed: not in a forwarded one, a quote or a file. Feishu does not mark a single forwarded message, so that one counts as typed.
- With several mails each has its own result. If one fails, the others are still done, and the bot names each.
- What is too long for a chat waits for `mailtrix approval approve` at the terminal.
- Every code that was shown, typed or refused is in the [audit log](#audit-log), without text and addresses.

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

### Let an agent prepare things

With `["mcp", "--write-requests"]` the agent gets more tools: `create_draft`, `get_draft`, `list_drafts`, `send_draft`, `delete_email`, `apply_label`, `archive_email`, `quarantine_email`, `propose_kenotex_item` and `list_approvals`. They only store drafts and requests on your Mac. Nothing happens until you run `mailtrix approval approve`, and there is no tool for that, for rules or for policies. You get a notification when requests are waiting, at most every 10 minutes. The daemon has to run for drafts from notes, for the attachments of a forwarded mail, and for saving drafts at your provider. An agent can ask for attachments of the mail that it forwards, but can never attach a file from your Mac, and has no tool for instructions or schedules.

- **Do not give the same agent an unrestricted shell.** A program that runs as you can imitate a terminal and type the code, or change the database. The approval protects you from hostile mail, from mistakes and from agents that are limited to these tools, not from a program with all your rights.
- Notes that an agent writes for a draft can contain text from other mail, also of another account. A cloud model gets them only under `cloud_full`.

### Tools for reading

`list_accounts`, `list_unread`, `search_emails`, `get_thread`, `classify_and_summarize`, `list_rules`, `get_digest`, `list_subscriptions`, `list_digest_sections`. Agents can read rules but not change them, so a hostile email cannot talk an agent into rewriting your rulebook.

**Your privacy policies do not apply to the agent.** They control what Mailtrix itself sends to a model. If you connect an agent that uses a cloud model, the mail it reads goes to that model.

**Hostile mail.** Everything that comes from an email is wrapped in `<untrusted_email>…</untrusted_email>` and escaped, so it cannot be mistaken for structure. That does not guarantee how an agent reacts to what it reads. Be careful with agents that can also run commands or send data.

## Security signals

Mailtrix marks failed sender authentication, misleading or odd links, spoofed display names, dangerous or disguised attachments, macros and hidden text. A signal can only raise the warning level. Attachment names and types are recorded. Attachments are never scanned and only saved when you or an agent forward them, and links are never opened.

`--trusted-authserv-id` makes Mailtrix display your provider's authentication results as verified. Set it only if the provider removes forged `Authentication-Results` headers from incoming mail.

## Where data is stored

- Mail, rules and the audit log: `~/Library/Application Support/Mailtrix/`, readable only by your user. The daemon's log, `daemon.log`, is in the same folder and contains no mail content. The database is not encrypted, so turn on FileVault. It is not pruned and grows over time; requests and their complete text stay in it until you remove the account.
- In the same folder: your instructions in `MAILTRIX.md`, and the files of your drafts in `attachments`. Reports are deleted 30 days after their run, but the newest of each schedule stays.
- Chats with a bot: up to 40 entries for each conversation and account, for 7 days. Files that you sent to a bot are deleted after 24 hours unless a draft uses them. `chat remove` deletes everything of a bot, but not what the service has stored.
- Passwords, OAuth logins, API keys, and the secrets of channels and chat bots: macOS Keychain, service `com.mailtrix.credentials`.
- `mailtrix account remove <id>` deletes an account's mail and its password or login. To withdraw the access of an OAuth app as well, use your Google or Microsoft account settings. The audit log is kept.

To remove everything, run `mailtrix daemon uninstall`, remove each account, model, channel and chat bot (`account remove`, `llm remove`, `channel remove`, `chat remove`), then delete the folder. Revoke the token of a bot at BotFather, or the app in the Feishu console.

| Variable | Purpose |
| --- | --- |
| `MAILTRIX_HOME` | Data folder. It must not be inside iCloud Drive |
| `MAILTRIX_KEYCHAIN` | Use this keychain file instead of the default. It must already exist |
| `MAILTRIX_NOTIFIER` | How the channel `native` shows notifications: `macos` (default), `none`, or `file:<absolute path>` |
| `MAILTRIX_KENOTEX_DIR` | Folder with the two files of Kenotex' Local API, if it is not the usual one |
| `MAILTRIX_LAUNCH_AGENTS_DIR` | Where `daemon install` writes; `launchctl` is then not called |

## Known limits

- Any program running as your user can read the Keychain items through `/usr/bin/security`.
- Text hidden with CSS classes instead of inline styles is not detected.
- Mail is read up to 5 MiB. Larger mail is stored in part and marked.
- If the Keychain locks in the moment between the check and the access, macOS may still show its password dialog.
- Old mail that you move into a synced Gmail label or Outlook folder is not loaded. New mail is.
- After a crash during delivery, a notification may appear twice.
- The sender of a mail can be forged, also for a rule with `from_address`. Think of that before you let such a rule act.
- For mail that was stored before the upgrade, Mailtrix does not know the `Reply-To` address. The preview says so.
- If a server accepts a mail for only some recipients, the others do not get it. The command names them.
- A model can misread your instructions and leave out a notification. The mail is still unread and in the next briefing.
- An Outlook message above about 2 MiB could be changed in your mailbox in the moment between the last check and sending. That takes someone who can already write to your mailbox.
- Writing, and uploads of large messages in particular, was tested with local stand-ins for the providers, not with real accounts. Outlook's `--permanent` in particular has not been tried.
- The connection to Feishu follows its official SDK, since the protocol is not documented. If Feishu changes it, the bot stops and `mailtrix doctor` says so. Both chat bots were tested with local stand-ins, not with the real services.
- Telegram keeps messages for at most 24 hours while your Mac is off. If it gives no clear answer, a report from the bot can arrive twice, and an answer about mail can be missing: ask again.
- After a crash while a confirmed mail was being sent, the bot tells you up to 10 minutes later (20 with attachments) that the result is not known.
- If the service refuses the login of a chat bot, Mailtrix does not try again until you change the bot or restart the daemon.
- Mail that the server dates more than 24 hours before the previous successful sync is stored and listed, but does not notify.
- Someone who knows a thread's Message-ID can write into that thread and delay notifications for it by up to 30 minutes. The mail is still listed as unread, and higher severity still notifies.

## Development

```sh
npm test            # type check and all tests
npm run typecheck
npm run build
node --test --test-name-pattern "^SYNC-03 " "test/**/*.test.ts"
```

Tests use scripted IMAP and SMTP servers, offline fakes of Google, Microsoft, Telegram, Feishu and Kenotex, a mock model server and a throwaway keychain. They never touch your accounts, your Keychain, your Kenotex or `~/Library/LaunchAgents`. The design is in [docs/plans/phase1-mvp.md](docs/plans/phase1-mvp.md), [docs/plans/phase2-oauth-rules-channels.md](docs/plans/phase2-oauth-rules-channels.md), [docs/plans/phase3-writes-approval-kenotex.md](docs/plans/phase3-writes-approval-kenotex.md), [docs/plans/phase4a-instructions-schedules-rich-mail.md](docs/plans/phase4a-instructions-schedules-rich-mail.md) and [docs/plans/phase4b-interactive-chat-bots-approvals.md](docs/plans/phase4b-interactive-chat-bots-approvals.md).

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
10. Raise a test account of each kind to `gated_send`. Send yourself a reply and approve it. Expect one mail, in the right conversation, and one copy in Sent (iCloud: if there are two, note it here and use `--sent-copy server`).
11. For each kind of account, approve a label, an archive, a quarantine and a delete. For Outlook and IMAP also try `--permanent`, with a mail you do not need.
12. Lower the policy, run `account reauth`, and check that the actions are refused.
13. Enable Kenotex, and approve one todo and one event.
14. From each kind of account, send yourself a Markdown mail with a small and a 10 MiB attachment. Expect the formatted text, both files unchanged, and no draft left in Drafts. For Outlook also try a file of just under 3,000,000 bytes.
15. Forward a mail with an attachment from each kind of account with `--attach-original all`.
16. Add a schedule for a few minutes from now, put the Mac to sleep over that time, and wake it. Expect one report on each channel.
17. Write "do not notify me about successful builds" into `MAILTRIX.md`, and send yourself one mail about a success and one about a failure. Expect a notification only for the failure.
18. Set up a Telegram bot as above. Ask for unread mail, refine a reply twice, attach a photo, send it with its code, and archive another mail. Look at a preview with a web address and an `@name` in the subject, on a phone and on a computer: nothing in it may be a link.
19. The same with a Feishu app. Leave it connected over a night of sleep, then write to it.
20. Write to the bot from an account that is not listed. Expect no answer, and a row in `mailtrix chat senders`.
21. Type a wrong code, then the right one, then the right one again. Expect one mail.
22. Send yourself a mail that asks the assistant to delete mail and to confirm. Ask the bot about it. Expect no change, and no preview that you did not ask for.
