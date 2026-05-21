# Codex Recover CLI Spec

Status: MVP implemented
Working name: `codex-recover`

`codex-recover` is a local disaster-recovery CLI for reconstructing files from Codex conversation history. It is built for the case where Codex created useful code, the files later disappeared from disk, and Git does not contain the lost content.

## Core Invariant

Never fabricate confidence.

Recovered output must separate:

- exact file content
- partial observed content
- exact patches that cannot be replayed without a base
- deleted files
- unresolved mutation intent

The CLI should preserve provenance for every claim.

## Implemented Commands

- `discover`
- `search`
- `index build`
- `index sync`
- `index stats`
- `index watch`
- `inspect`
- `explain-path`
- `recover`
- `verify`
- `doctor`

Planned but not implemented:

- `--include-parents`
- `--allow-outside-root`
- manifest redaction modes
- first-class `fzf` selector command
- vector sidecar index
- Postgres/shared index backend

## Source Of Truth

Codex history is read from:

- `~/.codex/state_5.sqlite`
- `~/.codex/session_index.jsonl`
- `~/.codex/sessions/**/rollout-*.jsonl`
- `~/.codex/archived_sessions/*.jsonl`
- `~/.codex/backup-sessions/sessions/**/rollout-*.jsonl`

`state_5.sqlite` and `session_index.jsonl` are discovery/metadata sources. Rollout JSONL is the durable replay log and the only canonical recovery source.

The CLI must not mutate `~/.codex`.

## Search And Indexing Architecture

Search and recovery are separate jobs:

- Search needs chunks, ranking, snippets, candidate paths, and selector-friendly output.
- Recovery needs exact event order, tool-call inputs, tool-call outputs, path context, and provenance.

The architecture is therefore:

1. Rollout JSONL remains canonical.
2. SQLite FTS5/BM25 is a disposable local query accelerator.
3. `rg` is the zero-index fallback.
4. `fzf` is an operator selector over `search --json`, not a ranking backend.
5. `recover` always rereads rollout JSONL after a target is selected.

Current SQLite index contract:

- Default path: `~/.cache/codex-recover/index.sqlite`
- Engine: `bun:sqlite`
- Search table: `chunks_fts` using FTS5 with `unicode61` tokenization
- Ranking: SQLite `bm25(chunks_fts)` plus codex-recover score and recency tiebreaker
- Source fingerprint: rollout path, mtime, and size
- Chunk shape: thread metadata plus JSONL line chunks
- Empty or stale index behavior: fall back to raw JSONL search

Why SQLite first:

- Recovery queries are usually literal: file paths, symbols, package names, commands, errors, cwd values, and thread ids.
- SQLite is zero-service and local.
- BM25 is transparent enough for audit-heavy recovery.
- The index is easy to delete and rebuild.

Why not vectors first:

- Vector search helps when the operator remembers intent but not names.
- Recovery selection usually depends on exact anchors.
- Embeddings add cost, privacy risk, model drift, and invalidation complexity.
- If added, vectors should be a sidecar keyed by existing chunk ids.

Why not Postgres first:

- A local CLI should not require a daemon.
- Postgres becomes useful for shared/team search, remote UI, or pgvector.
- The SQLite logical tables provide a straightforward migration path.

## Recovery Evidence Classes

`exact`:

- `apply_patch` `Add File` bodies.
- Proven full-file writes from shell here-docs.
- Proven full-file reads when command semantics show complete file output.
- Successful patch replay against known base content.

`partial`:

- Useful content observed through commands such as `sed`, `nl`, `head`, `tail`, or truncated command output where whole-file coverage is not proven.

`patch_only`:

- Exact patch exists, but base content is unavailable.

`deleted`:

- Delete operation was proven.

`unresolved`:

- Tool call or shell command indicates a possible mutation, but the parser cannot prove final bytes.

## Supported Tool Shapes

Rollout decoder supports current envelope shapes:

- `response_item` with `function_call`
- `response_item` with `function_call_output`
- `response_item` with `custom_tool_call`
- `response_item` with `custom_tool_call_output`
- `event_msg` tool events with `call_id`

Compatibility support:

- legacy top-level response items without a rollout envelope
- `exec_command`, `shell_command`, and legacy `shell` tool names
- shell inputs using `cmd`, `command: string`, or `command: string[]`
- exit-code shapes in current text output and JSON metadata

## Reconstruction Semantics

1. Discover candidate threads from SQLite metadata, session index, and rollout files.
2. Resolve recovery targets by exact rollout path, exact thread id, or id prefix.
3. Optionally expand child/sub-agent threads via `thread_spawn_edges`.
4. Parse rollout JSONL line-by-line.
5. Extract tool calls, outputs, and events.
6. Correlate tool records by `call_id`.
7. Normalize paths against effective cwd and tool workdir where available.
8. Require successful status before claiming shell or patch mutations as exact.
9. Replay patch updates only against known base content or explicit live base.
10. Emit recovered files, patches, evidence, parse errors, and unresolved mutation records.
11. In `--mode maximal`, also emit every recoverable version snapshot in tool-call order. Timestamp filters slice version snapshots only; final-state replay remains complete.

Important safety rule: fuzzy title matching is allowed for search, not for recovery target resolution.

## Zip Output Contract

Default output:

```text
codex-recover-<timestamp>.zip
```

