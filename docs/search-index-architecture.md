# Search Index Architecture

This document answers the target-discovery question: how to find the Codex conversations worth recovering from before running `codex-recover recover`.

## First Principles

Recovery has two different jobs:

1. Find the likely conversations.
2. Reconstruct files from those conversations.

Those jobs need different data structures. Search wants chunks, ranking, snippets, and interactive selection. Recovery wants the original event stream, exact tool-call ordering, file paths, patch bodies, shell writes, and provenance.

Therefore:

- Canonical source: rollout JSONL plus Codex thread metadata.
- Search cache: SQLite FTS/BM25 index derived from canonical source.
- Recovery source: canonical JSONL only.
- Operator selector: `fzf` over search results.
- Emergency fallback: `rg` over raw JSONL.

The cache must be safe to delete and rebuild. It must never become the only place where recovered content exists.

## Source Of Truth

Codex history is stored across:

- `~/.codex/state_5.sqlite`
- `~/.codex/session_index.jsonl`
- `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`
- `~/.codex/archived_sessions/*.jsonl`
- `~/.codex/backup-sessions/sessions/**/rollout-*.jsonl`

`state_5.sqlite` and `session_index.jsonl` are discovery and metadata sources. Rollout JSONL is the durable replay log. The recoverer must reread JSONL for `inspect`, `explain-path`, and `recover`, even when `search` used SQLite.

## Intermediate Index

The chosen intermediate shape is SQLite:

```text
metadata
  key
  value

sources
  source_id
  thread_id
  rollout_path
  thread_json
  mtime_ms
  size_bytes
  indexed_at_ms

chunks
  chunk_id
  source_id
  thread_id
  rollout_path
  line_number
  part
  timestamp
  type
  text
  paths_json

chunks_fts
  chunk_id
  thread_id
  rollout_path
  type
  paths
  text
```

`chunks_fts` is an FTS5 virtual table with BM25 ranking. `sources` tracks file fingerprints so refreshes can skip unchanged rollouts. `chunks` keeps enough context to produce snippets, candidate paths, and recovery commands.

The index chunker should include:

- Thread metadata as line `0`, including title, cwd, rollout path, and ids.
- Each non-empty rollout JSONL line.
- Split parts for long JSONL lines, preserving line number plus part number.
- Extracted candidate file paths.

## Search Flow

Default command:

```bash
codex-recover search "query terms"
```

Execution model:

1. Discover candidate threads from `ThreadIndex`.
2. If a current SQLite index exists, run FTS5 query and rank by BM25 plus codex-recover scores.
3. If no usable index exists, run `rg --json` over discovered rollout paths.
4. If `rg` is unavailable, scan rollout text internally.
5. Return thread id, title, cwd, rollout path, snippets, candidate paths, and ready-to-run commands.

The printed commands are part of the product surface:

```bash
codex-recover inspect <thread-id>
codex-recover explain-path <thread-id> path/to/file.ts
codex-recover recover <thread-id> --include-children --use-live-base --out recovered-<thread-prefix>.zip
codex-recover recover <thread-id> --include-children --use-live-base --paths 'path/to/file.ts' --out recovered-<thread-prefix>-paths.zip
```

## Query Guidance

Good recovery queries are concrete:

- Missing file path: `src/search.ts`
- Unique symbol: `HistoryIndexLive`
- Package or API: `effect/unstable/cli BunRuntime.runMain`
- Error text: `Cannot find module @effect/platform-bun`
- Repo path: `/path/to/repo`
- Feature phrase: `recover matching paths`
- Tool-call anchor: `apply_patch`, `tee <<`, `cat >`

Run broad first, then narrow with `--cwd`, paths, symbols, or package names:

```bash
codex-recover search "lost feature phrase" --limit 20
codex-recover search "lost feature phrase src/file.ts" --cwd /path/to/repo --limit 10
codex-recover explain-path <thread-id> src/file.ts
codex-recover recover <thread-id> --include-children --use-live-base --paths 'src/file.ts' --out recovered-file.zip
```

## rg Role

`rg` is a fallback and verification tool.

Use the CLI fallback:

```bash
codex-recover search "query terms" --no-index
```

Use raw `rg` when validating the index or hunting for exact bytes:

```bash
rg --json --ignore-case 'query|path|symbol' \
  ~/.codex/sessions \
  ~/.codex/archived_sessions \
  ~/.codex/backup-sessions
```

