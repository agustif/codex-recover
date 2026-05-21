# CLI Reference

This file documents the implemented `codex-recover` command surface.

Global flags available on every command:

- `--help`, `-h`: show help.
- `--version`: show CLI version.
- `--completions bash|zsh|fish|sh`: print shell completion script.
- `--log-level all|trace|debug|info|warn|warning|error|fatal|none`: control Effect runtime log verbosity.

Common flags used by many commands:

- `--codex-home string`: Codex home directory. Default: `~/.codex`.
- `--index string`: SQLite search index path. Default: `~/.cache/codex-recover/index.sqlite`.
- `--cwd string`: filter conversations by recorded working directory.
- `--no-archived`: exclude `~/.codex/archived_sessions`.
- `--no-backups`: exclude `~/.codex/backup-sessions`.
- `--json`: emit machine-readable JSON.

## `discover`

Find Codex threads from state DB metadata plus rollout JSONL fallbacks.

```bash
codex-recover discover [flags]
```

Flags:

- `--query string`: filter by thread id, title, cwd, or rollout path.
- `--cwd string`: filter by recorded cwd.
- `--limit integer`: maximum threads to return.
- `--no-archived`: exclude archived sessions.
- `--no-backups`: exclude backup sessions.
- `--json`: emit raw thread records.

Examples:

```bash
codex-recover discover --limit 20
codex-recover discover --query "lost feature" --json
codex-recover discover --cwd /path/to/repo --no-backups
```

Thread records include:

- `id`
- `rolloutPath`
- `cwd`
- `title`
- `source`
- `archived`
- `updatedAt`
- `cliVersion`
- `gitBranch`
- `gitSha`

## `search`

Search Codex rollout contents and print matching conversations with recovery commands.

```bash
codex-recover search [flags] <query>
```

Flags:

- `--scan-limit integer`: bound thread discovery before fallback scanning.
- `--limit integer`: maximum conversations to return.
- `--hits-per-thread integer`: maximum snippets per conversation.
- `--context integer`: snippet context characters.
- `--case-sensitive`: disable case-insensitive matching.
- `--no-index`: bypass SQLite FTS and force raw rollout search.
- `--reindex`: force rebuild the FTS index before searching.
- `--cwd string`: filter by recorded cwd.
- `--json`: emit structured search results.

Examples:

```bash
codex-recover search "src/app.ts SomeSymbol" --limit 10
codex-recover search "Cannot find module @effect/platform-bun" --no-index
codex-recover search "apply_patch docs recovery" --cwd /path/to/repo --json
```

Human output includes:

- ranked conversation id and score
- title, updated time, cwd, rollout path
- full-thread recovery command
- path-scoped recovery command when candidate paths were found
- `explain-path` commands for candidate paths
- snippets with rollout line numbers and rollout item types

JSON output is an array of results:

- `thread`: thread metadata
- `score`: aggregate search score
- `hits`: snippets with line number, timestamp, type, score, snippet, and candidate paths
- `paths`: deduplicated candidate paths
- `commands.inspect`
- `commands.recover`
- `commands.recoverPaths`
- `commands.explainPaths`

## `index build`

Build or refresh the local SQLite FTS index.

```bash
codex-recover index build [flags]
```

Flags:

- `--scan-limit integer`: maximum discovered threads to index.
- `--force`: reset schema and rebuild discovered sources.
- `--codex-home string`
- `--index string`
- `--cwd string`
- `--no-archived`
- `--no-backups`
- `--json`

Examples:

```bash
codex-recover index build --scan-limit 10000
codex-recover index build --force --scan-limit 2000 --json
```

## `index sync`

Run one incremental FTS index refresh and exit.

```bash
codex-recover index sync [flags]
```

`sync` has the same flags as `index build`. It exists for scripts, shell aliases, and scheduler jobs where a single refresh is clearer than a long-running watcher.

Examples:

```bash
codex-recover index sync --scan-limit 10000
codex-recover index sync --cwd /path/to/repo --json
```

## `index stats`

Report local FTS index health.

```bash
codex-recover index stats [flags]
```

Flags:

- `--index string`
- `--json`

Output fields:

- `indexPath`
- `exists`
- `schemaVersion`
- `sources`
- `chunks`
- `lastIndexedAt`

Example:

```bash
codex-recover index stats
```

## `index watch`

Continuously refresh the local FTS index.

```bash
codex-recover index watch [flags]
```

Flags:

- `--scan-limit integer`: maximum discovered threads per pass.
- `--interval-seconds integer`: polling interval.
- `--force-first`: reset/rebuild on the first pass.
- `--once`: run one pass and exit.
- `--quiet`: suppress per-pass logs.
- `--json`: emit JSON pass summaries.
- `--codex-home string`
- `--index string`
- `--cwd string`
- `--no-archived`
- `--no-backups`

Examples:

