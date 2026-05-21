# codex-recover

`codex-recover` is a local-only CLI for finding Codex conversations that touched files and reconstructing recoverable file contents into auditable zip archives.

It treats Codex rollout JSONL as the canonical source of truth. SQLite FTS/BM25 is only a rebuildable search accelerator; final recovery always rereads the original rollout JSONL.

## Status

- Runtime: Bun plus TypeScript
- Effect stack: `effect@4.0.0-beta.64`, `@effect/platform-bun@4.0.0-beta.64`, `effect/unstable/cli`
- Implemented commands: `discover`, `search`, `index build`, `index sync`, `index stats`, `index watch`, `inspect`, `explain-path`, `recover`, `verify`, `doctor`
- Recovery output: zip archive with recovered files, patches, manifests, evidence, parse errors, and unresolved mutations
- Recovery modes: default compact final-state archives and `--mode maximal` archives with timestamped version snapshots
- Current safety posture: no writes to `~/.codex`; no live file overwrites; recovery artifacts are written only to explicit zip paths

## Install

After npm publication, run directly with Bun:

```bash
bunx codex-recover --help
bunx codex-recover search "path symbol error text" --limit 20
```

The package is Bun-native. The published bin is a small `#!/usr/bin/env bun` wrapper that imports the TypeScript source, so `bunx` can execute it without a build step.

From a local checkout:

```bash
bun install
bun run check
```

Run directly:

```bash
bun src/main.ts --help
```

Optional PATH wrapper:

```bash
mkdir -p ~/.local/bin
cat > ~/.local/bin/codex-recover <<'SH'
#!/usr/bin/env bash
exec bun /path/to/codex-recover/src/main.ts "$@"
SH
chmod +x ~/.local/bin/codex-recover
```

## Fast Path

Find conversations related to a missing file, symbol, feature, error, or repo:

```bash
codex-recover search "feature name file path error text" --limit 20
codex-recover search "src/app.ts SomeSymbol" --cwd /path/to/repo --limit 10
```

Inspect and recover a selected thread:

```bash
codex-recover inspect <thread-id>
codex-recover explain-path <thread-id> path/to/file.ts
codex-recover recover <thread-id> --include-children --use-live-base --out recovered-<thread-id>.zip
codex-recover verify recovered-<thread-id>.zip
```

When later edits may have overwritten the version you want, recover the full timeline:

```bash
codex-recover recover <thread-id> --include-children --mode maximal --out recovered-maximal.zip
codex-recover recover <thread-id> --mode maximal --since 2026-05-21T02:20:00Z --until 2026-05-21T02:40:00Z --out recovered-slice.zip
```

If search prints candidate paths, recover only those paths:

```bash
codex-recover recover <thread-id> --include-children --use-live-base --paths 'src/a.ts,src/b.ts' --out recovered-paths.zip
```

## Feature Map

Discovery:

- Reads `~/.codex/state_5.sqlite` in read-only mode.
- Merges metadata from `~/.codex/session_index.jsonl`.
- Walks active `~/.codex/sessions/**/rollout-*.jsonl`.
- Optionally includes `~/.codex/archived_sessions/*.jsonl`.
- Optionally includes `~/.codex/backup-sessions/sessions/**/rollout-*.jsonl`.
- Can filter by thread cwd, title/id/path query, and scan limit.

Search:

- Uses SQLite FTS5/BM25 when the local index is current and non-empty.
- Falls back to `rg --json` over rollout JSONL when no usable index exists or `--no-index` is set.
- Falls back to internal scanning if `rg` is unavailable.
- Emits ranked thread hits, snippets, candidate file paths, and ready-to-run recovery commands.
- Supports `--json` for scripting and `fzf` pipelines.

Indexing:

- `index build` creates or refreshes the local FTS index.
- `index sync` performs one incremental refresh and exits.
- `index stats` reports index health.
- `index watch` polls for changed/new rollouts and refreshes the index.
- The index lives at `~/.cache/codex-recover/index.sqlite` by default and can be deleted safely.

Recovery:

- Parses Codex `apply_patch` add/update/delete/move operations.
- Replays update patches when base content is known.
- Preserves patch-only evidence when base content is missing.
- Recovers exact shell here-doc writes such as `cat > file <<'EOF'` and `tee file <<'EOF'`.
- Recovers exact full-file reads from commands that prove whole-file output.
- Classifies partial reads and opaque shell mutations without claiming exact bytes.
- Uses response outputs and `event_msg` exit status when determining command success.
- Supports child/sub-agent threads through `--include-children`.
- Supports multiple targets through `--targets` or `--from-file`.
- Supports path-scoped recovery through `--paths`.
- Supports live-base patch replay through `--use-live-base` when patch context matches current disk bytes.
- Supports `--mode maximal` to preserve every recoverable content snapshot and patch-only mutation in `manifest/versions.json` and `versions/`.
- Supports `--since` and `--until` with maximal mode to slice version snapshots by tool-call timestamp while still replaying the full final file state.

