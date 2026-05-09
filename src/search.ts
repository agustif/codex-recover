import { spawnSync } from "node:child_process"
import { Context, Effect, Layer } from "effect"
import * as FileSystem from "effect/FileSystem"
import type { SearchHit, SearchOptions, SearchResult, ThreadRecord, ThreadRollout } from "./domain.ts"
import { DecodeError, type StoreError } from "./errors.ts"
import { ThreadIndex } from "./thread-index.ts"
import { jsonString, maybeString, unique } from "./utils.ts"

export class SearchEngine extends Context.Service<SearchEngine, {
  readonly search: (options: SearchOptions) => Effect.Effect<ReadonlyArray<SearchResult>, StoreError | DecodeError, ThreadIndex>
}>()("codex-recover/SearchEngine") {}

export const SearchEngineLive = Layer.effect(SearchEngine)(
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    return {
      search: (options) =>
        Effect.gen(function*() {
          const index = yield* ThreadIndex
          const threads = yield* index.discover({
            codexHome: options.codexHome,
            includeArchived: options.includeArchived,
            includeBackups: options.includeBackups,
            ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
            limit: options.scanLimit
          })
          const results: Array<SearchResult> = []
          const rgResults = ripgrepSearch(threads, options)
          if (rgResults !== null) {
            return rgResults
          }
          for (const thread of threads) {
            const text = yield* fs.readFileString(thread.rolloutPath).pipe(
              Effect.mapError((cause) =>
                new DecodeError({
                  message: `failed to read rollout ${thread.rolloutPath}`,
                  path: thread.rolloutPath,
                  cause
                })
              ),
              Effect.catch(() => Effect.succeed(null))
            )
            if (text === null) {
              continue
            }
            const result = searchRolloutText(thread, text, options)
            if (result !== null) {
              results.push(result)
            }
          }
          return results
            .sort((a, b) => b.score - a.score || (b.thread.updatedAt ?? 0) - (a.thread.updatedAt ?? 0))
            .slice(0, options.resultLimit)
        })
    }
  })
)

const regexEscape = (value: string): string => value.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")

const searchPattern = (query: string, caseSensitive: boolean): string => {
  const phrase = query.trim()
  const terms = queryTerms(query, caseSensitive)
  const needles = unique([phrase, ...terms].filter((term) => term.length > 0))
  return needles.map(regexEscape).join("|")
}

const threadByPath = (threads: ReadonlyArray<ThreadRecord>): Map<string, ThreadRecord> => {
  const byPath = new Map<string, ThreadRecord>()
  for (const thread of threads) {
    byPath.set(thread.rolloutPath, thread)
  }
  return byPath
}

const pushMetadataHits = (
  groups: Map<string, { readonly thread: ThreadRecord; readonly hits: Array<SearchHit>; score: number }>,
  threads: ReadonlyArray<ThreadRecord>,
  options: SearchOptions
): void => {
  const terms = queryTerms(options.query, options.caseSensitive)
  for (const thread of threads) {
    const metadata = threadMetadataText(thread)
    const score = scoreSearchText(metadata, options.query, terms, options.caseSensitive)
    if (score === 0) {
      continue
    }
    const group = groups.get(thread.id) ?? { thread, hits: [], score: 0 }
    group.hits.push({
      lineNumber: 0,
      timestamp: null,
      type: "thread_metadata",
      score,
      snippet: snippetForSearch(metadata, terms, options.contextChars, options.caseSensitive),
      paths: extractSearchPaths(metadata)
    })
    group.score += score
    groups.set(thread.id, group)
  }
}

