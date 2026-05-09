import type { PatchDocument, PatchOperation } from "./domain.ts"

export interface PatchParseResult {
  readonly ok: true
  readonly document: PatchDocument
}

export interface PatchParseFailure {
  readonly ok: false
  readonly message: string
}

export type PatchParseOutcome = PatchParseResult | PatchParseFailure

const isOperationHeader = (line: string): boolean =>
  line.startsWith("*** Add File: ") ||
  line.startsWith("*** Update File: ") ||
  line.startsWith("*** Delete File: ") ||
  line === "*** End Patch"

export const parseApplyPatch = (input: string): PatchParseOutcome => {
  const lines = input.replace(/\r\n/g, "\n").split("\n")
  if (lines[0] !== "*** Begin Patch") {
    return { ok: false, message: "patch does not start with Begin Patch" }
  }

  const operations: Array<PatchOperation> = []
  let index = 1
  while (index < lines.length) {
    const line = lines[index]
    if (line === undefined || line === "" && index === lines.length - 1) {
      break
    }
    if (line === "*** End Patch") {
      return { ok: true, document: { operations } }
    }

    if (line.startsWith("*** Add File: ")) {
      const path = line.slice("*** Add File: ".length)
      const content: Array<string> = []
      index += 1
      while (index < lines.length) {
        const current = lines[index]
        if (current === undefined || isOperationHeader(current)) {
          break
        }
        if (!current.startsWith("+")) {
          return { ok: false, message: `invalid add-file line for ${path}: ${current}` }
        }
        content.push(current.slice(1))
        index += 1
      }
      operations.push({ kind: "add", path, content: `${content.join("\n")}\n` })
      continue
    }

    if (line.startsWith("*** Delete File: ")) {
      operations.push({ kind: "delete", path: line.slice("*** Delete File: ".length) })
      index += 1
      continue
    }

    if (line.startsWith("*** Update File: ")) {
      const path = line.slice("*** Update File: ".length)
      const patchLines = [line]
      let moveTo: string | undefined
      index += 1
      while (index < lines.length) {
        const current = lines[index]
        if (current === undefined || isOperationHeader(current)) {
          break
        }
        if (current.startsWith("*** Move to: ")) {
          moveTo = current.slice("*** Move to: ".length)
        }
        patchLines.push(current)
        index += 1
      }
      operations.push({
        kind: "update",
        path,
        ...(moveTo === undefined ? {} : { moveTo }),
        patchText: `${patchLines.join("\n")}\n`
      })
      continue
    }

    return { ok: false, message: `unexpected patch line: ${line}` }
  }

  return { ok: false, message: "patch does not end with End Patch" }
}

interface UpdateHunk {
  readonly oldLines: ReadonlyArray<string>
  readonly newLines: ReadonlyArray<string>
}

const parseUpdateHunks = (patchText: string): ReadonlyArray<UpdateHunk> => {
  const lines = patchText.replace(/\r\n/g, "\n").split("\n")
  const hunks: Array<UpdateHunk> = []
  let oldLines: Array<string> = []
  let newLines: Array<string> = []
  let inHunk = false

  const flush = () => {
    if (inHunk && (oldLines.length > 0 || newLines.length > 0)) {
      hunks.push({ oldLines, newLines })
    }
    oldLines = []
    newLines = []
    inHunk = true
  }

  for (const line of lines) {
    if (line.startsWith("*** Update File: ") || line.startsWith("*** Move to: ")) {
      continue
    }
    if (line.startsWith("@@")) {
      flush()
      continue
    }
    if (line === "*** End of File") {
      continue
    }
    const prefix = line[0]
    if (prefix !== " " && prefix !== "+" && prefix !== "-") {
      continue
    }
    if (!inHunk) {
      inHunk = true
    }
    const body = line.slice(1)
    if (prefix === " " || prefix === "-") {
      oldLines.push(body)
    }
    if (prefix === " " || prefix === "+") {
      newLines.push(body)
    }
  }
  if (inHunk && (oldLines.length > 0 || newLines.length > 0)) {
    hunks.push({ oldLines, newLines })
  }
  return hunks
}

const indexOfSubsequence = (
  haystack: ReadonlyArray<string>,
  needle: ReadonlyArray<string>,
  fromIndex: number
): number => {
  if (needle.length === 0) {
    return -1
  }
  for (let start = fromIndex; start <= haystack.length - needle.length; start += 1) {
    let matched = true
    for (let offset = 0; offset < needle.length; offset += 1) {
      if (haystack[start + offset] !== needle[offset]) {
        matched = false
        break
      }
    }
    if (matched) {
      return start
    }
  }
  return -1
}

export const applyUpdatePatch = (
  content: string,
  patchText: string
): { readonly ok: true; readonly content: string } | { readonly ok: false; readonly message: string } => {
  const hadTrailingNewline = content.endsWith("\n")
  const lines = hadTrailingNewline ? content.slice(0, -1).split("\n") : content.split("\n")
  let cursor = 0
  const hunks = parseUpdateHunks(patchText)
  if (hunks.length === 0) {
    return { ok: false, message: "update patch had no replayable hunks" }
  }

  for (const hunk of hunks) {
    const index = indexOfSubsequence(lines, hunk.oldLines, cursor)
    if (index < 0) {
      return { ok: false, message: "update hunk context did not match known content" }
    }
    lines.splice(index, hunk.oldLines.length, ...hunk.newLines)
    cursor = index + hunk.newLines.length
  }

  return { ok: true, content: `${lines.join("\n")}${hadTrailingNewline ? "\n" : ""}` }
}
