import { Database } from "bun:sqlite"
import { Context, Effect, Layer, Option } from "effect"
import * as FileSystem from "effect/FileSystem"
import * as EffectPath from "effect/Path"
import type { DiscoverOptions, ThreadRecord } from "./domain.ts"
import { StoreError } from "./errors.ts"

export class ThreadIndex extends Context.Service<ThreadIndex, {
  readonly discover: (options: DiscoverOptions) => Effect.Effect<ReadonlyArray<ThreadRecord>, StoreError>
  readonly resolve: (
    target: string,
    options: DiscoverOptions & { readonly includeChildren: boolean }
  ) => Effect.Effect<ReadonlyArray<ThreadRecord>, StoreError>
}>()("codex-recover/ThreadIndex") {}

export const ThreadIndexLive = Layer.effect(ThreadIndex)(
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const path = yield* EffectPath.Path
    return {
      discover: (options) => discoverThreads(options, fs, path),
      resolve: (target, options) => resolveThreads(target, options, fs, path)
    }
  })
)

interface ThreadRow {
  readonly id: string
  readonly rollout_path: string
  readonly cwd: string
  readonly title: string
  readonly source: string
  readonly archived: number
  readonly updated_at: number | null
  readonly updated_at_ms?: number | null
  readonly cli_version?: string | null
  readonly git_branch?: string | null
  readonly git_sha?: string | null
}

interface SessionIndexMetadata {
  readonly title: string | null
  readonly updatedAt: number | null
}

const rowToThread = (row: ThreadRow): ThreadRecord => ({
  id: row.id,
  rolloutPath: row.rollout_path,
  cwd: row.cwd,
  title: row.title,
  source: row.source,
  archived: row.archived === 1,
  updatedAt: typeof row.updated_at_ms === "number" ? row.updated_at_ms : row.updated_at,
  cliVersion: row.cli_version ?? null,
  gitBranch: row.git_branch ?? null,
  gitSha: row.git_sha ?? null
})

const stateDbPath = (path: EffectPath.Path, codexHome: string): string => path.join(codexHome, "state_5.sqlite")

const mapStoreError = (message: string, path?: string) => (cause: unknown): StoreError =>
  new StoreError({ message, ...(path === undefined ? {} : { path }), cause })

const withReadonlyDb = <A>(
  codexHome: string,
  fs: FileSystem.FileSystem,
  path: EffectPath.Path,
  run: (db: Database) => A
): Effect.Effect<A | null, StoreError> =>
  Effect.gen(function*() {
    const dbPath = stateDbPath(path, codexHome)
    const exists = yield* fs.exists(dbPath).pipe(Effect.mapError(mapStoreError(`failed to inspect ${dbPath}`, dbPath)))
    if (!exists) {
      return null
    }
    return yield* Effect.try({
      try: () => {
        const db = new Database(dbPath, { readonly: true })
        try {
          return run(db)
        } finally {
          db.close()
        }
      },
      catch: mapStoreError(`failed to read ${dbPath}`, dbPath)
    })
  })

const sessionIndexPath = (path: EffectPath.Path, codexHome: string): string => path.join(codexHome, "session_index.jsonl")

const parseSessionIndex = (text: string): ReadonlyMap<string, SessionIndexMetadata> => {
  const byId = new Map<string, SessionIndexMetadata>()
  for (const line of text.split(/\r?\n/)) {
    if (line.trim().length === 0) {
      continue
    }
    try {
      const parsed = JSON.parse(line) as unknown
      if (typeof parsed !== "object" || parsed === null) {
        continue
      }
      const record = parsed as Record<string, unknown>
      if (typeof record.id !== "string") {
        continue
      }
      const updatedAt = typeof record.updated_at === "string" ? Date.parse(record.updated_at) : Number.NaN
      const metadata: SessionIndexMetadata = {
        title: typeof record.thread_name === "string" ? record.thread_name : null,
        updatedAt: Number.isFinite(updatedAt) ? updatedAt : null
      }
      const existing = byId.get(record.id)
      if (existing === undefined || (metadata.updatedAt ?? 0) >= (existing.updatedAt ?? 0)) {
        byId.set(record.id, metadata)
      }
    } catch {
      continue
    }
  }
  return byId
}

