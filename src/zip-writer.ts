import { Context, Effect, Layer } from "effect"
import * as FileSystem from "effect/FileSystem"
import * as EffectPath from "effect/Path"
import { strToU8, zipSync } from "fflate"
import type { RecoveryResult } from "./domain.ts"
import { ZipError } from "./errors.ts"
import { safeZipSegment } from "./utils.ts"

export class ZipWriter extends Context.Service<ZipWriter, {
  readonly write: (outputPath: string, result: RecoveryResult) => Effect.Effect<void, ZipError>
}>()("codex-recover/ZipWriter") {}

export const ZipWriterLive = Layer.effect(ZipWriter)(
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const path = yield* EffectPath.Path
    return {
      write: (outputPath, result) =>
        writeRecoveryZip(outputPath, result, fs, path).pipe(
          Effect.mapError((cause) =>
            cause instanceof ZipError
              ? cause
              : new ZipError({ message: `failed to write zip ${outputPath}`, path: outputPath, cause })
          )
        )
    }
  })
)

const json = (value: unknown): Uint8Array => strToU8(`${JSON.stringify(value, null, 2)}\n`)

const readme = (result: RecoveryResult): string => `# Codex Recovery Output

Threads: ${result.threads.length}
Files: ${result.files.length}
Version snapshots: ${result.versions.length}
Exact files: ${result.files.filter((file) => file.status === "exact").length}
Partial files: ${result.files.filter((file) => file.status === "partial").length}
Patch-only files: ${result.files.filter((file) => file.status === "patch_only").length}
Deleted files: ${result.files.filter((file) => file.status === "deleted").length}
Unresolved mutations: ${result.unresolvedMutations.length}
Parse errors: ${result.parseErrors.length}

Recovered exact file bytes are under recovered/exact/.
Recovered partial observations are under recovered/partial/.
Patch-only evidence is under patches/.
Maximal recovery timelines, when requested, are under versions/ and manifest/versions.json.
See manifest/files.json and manifest/evidence.jsonl for provenance.
`

const manifestFiles = (result: RecoveryResult) =>
  result.files.map(({ content: _content, patchTexts, ...file }) => ({
    ...file,
    patchCount: patchTexts.length
  }))

const manifestVersions = (result: RecoveryResult) =>
  result.versions.map(({ content: _content, ...version }) => ({
    ...version,
    hasContent: _content !== undefined
  }))

export const buildRecoveryZip = (result: RecoveryResult): Uint8Array => {
  const entries: Record<string, Uint8Array> = {
    "README.md": strToU8(readme(result)),
    "manifest/threads.json": json(result.threads),
    "manifest/files.json": json(manifestFiles(result)),
    "manifest/versions.json": json(manifestVersions(result)),
    "manifest/evidence.jsonl": strToU8(`${result.evidence.map((record) => JSON.stringify(record)).join("\n")}\n`),
    "manifest/parse-errors.jsonl": strToU8(`${result.parseErrors.map((record) => JSON.stringify(record)).join("\n")}\n`),
    "manifest/unresolved-mutations.jsonl": strToU8(
      `${result.unresolvedMutations.map((record) => JSON.stringify(record)).join("\n")}\n`
    )
  }

  for (const file of result.files) {
    if (file.content !== undefined && (file.status === "exact" || file.status === "partial")) {
      entries[file.safeZipPath] = strToU8(file.content)
    }
    file.patchTexts.forEach((patchText, index) => {
      entries[`patches/${safeZipSegment(file.path)}/${index + 1}.patch`] = strToU8(patchText)
    })
  }

  for (const version of result.versions) {
    if (version.content !== undefined && version.safeZipPath !== null) {
      entries[version.safeZipPath] = strToU8(version.content)
    }
  }

  return zipSync(entries, { level: 6 })
}

export const writeRecoveryZip = (
  outputPath: string,
  result: RecoveryResult,
  fs: FileSystem.FileSystem,
  path: EffectPath.Path
): Effect.Effect<void, ZipError> =>
  Effect.gen(function*() {
    const parent = path.dirname(outputPath)
    yield* fs.makeDirectory(parent, { recursive: true })
    yield* fs.writeFile(outputPath, buildRecoveryZip(result))
  }).pipe(
    Effect.mapError((cause) => new ZipError({ message: `failed to write zip ${outputPath}`, path: outputPath, cause }))
  )
