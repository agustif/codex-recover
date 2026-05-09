# NPM Publishing

The package is intended to work with:

```bash
bunx codex-recover --help
```

## Package Shape

`codex-recover` is Bun-native:

- `package.json` bin: `codex-recover -> ./bin/codex-recover`
- `bin/codex-recover` shebang: `#!/usr/bin/env bun`
- TypeScript source is published directly.
- Runtime dependencies are declared in `dependencies`.
- Published files are whitelisted through `package.json#files`.

The npm tarball should include only:

- `src/`
- `bin/`
- `docs/`
- `README.md`
- `SPEC.md`
- `LICENSE`
- `package.json`

It should not include:

- `tests/`
- `node_modules/`
- `progress.log`
- recovery zips
- SQLite indexes
- env files
- local Codex histories

## Pre-Publish Checks

```bash
bun run check
npm pack --dry-run --json
```

Inspect the pack output and confirm the tarball file list is source/docs only.

Check package name availability:

```bash
npm view codex-recover name version description
```

An npm `E404` for `codex-recover` means the package name is currently available or not visible to the authenticated user.

Check npm auth:

```bash
npm whoami
```

If `npm whoami` returns `E401`, log in first:

```bash
npm login
```

## Publish

For the first public publish:

```bash
npm publish --access public
```

After publish:

```bash
bunx codex-recover --help
bunx codex-recover doctor --json
```

If `bunx` uses a cached package while testing, clear Bun's package cache or use a version bump.

## Versioning

Use semver:

- patch for bug fixes and parser hardening
- minor for new commands or output fields
- major for breaking CLI or JSON contract changes

Before every publish:

```bash
bun run check
npm pack --dry-run --json
```