const parseRipgrepJson = (
  text: string,
  byPath: Map<string, ThreadRecord>,
  options: SearchOptions
): Map<string, { readonly thread: ThreadRecord; readonly hits: Array<SearchHit>; score: number }> => {
  const groups = new Map<string, { readonly thread: ThreadRecord; readonly hits: Array<SearchHit>; score: number }>()
  const terms = queryTerms(options.query, options.caseSensitive)
  for (const line of text.split(/\n/)) {
    if (line.trim().length === 0) {
      continue
    }
    try {
      const event = JSON.parse(line) as unknown
      if (typeof event !== "object" || event === null || (event as { readonly type?: unknown }).type !== "match") {
        continue
      }
      const data = (event as { readonly data?: unknown }).data as Record<string, unknown> | undefined
      const pathText = ((data?.path as { readonly text?: unknown } | undefined)?.text)
      const lineText = ((data?.lines as { readonly text?: unknown } | undefined)?.text)
      const lineNumber = data?.line_number
      if (typeof pathText !== "string" || typeof lineText !== "string" || typeof lineNumber !== "number") {
        continue
      }
      const thread = byPath.get(pathText)
      if (thread === undefined) {
        continue
      }
      const score = scoreSearchText(lineText, options.query, terms, options.caseSensitive)
      if (score === 0) {
        continue
      }
      const group = groups.get(thread.id) ?? { thread, hits: [], score: 0 }
      group.hits.push({
        lineNumber,
        timestamp: rawLineTimestamp(lineText),
        type: rawLineType(lineText),
        score,
        snippet: snippetForSearch(lineText, terms, options.contextChars, options.caseSensitive),
        paths: extractSearchPaths(lineText)
      })
      group.score += score
      groups.set(thread.id, group)
    } catch {
      continue
    }
  }
  return groups
}

const searchResultsFromGroups = (
  groups: Iterable<{ readonly thread: ThreadRecord; readonly hits: Array<SearchHit>; score: number }>,
  options: SearchOptions
): ReadonlyArray<SearchResult> =>
  Array.from(groups)
    .map(({ thread, hits, score }) => {
      const topHits = hits
        .sort((a, b) => b.score - a.score || a.lineNumber - b.lineNumber)
        .slice(0, options.hitsPerThread)
      const paths = unique(topHits.flatMap((hit) => hit.paths)).slice(0, 20)
      return {
        thread,
        score,
        hits: topHits,
        paths,
        commands: commandsFor(thread, paths)
      }
    })
    .sort((a, b) => b.score - a.score || (b.thread.updatedAt ?? 0) - (a.thread.updatedAt ?? 0))
    .slice(0, options.resultLimit)

const threadBatches = (threads: ReadonlyArray<ThreadRecord>, batchSize: number): ReadonlyArray<ReadonlyArray<ThreadRecord>> => {
  const batches: Array<ReadonlyArray<ThreadRecord>> = []
  for (let index = 0; index < threads.length; index += batchSize) {
    batches.push(threads.slice(index, index + batchSize))
  }
  return batches
}

const ripgrepSearch = (threads: ReadonlyArray<ThreadRecord>, options: SearchOptions): ReadonlyArray<SearchResult> | null => {
  if (threads.length === 0) {
    return []
  }
  const version = spawnSync("rg", ["--version"], { encoding: "utf8", maxBuffer: 1024 * 1024 })
  if (version.error !== undefined || version.status !== 0) {
    return null
  }
  const pattern = searchPattern(options.query, options.caseSensitive)
  if (pattern.length === 0) {
    return []
  }
  const groups = new Map<string, { readonly thread: ThreadRecord; readonly hits: Array<SearchHit>; score: number }>()
  pushMetadataHits(groups, threads, options)
  const maxCount = String(Math.max(5, options.hitsPerThread * 4))
  for (const batch of threadBatches(threads, 200)) {
    const args = [
      "--json",
      "--line-number",
      "--no-heading",
      "--max-columns",
      "20000",
      "--max-columns-preview",
      "--max-count",
      maxCount,
      ...(options.caseSensitive ? [] : ["--ignore-case"]),
      "--",
      pattern,
      ...batch.map((thread) => thread.rolloutPath)
    ]
    const result = spawnSync("rg", args, {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024
    })
    if (result.error !== undefined) {
      return null
    }
    const batchGroups = parseRipgrepJson(result.stdout, threadByPath(batch), options)
    for (const [threadId, group] of batchGroups) {
      const existing = groups.get(threadId)
      if (existing === undefined) {
        groups.set(threadId, group)
      } else {
        existing.hits.push(...group.hits)
        existing.score += group.score
      }
    }
  }
  return searchResultsFromGroups(groups.values(), options)
}

const normalize = (value: string, caseSensitive: boolean): string => caseSensitive ? value : value.toLowerCase()

export const queryTerms = (query: string, caseSensitive: boolean): ReadonlyArray<string> =>
  normalize(query, caseSensitive).split(/\s+/).map((term) => term.trim()).filter((term) => term.length > 0)