`rg` should not replace the SQLite index because every query would rescan all rollout files. It remains critical because it has no cache invalidation failure mode.

## fzf Role

`fzf` is an operator UI over structured results, not the ranking engine.

Selector example:

```bash
codex-recover search "query terms" --json \
  | jq -r '.[] | [.thread.updatedAt, .thread.id, .thread.title, .thread.cwd, .commands.recover] | @tsv' \
  | fzf --with-nth=1,2,3,4
```

Recover selected command example:

```bash
selected="$(
  codex-recover search "query terms" --json \
    | jq -r '.[] | [.thread.updatedAt, .thread.id, .thread.title, .thread.cwd, .commands.recover] | @tsv' \
    | fzf --with-nth=1,2,3,4
)"
printf '%s\n' "$selected" | cut -f5-
```

The next CLI improvement should be `codex-recover search --fzf` or `codex-recover select`, but the primitive should still compose through `search --json`.

## Background Indexing

Manual refresh:

```bash
codex-recover index build --scan-limit 10000
codex-recover index sync --scan-limit 10000
codex-recover index stats
```

Warm index loop:

```bash
codex-recover index sync --scan-limit 10000
codex-recover index watch --scan-limit 10000 --interval-seconds 15 --quiet
```

Operational behavior:

- The watcher discovers threads repeatedly.
- Each rollout is fingerprinted by mtime and size.
- Unchanged sources are skipped.
- A current but empty index is treated as unusable so `search` can fall back to raw JSONL scanning.
- Changed sources are rechunked and upserted.
- Failed files are reported but do not stop the whole index build.
- `~/.codex` remains read-only.

Candidate macOS `launchd` wrapper:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN"
  "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>local.codex-recover.index</string>
  <key>ProgramArguments</key>
  <array>
    <string>/path/to/.local/bin/codex-recover</string>
    <string>index</string>
    <string>watch</string>
    <string>--scan-limit</string>
    <string>10000</string>
    <string>--interval-seconds</string>
    <string>15</string>
    <string>--quiet</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>/path/to/Library/Logs/codex-recover-index.log</string>
  <key>StandardErrorPath</key>
  <string>/path/to/Library/Logs/codex-recover-index.err.log</string>
</dict>
</plist>
```

This wrapper is intentionally documented rather than installed automatically. Recovery tooling should not silently create background jobs.

## Vectors

Do not lead with vectors.

Use vectors later only if concrete usage proves BM25 misses important semantic queries such as "that thing where Codex fixed the theme bug" with no paths, symbols, repo, or error text.

If vectors are added:

- Keep SQLite/BM25 as the primary exact retrieval layer.
- Add embeddings as a sidecar keyed by `chunk_id`.
- Store embedding model name, dimensions, created time, and source fingerprint.
- Support offline rebuild.
- Keep raw text local unless the operator explicitly chooses a remote embedding provider.
- Merge vector hits with BM25 hits through reciprocal rank fusion or a similarly transparent rank combiner.

## Postgres

Do not require Postgres for local recovery.

Move to Postgres only when one of these becomes true:

- Multiple machines need one shared index.
- A web UI needs remote query access.
- Team-wide Codex history search is required.
- pgvector semantic search becomes a hard requirement.
- Index size or concurrency outgrows local SQLite.

Postgres schema should mirror the current logical tables: `sources`, `chunks`, FTS/search vectors, and optional embedding sidecars. The recovery command should still fetch canonical JSONL before reconstructing files.

## Failure Modes

- Stale index: run `codex-recover index sync`, `codex-recover search "query" --reindex`, or `codex-recover index build --force`.
- Corrupt index: delete `~/.cache/codex-recover/index.sqlite` and rebuild.
- Missing `rg`: search still falls back to internal scanning, but direct forensic raw search is unavailable.
- Bad query recall: add literal anchors such as path, cwd, package, symbol, or error text.
- Too many hits: add `--cwd`, increase specificity, or use `fzf`.
- No candidate paths: recover the whole thread zip first, then inspect manifests.

## Acceptance Checks

```bash
codex-recover index build --scan-limit 1000
codex-recover index stats
codex-recover search "codex-recover" --limit 5
codex-recover search "codex-recover" --no-index --limit 5
codex-recover search "codex-recover" --json | jq '.[0].commands'
```

Expected outcome: indexed search and no-index search both return conversations with ready-to-run `recover` commands, and the selected recovery path rereads rollout JSONL rather than trusting the index.
