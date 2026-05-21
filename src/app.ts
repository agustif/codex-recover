import { BunServices } from "@effect/platform-bun"
import { Console, Effect, Layer } from "effect"
import * as FileSystem from "effect/FileSystem"
import { Argument, Command, Flag } from "effect/unstable/cli"
import type {
  DiscoverOptions,
  IndexBuildResult,
  IndexOptions,
  IndexStats,
  RecoveryMode,
  RecoveryResult,
  RecoverOptions,
  SearchOptions,
  SearchResult,
  ThreadRecord
} from "./domain.ts"
import { CliError } from "./errors.ts"
import { HistoryIndex, HistoryIndexLive } from "./history-index.ts"
import { RecoveryEngine, RecoveryEngineLive } from "./recover.ts"
import { extractToolRecords, RolloutReader, RolloutReaderLive } from "./rollout.ts"
import { SearchEngine, SearchEngineLive } from "./search.ts"
import { ThreadIndex, ThreadIndexLive } from "./thread-index.ts"
import { defaultCodexHome, defaultIndexPath, expandHome } from "./utils.ts"
import { ZipVerifier, ZipVerifierLive } from "./zip-verify.ts"
import { ZipWriter, ZipWriterLive } from "./zip-writer.ts"

const VERSION = "0.1.0"

const timestamp = (): string => new Date().toISOString().replace(/[:.]/g, "-")

const defaultOutputPath = (): string => `codex-recover-${timestamp()}.zip`

const nonEmpty = (value: string): string | undefined => {
  const trimmed = value.trim()
  return trimmed.length === 0 ? undefined : trimmed
}

const commonOptions = {
  codexHome: Flag.string("codex-home").pipe(Flag.withDefault(defaultCodexHome())),
  indexPath: Flag.string("index").pipe(Flag.withDefault(defaultIndexPath())),
  cwd: Flag.string("cwd").pipe(Flag.withDefault("")),
  noArchived: Flag.boolean("no-archived"),
  noBackups: Flag.boolean("no-backups"),
  limit: Flag.integer("limit").pipe(Flag.withDefault(50)),
  json: Flag.boolean("json")
} as const

const toDiscoverOptions = (config: {
  readonly codexHome: string
  readonly cwd: string
  readonly noArchived: boolean
  readonly noBackups: boolean
  readonly limit: number
  readonly query?: string
}): DiscoverOptions => ({
  codexHome: expandHome(config.codexHome),
  includeArchived: !config.noArchived,
  includeBackups: !config.noBackups,
  ...(nonEmpty(config.cwd) === undefined ? {} : { cwd: expandHome(config.cwd) }),
  ...(config.query === undefined || nonEmpty(config.query) === undefined ? {} : { query: config.query }),
  limit: config.limit
})

const toRecoverOptions = (config: {
  readonly codexHome: string
  readonly noArchived: boolean
  readonly noBackups: boolean
  readonly includeChildren: boolean
  readonly targets: ReadonlyArray<string>
  readonly out: string
  readonly mode: RecoveryMode
  readonly paths: string
  readonly cwd: string
  readonly useLiveBase: boolean
  readonly versionSinceMs: number | null
  readonly versionUntilMs: number | null
}): RecoverOptions => ({
  codexHome: expandHome(config.codexHome),
  outputPath: expandHome(config.out),
  mode: config.mode,
  includeChildren: config.includeChildren,
  includeArchived: !config.noArchived,
  includeBackups: !config.noBackups,
  targets: config.targets.map(expandHome),
  pathFilters: splitList(config.paths).map(expandHome),
  useLiveBase: config.useLiveBase,
  versionSinceMs: config.versionSinceMs,
  versionUntilMs: config.versionUntilMs,
  ...(nonEmpty(config.cwd) === undefined ? {} : { cwd: expandHome(config.cwd) })
})

