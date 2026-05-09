import path from "node:path"

export const stripShellQuotes = (value: string): string => {
  const trimmed = value.trim()
  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith("\"") && trimmed.endsWith("\""))
  ) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

export const resolveRecoveredPath = (filePath: string, cwd: string): string => {
  const stripped = stripShellQuotes(filePath)
  if (path.isAbsolute(stripped)) {
    return path.normalize(stripped)
  }
  if (cwd.trim().length === 0) {
    return path.normalize(stripped)
  }
  return path.resolve(cwd, stripped)
}

const globToRegex = (glob: string): RegExp => {
  const escaped = glob
    .split("*")
    .map((part) => part.replace(/[|\\{}()[\]^$+?.]/g, "\\$&"))
    .join(".*")
  return new RegExp(`^${escaped}$`)
}

export const matchesPathFilters = (filePath: string, filters: ReadonlyArray<string>): boolean => {
  if (filters.length === 0) {
    return true
  }
  return filters.some((filter) => {
    const normalized = path.normalize(stripShellQuotes(filter))
    if (normalized.includes("*")) {
      return globToRegex(normalized).test(filePath)
    }
    return filePath === normalized || filePath.endsWith(normalized) || filePath.includes(normalized)
  })
}