const pathPattern = /(?:\.{0,2}\/|~\/|\/)?[A-Za-z0-9_@~./-]+\.[A-Za-z][A-Za-z0-9_+-]{0,11}/g

const usefulBareExtensions = new Set([
  "bash",
  "c",
  "cc",
  "cjs",
  "cpp",
  "css",
  "env",
  "go",
  "h",
  "hpp",
  "html",
  "java",
  "js",
  "json",
  "jsx",
  "kt",
  "lock",
  "lua",
  "md",
  "mdx",
  "mjs",
  "php",
  "py",
  "rb",
  "rs",
  "scss",
  "sh",
  "sql",
  "swift",
  "toml",
  "ts",
  "tsx",
  "txt",
  "yaml",
  "yml",
  "zsh"
])

const looksLikeRecoverablePath = (raw: string): boolean => {
  if (raw === "e.g" || raw === "i.e" || raw.startsWith("//") || raw.startsWith("http") || raw.startsWith("https")) {
    return false
  }
  if (raw.includes("/.codex/sessions/") || raw.includes("/.codex/backup-sessions/") || raw.includes("/.codex/archived_sessions/")) {
    return false
  }
  if (raw.includes("node_modules/")) {
    return false
  }
  if (raw.startsWith("/") || raw.startsWith("./") || raw.startsWith("../") || raw.startsWith("~/")) {
    return true
  }
  if (raw.includes("/")) {
    return true
  }
  const extension = raw.split(".").at(-1)?.toLowerCase()
  return extension !== undefined && usefulBareExtensions.has(extension)
}

