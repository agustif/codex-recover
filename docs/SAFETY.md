# Safety And Clean Publishing

`codex-recover` is a disaster-recovery tool. It can produce archives containing private source code, shell output, absolute paths, and secrets that appeared in Codex conversations. Treat recovery outputs as sensitive.

## Runtime Safety

The CLI is designed around these invariants:

- It reads Codex history from `~/.codex`; it does not mutate `~/.codex`.
- It writes recovery output to explicit zip paths.
- It does not overwrite live recovered targets by default.
- It separates exact content, partial content, patch-only evidence, deleted files, and unresolved mutations.
- `recover --mode maximal` intentionally preserves more historical source bytes and patch text than compact mode. Treat maximal archives as the most sensitive output class.
- It verifies recovered content hashes through `codex-recover verify`.

## Sensitive Artifacts

Never commit or publish:

- recovery zip archives
- extracted recovered files
- local SQLite indexes
- Codex rollout JSONL copied from `~/.codex`
- `progress.log` or other local coordination logs
- `.env` files
- API keys, tokens, private keys, cookies, or session dumps

The repository `.gitignore` excludes common local artifacts:

- `*.zip`
- `recovered/`
- `recovered-*/`
- `*.log`
- `progress.log`
- `*.sqlite`, `*.db`, and SQLite sidecars
- `.env`, `.env.*`
- private key extensions and common key filenames
- `node_modules/`

## Pre-Push Checklist

Run these before pushing:

```bash
bun run check
npm pack --dry-run --json
git status --short
git diff --cached --stat
git diff --cached --check
```

Scan staged content for obvious high-signal credential material:

```bash
git grep -n -I -E '(PRIVATE KEY|api[_-]?key|password|token|secret)' -- ':!bun.lock'
```

Inspect staged file names:

```bash
git diff --cached --name-only
```

Expected published content is source, tests, docs, config, lockfile, and `.gitignore`. Unexpected local artifacts should be unstaged before push.

Expected npm package content is narrower: source, docs, `README.md`, `SPEC.md`, `LICENSE`, and `package.json`.

## Manifest Redaction Status

Manifest redaction is on the hardening backlog. Current manifests may include:

- absolute rollout paths
- command snippets
- parse-error prefixes
- recovered file paths
- tool output fragments

Recovered file bytes must stay exact unless an explicit future redaction mode is requested. Until manifest redaction is implemented, treat every recovery zip as sensitive.

## GitHub Publishing Notes

For a clean public or private GitHub push:

1. Keep the repository source-only.
2. Run `bun run check`.
3. Run the secret scan above.
4. Confirm no ignored artifacts are staged.
5. Prefer a private GitHub repository unless there is a deliberate reason to publish publicly.

This project should not include real Codex conversations, real recovered project code, or machine-local cache contents.
