import { asRecord, maybeString } from "./utils.ts"
import { resolveRecoveredPath, stripShellQuotes } from "./path-resolver.ts"

export interface ExecCommandInfo {
  readonly cmd: string
  readonly workdir: string
}

export interface CommandOutput {
  readonly output: string
  readonly exitCode: number | null
  readonly truncated: boolean
}

export interface ShellWriteOperation {
  readonly kind: "write" | "append"
  readonly path: string
  readonly content: string
  readonly command: string
}

export interface ShellReadOperation {
  readonly kind: "exact_read" | "partial_read"
  readonly path: string
  readonly command: string
}

export interface ShellMutationIntent {
  readonly operation: "unknown_write" | "unknown_append" | "in_place_edit" | "remove" | "move" | "copy" | "touch" | "opaque_command"
  readonly path: string
  readonly relatedPath?: string
  readonly command: string
  readonly confidence: number
  readonly message: string
}

const pathToken = String.raw`(?:"[^"]+"|'[^']+'|[^\s<>|&;]+)`
const hereDocTag = String.raw`[A-Za-z0-9_.-]+`

export const isShellToolName = (name: string): boolean =>
  name === "exec_command" || name === "shell_command" || name === "shell"

const shellQuoteArg = (value: string): string =>
  /^[A-Za-z0-9_@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`

const commandFromValue = (value: unknown): string | null => {
  if (typeof value === "string") {
    return value
  }
  if (!Array.isArray(value) || !value.every((item): item is string => typeof item === "string")) {
    return null
  }
  const shellFlagIndex = value.findLastIndex((item) => item === "-lc" || item === "-c")
  if (shellFlagIndex >= 0 && value[shellFlagIndex + 1] !== undefined) {
    return value[shellFlagIndex + 1] ?? null
  }
  return value.map(shellQuoteArg).join(" ")
}

export const parseExecCommandInput = (input: string, fallbackCwd: string): ExecCommandInfo | null => {
  try {
    const parsed = JSON.parse(input) as unknown
    const record = asRecord(parsed)
    if (record === null) {
      return null
    }
    const cmd = commandFromValue(record.cmd) ?? commandFromValue(record.command)
    if (cmd === null) {
      return null
    }
    return {
      cmd,
      workdir: maybeString(record.workdir) ?? maybeString(record.cwd) ?? fallbackCwd
    }
  } catch {
    return null
  }
}

const numberFromRecord = (record: Record<string, unknown>, keys: ReadonlyArray<string>): number | null => {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === "number") {
      return value
    }
    if (typeof value === "string" && /^-?\d+$/.test(value)) {
      return Number(value)
    }
  }
  return null
}

const jsonCommandOutput = (raw: string): CommandOutput | null => {
  try {
    const parsed = JSON.parse(raw) as unknown
    const record = asRecord(parsed)
    if (record === null) {
      return null
    }
    const metadata = asRecord(record.metadata)
    const exitCode = numberFromRecord(record, ["exit_code", "exitCode", "code"]) ??
      (metadata === null ? null : numberFromRecord(metadata, ["exit_code", "exitCode", "code"]))
    const output = maybeString(record.output) ??
      maybeString(record.stdout) ??
      maybeString(record.stderr) ??
      maybeString(record.content) ??
      raw
    return {
      output,
      exitCode,
      truncated: /truncated|Total output lines:/i.test(raw)
    }
  } catch {
    return null
  }
}

export const extractCommandOutput = (raw: string): CommandOutput => {
  const jsonOutput = jsonCommandOutput(raw)
  if (jsonOutput !== null) {
    return jsonOutput
  }
  const exitCodeMatch = raw.match(/(?:Process exited with code|Exit code:)\s*(-?\d+)/)
  const exitCode = exitCodeMatch?.[1] === undefined ? null : Number(exitCodeMatch[1])
  const marker = "\nOutput:\n"
  const outputStart = raw.indexOf(marker)
  let output = outputStart >= 0 ? raw.slice(outputStart + marker.length) : raw
  let truncated = /truncated|Total output lines:/i.test(raw)

  if (output.startsWith("Total output lines:")) {
    const nextBlank = output.indexOf("\n\n")
    output = nextBlank >= 0 ? output.slice(nextBlank + 2) : ""
    truncated = true
  }

  return { output, exitCode, truncated }
}

export const isSuccessfulCommandOutput = (raw: string | undefined): boolean => {
  if (raw === undefined) {
    return false
  }
  const parsed = extractCommandOutput(raw)
  if (parsed.exitCode !== null) {
    return parsed.exitCode === 0
  }
  return false
}

const cleanPath = (value: string, cwd: string): string => resolveRecoveredPath(stripShellQuotes(value), cwd)

const hereDocContent = (content: string): string => `${content}\n`

const collectHereDocs = (
  cmd: string,
  cwd: string,
  regex: RegExp,
  defaultKind: "write" | "append",
  operations: Array<ShellWriteOperation>
) => {
  let match: RegExpExecArray | null
  while ((match = regex.exec(cmd)) !== null) {
    const groups = match.groups
    if (groups?.path === undefined || groups.content === undefined) {
      continue
    }
    operations.push({
      kind: groups.append === undefined ? defaultKind : "append",
      path: cleanPath(groups.path, cwd),
      content: hereDocContent(groups.content),
      command: match[0]
    })
  }
}

export const extractHereDocPatches = (command: string): ReadonlyArray<string> => {
  const patches: Array<string> = []
  const regex = /apply_patch\s+<<['"]?([A-Za-z0-9_.-]+)['"]?\n([\s\S]*?)\n\1/g
  let match: RegExpExecArray | null
  while ((match = regex.exec(command)) !== null) {
    const body = match[2]
    if (body !== undefined && body.includes("*** Begin Patch")) {
      patches.push(body)
    }
  }
  return patches
}

export const extractShellWrites = (cmd: string, cwd: string): ReadonlyArray<ShellWriteOperation> => {
  const operations: Array<ShellWriteOperation> = []

  collectHereDocs(
    cmd,
    cwd,
    new RegExp(String.raw`cat\s+>\s*(?<path>${pathToken})\s*<<-?\s*['"]?(?<tag>${hereDocTag})['"]?\n(?<content>[\s\S]*?)\n\k<tag>`, "g"),
    "write",
    operations
  )
  collectHereDocs(
    cmd,
    cwd,
    new RegExp(String.raw`cat\s+<<-?\s*['"]?(?<tag>${hereDocTag})['"]?\s*>\s*(?<path>${pathToken})\n(?<content>[\s\S]*?)\n\k<tag>`, "g"),
    "write",
    operations
  )
  collectHereDocs(
    cmd,
    cwd,
    new RegExp(String.raw`tee\s+(?<append>-a\s+)?(?<path>${pathToken})\s*<<-?\s*['"]?(?<tag>${hereDocTag})['"]?\n(?<content>[\s\S]*?)\n\k<tag>`, "g"),
    "write",
    operations
  )

  return operations
}