const readSessionIndex = (
  codexHome: string,
  fs: FileSystem.FileSystem,
  path: EffectPath.Path
): Effect.Effect<ReadonlyMap<string, SessionIndexMetadata>, StoreError> =>
  Effect.gen(function*() {
    const indexPath = sessionIndexPath(path, codexHome)
    const exists = yield* fs.exists(indexPath).pipe(Effect.mapError(mapStoreError(`failed to inspect ${indexPath}`, indexPath)))
    if (!exists) {
      return new Map()
    }
    const text = yield* fs.readFileString(indexPath).pipe(Effect.mapError(mapStoreError(`failed to read ${indexPath}`, indexPath)))
    return parseSessionIndex(text)
  })

const queryThreadRows = (db: Database, options: DiscoverOptions): ReadonlyArray<ThreadRecord> => {
  const conditions: Array<string> = []
  const params: Array<string | number> = []
  if (!options.includeArchived) {
    conditions.push("archived = 0")
  }
  if (options.cwd !== undefined) {
    conditions.push("cwd = ?")
    params.push(options.cwd)
  }
  if (options.query !== undefined && options.query.trim().length > 0) {
    conditions.push("(id LIKE ? OR title LIKE ? OR cwd LIKE ? OR rollout_path LIKE ?)")
    const query = `%${options.query.trim()}%`
    params.push(query, query, query, query)
  }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : ""
  const sql = `
    SELECT id, rollout_path, cwd, title, source, archived, updated_at, updated_at_ms,
           cli_version, git_branch, git_sha
    FROM threads
    ${where}
    ORDER BY COALESCE(updated_at_ms, updated_at * 1000, 0) DESC, id DESC
    LIMIT ?
  `
  params.push(options.limit)
  return db.query(sql).all(...params).map((row) => rowToThread(row as ThreadRow))
}

const walkRollouts = (
  root: string,
  maxFiles: number,
  fs: FileSystem.FileSystem,
  path: EffectPath.Path
): Effect.Effect<ReadonlyArray<string>, StoreError> => {
  const found: Array<string> = []
  const walk = (dir: string): Effect.Effect<void, StoreError> =>
    Effect.gen(function*() {
      if (found.length >= maxFiles) {
        return
      }
      const exists = yield* fs.exists(dir).pipe(Effect.mapError(mapStoreError(`failed to inspect ${dir}`, dir)))
      if (!exists) {
        return
      }
      const entries = yield* fs.readDirectory(dir).pipe(Effect.mapError(mapStoreError(`failed to read ${dir}`, dir)))
      const children: Array<{ readonly entry: string; readonly full: string; readonly stat: FileSystem.File.Info }> = []
      for (const entry of entries) {
        const full = path.join(dir, entry)
        const stat = yield* fs.stat(full).pipe(Effect.mapError(mapStoreError(`failed to stat ${full}`, full)))
        children.push({ entry, full, stat })
      }
      children.sort((a, b) => {
        const aDirectory = a.stat.type === "Directory"
        const bDirectory = b.stat.type === "Directory"
        if (aDirectory !== bDirectory) {
          return aDirectory ? -1 : 1
        }
        return b.entry.localeCompare(a.entry)
      })
      for (const { entry, full, stat } of children) {
        if (stat.type === "Directory") {
          yield* walk(full)
        } else if (entry.startsWith("rollout-") && entry.endsWith(".jsonl")) {
          found.push(full)
        }
        if (found.length >= maxFiles) {
          return
        }
      }
    })

  return Effect.gen(function*() {
    yield* walk(root)
    return found
  })
}

const fileMtimeMs = (info: FileSystem.File.Info): number =>
  Option.match(info.mtime, {
    onNone: () => 0,
    onSome: (date) => date.getTime()
  })

