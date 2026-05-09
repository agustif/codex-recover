import { BunServices } from "@effect/platform-bun"
import { describe, expect, test } from "bun:test"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Layer } from "effect"
import type { SearchOptions, ThreadRecord } from "../src/domain.ts"
import { HistoryIndex, HistoryIndexLive } from "../src/history-index.ts"
import {
  commandsFor,
  extractSearchPaths,
  searchRolloutText
} from "../src/search.ts"
import { ThreadIndexLive } from "../src/thread-index.ts"

const thread: ThreadRecord = {
  id: "search-thread-1",
  rolloutPath: "/tmp/codex/rollout-20260509T10-00-00-search-thread-1.jsonl",
  cwd: "/repo",
  title: "Search recovery fixture",
  source: "fixture",
  archived: false,
  updatedAt: 1_778_000_000_000,
  cliVersion: "0.0.0-test",
  gitBranch: "main",
  gitSha: "abc123"
}

const searchOptions = (query: string): SearchOptions => ({
  codexHome: "/tmp/codex",
  includeArchived: true,
  includeBackups: true,
  query,
  scanLimit: 50,
  resultLimit: 10,
  hitsPerThread: 3,
  contextChars: 80,
  caseSensitive: false
})

describe("search helpers", () => {
  test("searchRolloutText matches raw JSONL lines and emits recoverable path hints", () => {
    const text = [
      JSON.stringify({ timestamp: "2026-05-09T10:00:00.000Z", type: "turn_context", payload: { cwd: "/repo" } }),
      JSON.stringify({
        timestamp: "2026-05-09T10:00:01.000Z",
        type: "response_item",
        payload: {
          type: "function_call",
          name: "exec_command",
          arguments: JSON.stringify({ cmd: "cat src/recovered.ts", workdir: "/repo" }),
          note: "needle-token appears in the raw line"
        }
      })
    ].join("\n")

    const result = searchRolloutText(thread, text, searchOptions("needle-token"))

    expect(result).not.toBeNull()
    expect(result?.thread.id).toBe("search-thread-1")
    expect(result?.hits[0]).toMatchObject({
      lineNumber: 2,
      timestamp: "2026-05-09T10:00:01.000Z",
      type: "response_item"
    })
    expect(result?.hits[0]?.snippet).toContain("needle-token")
    expect(result?.paths).toContain("src/recovered.ts")
    expect(result?.commands.recoverPaths).toContain("--paths 'src/recovered.ts'")
  })

  test("extractSearchPaths filters common non-recoverable path noise", () => {
    const paths = extractSearchPaths([
      "real paths: src/app.ts ./scripts/recover.sh ../docs/plan.md README.md",
      "noise: e.g. i.e. node_modules/pkg/index.js",
      "/home/example/.codex/sessions/2026/05/09/rollout-20260509T10-00-00-thread.jsonl"
    ].join(" "))

    expect(paths).toContain("src/app.ts")
    expect(paths).toContain("./scripts/recover.sh")
    expect(paths).toContain("../docs/plan.md")
    expect(paths).toContain("README.md")
    expect(paths).not.toContain("e.g")
    expect(paths).not.toContain("i.e")
    expect(paths.some((path) => path.includes("node_modules/"))).toBe(false)
    expect(paths.some((path) => path.includes("/.codex/sessions/"))).toBe(false)
  })

  test("extractSearchPaths should not treat URLs as recoverable file paths", () => {
    expect(extractSearchPaths("Open https://example.com/docs.js before editing src/app.ts")).toEqual(["src/app.ts"])
  })

  test("commandsFor generates inspect, full recover, path-scoped recover, and explain commands", () => {
    const commands = commandsFor(thread, ["src/app.ts", "docs/plan.md"])

    expect(commands.inspect).toBe("codex-recover inspect search-thread-1")
    expect(commands.recover).toBe(
      "codex-recover recover search-thread-1 --include-children --use-live-base --out 'recovered-search-t.zip'"
    )
    expect(commands.recoverPaths).toBe(
      "codex-recover recover search-thread-1 --include-children --use-live-base --out 'recovered-search-t.zip' --paths 'src/app.ts,docs/plan.md'"
    )
    expect(commands.explainPaths).toEqual([
      "codex-recover explain-path search-thread-1 'src/app.ts' --include-children --use-live-base",
      "codex-recover explain-path search-thread-1 'docs/plan.md' --include-children --use-live-base"
    ])
  })
})