const toSearchOptions = (config: {
  readonly codexHome: string
  readonly cwd: string
  readonly noArchived: boolean
  readonly noBackups: boolean
  readonly query: string
  readonly scanLimit: number
  readonly limit: number
  readonly hitsPerThread: number
  readonly context: number
  readonly caseSensitive: boolean
}): SearchOptions => ({
  codexHome: expandHome(config.codexHome),
  includeArchived: !config.noArchived,
  includeBackups: !config.noBackups,
  ...(nonEmpty(config.cwd) === undefined ? {} : { cwd: expandHome(config.cwd) }),
  query: config.query,
  scanLimit: config.scanLimit,
  resultLimit: config.limit,
  hitsPerThread: config.hitsPerThread,
  contextChars: config.context,
  caseSensitive: config.caseSensitive
})

const toIndexOptions = (config: {
  readonly codexHome: string
  readonly cwd: string
  readonly noArchived: boolean
  readonly noBackups: boolean
  readonly scanLimit: number
  readonly indexPath: string
  readonly force: boolean
}): IndexOptions => ({
  codexHome: expandHome(config.codexHome),
  includeArchived: !config.noArchived,
  includeBackups: !config.noBackups,
  ...(nonEmpty(config.cwd) === undefined ? {} : { cwd: expandHome(config.cwd) }),
  scanLimit: config.scanLimit,
  indexPath: expandHome(config.indexPath),
  force: config.force
})

const splitList = (value: string): ReadonlyArray<string> =>
  value.split(",").map((item) => item.trim()).filter((item) => item.length > 0)

const parseRecoveryMode = (value: string): RecoveryMode | null =>
  value === "compact" || value === "maximal" ? value : null

const parseOptionalTimestamp = (flagName: string, value: string): Effect.Effect<number | null, CliError> => {
  const trimmed = value.trim()
  if (trimmed.length === 0) {
    return Effect.succeed(null)
  }
  const parsed = Date.parse(trimmed)
  return Number.isNaN(parsed)
    ? Effect.fail(new CliError({ message: `--${flagName} must be a parseable timestamp, got ${value}` }))
    : Effect.succeed(parsed)
}

const validateRecoveryMode = (value: string): Effect.Effect<RecoveryMode, CliError> => {
  const mode = parseRecoveryMode(value)
  return mode === null
    ? Effect.fail(new CliError({ message: `--mode must be compact or maximal, got ${value}` }))
    : Effect.succeed(mode)
}

const collectTargets = (
  positionalTarget: string,
  targetList: string,
  fileTargets: ReadonlyArray<string>
): ReadonlyArray<string> => {
  const targets = [
    ...splitList(positionalTarget),
    ...splitList(targetList),
    ...fileTargets
  ].map((target) => target.trim()).filter((target) => target.length > 0)
  return Array.from(new Set(targets))
}

const targetsFromFile = (filePath: string): Effect.Effect<ReadonlyArray<string>, CliError, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    if (filePath.trim().length === 0) {
      return []
    }
    const fs = yield* FileSystem.FileSystem
    const text = yield* fs.readFileString(expandHome(filePath)).pipe(
      Effect.mapError((cause) => new CliError({ message: `failed to read target file ${filePath}`, cause }))
    )
    return text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("#"))
  })

const renderDate = (value: number | null): string => (value === null ? "-" : new Date(value).toISOString())

const truncate = (value: string, length: number): string =>
  value.length <= length ? value : `${value.slice(0, Math.max(0, length - 3))}...`

const renderThreads = (threads: ReadonlyArray<ThreadRecord>): string => {
  if (threads.length === 0) {
    return "No matching Codex threads found."
  }
  const rows = threads.map((thread) => ({
    updated: renderDate(thread.updatedAt),
    archived: thread.archived ? "yes" : "no",
    id: thread.id,
    title: truncate(thread.title, 52),
    cwd: truncate(thread.cwd, 56)
  }))
  const headers = ["updated", "archived", "id", "title", "cwd"] as const
  const widths = Object.fromEntries(
    headers.map((header) => [
      header,
      Math.max(header.length, ...rows.map((row) => String(row[header]).length))
    ])
  ) as Record<(typeof headers)[number], number>
  const line = (row: Record<(typeof headers)[number], string>) =>
    headers.map((header) => row[header].padEnd(widths[header])).join("  ")
  return [
    line({ updated: "updated", archived: "archived", id: "id", title: "title", cwd: "cwd" }),
    line({
      updated: "-".repeat(widths.updated),
      archived: "-".repeat(widths.archived),
      id: "-".repeat(widths.id),
      title: "-".repeat(widths.title),
      cwd: "-".repeat(widths.cwd)
    }),
    ...rows.map(line)
  ].join("\n")
}