const threadFromRolloutPath = (
  rolloutPath: string,
  archived: boolean,
  updatedAt: number,
  path: EffectPath.Path
): ThreadRecord => {
  const filename = path.basename(rolloutPath)
  const match = filename.match(/^rollout-(?:\d{4}-\d{2}-\d{2}|\d{8})T\d\d-\d\d-\d\d-(.+)\.jsonl$/)
  const id = match?.[1] ?? filename.replace(/^rollout-/, "").replace(/\.jsonl$/, "")
  return {
    id,
    rolloutPath,
    cwd: "",
    title: filename,
    source: "filesystem",
    archived,
    updatedAt,
    cliVersion: null,
    gitBranch: null,
    gitSha: null
  }
}

const enrichFromSessionIndex = (
  thread: ThreadRecord,
  sessionIndex: ReadonlyMap<string, SessionIndexMetadata>
): ThreadRecord => {
  const metadata = sessionIndex.get(thread.id)
  if (metadata === undefined) {
    return thread
  }
  return {
    ...thread,
    title: metadata.title ?? thread.title,
    updatedAt: metadata.updatedAt ?? thread.updatedAt
  }
}

const threadFromExistingRolloutPath = (
  rolloutPath: string,
  archived: boolean,
  fs: FileSystem.FileSystem,
  path: EffectPath.Path
): Effect.Effect<ThreadRecord, StoreError> =>
  Effect.gen(function*() {
    const info = yield* fs.stat(rolloutPath).pipe(Effect.mapError(mapStoreError(`failed to stat ${rolloutPath}`, rolloutPath)))
    return threadFromRolloutPath(rolloutPath, archived, fileMtimeMs(info), path)
  })

const threadsFromRolloutPaths = (
  rolloutPaths: ReadonlyArray<string>,
  archived: boolean,
  fs: FileSystem.FileSystem,
  path: EffectPath.Path
): Effect.Effect<ReadonlyArray<ThreadRecord>, StoreError> =>
  Effect.gen(function*() {
    const threads: Array<ThreadRecord> = []
    for (const rolloutPath of rolloutPaths) {
      threads.push(yield* threadFromExistingRolloutPath(rolloutPath, archived, fs, path))
    }
    return threads
  })

export const discoverThreads = (
  options: DiscoverOptions,
  fs: FileSystem.FileSystem,
  path: EffectPath.Path
): Effect.Effect<ReadonlyArray<ThreadRecord>, StoreError> =>
  Effect.gen(function*() {
    const sessionIndex = yield* readSessionIndex(options.codexHome, fs, path)
    const fromDb = (yield* withReadonlyDb(options.codexHome, fs, path, (db) => queryThreadRows(db, options))) ?? []
    const byId = new Map<string, ThreadRecord>()
    for (const thread of fromDb) {
      byId.set(thread.id, enrichFromSessionIndex(thread, sessionIndex))
    }

    if (byId.size < options.limit) {
      const rolloutPaths = yield* walkRollouts(path.join(options.codexHome, "sessions"), options.limit, fs, path)
      const threads = yield* threadsFromRolloutPaths(rolloutPaths, false, fs, path)
      for (const thread of threads) {
        if (!byId.has(thread.id)) {
          byId.set(thread.id, enrichFromSessionIndex(thread, sessionIndex))
        }
      }
    }

    if (options.includeArchived) {
      const rolloutPaths = yield* walkRollouts(path.join(options.codexHome, "archived_sessions"), options.limit, fs, path)
      const threads = yield* threadsFromRolloutPaths(rolloutPaths, true, fs, path)
      for (const thread of threads) {
        if (!byId.has(thread.id)) {
          byId.set(thread.id, enrichFromSessionIndex(thread, sessionIndex))
        }
      }
    }

    if (options.includeBackups) {
      const rolloutPaths = yield* walkRollouts(path.join(options.codexHome, "backup-sessions", "sessions"), options.limit, fs, path)
      const threads = yield* threadsFromRolloutPaths(rolloutPaths, false, fs, path)
      for (const thread of threads) {
        if (!byId.has(thread.id)) {
          byId.set(thread.id, enrichFromSessionIndex(thread, sessionIndex))
        }
      }
    }

    return Array.from(byId.values())
      .filter((thread) => options.cwd === undefined || thread.cwd === "" || thread.cwd === options.cwd)
      .filter((thread) => {
        if (options.query === undefined || options.query.trim().length === 0) {
          return true
        }
        const query = options.query.trim().toLowerCase()
        return [thread.id, thread.title, thread.cwd, thread.rolloutPath].some((value) =>
          value.toLowerCase().includes(query)
        )
      })
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
      .slice(0, options.limit)
  })

