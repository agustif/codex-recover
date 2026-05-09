import { createHash } from "node:crypto"
import { homedir } from "node:os"
import path from "node:path"

export const expandHome = (value: string): string =>
  value === "~" ? homedir() : value.startsWith("~/") ? path.join(homedir(), value.slice(2)) : value

export const defaultCodexHome = (): string => process.env.CODEX_HOME ?? path.join(homedir(), ".codex")

export const defaultCacheHome = (): string => process.env.XDG_CACHE_HOME ?? path.join(homedir(), ".cache")

export const defaultIndexPath = (): string => path.join(defaultCacheHome(), "codex-recover", "index.sqlite")

export const sha256Text = (value: string): string => createHash("sha256").update(value).digest("hex")

export const safeZipSegment = (value: string): string =>
  value
    .replace(/^[A-Za-z]:/, (drive) => drive.replace(":", ""))
    .replaceAll("\\", "/")
    .replace(/^\/+/, "")
    .replace(/\.\.(\/|$)/g, "__/")
    .replace(/[<>:"|?*\x00-\x1f]/g, "_")

export const safeZipPathForFile = (status: string, filePath: string): string =>
  status === "exact" || status === "partial"
    ? `recovered/${status}/${safeZipSegment(filePath)}`
    : `${status}/${safeZipSegment(filePath)}`

export const unique = <A>(values: Iterable<A>): ReadonlyArray<A> => Array.from(new Set(values))

export const maybeString = (value: unknown): string | null => (typeof value === "string" ? value : null)

export const maybeNumber = (value: unknown): number | null => (typeof value === "number" ? value : null)

export const asRecord = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null

export const jsonString = (value: unknown): string => {
  if (typeof value === "string") {
    return value
  }
  return JSON.stringify(value)
}