const renderSearchResults = (query: string, results: ReadonlyArray<SearchResult>): string => {
  if (results.length === 0) {
    return `No Codex conversations matched ${query}.`
  }
  const lines = [`Found ${results.length} matching Codex conversation(s) for ${query}.`]
  results.forEach((result, index) => {
    lines.push("")
    lines.push(`${index + 1}. ${result.thread.id}  score=${result.score}`)
    lines.push(`Title: ${result.thread.title}`)
    lines.push(`Updated: ${renderDate(result.thread.updatedAt)}`)
    lines.push(`Cwd: ${result.thread.cwd}`)
    lines.push(`Rollout: ${result.thread.rolloutPath}`)
    lines.push(`Recover: ${result.commands.recover}`)
    if (result.commands.recoverPaths !== null) {
      lines.push(`Recover matching paths: ${result.commands.recoverPaths}`)
    }
    if (result.paths.length > 0) {
      lines.push(`Candidate paths: ${result.paths.slice(0, 8).join(", ")}`)
    }
    if (result.commands.explainPaths.length > 0) {
      lines.push("Explain:")
      for (const command of result.commands.explainPaths) {
        lines.push(`  ${command}`)
      }
    }
    lines.push("Hits:")
    for (const hit of result.hits) {
      lines.push(`  - line ${hit.lineNumber} ${hit.type} score=${hit.score}: ${hit.snippet}`)
    }
  })
  return lines.join("\n")
}

const renderIndexBuildResult = (result: IndexBuildResult): string =>
  [
    `Index: ${result.indexPath}`,
    `Discovered threads: ${result.discoveredThreads}`,
    `Indexed threads: ${result.indexedThreads}`,
    `Skipped unchanged threads: ${result.skippedThreads}`,
    `Chunks written: ${result.chunks}`,
    `Failed threads: ${result.failedThreads.length}`,
    ...result.failedThreads.slice(0, 10).map((failure) =>
      `- ${failure.threadId} ${failure.rolloutPath}: ${failure.message}`
    )
  ].join("\n")

const renderIndexStats = (stats: IndexStats): string =>
  [
    `Index: ${stats.indexPath}`,
    `Exists: ${stats.exists ? "yes" : "no"}`,
    `Schema version: ${stats.schemaVersion ?? "-"}`,
    `Sources: ${stats.sources}`,
    `Chunks: ${stats.chunks}`,
    `Last indexed: ${renderDate(stats.lastIndexedAt)}`
  ].join("\n")

const recoverySummary = (outputPath: string, result: RecoveryResult): string => {
  const exact = result.files.filter((file) => file.status === "exact").length
  const patchOnly = result.files.filter((file) => file.status === "patch_only").length
  const partial = result.files.filter((file) => file.status === "partial").length
  const deleted = result.files.filter((file) => file.status === "deleted").length
  const unresolved = result.unresolvedMutations.length
  return [
    `Wrote ${outputPath}`,
    `Threads: ${result.threads.length}`,
    `Files: ${result.files.length}`,
    `Version snapshots: ${result.versions.length}`,
    `Exact: ${exact}`,
    `Partial: ${partial}`,
    `Patch-only: ${patchOnly}`,
    `Deleted: ${deleted}`,
    `Unresolved mutations: ${unresolved}`,
    `Parse errors: ${result.parseErrors.length}`
  ].join("\n")
}