Zip layout:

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
  exact/<safe-path>
  partial/<safe-path>
patches/
  <safe-path>/<index>.patch
versions/
  <safe-path>/<version>-<timestamp>-<operation>.<ext>
```

`manifest/files.json` includes:

- `path`
- `safeZipPath`
- `status`
- `confidence`
- `threadIds`
- `sourceRollouts`
- `operations`
- `warnings`
- `sha256`
- `patchTexts`

`manifest/versions.json` includes:

- `sequence`
- `versionIndex`
- `path`
- `safeZipPath`
- `status`
- `confidence`
- `threadId`
- `sourceRollout`
- `lineNumber`
- `timestamp`
- `callId`
- `toolName`
- `operation`
- `message`
- `sha256`
- `warnings`
- `patchText` when a patch-only version cannot be replayed

`manifest/evidence.jsonl` includes:

- `threadId`
- `rolloutPath`
- `lineNumber`
- `timestamp`
- `callId`
- `toolName`
- `path`
- `operation`
- `confidence`
- `status`
- `message`

## CLI UX

Implemented examples:

```bash
codex-recover discover
codex-recover discover --query "feature phrase"
codex-recover discover --cwd /path/to/repo --json

codex-recover search "vendor-syntax PatchDiff lowlight/all" --limit 20
codex-recover search "browser runtime renderer" --cwd /path/to/repo --json
codex-recover search "src/app.ts" --reindex
codex-recover search "exact raw bytes" --no-index

codex-recover index build --scan-limit 10000
codex-recover index sync --scan-limit 10000
codex-recover index stats
codex-recover index watch --interval-seconds 15 --quiet

codex-recover inspect <thread-id>
codex-recover explain-path <thread-id> src/app.ts
codex-recover explain-path <thread-id> src/app.ts --include-children --use-live-base --json

codex-recover recover <thread-id> --out recovered.zip
codex-recover recover <thread-id> --include-children --use-live-base --out recovered.zip
codex-recover recover <thread-id> --paths 'src/a.ts,src/b.ts' --out recovered-paths.zip
codex-recover recover <thread-id> --mode maximal --out recovered-maximal.zip
codex-recover recover <thread-id> --mode maximal --since 2026-05-21T02:20:00Z --until 2026-05-21T02:40:00Z --out recovered-slice.zip
codex-recover recover --targets <thread-a>,<thread-b> --out recovered-many.zip
codex-recover recover --from-file threads.txt --include-children --out recovered-from-file.zip

codex-recover verify recovered.zip
codex-recover doctor --json
```

Flags:

- `--codex-home`: default `~/.codex`
- `--index`: default `~/.cache/codex-recover/index.sqlite`
- `--cwd`: filter by recorded cwd
- `--no-archived`: exclude archived sessions
- `--no-backups`: exclude backup sessions
- `--scan-limit`: bound discovery for search and index builds
- `--limit`: bound listed threads/search results
- `--hits-per-thread`: bound search snippets per conversation
- `--context`: search snippet context characters
- `--case-sensitive`: disable case-insensitive matching
- `--no-index`: force raw search fallback
- `--reindex`: rebuild the index before searching
- `--force`: force index rebuild/reset for index commands
- `--interval-seconds`: watcher polling interval
- `--force-first`: watcher rebuilds on first pass
- `--once`: watcher runs one pass and exits
- `--quiet`: suppress watcher logs
- `--include-children`: include spawned child threads
- `--targets`: comma-separated recovery targets
- `--from-file`: newline-delimited recovery targets
- `--paths`: comma-separated path filters
- `--use-live-base`: try patch replay against current disk bytes
- `--json`: machine-readable output

## Implementation Architecture

Language/runtime: TypeScript on Bun.

Dependencies:

- `effect@4.0.0-beta.64`
- `@effect/platform-bun@4.0.0-beta.64`
- `effect/unstable/cli`
- `bun:sqlite`
- `fflate`

Main services:

- `ThreadIndex`: discovers and resolves threads.
- `HistoryIndex`: builds and searches SQLite FTS/BM25 index.
- `SearchEngine`: raw rollout search with `rg` fallback.
- `RolloutReader`: decodes JSONL records.
- `PatchParser`: parses Codex `apply_patch` operations.
- `ShellMutationParser`: detects shell writes, reads, and unresolved mutations.
- `RecoveryEngine`: reconstructs files and evidence.
- `ZipWriter`: writes recovery zips.
- `ZipVerifier`: verifies zips and content hashes.

## Validation

Primary validation:

```bash
bun run check
```

Useful smoke checks:

```bash
codex-recover --help
codex-recover index stats
codex-recover search "codex-recover" --limit 5
codex-recover search "codex-recover" --no-index --limit 5
codex-recover doctor --json
```

## Safety And Publishing

Repository source should not include:

- real Codex rollout JSONL files
- recovery zips
- extracted recovered code
- cache SQLite databases
- logs
- env files
- tokens or private keys

See [docs/SAFETY.md](docs/SAFETY.md) for the clean-publish checklist.

## Known Gaps

- Manifest redaction is not fully implemented.
- Root-boundary enforcement for `--use-live-base` needs hardening.
- Parallel thread variants/conflicts need first-class zip layout support.
- Zip writer should gain no-clobber and collision checks.
- JSON output contracts should be versioned and snapshot-tested.
- A first-class `fzf` selector command is not implemented.