export const extractSearchPaths = (value: string): ReadonlyArray<string> => {
  const paths: Array<string> = []
  let match: RegExpExecArray | null
  while ((match = pathPattern.exec(value)) !== null) {
    const raw = match[0]
    if (!looksLikeRecoverablePath(raw)) {
      continue
    }
    paths.push(raw.replace(/^["'`]+|["'`,:;]+$/g, ""))
  }
  return unique(paths).slice(0, 20)
}

export const scoreSearchText = (raw: string, query: string, terms: ReadonlyArray<string>, caseSensitive: boolean): number => {
  const text = normalize(raw, caseSensitive)
  const needle = normalize(query, caseSensitive)
  let score = text.includes(needle) ? 10 : 0
  for (const term of terms) {
    if (text.includes(term)) {
      score += 2
    }
  }
  return score
}

export const snippetForSearch = (raw: string, terms: ReadonlyArray<string>, contextChars: number, caseSensitive: boolean): string => {
  const text = raw.replace(/\s+/g, " ").trim()
  const haystack = normalize(text, caseSensitive)
  const firstIndex = terms
    .map((term) => haystack.indexOf(term))
    .filter((index) => index >= 0)
    .sort((a, b) => a - b)[0] ?? 0
  const start = Math.max(0, firstIndex - contextChars)
  const end = Math.min(text.length, firstIndex + contextChars)
  const prefix = start > 0 ? "..." : ""
  const suffix = end < text.length ? "..." : ""
  return `${prefix}${text.slice(start, end)}${suffix}`
}

export const rolloutRecordText = (record: ThreadRollout["records"][number]): string =>
  `${record.type}\n${record.timestamp ?? ""}\n${jsonString(record.payload)}`

export const threadMetadataText = (thread: ThreadRecord): string =>
  [thread.id, thread.title, thread.cwd, thread.rolloutPath, thread.source, thread.cliVersion ?? "", thread.gitBranch ?? "", thread.gitSha ?? ""].join("\n")

export const MAX_SEARCH_CHUNK_CHARS = 64 * 1024

export const rawLineType = (line: string): string => maybeString(line.match(/"type"\s*:\s*"([^"]+)"/)?.[1]) ?? "jsonl"

export const rawLineTimestamp = (line: string): string | null => maybeString(line.match(/"timestamp"\s*:\s*"([^"]+)"/)?.[1])

export const chunkText = (text: string, size: number = MAX_SEARCH_CHUNK_CHARS): ReadonlyArray<{ readonly part: number; readonly text: string }> => {
  if (text.length <= size) {
    return [{ part: 0, text }]
  }
  const chunks: Array<{ readonly part: number; readonly text: string }> = []
  for (let offset = 0, part = 0; offset < text.length; offset += size, part += 1) {
    chunks.push({ part, text: text.slice(offset, offset + size) })
  }
  return chunks
}

export const searchRolloutText = (
  thread: ThreadRecord,
  text: string,
  options: SearchOptions
): SearchResult | null => {
  const terms = queryTerms(options.query, options.caseSensitive)
  if (terms.length === 0) {
    return null
  }
  const hits: Array<SearchHit> = []
  const metadataText = threadMetadataText(thread)
  const metadataScore = scoreSearchText(metadataText, options.query, terms, options.caseSensitive)
  if (metadataScore > 0) {
    hits.push({
      lineNumber: 0,
      timestamp: null,
      type: "thread_metadata",
      score: metadataScore,
      snippet: snippetForSearch(metadataText, terms, options.contextChars, options.caseSensitive),
      paths: extractSearchPaths(metadataText)
    })
  }

  text.split(/\n/).forEach((line, offset) => {
    if (line.length === 0) {
      return
    }
    const lineScore = scoreSearchText(line, options.query, terms, options.caseSensitive)
    if (lineScore === 0) {
      return
    }
    for (const chunk of chunkText(line)) {
      const score = scoreSearchText(chunk.text, options.query, terms, options.caseSensitive)
      if (score === 0) {
        continue
      }
      hits.push({
        lineNumber: offset + 1,
        timestamp: rawLineTimestamp(line),
        type: chunk.part === 0 ? rawLineType(line) : `${rawLineType(line)}#${chunk.part}`,
        score,
        snippet: snippetForSearch(chunk.text, terms, options.contextChars, options.caseSensitive),
        paths: extractSearchPaths(chunk.text)
      })
    }
  })

  if (hits.length === 0) {
    return null
  }

  const topHits = hits.sort((a, b) => b.score - a.score || a.lineNumber - b.lineNumber).slice(0, options.hitsPerThread)
  const paths = unique(topHits.flatMap((hit) => hit.paths)).slice(0, 20)
  const score = hits.reduce((total, hit) => total + hit.score, 0)
  const commands = commandsFor(thread, paths)
  return {
    thread,
    score,
    hits: topHits,
    paths,
    commands
  }
}

export const searchRollout = (
  thread: ThreadRecord,
  rollout: ThreadRollout,
  options: SearchOptions
): SearchResult | null => {
  const terms = queryTerms(options.query, options.caseSensitive)
  if (terms.length === 0) {
    return null
  }
  const hits: Array<SearchHit> = []
  const metadataScore = scoreSearchText(threadMetadataText(thread), options.query, terms, options.caseSensitive)
  for (const record of rollout.records) {
    const text = rolloutRecordText(record)
    const score = scoreSearchText(text, options.query, terms, options.caseSensitive)
    if (score === 0) {
      continue
    }
    hits.push({
      lineNumber: record.lineNumber,
      timestamp: record.timestamp,
      type: record.type,
      score,
      snippet: snippetForSearch(text, terms, options.contextChars, options.caseSensitive),
      paths: extractSearchPaths(text)
    })
  }

  if (hits.length === 0 && metadataScore === 0) {
    return null
  }

  const topHits = hits.sort((a, b) => b.score - a.score || a.lineNumber - b.lineNumber).slice(0, options.hitsPerThread)
  const paths = unique(topHits.flatMap((hit) => hit.paths)).slice(0, 20)
  const score = metadataScore + hits.reduce((total, hit) => total + hit.score, 0)
  const commands = commandsFor(thread, paths)
  return {
    thread,
    score,
    hits: topHits,
    paths,
    commands
  }
}

export const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`

export const commandsFor = (thread: ThreadRecord, paths: ReadonlyArray<string>): SearchResult["commands"] => {
  const base = `codex-recover recover ${thread.id} --include-children --use-live-base --out ${shellQuote(`recovered-${thread.id.slice(0, 8)}.zip`)}`
  return {
    inspect: `codex-recover inspect ${thread.id}`,
    recover: base,
    recoverPaths: paths.length === 0 ? null : `${base} --paths ${shellQuote(paths.join(","))}`,
    explainPaths: paths.slice(0, 5).map((path) => `codex-recover explain-path ${thread.id} ${shellQuote(path)} --include-children --use-live-base`)
  }
}