const recoveryJsonSummary = (outputPath: string, result: RecoveryResult): Record<string, unknown> => ({
  outputPath,
  threads: result.threads.length,
  files: result.files.length,
  versions: result.versions.length,
  exact: result.files.filter((file) => file.status === "exact").length,
  partial: result.files.filter((file) => file.status === "partial").length,
  patchOnly: result.files.filter((file) => file.status === "patch_only").length,
  deleted: result.files.filter((file) => file.status === "deleted").length,
  unresolvedMutations: result.unresolvedMutations.length,
  parseErrors: result.parseErrors.length,
  recoveredFiles: manifestLikeFiles(result)
})

const manifestLikeFiles = (result: RecoveryResult) =>
  result.files.map(({ content: _content, patchTexts, ...file }) => ({
    ...file,
    patchCount: patchTexts.length
  }))

const explainPathSummary = (target: string, pathFilter: string, result: RecoveryResult): string => {
  const files = manifestLikeFiles(result)
  const lines = [
    `Target: ${target}`,
    `Path filter: ${pathFilter}`,
    `Threads: ${result.threads.length}`,
    `Matching files: ${result.files.length}`,
    `Evidence records: ${result.evidence.length}`,
    `Unresolved mutations: ${result.unresolvedMutations.length}`
  ]
  for (const file of files) {
    lines.push("")
    lines.push(`File: ${file.path}`)
    lines.push(`Status: ${file.status}`)
    lines.push(`Confidence: ${file.confidence}`)
    lines.push(`Zip path: ${file.safeZipPath}`)
    lines.push(`Operations: ${file.operations.join(", ")}`)
    if (file.warnings.length > 0) {
      lines.push(`Warnings: ${file.warnings.join("; ")}`)
    }
  }
  if (result.evidence.length > 0) {
    lines.push("")
    lines.push("Evidence:")
    for (const record of result.evidence) {
      lines.push(
        `- ${record.rolloutPath}:${record.lineNumber} ${record.toolName} ${record.operation} ${record.status} ${record.confidence} ${record.message}`
      )
    }
  }
  return lines.join("\n")
}

const failIfNoThreads = (target: string, threads: ReadonlyArray<ThreadRecord>) =>
  threads.length === 0
    ? Effect.fail(new CliError({ message: `no Codex thread matched ${target}` }))
    : Effect.succeed(threads)

const discoverCommand = Command.make(
  "discover",
  {
    ...commonOptions,
    query: Flag.string("query").pipe(Flag.withDefault(""))
  },
  (config) =>
    Effect.gen(function*() {
      const index = yield* ThreadIndex
      const threads = yield* index.discover(toDiscoverOptions(config))
      yield* Console.log(config.json ? JSON.stringify(threads, null, 2) : renderThreads(threads))
    })
).pipe(Command.withDescription("Find Codex threads in state_5.sqlite plus archived and backup rollout JSONL files."))

const searchCommand = Command.make(
  "search",
  {
    codexHome: commonOptions.codexHome,
    indexPath: commonOptions.indexPath,
    cwd: commonOptions.cwd,
    noArchived: commonOptions.noArchived,
    noBackups: commonOptions.noBackups,
    query: Argument.string("query"),
    scanLimit: Flag.integer("scan-limit").pipe(Flag.withDefault(5_000)),
    limit: Flag.integer("limit").pipe(Flag.withDefault(20)),
    hitsPerThread: Flag.integer("hits-per-thread").pipe(Flag.withDefault(5)),
    context: Flag.integer("context").pipe(Flag.withDefault(180)),
    caseSensitive: Flag.boolean("case-sensitive"),
    noIndex: Flag.boolean("no-index"),
    reindex: Flag.boolean("reindex"),
    json: commonOptions.json
  },
  (config) =>
    Effect.gen(function*() {
      if (nonEmpty(config.query) === undefined) {
        return yield* Effect.fail(new CliError({ message: "search requires a non-empty query" }))
      }
      const historyIndex = yield* HistoryIndex
      const engine = yield* SearchEngine
      if (config.reindex) {
        yield* historyIndex.build(toIndexOptions({ ...config, force: true }))
      }
      const searchOptions = toSearchOptions(config)
      const indexedResults = config.noIndex
        ? null
        : yield* historyIndex.search({ ...searchOptions, indexPath: expandHome(config.indexPath) })
      const results = indexedResults ?? (yield* engine.search(searchOptions))
      yield* Console.log(config.json ? JSON.stringify(results, null, 2) : renderSearchResults(config.query, results))
    })
).pipe(Command.withDescription("Search Codex rollout contents and print matching thread ids plus recovery commands. Uses the local FTS index when present."))

