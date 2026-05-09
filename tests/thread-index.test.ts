import { BunServices } from "@effect/platform-bun"
import { describe, expect, test } from "bun:test"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Layer } from "effect"
import { ThreadIndex, ThreadIndexLive } from "../src/thread-index.ts"

describe("ThreadIndex", () => {
  const layer = ThreadIndexLive.pipe(Layer.provideMerge(BunServices.layer))

  test("discovers active session rollouts from filesystem and enriches them from session_index.jsonl", async () => {
    const root = mkdtempSync(join(tmpdir(), "codex-recover-thread-index-"))
    try {
      const codexHome = join(root, "codex-home")
      const rolloutDir = join(codexHome, "sessions", "2026", "05", "09")
      mkdirSync(rolloutDir, { recursive: true })
      writeFileSync(join(rolloutDir, "rollout-2026-05-09T18-50-23-hyphen-thread-id.jsonl"), "{}\n")
      writeFileSync(
        join(codexHome, "session_index.jsonl"),
        JSON.stringify({
          id: "hyphen-thread-id",
          thread_name: "Recovered from active sessions",
          updated_at: "2026-05-09T18:50:23.000Z"
        }) + "\n"
      )

      const threads = await Effect.runPromise(
        Effect.gen(function*() {
          const index = yield* ThreadIndex
          return yield* index.discover({
            codexHome,
            includeArchived: false,
            includeBackups: false,
            limit: 5
          })
        }).pipe(Effect.provide(layer))
      )

      expect(threads).toHaveLength(1)
      expect(threads[0]?.id).toBe("hyphen-thread-id")
      expect(threads[0]?.title).toBe("Recovered from active sessions")
      expect(threads[0]?.updatedAt).toBe(Date.parse("2026-05-09T18:50:23.000Z"))
    } finally {
      rmSync(root, { force: true, recursive: true })
    }
  })

  test("resolve does not recover the first fuzzy title match when no id or path matches exactly", async () => {
    const root = mkdtempSync(join(tmpdir(), "codex-recover-thread-resolve-"))
    try {
      const codexHome = join(root, "codex-home")
      const rolloutDir = join(codexHome, "sessions", "2026", "05", "09")
      mkdirSync(rolloutDir, { recursive: true })
      writeFileSync(join(rolloutDir, "rollout-2026-05-09T18-50-23-real-thread.jsonl"), "{}\n")
      writeFileSync(
        join(codexHome, "session_index.jsonl"),
        JSON.stringify({
          id: "real-thread",
          thread_name: "Needle fuzzy title",
          updated_at: "2026-05-09T18:50:23.000Z"
        }) + "\n"
      )

      const threads = await Effect.runPromise(
        Effect.gen(function*() {
          const index = yield* ThreadIndex
          return yield* index.resolve("Needle fuzzy title", {
            codexHome,
            includeArchived: false,
            includeBackups: false,
            includeChildren: false,
            limit: 5
          })
        }).pipe(Effect.provide(layer))
      )

      expect(threads).toEqual([])
    } finally {
      rmSync(root, { force: true, recursive: true })
    }
  })
})