```bash
codex-recover index watch --scan-limit 10000 --interval-seconds 15 --quiet
codex-recover index watch --once --json
```

## `inspect`

Inspect one thread or rollout path and report mutation-relevant counts.

```bash
codex-recover inspect [flags] <target>
```

`target` must be an exact rollout JSONL path, exact thread id, or unambiguous thread-id prefix. Fuzzy title matches are intentionally not accepted for recovery commands.

Flags:

- `--limit integer`: discovery limit for resolving prefixes.
- `--cwd string`
- `--no-archived`
- `--no-backups`
- `--json`

Output includes:

- rollout line count
- parse error count
- tool call count
- tool output count
- tool event count
- patch call count

Example:

```bash
codex-recover inspect <thread-id> --json
```

## `explain-path`

Explain path-specific provenance and unresolved mutations.

```bash
codex-recover explain-path [flags] <target> <path>
```

Flags:

- `--include-children`: include spawned/sub-agent child threads.
- `--use-live-base`: attempt patch replay against current disk bytes when context matches.
- `--cwd string`
- `--no-archived`
- `--no-backups`
- `--json`

Examples:

```bash
codex-recover explain-path <thread-id> src/app.ts
codex-recover explain-path <thread-id> src/app.ts --include-children --use-live-base --json
```

Use this before or after recovery to understand why a file is `exact`, `partial`, `patch_only`, `deleted`, or `unresolved`.

## `recover`

Recover file contents and patches into a zip archive.

```bash
codex-recover recover [flags] [<target>]
```

Target inputs:

- positional `<target>`: thread id, thread-id prefix, or rollout JSONL path.
- `--targets string`: comma-separated targets.
- `--from-file string`: newline-delimited targets. Blank lines and lines starting with `#` are ignored.

Flags:

- `--out string`: output zip path. Defaults to `codex-recover-<timestamp>.zip`.
- `--mode compact|maximal`: `compact` writes the best final state per path; `maximal` also writes timestamped version snapshots and version metadata. Default: `compact`.
- `--include-children`: include spawned/sub-agent child threads.
- `--paths string`: comma-separated path filters.
- `--since string`: with `--mode maximal`, include only version snapshots at or after this parseable timestamp. Final file replay still processes the whole selected rollout.
- `--until string`: with `--mode maximal`, include only version snapshots at or before this parseable timestamp. Final file replay still processes the whole selected rollout.
- `--use-live-base`: replay patch-only updates against current disk bytes when patch context matches.
- `--cwd string`: restrict thread resolution/discovery by cwd.
- `--no-archived`
- `--no-backups`
- `--json`

Examples:

```bash
codex-recover recover <thread-id> --out recovered.zip
codex-recover recover <thread-id> --include-children --use-live-base --out recovered.zip
codex-recover recover <thread-id> --paths 'src/a.ts,src/b.ts' --out recovered-paths.zip
codex-recover recover <thread-id> --mode maximal --out recovered-maximal.zip
codex-recover recover <thread-id> --mode maximal --since 2026-05-21T02:20:00Z --until 2026-05-21T02:40:00Z --out recovered-slice.zip
codex-recover recover --targets <thread-a>,<thread-b> --out recovered-many.zip
codex-recover recover --from-file threads.txt --include-children --out recovered-from-list.zip
```

Zip output:

```text
README.md
manifest/
  threads.json
  files.json
  versions.json
  evidence.jsonl
  parse-errors.jsonl
  unresolved-mutations.jsonl
recovered/
  exact/
  partial/
patches/
versions/
```

`manifest/versions.json` and `versions/` are populated by `--mode maximal`. They preserve each recoverable snapshot in tool-call order, including add-file bodies, replayed update results, shell writes/appends/reads, patch-only update text, delete markers, and unresolved mutation markers. Version `--since` / `--until` filters apply only to version snapshots; compact final-state recovery and evidence replay remain complete.

Statuses:

- `exact`: full content reconstructed with high confidence.
- `partial`: observed content is useful but final bytes are not fully proven.
- `patch_only`: exact patch exists but base content is missing.
- `deleted`: deletion was proven.
- `unresolved`: mutation evidence exists but final bytes cannot be proven.

## `verify`

Verify a `codex-recover` zip manifest and recovered content hashes.

```bash
codex-recover verify [flags] <zip>
```

Flags:

- `--json`

Example:

```bash
codex-recover verify recovered.zip
```

Verification checks:

- zip can be decoded
- manifest exists and can be parsed
- manifest file count matches expected entries
- recovered content hashes match manifest hashes

## `doctor`

Check that the configured Codex home can be read without mutating it.

```bash
codex-recover doctor [flags]
```

Flags:

- `--codex-home string`
- `--no-archived`
- `--no-backups`
- `--json`

Example:

```bash
codex-recover doctor --json
```

`doctor` is intentionally read-only. It reports the configured home and a small sample of discoverable threads.