const indexBuildCommand = Command.make(
  "build",
  {
    codexHome: commonOptions.codexHome,
    indexPath: commonOptions.indexPath,
    cwd: commonOptions.cwd,
    noArchived: commonOptions.noArchived,
    noBackups: commonOptions.noBackups,
    scanLimit: Flag.integer("scan-limit").pipe(Flag.withDefault(10_000)),
    force: Flag.boolean("force"),
    json: commonOptions.json
  },
  (config) =>
    Effect.gen(function*() {
      const historyIndex = yield* HistoryIndex
      const result = yield* historyIndex.build(toIndexOptions(config))
      yield* Console.log(config.json ? JSON.stringify(result, null, 2) : renderIndexBuildResult(result))
    })
).pipe(Command.withDescription("Build or refresh the local SQLite FTS index for Codex rollout contents."))

const indexSyncCommand = Command.make(
  "sync",
  {
    codexHome: commonOptions.codexHome,
    indexPath: commonOptions.indexPath,
    cwd: commonOptions.cwd,
    noArchived: commonOptions.noArchived,
    noBackups: commonOptions.noBackups,
    scanLimit: Flag.integer("scan-limit").pipe(Flag.withDefault(10_000)),
    force: Flag.boolean("force"),
    json: commonOptions.json
  },
  (config) =>
    Effect.gen(function*() {
      const historyIndex = yield* HistoryIndex
      const result = yield* historyIndex.build(toIndexOptions(config))
      yield* Console.log(config.json ? JSON.stringify(result, null, 2) : renderIndexBuildResult(result))
    })
).pipe(Command.withDescription("Run one incremental SQLite FTS index refresh and exit."))

const indexStatsCommand = Command.make(
  "stats",
  {
    indexPath: commonOptions.indexPath,
    json: commonOptions.json
  },
  (config) =>
    Effect.gen(function*() {
      const historyIndex = yield* HistoryIndex
      const stats = yield* historyIndex.stats(expandHome(config.indexPath))
      yield* Console.log(config.json ? JSON.stringify(stats, null, 2) : renderIndexStats(stats))
    })
).pipe(Command.withDescription("Report local Codex recovery search index size and freshness."))

const indexWatchCommand = Command.make(
  "watch",
  {
    codexHome: commonOptions.codexHome,
    indexPath: commonOptions.indexPath,
    cwd: commonOptions.cwd,
    noArchived: commonOptions.noArchived,
    noBackups: commonOptions.noBackups,
    scanLimit: Flag.integer("scan-limit").pipe(Flag.withDefault(10_000)),
    intervalSeconds: Flag.integer("interval-seconds").pipe(Flag.withDefault(15)),
    forceFirst: Flag.boolean("force-first"),
    once: Flag.boolean("once"),
    quiet: Flag.boolean("quiet"),
    json: commonOptions.json
  },
  (config) =>
    Effect.gen(function*() {
      const historyIndex = yield* HistoryIndex
      let first = true
      while (true) {
        const result = yield* historyIndex.build(toIndexOptions({ ...config, force: config.forceFirst && first }))
        if (!config.quiet) {
          const payload = {
            timestamp: new Date().toISOString(),
            ...result
          }
          yield* Console.log(
            config.json
              ? JSON.stringify(payload)
              : `[${payload.timestamp}] indexed=${result.indexedThreads} skipped=${result.skippedThreads} failed=${result.failedThreads.length} chunks=${result.chunks} index=${result.indexPath}`
          )
        }
        if (config.once) {
          return
        }
        first = false
        yield* Effect.sleep(Math.max(1, config.intervalSeconds) * 1000)
      }
    })
).pipe(Command.withDescription("Continuously refresh the local SQLite FTS index for new or changed Codex rollout files."))

