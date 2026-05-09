# AGENTS.md - codex-recover

Scope: repository root.

This project builds a local-only recovery CLI for reconstructing files from Codex conversation stores.

## Core Rules

- Never overwrite live recovered targets by default. Write zips, manifests, fixtures, or explicit output directories only.
- Treat exact content, patch-only content, partial observations, and low-confidence snippets as separate artifact classes.
- Redact likely secrets from manifests by default. Do not redact recovered file bytes unless the user explicitly asks for redacted files.
- Prefer Effect v4 / local `effect-smol` primitives for TypeScript implementation: services, layers, schemas, streams, config, and structured errors.
- Verify current package exports before coding against v4-only Effect APIs.
- Keep parsers fixture-backed. Every supported rollout/tool-call shape needs a fixture before broad use.
- Use read-only SQLite access for Codex stores.
- Do not mutate `~/.codex` during normal recovery operations.

## Validation Targets

- `bun run check`
- Fixture tests for JSONL decoding, `apply_patch` parsing, shell write parsing, path normalization, confidence scoring, and zip manifest output.