Verification:

- `verify` checks zip structure, manifest entries, and recovered content hashes.
- Recovered bytes are not written back to the live project by default.

## Commands

```bash
codex-recover discover [--query text] [--cwd /path/to/repo] [--limit 50] [--json]
codex-recover search "query" [--cwd /path/to/repo] [--limit 20] [--hits-per-thread 5] [--no-index] [--reindex] [--json]
codex-recover index build [--scan-limit 10000] [--force] [--json]
codex-recover index sync [--scan-limit 10000] [--force] [--json]
codex-recover index stats [--json]
codex-recover index watch [--scan-limit 10000] [--interval-seconds 15] [--quiet]
codex-recover inspect <thread-id-or-rollout-path> [--json]
codex-recover explain-path <thread-id-or-rollout-path> path/to/file.ts [--include-children] [--use-live-base] [--json]
codex-recover recover [<target>] [--targets a,b] [--from-file threads.txt] [--paths a,b] [--include-children] [--use-live-base] [--mode compact|maximal] [--since timestamp] [--until timestamp] --out recovered.zip
codex-recover verify recovered.zip [--json]
codex-recover doctor [--json]
```

See [docs/CLI_REFERENCE.md](docs/CLI_REFERENCE.md) for every command and flag.

## Search Model

Use the layers in this order:

1. `codex-recover search`: primary command. Uses SQLite FTS/BM25 when the local index is current and non-empty.
2. `codex-recover search --no-index`: bypasses SQLite and falls back through raw rollout scanning, preferring `rg` when available.
3. `rg` directly: forensic fallback against raw Codex JSONL when validating the index or debugging search itself.
4. `fzf`: interactive selector over `search --json` output; it is not the ranking engine.

Example selector:

```bash
codex-recover search "query terms" --json \
  | jq -r '.[] | [.thread.updatedAt, .thread.id, .thread.title, .thread.cwd, .commands.recover] | @tsv' \
  | fzf --with-nth=1,2,3,4
```

## Background Indexing

Run one incremental refresh:

```bash
codex-recover index sync --scan-limit 10000
```

Run a polling watcher when you want searches to stay warm as new Codex files are written:

```bash
codex-recover index watch --scan-limit 10000 --interval-seconds 15 --quiet
```

Keep background indexing optional. Deleting `~/.cache/codex-recover/index.sqlite` must never lose recoverable data.

## Output

`recover` writes a zip containing:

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

`--mode compact` is the default and keeps the archive focused on the best final state per path plus all patch evidence. `--mode maximal` additionally writes timestamped snapshots under `versions/<safe-path>/` and records every version in `manifest/versions.json`. Use maximal mode when the final file is not the version you want, when an agent later reverted useful work, or when you want the richest forensic archive before deciding what to restore.

File statuses:

- `exact`: full content reconstructed from a proven write/read or patch replay.
- `partial`: observed content exists but final bytes are not fully proven.
- `patch_only`: exact patch exists but base content was unavailable.
- `deleted`: deletion was proven.
- `unresolved`: a mutation happened or may have happened, but final bytes are unknown.

## Safety

- The CLI does not mutate `~/.codex`.
- The CLI does not overwrite recovered targets in live repos.
- Recovery artifacts can contain private source code or secrets; zips, logs, SQLite indexes, env files, and recovered directories are ignored by git.
- Publish only source/docs/tests, never real recovery zips, local Codex histories, or cache databases.
- Manifest redaction is still on the hardening backlog; treat recovery zips as sensitive.

See [docs/SAFETY.md](docs/SAFETY.md) for the clean-publish checklist.
See [docs/NPM_PUBLISHING.md](docs/NPM_PUBLISHING.md) for npm and `bunx` publishing steps.

## Design Notes

SQLite FTS5/BM25 is the default local index because recovery queries are usually literal: file paths, symbols, packages, commands, errors, repo names, and thread ids. It is transparent, fast, zero-service, and bundled through `bun:sqlite`.

Vectors are deferred. They are useful for semantic recall, but they add embedding cost, privacy concerns, model drift, and another invalidation path. If added, use vectors as a sidecar keyed by existing chunk ids.

Postgres is deferred. It becomes useful for multi-machine or team-wide search, a hosted UI, or pgvector-backed semantic retrieval. It is not the right first dependency for a local disaster-recovery CLI.

See [docs/search-index-architecture.md](docs/search-index-architecture.md) for the detailed search/index design and [SPEC.md](SPEC.md) for the implementation spec.