const indexCommand = Command.make("index").pipe(
  Command.withDescription("Manage the local Codex history search index."),
  Command.withSubcommands([indexBuildCommand, indexSyncCommand, indexStatsCommand, indexWatchCommand])
)

const inspectCommand = Command.make(
  "inspect",
  {
    ...commonOptions,
    target: Argument.string("target")
  },
  (config) =>
    Effect.gen(function*() {
      const index = yield* ThreadIndex
      const reader = yield* RolloutReader
      const threads = yield* index.resolve(expandHome(config.target), {
        ...toDiscoverOptions(config),
        includeChildren: false
      })
      yield* failIfNoThreads(config.target, threads)
      const rollups = []
      for (const thread of threads) {
        const rollout = yield* reader.read(thread)
        const { calls, outputs, events } = extractToolRecords(rollout)
        rollups.push({
          thread,
          rolloutLines: rollout.records.length,
          parseErrors: rollout.parseErrors.length,
          toolCalls: calls.length,
          toolOutputs: outputs.length,
          toolEvents: events.length,
          patchCalls: calls.filter((call) => call.input.includes("*** Begin Patch")).length
        })
      }
      yield* Console.log(config.json ? JSON.stringify(rollups, null, 2) : JSON.stringify(rollups, null, 2))
    })
).pipe(Command.withDescription("Inspect one thread or rollout path and report mutation-relevant event counts."))

const explainPathCommand = Command.make(
  "explain-path",
  {
    codexHome: commonOptions.codexHome,
    cwd: commonOptions.cwd,
    noArchived: commonOptions.noArchived,
    noBackups: commonOptions.noBackups,
    target: Argument.string("target"),
    path: Argument.string("path"),
    includeChildren: Flag.boolean("include-children"),
    useLiveBase: Flag.boolean("use-live-base"),
    json: commonOptions.json
  },
  (config) =>
    Effect.gen(function*() {
      const engine = yield* RecoveryEngine
      const targets = collectTargets(config.target, "", [])
      const options = toRecoverOptions({
        ...config,
        targets,
        paths: config.path,
        out: "",
        mode: "compact",
        versionSinceMs: null,
        versionUntilMs: null
      })
      const result = yield* engine.recover(options)
      yield* failIfNoThreads(config.target, result.threads)
      const report = {
        target: config.target,
        pathFilter: config.path,
        threads: result.threads,
        files: manifestLikeFiles(result),
        evidence: result.evidence,
        unresolvedMutations: result.unresolvedMutations,
        parseErrors: result.parseErrors
      }
      yield* Console.log(config.json ? JSON.stringify(report, null, 2) : explainPathSummary(config.target, config.path, result))
    })
).pipe(Command.withDescription("Explain recovered provenance and unresolved mutations for a path in a Codex thread."))