const shellTokens = (cmd: string): ReadonlyArray<string> => {
  const tokens: Array<string> = []
  const regex = /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^']*)'|[^\s]+/g
  let match: RegExpExecArray | null
  while ((match = regex.exec(cmd)) !== null) {
    tokens.push(match[1] ?? match[2] ?? match[0])
  }
  return tokens
}

const commandSegments = (cmd: string): ReadonlyArray<string> =>
  cmd.split(/&&|\|\||;|\n/).map((segment) => segment.trim()).filter((segment) => segment.length > 0)

const stripEnvAssignments = (tokens: ReadonlyArray<string>): ReadonlyArray<string> => {
  let index = 0
  while (index < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=.*/.test(tokens[index] ?? "")) {
    index += 1
  }
  return tokens.slice(index)
}

const commandName = (token: string | undefined): string | null => {
  if (token === undefined) {
    return null
  }
  const base = token.split("/").at(-1) ?? token
  return base.length === 0 ? null : base
}

const nonOptionArgs = (tokens: ReadonlyArray<string>): ReadonlyArray<string> =>
  tokens.filter((token) => !token.startsWith("-") && token !== "--")

const isRealPath = (value: string): boolean => {
  const stripped = stripShellQuotes(value)
  return stripped.length > 0 && stripped !== "/dev/null" && stripped !== "-"
}

const intent = (
  operation: ShellMutationIntent["operation"],
  path: string,
  cwd: string,
  command: string,
  message: string,
  options?: {
    readonly relatedPath?: string
    readonly confidence?: number
  }
): ShellMutationIntent | null => {
  if (!isRealPath(path)) {
    return null
  }
  return {
    operation,
    path: cleanPath(path, cwd),
    ...(options?.relatedPath === undefined ? {} : { relatedPath: cleanPath(options.relatedPath, cwd) }),
    command,
    confidence: options?.confidence ?? 0.4,
    message
  }
}

const redirectionIntents = (cmd: string, cwd: string): ReadonlyArray<ShellMutationIntent> => {
  if (cmd.includes("<<")) {
    return []
  }
  const intents: Array<ShellMutationIntent> = []
  const regex = new RegExp(String.raw`(^|\s)(?<op>>>|>)\s*(?<path>${pathToken})`, "g")
  let match: RegExpExecArray | null
  while ((match = regex.exec(cmd)) !== null) {
    const path = match.groups?.path
    const op = match.groups?.op
    if (path === undefined || op === undefined) {
      continue
    }
    const parsed = intent(
      op === ">>" ? "unknown_append" : "unknown_write",
      path,
      cwd,
      match[0].trim(),
      op === ">>" ? "append redirection detected, but bytes were not parsed" : "write redirection detected, but bytes were not parsed",
      { confidence: 0.35 }
    )
    if (parsed !== null) {
      intents.push(parsed)
    }
  }
  return intents
}

