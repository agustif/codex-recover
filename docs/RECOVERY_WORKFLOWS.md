# Recovery Workflows

This guide covers practical ways to find the right Codex conversations and recover files from them.

## 1. Start With Search

Use literal anchors first:

```bash
codex-recover search "src/missing-file.ts UniqueSymbol" --limit 20
```

Good query terms:

- file paths
- unique exported symbols
- package names
- exact error text
- repo names
- feature phrases
- tool anchors such as `apply_patch`, `cat >`, `tee <<`, `BunRuntime.runMain`

If the index is stale or missing, `search` falls back to raw JSONL. You can force that path:

```bash
codex-recover search "src/missing-file.ts UniqueSymbol" --no-index --limit 20
```

## 2. Narrow By Working Directory

When the same symbols appear in multiple repos:

```bash
codex-recover search "UniqueSymbol" --cwd /path/to/repo --limit 10
```

`--cwd` matches the cwd recorded in Codex thread metadata. Filesystem-discovered rollouts can have an empty cwd, so use it as a precision tool rather than a universal filter.

## 3. Inspect Candidate Threads

Before recovering a large archive:

```bash
codex-recover inspect <thread-id>
```

This gives mutation-relevant counts:

- rollout lines
- parse errors
- tool calls
- tool outputs
- tool events
- patch calls

High tool-call and patch-call counts usually mean a thread is worth recovering.

## 4. Explain One Path

Use `explain-path` when search identifies a candidate file path:

```bash
codex-recover explain-path <thread-id> src/missing-file.ts --include-children --use-live-base
```

This reports:

- recovered file status
- confidence
- evidence records
- unresolved mutations
- parse errors

Use `--json` to inspect the raw evidence:

```bash
codex-recover explain-path <thread-id> src/missing-file.ts --json
```

## 5. Recover A Whole Thread

Recover every reconstructable file from a target thread:

```bash
codex-recover recover <thread-id> --include-children --use-live-base --out recovered-thread.zip
codex-recover verify recovered-thread.zip
```

Use this when:

- multiple files are missing
- search did not identify all paths
- child/sub-agent work may contain additional edits
- you want the full evidence manifest

## 6. Recover The Full Version Timeline

When the final recovered file is not enough because later agent work overwrote, reverted, or simplified earlier useful code, use maximal mode:

```bash
codex-recover recover <thread-id> \
  --include-children \
  --mode maximal \
  --out recovered-maximal.zip

codex-recover verify recovered-maximal.zip
```

Maximal mode keeps the normal final-state recovery layout and additionally writes:

- `manifest/versions.json`: every captured version snapshot with timestamp, line number, tool call, operation, status, confidence, hash, and patch-only text when applicable.
- `versions/<safe-path>/...`: timestamped content snapshots for exact and partial versions.

Use timestamp slices when you know the good work happened during a smaller window:

```bash
codex-recover recover <thread-id> \
  --mode maximal \
  --since 2026-05-21T02:20:00Z \
  --until 2026-05-21T02:40:00Z \
  --out recovered-window.zip
```

The `--since` and `--until` filters only limit version snapshots. The engine still replays the whole selected rollout to produce the normal final recovered files and full evidence manifest.

## 7. Recover Only Specific Paths

When search prints candidate paths:

```bash
codex-recover recover <thread-id> \
  --include-children \
  --use-live-base \
  --paths 'src/a.ts,src/b.ts,docs/plan.md' \
  --out recovered-paths.zip
```

Path filters are comma-separated. They are useful for reducing zip size and avoiding unrelated recovered files.

## 8. Recover Multiple Threads

Comma-separated targets:

```bash
codex-recover recover --targets <thread-a>,<thread-b> --include-children --out recovered-many.zip
```

Target file:

```bash
cat > threads.txt <<'EOF'
<thread-a>
<thread-b>
EOF

codex-recover recover --from-file threads.txt --include-children --out recovered-many.zip
```

Lines beginning with `#` are ignored.

## 9. Use The Index For Fast Iteration

Build once:

```bash
codex-recover index build --scan-limit 10000
```

Refresh once:

```bash
codex-recover index sync --scan-limit 10000
```

Keep warm:

```bash
codex-recover index watch --scan-limit 10000 --interval-seconds 15 --quiet
```

If results seem stale:

```bash
codex-recover index stats
codex-recover search "query terms" --no-index
codex-recover search "query terms" --reindex
```

The index is disposable. Deleting `~/.cache/codex-recover/index.sqlite` does not delete recoverable data.

## 10. Use `fzf` As A Selector

`fzf` should select results, not rank them.

```bash
codex-recover search "query terms" --json \
  | jq -r '.[] | [.thread.updatedAt, .thread.id, .thread.title, .thread.cwd, .commands.recover] | @tsv' \
  | fzf --with-nth=1,2,3,4
```

Print the selected recover command:

```bash
selected="$(
  codex-recover search "query terms" --json \
    | jq -r '.[] | [.thread.updatedAt, .thread.id, .thread.title, .thread.cwd, .commands.recover] | @tsv' \
    | fzf --with-nth=1,2,3,4
)"
printf '%s\n' "$selected" | cut -f5-
```

Review before executing any recovered command.

## 11. Interpret Results

`exact`:

The CLI reconstructed full bytes from a proven full write/read or successful patch replay.

`partial`:

The CLI observed useful content but cannot prove the final whole file.

`patch_only`:

An exact patch exists, but base content was not available. Use `--use-live-base` if your current disk still has a compatible base file.

`deleted`:

A delete operation was proven.

`unresolved`:

A command probably mutated files, but the parser cannot prove final bytes.

## 12. Safe Review Loop

Recommended review sequence:

```bash
codex-recover search "query terms" --limit 20
codex-recover inspect <thread-id>
codex-recover explain-path <thread-id> path/to/file.ts --include-children --use-live-base
codex-recover recover <thread-id> --include-children --use-live-base --out recovered.zip
codex-recover verify recovered.zip
```

Then inspect the zip contents in a scratch directory. Do not blindly copy recovered files into a live repo without reviewing the manifest and evidence.
