/**
 * Frozen CLI surface. `<x>` is required, `[x]` optional, `...` repeatable.
 *
 * Output: human text by default. With `--json`, read commands print exactly the matching TOOL_SCHEMAS
 * result; commands that change something print `{"ok":true}` plus `"id"` when they create something.
 * Failures print `error: <code>: <message>` to stderr, or errorResultSchema JSON with `--json`.
 * Secrets are read from a hidden prompt, or from stdin with `--password-stdin` / `--key-stdin` (one
 * trailing newline is removed). Any attempt to pass a secret as an argument is a usage error.
 */
export const CLI_USAGE = `mailtrix <command>

account add --id <id> --address <email> [--label <text>] [--username <name>] [--preset icloud]
            [--host <host>] [--port <n>] [--tls tls|starttls] [--mailbox <path>...] [--trust-cert <pem-file>]
            [--trusted-authserv-id <id>...] [--poll-seconds <60-300>] [--egress local_only|cloud_metadata|cloud_full]
            [--llm <profile-id>] [--password-stdin]
account list | test <id> | resume <id> | remove <id>
account set-password <id> [--password-stdin]
account set-policy <id> <local_only|cloud_metadata|cloud_full>
account mailbox add <id> <path> | account mailbox remove <id> <path>

llm add --id <id> --provider <openai-compatible|anthropic|gemini|ollama> --base-url <url> --model <name>
        [--local [--yes]] [--daily-limit <n>] [--key-stdin | --no-key]
llm list | test <id> | remove <id>
llm assign <account-id> <profile-id|none>

rule add --name <text> --match <json> --action <json> [--position <n>]
rule list | enable <id> | disable <id> | remove <id>
pref add <text> | list | remove <id>

sync --once
unread [--account <id>] [--min-severity <level>] [--limit <n>] [--cursor <c>]
search <query> [--account <id>] [--from <text>] [--after <epoch-ms>] [--before <epoch-ms>] [--limit <n>] [--cursor <c>]
thread <id> [--max-tokens <n>] [--include-quoted]
digest [--date <yyyy-mm-dd>] [--account <id>]
doctor

daemon run | install | uninstall | status
mcp [--account <id>...]

All commands accept --json, except daemon run and mcp.
`;

/** Default ports when neither --port nor --preset is given. */
export const DEFAULT_PORTS = { tls: 993, starttls: 143 } as const;