describe("HistoryIndex", () => {
  const layer = Layer.mergeAll(ThreadIndexLive, HistoryIndexLive).pipe(Layer.provideMerge(BunServices.layer))

  test("builds a temp SQLite FTS index and returns ranked recovery commands", async () => {
    const root = mkdtempSync(join(tmpdir(), "codex-recover-index-"))
    try {
      const codexHome = join(root, "codex-home")
      const rolloutDir = join(codexHome, "backup-sessions", "sessions")
      mkdirSync(rolloutDir, { recursive: true })
      const rolloutPath = join(rolloutDir, "rollout-20260509T10-00-00-history-index-thread.jsonl")
      writeFileSync(
        rolloutPath,
        [
          JSON.stringify({
            timestamp: "2026-05-09T10:00:00.000Z",
            type: "response_item",
            payload: {
              type: "function_call",
              name: "exec_command",
              arguments: JSON.stringify({
                cmd: "cat src/from-index.ts",
                workdir: "/repo"
              }),
              note: "sentinelneedle is the searchable content"
            }
          }),
          JSON.stringify({
            timestamp: "2026-05-09T10:00:01.000Z",
            type: "event_msg",
            payload: {
              message: "secondary sentinelneedle mention for ranking",
              path: "docs/index-note.md"
            }
          })
        ].join("\n") + "\n"
      )
      const indexPath = join(root, "history.sqlite")

      const result = await Effect.runPromise(
        Effect.gen(function*() {
          const index = yield* HistoryIndex
          const build = yield* index.build({
            codexHome,
            includeArchived: false,
            includeBackups: true,
            scanLimit: 10,
            indexPath,
            force: true
          })
          const stats = yield* index.stats(indexPath)
          const hits = yield* index.search({
            ...searchOptions("sentinelneedle"),
            codexHome,
            includeArchived: false,
            includeBackups: true,
            indexPath
          })
          return { build, stats, hits }
        }).pipe(Effect.provide(layer))
      )

      expect(result.build).toMatchObject({
        discoveredThreads: 1,
        indexedThreads: 1,
        skippedThreads: 0
      })
      expect(result.build.failedThreads).toEqual([])
      expect(result.stats.exists).toBe(true)
      expect(result.stats.sources).toBe(1)
      expect(result.stats.chunks).toBeGreaterThanOrEqual(2)
      expect(result.hits).not.toBeNull()
      expect(result.hits?.[0]?.thread.id).toBe("history-index-thread")
      expect(result.hits?.[0]?.paths).toEqual(expect.arrayContaining(["src/from-index.ts"]))
      expect(result.hits?.[0]?.commands.recoverPaths).toContain("--paths 'src/from-index.ts")
    } finally {
      rmSync(root, { force: true, recursive: true })
    }
  })

  test("returns null for a current but empty index so callers can fall back to raw search", async () => {
    const root = mkdtempSync(join(tmpdir(), "codex-recover-empty-index-"))
    try {
      const codexHome = join(root, "codex-home")
      mkdirSync(join(codexHome, "backup-sessions", "sessions"), { recursive: true })
      const indexPath = join(root, "history.sqlite")

      const result = await Effect.runPromise(
        Effect.gen(function*() {
          const index = yield* HistoryIndex
          const build = yield* index.build({
            codexHome,
            includeArchived: false,
            includeBackups: true,
            scanLimit: 10,
            indexPath,
            force: true
          })
          const hits = yield* index.search({
            ...searchOptions("sentinelneedle"),
            codexHome,
            includeArchived: false,
            includeBackups: true,
            indexPath
          })
          return { build, hits }
        }).pipe(Effect.provide(layer))
      )

      expect(result.build.discoveredThreads).toBe(0)
      expect(result.hits).toBeNull()
    } finally {
      rmSync(root, { force: true, recursive: true })
    }
  })
})