const segmentIntent = (segment: string, cwd: string): ReadonlyArray<ShellMutationIntent> => {
  if (segment.includes("<<")) {
    return []
  }
  const tokens = stripEnvAssignments(shellTokens(segment))
  const name = commandName(tokens[0])
  if (name === null) {
    return []
  }
  const args = nonOptionArgs(tokens.slice(1))
  const intents: Array<ShellMutationIntent> = []

  if (name === "rm") {
    for (const path of args) {
      const parsed = intent("remove", path, cwd, segment, "remove command detected; final bytes are unavailable", { confidence: 0.5 })
      if (parsed !== null) {
        intents.push(parsed)
      }
    }
    return intents
  }

  if (name === "mv" && args.length >= 2) {
    const source = args[0]
    const destination = args.at(-1)
    if (source !== undefined && destination !== undefined) {
      const parsed = intent("move", destination, cwd, segment, "move command detected; content depends on prior source bytes", {
        relatedPath: source,
        confidence: 0.45
      })
      if (parsed !== null) {
        intents.push(parsed)
      }
    }
    return intents
  }

  if (name === "cp" && args.length >= 2) {
    const source = args[0]
    const destination = args.at(-1)
    if (source !== undefined && destination !== undefined) {
      const parsed = intent("copy", destination, cwd, segment, "copy command detected; content depends on source bytes", {
        relatedPath: source,
        confidence: 0.45
      })
      if (parsed !== null) {
        intents.push(parsed)
      }
    }
    return intents
  }

  if (name === "touch") {
    for (const path of args) {
      const parsed = intent("touch", path, cwd, segment, "touch command detected; content may be empty or pre-existing", { confidence: 0.35 })
      if (parsed !== null) {
        intents.push(parsed)
      }
    }
    return intents
  }

  const hasInPlaceFlag = tokens.some((token) => token === "-i" || token.startsWith("-i") || /^-.*i/.test(token))
  if ((name === "sed" || name === "perl") && hasInPlaceFlag && args.length > 0) {
    const path = args.at(-1)
    if (path !== undefined) {
      const parsed = intent("in_place_edit", path, cwd, segment, "in-place edit detected; parser cannot prove final bytes", { confidence: 0.4 })
      if (parsed !== null) {
        intents.push(parsed)
      }
    }
  }

  return intents
}

export const detectShellMutationIntents = (cmd: string, cwd: string): ReadonlyArray<ShellMutationIntent> => {
  const intents = [
    ...redirectionIntents(cmd, cwd),
    ...commandSegments(cmd).flatMap((segment) => segmentIntent(segment, cwd))
  ]

  if (
    intents.length === 0 &&
    /\b(?:python\d*|node|bun|deno|ruby|perl|bash|sh)\b/.test(cmd) &&
    (cmd.includes("<<") || /\b(?:writeFile(?:Sync)?|createWriteStream|rmSync|renameSync|copyFile(?:Sync)?|mkdirSync|fs\.)\b/.test(cmd))
  ) {
    intents.push({
      operation: "opaque_command",
      path: "(shell)",
      command: cmd,
      confidence: 0.2,
      message: "opaque script-like command may have mutated files, but no target path was proven"
    })
  }

  return intents
}

const firstSimplePath = (cmd: string, regex: RegExp, cwd: string): ShellReadOperation | null => {
  const match = cmd.trim().match(regex)
  const rawPath = match?.groups?.path
  if (rawPath === undefined) {
    return null
  }
  return {
    kind: "partial_read",
    path: cleanPath(rawPath, cwd),
    command: cmd
  }
}

export const detectShellRead = (cmd: string, cwd: string): ShellReadOperation | null => {
  const trimmed = cmd.trim()
  if (/[|&;]/.test(trimmed)) {
    return null
  }

  const cat = trimmed.match(new RegExp(String.raw`^cat\s+(?<path>${pathToken})$`))
  if (cat?.groups?.path !== undefined) {
    return {
      kind: "exact_read",
      path: cleanPath(cat.groups.path, cwd),
      command: cmd
    }
  }

  return (
    firstSimplePath(trimmed, new RegExp(String.raw`^sed\s+-n\s+['"]?[0-9,$]+p['"]?\s+(?<path>${pathToken})$`), cwd) ??
    firstSimplePath(trimmed, new RegExp(String.raw`^head(?:\s+-n\s+\d+)?\s+(?<path>${pathToken})$`), cwd) ??
    firstSimplePath(trimmed, new RegExp(String.raw`^tail(?:\s+-n\s+\d+)?\s+(?<path>${pathToken})$`), cwd) ??
    firstSimplePath(trimmed, new RegExp(String.raw`^nl\s+(?:-[A-Za-z]+\s+)*(?<path>${pathToken})$`), cwd)
  )
}
