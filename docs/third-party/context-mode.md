# context-mode

Context window protection via FTS5 knowledge base. Keeps raw tool output out of agent context.

## Repo

https://github.com/mksglu/context-mode

## Codex install

Verified with Codex CLI 0.153.4 and context-mode 1.0.169.

```bash
codex plugin marketplace add mksglu/context-mode
codex plugin add context-mode@context-mode
```

The plugin supplies the skills and hooks. On 0.153.4 its MCP manifest appears in `codex mcp list`, but
the tools do not project into `codex exec`. Keep this explicit fallback in `~/.codex/config.toml`:

```toml
[features]
hooks = true

[mcp_servers.context-mode]
command = "/Users/selie/.nvm/versions/node/v25.9.0/bin/node"
args = ["/Users/selie/.codex/plugins/cache/context-mode/context-mode/1.0.169/start.mjs"]
cwd = "/Users/selie/.codex/plugins/cache/context-mode/context-mode/1.0.169"
default_tools_approval_mode = "approve"

[mcp_servers.context-mode.env]
CONTEXT_MODE_PLATFORM = "codex"
CONTEXT_MODE_DIR = "/Users/selie/.codex/context-mode"
```

Absolute commands are load-bearing under minimal-PATH launchers. The explicit `CONTEXT_MODE_DIR`
keeps Codex storage stable instead of relying on platform fallback behavior. `plugin_hooks` was removed
from Codex; do not add that feature flag.

`default_tools_approval_mode = "approve"` is also load-bearing for unattended workers. Without it,
read-only `ctx_stats` passes but `ctx_execute` fails with `MCP tool call requires approval` whenever
`approval_policy = "never"` is active.

`context-mode doctor` reports a duplicate-registration warning with this workaround. It is expected
until a plugin-only fresh-session probe can call `ctx_stats`.

## Claude Code install

Installed through the Claude Code marketplace and linked into the global npm bin on this machine.

## Key Features

- `ctx_batch` — run commands, auto-index output
- `ctx_search` — FTS5 search over indexed content
- `ctx_execute` — run code in sandbox (`file` for a large file), index results
- `ctx_index` — index a file, text or a URL (fetched)

## Verify

```bash
codex mcp get context-mode
context-mode doctor
codex exec -c approval_policy="never" \
  'Run `ccc doctor` through context-mode ctx_execute with language shell; require exit 0.' < /dev/null
```

The last command must print `mcp: context-mode/ctx_execute (completed)` and healthy CocoIndex model/index
checks. `ctx_stats` and `codex mcp list` are insufficient: they do not exercise executable-tool approval.

TeamKit's `.codex/emit-role-args.mjs` carries the explicit server into per-worker `CODEX_HOME` configs
and links the `context-mode` and `ccc` skills. Every `.codex/agents/team-*.toml` role applies the same
routing contract: read/query/test/build/diff commands go through context-mode; CocoIndex stays CLI-only
and runs inside `ctx_execute`.

## Troubleshooting

### Hook timeout (`hook.mjs --agent claude-code ... timed out after 5s`)

Hooks run with a 5s timeout, and Claude Code discards the output of one that runs out. Seen 2026-12-05 on 2.2.7: about 40s per prompt hook, and about 5s added to every tool call.

Causes, in the order they showed up:

1. A context-mode server left over from an old Claude session held the database write lock. While it does, every `BEGIN IMMEDIATE` waits the 5s `busy_timeout`, and a pending schema upgrade never commits.
2. Database size. `chunks` and `line_units` are FTS5 tables with `source_id UNINDEXED`, so each `DELETE ... WHERE source_id = ?` reads the whole table, and FTS5 tables can't take an index. At 7.6 GB (3.38M chunks) the prompt hook ran 3 of these deletes at 10–12s each.

Diagnose. The project database is `~/.context-mode/projects/<hash>/context.db`.

```bash
ls -la ~/.context-mode/projects/*/context.db
lsof ~/.context-mode/projects/<hash>/context.db
ps -axo pid,ppid,lstart,command | grep 'context-mode/.*/server.mjs'
```

Fix: reset the project database. A backup is kept, but `ctx_search` loses recall of past sessions.

1. Stop every server: `pkill -f 'context-mode/context-mode/[0-9.]+/server.mjs --agent claude-code'`. Sessions reconnect with `/mcp`.
2. Check that `lsof` shows no holder. SQLite opens `-wal` and `-shm` by path, so renaming the files while a server is running can corrupt the database.
3. Rename `context.db`, `context.db-wal`, `context.db-shm` and `pending/` to `*.bak-<date>`. The next hook creates a fresh database (0.3s per hook measured).

Don't patch the cached `hook.mjs` or `hooks/claude-code.json`: plugin updates and `~/.claude/hooks/context-mode-cache-heal.mjs` overwrite them. `ctx_doctor` didn't finish on the 7.6 GB database (stopped after 10 min).

### Hook errors

Run `context-mode doctor`. Every Codex hook and `[features].hooks` must pass.

### Database corruption

Use the reset under Hook timeout: rename the project database files and let the next hook rebuild them.

## Resources

- [GitHub](https://github.com/mksglu/context-mode)
- [ctx_stats skill](../skills/ctx-stats/)
