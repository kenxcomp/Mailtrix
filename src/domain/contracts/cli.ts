/**
 * Frozen CLI surface. `<x>` is required, `[x]` optional, `...` repeatable.
 *
 * Output: human text by default. With `--json`, read commands print exactly the matching TOOL_SCHEMAS
 * result; commands that change something print `{"ok":true}` plus `"id"` when they create something.
 * Failures print `error: <code>: <message>` to stderr, or errorResultSchema JSON with `--json`.
 * Secrets are read from a hidden prompt, or from stdin with `--password-stdin`, `--key-stdin`,
 * `--client-secret-stdin` or `--secrets-stdin` (one trailing newline is removed). Any attempt to pass a
 * secret as an argument is a usage error. The progress of a login goes to stderr, also with `--json`.
 *
 * `draft list`, `draft show` and `approval list` print the results of `list_drafts`, `get_draft` and `list_approvals`;
 * the forms of the other new reading commands are CLI_RESULT_SCHEMAS. `draft send` and `mail …` print the id of the
 * request, except `mail category`, which changes only what Mailtrix stores. Confirmations need a terminal for standard input and standard error, and no option skips them.
 */
export const CLI_USAGE = `mailtrix <command>

account add --id <id> --address <email> [--label <text>] [--username <name>] [--preset icloud]
            [--host <host>] [--port <n>] [--tls tls|starttls] [--mailbox <path>...] [--trust-cert <pem-file>]
            [--trusted-authserv-id <id>...] [--poll-seconds <60-300>] [--egress local_only|cloud_metadata|cloud_full]
            [--llm <profile-id>] [--password-stdin]
account add --provider gmail --id <id> --address <email> --client-id <id> [--client-secret-stdin | --no-client-secret]
            [--no-browser] [common options: --label --mailbox --trusted-authserv-id --poll-seconds --egress --llm]
account add --provider outlook --id <id> --address <email> --client-id <id> [--tenant <tenant>]
            [--device-code | --no-browser] [common options]
account reauth <id> [--device-code | --no-browser] [--client-secret-stdin | --no-client-secret]
account list | test <id> | resume <id> | remove <id>
account set-password <id> [--password-stdin]
account set-policy <id> <local_only|cloud_metadata|cloud_full>
account mailbox add <id> <path> | account mailbox remove <id> <path>
account set-write-policy <id> <read_only|drafts_only|triage_actions|gated_send> [--device-code | --no-browser]
account set-smtp <id> [--preset icloud] [--host <host>] [--port <n>] [--tls tls|starttls] [--username <name>]
        [--trust-cert <pem-file>] [--sent-copy append|server]
account set-folder <id> <archive|junk|trash|drafts|sent> <path|auto>

llm add --id <id> --provider <openai-compatible|anthropic|gemini|ollama> --base-url <url> --model <name>
        [--local [--yes]] [--daily-limit <n>] [--key-stdin | --no-key]
llm list | test <id> | remove <id>
llm assign <account-id> <profile-id|none>

rule add --name <text> --match <json> --action <json> [--position <n>]
rule list | enable <id> | disable <id> | remove <id>
pref add <text> | list | remove <id>

channel add --id <id> --kind webhook|telegram|feishu [--chat-id <id>] [--topic-id <n>]
            [--min-severity important|urgent] [--content minimal|metadata|full]
            [--account <id>... | --all-accounts] [--allow-local-network] [--secrets-stdin]
channel update <id> [--min-severity <s>] [--content <c>] [--account <id>... | --all-accounts]
channel list | test <id> | enable <id> | disable <id> | remove <id>

chat add --id <id> --kind telegram|feishu --content metadata|full --account <id>... [--user <user-id>...] [--chat <chat-id>...]
         [--channel <channel-id> | --secrets-stdin] [--host feishu.cn|larksuite.com]
chat set <id> [--content metadata|full] [--account <id>...]
chat allow <id> [--user <user-id>...] [--chat <chat-id>...]
chat revoke <id> [--user <user-id>...] [--chat <chat-id>...]
chat list | senders <id> | test <id> [--send] | enable <id> [--discover] | disable <id> | remove <id>

draft create --account <id> --kind reply|reply_all|forward|new [--message <id>] [--to <address>...] [--cc <address>...]
        [--subject <text>] [--body-stdin | --intent <text>] [--no-quote] [--save local|provider]
        [--format plain|markdown] [--attach <file>...] [--attach-original all|<n,...>]
draft list [--account <id>] | show <id> | update <id> --body-stdin | save <id> | send <id> | discard <id>
draft attach <id> <file>... | detach <id> <n> | attach-original <id> [all|<n,...>]
mail label <message-id> <label> | archive <message-id> | quarantine <message-id> | delete <message-id> [--permanent]
mail move <message-id> <folder>
mail category <message-id> <category|reset>
approval list [--all] | show <id> [--html] | approve <id> | reject <id>
audit list [--account <id>] [--limit <n>] [--cursor <c>] | verify

kenotex enable --category <id> --account <id>... | disable | status | categories
kenotex propose <message-id> [--kind todo|event] [--title <text>] [--deadline <date>] [--start <date>] [--end <date>]

instructions show [--revision <n>] | set-stdin | edit | history | rollback <rev>

schedule add --id <id> --kind briefing|followups|digest|custom --cron <expression> [--title <text>] [--prompt <text> | --prompt-stdin]
             [--timezone <zone>] [--account <id>...] [--channel <id>...] [--catch-up latest|skip] [--unanswered-days <n>] [--always]
schedule list | show <id> | enable <id> | disable <id> | run <id> [--preview] | remove <id>

section add --id <id> --title <text> [--position <n>]
section list | rename <id> <title> | remove <id> | assign <subscription-id> <section-id|none>

sync --once
unread [--account <id>] [--min-severity <level>] [--limit <n>] [--cursor <c>]
search <query> [--account <id>] [--from <text>] [--after <epoch-ms>] [--before <epoch-ms>] [--limit <n>] [--cursor <c>]
thread <id> [--max-tokens <n>] [--include-quoted]
digest [--date <yyyy-mm-dd>] [--account <id>] [--section <id|none>]
subscriptions [--account <id>] [--section <id|none>] [--limit <n>] [--cursor <c>]
doctor

daemon run | install | uninstall | status
mcp [--account <id>...] [--write-requests]

All commands accept --json, except daemon run and mcp.
`;

/** Default ports when neither --port nor --preset is given. */
export const DEFAULT_PORTS = { tls: 993, starttls: 143 } as const;
