import { Context, Effect, Layer } from "effect"
import * as FileSystem from "effect/FileSystem"
import { strFromU8, unzipSync } from "fflate"
import { ZipError } from "./errors.ts"
import { sha256Text } from "./utils.ts"

export interface ZipVerifyReport {
  readonly zipPath: string
  readonly ok: boolean
  readonly entries: number
  readonly files: number
  readonly checkedContent: number
  readonly errors: ReadonlyArray<string>
}

export class ZipVerifier extends Context.Service<ZipVerifier, {
  readonly verify: (zipPath: string) => Effect.Effect<ZipVerifyReport, ZipError>
}>()("codex-recover/ZipVerifier") {}

export const ZipVerifierLive = Layer.effect(ZipVerifier)(
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    return {
      verify: (zipPath) =>
        fs.readFile(zipPath).pipe(
          Effect.map((bytes) => verifyRecoveryZip(zipPath, bytes)),
          Effect.mapError((cause) => new ZipError({ message: `failed to verify zip ${zipPath}`, path: zipPath, cause }))
        )
    }
  })
)

const parseJsonEntry = <A>(entries: Record<string, Uint8Array>, path: string, errors: Array<string>): A | null => {
  const entry = entries[path]
  if (entry === undefined) {
    errors.push(`missing ${path}`)
    return null
  }
  try {
    return JSON.parse(strFromU8(entry)) as A
  } catch (cause) {
    errors.push(`invalid JSON in ${path}: ${cause instanceof Error ? cause.message : String(cause)}`)
    return null
  }
}

interface ManifestFile {
  readonly path: string
  readonly safeZipPath: string
  readonly status: string
  readonly sha256: string | null
}

interface ManifestVersion {
  readonly path: string
  readonly safeZipPath: string | null
  readonly status: string
  readonly sha256: string | null
}

export const verifyRecoveryZip = (zipPath: string, bytes: Uint8Array): ZipVerifyReport => {
  const errors: Array<string> = []
  let entries: Record<string, Uint8Array>
  try {
    entries = unzipSync(bytes)
  } catch (cause) {
    return {
      zipPath,
      ok: false,
      entries: 0,
      files: 0,
      checkedContent: 0,
      errors: [`invalid zip: ${cause instanceof Error ? cause.message : String(cause)}`]
    }
  }

  for (const required of [
    "README.md",
    "manifest/threads.json",
    "manifest/files.json",
    "manifest/evidence.jsonl",
    "manifest/parse-errors.jsonl",
    "manifest/unresolved-mutations.jsonl"
  ]) {
    if (entries[required] === undefined) {
      errors.push(`missing ${required}`)
    }
  }

  const files = parseJsonEntry<ReadonlyArray<ManifestFile>>(entries, "manifest/files.json", errors) ?? []
  let checkedContent = 0
  for (const file of files) {
    if ((file.status === "exact" || file.status === "partial") && file.sha256 !== null) {
      const content = entries[file.safeZipPath]
      if (content === undefined) {
        errors.push(`missing recovered content for ${file.path}: ${file.safeZipPath}`)
        continue
      }
      const actual = sha256Text(strFromU8(content))
      if (actual !== file.sha256) {
        errors.push(`sha256 mismatch for ${file.path}: expected ${file.sha256}, got ${actual}`)
        continue
      }
      checkedContent += 1
    }
  }

  if (entries["manifest/versions.json"] !== undefined) {
    const versions = parseJsonEntry<ReadonlyArray<ManifestVersion>>(entries, "manifest/versions.json", errors) ?? []
    for (const version of versions) {
      if (version.sha256 !== null && version.safeZipPath !== null) {
        const content = entries[version.safeZipPath]
        if (content === undefined) {
          errors.push(`missing version content for ${version.path}: ${version.safeZipPath}`)
          continue
        }
        const actual = sha256Text(strFromU8(content))
        if (actual !== version.sha256) {
          errors.push(`version sha256 mismatch for ${version.path}: expected ${version.sha256}, got ${actual}`)
          continue
        }
        checkedContent += 1
      }
    }
  }

  return {
    zipPath,
    ok: errors.length === 0,
    entries: Object.keys(entries).length,
    files: files.length,
    checkedContent,
    errors
  }
}