const recoverCommand = Command.make(
  "recover",
  {
    codexHome: commonOptions.codexHome,
    cwd: commonOptions.cwd,
    noArchived: commonOptions.noArchived,
    noBackups: commonOptions.noBackups,
    target: Argument.string("target").pipe(Argument.withDefault("")),
    targets: Flag.string("targets").pipe(Flag.withDefault("")),
    fromFile: Flag.string("from-file").pipe(Flag.withDefault("")),
    out: Flag.string("out").pipe(Flag.withDefault(defaultOutputPath())),
    mode: Flag.string("mode").pipe(Flag.withDefault("compact")),
    includeChildren: Flag.boolean("include-children"),
    paths: Flag.string("paths").pipe(Flag.withDefault("")),
    since: Flag.string("since").pipe(Flag.withDefault("")),
    until: Flag.string("until").pipe(Flag.withDefault("")),
    useLiveBase: Flag.boolean("use-live-base"),
    json: commonOptions.json
  },
  (config) =>
    Effect.gen(function*() {
      const engine = yield* RecoveryEngine
      const writer = yield* ZipWriter
      const fileTargets = yield* targetsFromFile(config.fromFile)
      const targets = collectTargets(config.target, config.targets, fileTargets)
      if (targets.length === 0) {
        return yield* Effect.fail(new CliError({ message: "recover requires a target, --targets, or --from-file" }))
      }
      const mode = yield* validateRecoveryMode(config.mode)
      const versionSinceMs = yield* parseOptionalTimestamp("since", config.since)
      const versionUntilMs = yield* parseOptionalTimestamp("until", config.until)
      if (mode === "compact" && (versionSinceMs !== null || versionUntilMs !== null)) {
        return yield* Effect.fail(new CliError({ message: "--since and --until require --mode maximal because compact mode does not write version snapshots" }))
      }
      if (versionSinceMs !== null && versionUntilMs !== null && versionUntilMs < versionSinceMs) {
        return yield* Effect.fail(new CliError({ message: "--until must be greater than or equal to --since" }))
      }
      const options = toRecoverOptions({ ...config, targets, mode, versionSinceMs, versionUntilMs })
      const result = yield* engine.recover(options)
      yield* failIfNoThreads(targets.join(", "), result.threads)
      yield* writer.write(options.outputPath, result)
      yield* Console.log(
        config.json ? JSON.stringify(recoveryJsonSummary(options.outputPath, result), null, 2) : recoverySummary(options.outputPath, result)
      )
    })
).pipe(Command.withDescription("Recover file contents and patches from Codex thread ids, rollout paths, or thread-id prefixes."))

const verifyCommand = Command.make(
  "verify",
  {
    zip: Argument.string("zip"),
    json: commonOptions.json
  },
  (config) =>
    Effect.gen(function*() {
      const verifier = yield* ZipVerifier
      const report = yield* verifier.verify(expandHome(config.zip))
      yield* Console.log(
        config.json
          ? JSON.stringify(report, null, 2)
          : [
              report.ok ? "OK" : "FAILED",
              `Zip: ${report.zipPath}`,
              `Entries: ${report.entries}`,
              `Manifest files: ${report.files}`,
              `Checked content hashes: ${report.checkedContent}`,
              ...report.errors.map((error) => `Error: ${error}`)
            ].join("\n")
      )
      if (!report.ok) {
        return yield* Effect.fail(new CliError({ message: `zip verification failed for ${report.zipPath}` }))
      }
    })
).pipe(Command.withDescription("Verify a codex-recover zip manifest and recovered content hashes."))

const doctorCommand = Command.make(
  "doctor",
  {
    codexHome: commonOptions.codexHome,
    noArchived: commonOptions.noArchived,
    noBackups: commonOptions.noBackups,
    json: commonOptions.json
  },
  (config) =>
    Effect.gen(function*() {
      const index = yield* ThreadIndex
      const options = toDiscoverOptions({
        ...config,
        cwd: "",
        limit: 5
      })
      const threads = yield* index.discover(options)
      const report = {
        version: VERSION,
        codexHome: options.codexHome,
        includeArchived: options.includeArchived,
        includeBackups: options.includeBackups,
        sampleThreads: threads.length,
        newestThread: threads[0] ?? null
      }
      yield* Console.log(config.json ? JSON.stringify(report, null, 2) : JSON.stringify(report, null, 2))
    })
).pipe(Command.withDescription("Check that the configured Codex home can be read without mutating it."))

export const command = Command.make("codex-recover").pipe(
  Command.withDescription("Recover disappeared files from local Codex conversation rollouts."),
  Command.withSubcommands([discoverCommand, searchCommand, indexCommand, inspectCommand, explainPathCommand, recoverCommand, verifyCommand, doctorCommand])
)

const CoreLayer = Layer.mergeAll(ThreadIndexLive, RolloutReaderLive, SearchEngineLive, HistoryIndexLive, RecoveryEngineLive, ZipWriterLive, ZipVerifierLive)

export const AppLayer = CoreLayer.pipe(Layer.provideMerge(BunServices.layer))

export const program = Command.run(command, { version: VERSION }).pipe(Effect.provide(AppLayer))