const queryThreadByIds = (db: Database, ids: ReadonlyArray<string>): ReadonlyArray<ThreadRecord> => {
  if (ids.length === 0) {
    return []
  }
  const placeholders = ids.map(() => "?").join(",")
  const sql = `
    SELECT id, rollout_path, cwd, title, source, archived, updated_at, updated_at_ms,
           cli_version, git_branch, git_sha
    FROM threads
    WHERE id IN (${placeholders})
  `
  return db.query(sql).all(...ids).map((row) => rowToThread(row as ThreadRow))
}

const childIdsFor = (db: Database, parentIds: ReadonlyArray<string>): ReadonlyArray<string> => {
  if (parentIds.length === 0) {
    return []
  }
  const placeholders = parentIds.map(() => "?").join(",")
  const rows = db
    .query(`SELECT child_thread_id FROM thread_spawn_edges WHERE parent_thread_id IN (${placeholders})`)
    .all(...parentIds) as Array<{ child_thread_id: string }>
  return rows.map((row) => row.child_thread_id)
}

const expandChildren = (
  seeds: ReadonlyArray<ThreadRecord>,
  options: DiscoverOptions,
  fs: FileSystem.FileSystem,
  path: EffectPath.Path
): Effect.Effect<ReadonlyArray<ThreadRecord>, StoreError> =>
  Effect.gen(function*() {
    if (seeds.length === 0) {
      return []
    }
    const expanded = yield* withReadonlyDb(options.codexHome, fs, path, (db) => {
      const byId = new Map(seeds.map((thread) => [thread.id, thread] as const))
      let frontier = seeds.map((thread) => thread.id)
      while (frontier.length > 0) {
        const children = childIdsFor(db, frontier).filter((id) => !byId.has(id))
        if (children.length === 0) {
          break
        }
        const childThreads = queryThreadByIds(db, children)
        for (const thread of childThreads) {
          byId.set(thread.id, thread)
        }
        frontier = childThreads.map((thread) => thread.id)
      }
      return Array.from(byId.values())
    })
    return expanded ?? seeds
  })

export const resolveThreads = (
  target: string,
  options: DiscoverOptions & { readonly includeChildren: boolean },
  fs: FileSystem.FileSystem,
  path: EffectPath.Path
): Effect.Effect<ReadonlyArray<ThreadRecord>, StoreError> =>
  Effect.gen(function*() {
    if (target.endsWith(".jsonl")) {
      const exists = yield* fs.exists(target).pipe(Effect.mapError(mapStoreError(`failed to inspect ${target}`, target)))
      if (exists) {
        const archived = target.includes(`${path.sep}archived_sessions${path.sep}`)
        return [yield* threadFromExistingRolloutPath(target, archived, fs, path)]
      }
    }

    const discovered = yield* discoverThreads(
      {
        ...options,
        query: target,
        limit: Math.max(options.limit, 500)
      },
      fs,
      path
    )
    const exact = discovered.filter((thread) => thread.id === target || thread.id.startsWith(target))
    const seeds = exact

    if (!options.includeChildren || seeds.length === 0) {
      return seeds
    }

    return yield* expandChildren(seeds, options, fs, path)
  })
