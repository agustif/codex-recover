import { Database } from "bun:sqlite"
import { mkdirSync } from "node:fs"
import { dirname } from "node:path"
import { Context, Effect, Layer, Option } from "effect"
import * as FileSystem from "effect/FileSystem"
import type { IndexBuildResult, IndexOptions, IndexStats, SearchHit, SearchOptions, SearchResult, ThreadRecord } from "./domain.ts"
import { StoreError } from "./errors.ts"
import {
  chunkText,
  commandsFor,
  extractSearchPaths,
  queryTerms,
  rawLineTimestamp,
  rawLineType,
  scoreSearchText,
  snippetForSearch,
  threadMetadataText
} from "./search.ts"
import { ThreadIndex } from "./thread-index.ts"
import { jsonString, maybeString, sha256Text, unique } from "./utils.ts"

const INDEX_SCHEMA_VERSION = 2

export class HistoryIndex extends Context.Service<HistoryIndex, {
  readonly build: (options: IndexOptions) => Effect.Effect<IndexBuildResult, StoreError, ThreadIndex>
  readonly stats: (indexPath: string) => Effect.Effect<IndexStats, StoreError>
  readonly search: (options: SearchOptions & { readonly indexPath: string }) => Effect.Effect<ReadonlyArray<SearchResult> | null, StoreError>
}>()("codex-recover/HistoryIndex") {}

export const HistoryIndexLive = Layer.effect(HistoryIndex)(
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    return {
      build: (options) => buildIndex(options, fs),
      stats: (indexPath) => indexStats(indexPath, fs),
      search: (options) => searchIndex(options, fs)
    }
  })
)

interface FileFingerprint {
  readonly mtimeMs: number
  readonly sizeBytes: number
}

interface ExistingSourceRow {
  readonly mtime_ms: number
  readonly size_bytes: number
}

interface IndexedChunk {
  readonly lineNumber: number
  readonly part: number
  readonly timestamp: string | null
  readonly type: string
  readonly text: string
  readonly paths: ReadonlyArray<string>
}

interface SearchRow {
  readonly thread_json: string
  readonly line_number: number
  readonly timestamp: string | null
  readonly type: string
  readonly text: string
  readonly paths_json: string
}

const mapStoreError = (message: string, path?: string) => (cause: unknown): StoreError =>
  new StoreError({ message, ...(path === undefined ? {} : { path }), cause })

const fileFingerprint = (
  filePath: string,
  fs: FileSystem.FileSystem
): Effect.Effect<FileFingerprint, StoreError> =>
  fs.stat(filePath).pipe(
    Effect.map((info) => ({
      mtimeMs: Option.match(info.mtime, {
        onNone: () => 0,
        onSome: (date) => date.getTime()
      }),
      sizeBytes: Number(info.size)
    })),
    Effect.mapError(mapStoreError(`failed to stat rollout ${filePath}`, filePath))
  )

const openWritableIndex = (indexPath: string): Database => {
  mkdirSync(dirname(indexPath), { recursive: true })
  const db = new Database(indexPath)
  db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;")
  return db
}

const openReadonlyIndex = (indexPath: string): Database => {
  const db = new Database(indexPath, { readonly: true })
  db.exec("PRAGMA busy_timeout = 5000;")
  return db
}

const resetSchema = (db: Database): void => {
  db.exec(`
    DROP TABLE IF EXISTS chunks;
    DROP TABLE IF EXISTS sources;
    DROP TABLE IF EXISTS metadata;
    DROP TABLE IF EXISTS chunks_fts;
  `)
}

const ensureSchema = (db: Database): void => {
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS metadata (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sources (
      source_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      rollout_path TEXT NOT NULL UNIQUE,
      thread_json TEXT NOT NULL,
      mtime_ms INTEGER NOT NULL,
      size_bytes INTEGER NOT NULL,
      indexed_at_ms INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS chunks (
      chunk_id TEXT PRIMARY KEY,
      source_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      rollout_path TEXT NOT NULL,
      line_number INTEGER NOT NULL,
      part INTEGER NOT NULL,
      timestamp TEXT,
      type TEXT NOT NULL,
      text TEXT NOT NULL,
      paths_json TEXT NOT NULL,
      FOREIGN KEY(source_id) REFERENCES sources(source_id) ON DELETE CASCADE
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
      chunk_id UNINDEXED,
      thread_id UNINDEXED,
      rollout_path UNINDEXED,
      type UNINDEXED,
      paths UNINDEXED,
      text,
      tokenize='unicode61'
    );
    INSERT INTO metadata (key, value)
    VALUES ('schema_version', '${INDEX_SCHEMA_VERSION}')
    ON CONFLICT(key) DO UPDATE SET value = excluded.value;
  `)
}

const schemaVersion = (db: Database): number | null => {
  try {
    const row = db.query("SELECT value FROM metadata WHERE key = 'schema_version'").get() as { readonly value: string } | null
    return row === null ? null : Number(row.value)
  } catch {
    return null
  }
}

const hasCurrentSchema = (db: Database): boolean => schemaVersion(db) === INDEX_SCHEMA_VERSION

const sourceIdFor = (thread: ThreadRecord): string => sha256Text(`${thread.id}\n${thread.rolloutPath}`)

const isSourceUnchanged = (db: Database, thread: ThreadRecord, fingerprint: FileFingerprint): boolean => {
  const existing = db
    .query("SELECT mtime_ms, size_bytes FROM sources WHERE source_id = ?")
    .get(sourceIdFor(thread)) as ExistingSourceRow | null
  return existing !== null && existing.mtime_ms === fingerprint.mtimeMs && existing.size_bytes === fingerprint.sizeBytes
}

const indexedChunksForText = (thread: ThreadRecord, text: string): ReadonlyArray<IndexedChunk> => {
  const metadata = threadMetadataText(thread)
  const chunks: Array<IndexedChunk> = [{
    lineNumber: 0,
    part: 0,
    timestamp: null,
    type: "thread_metadata",
    text: metadata,
    paths: extractSearchPaths(metadata)
  }]
  text.split(/\n/).forEach((line, offset) => {
    if (line.length === 0) {
      return
    }
    const timestamp = rawLineTimestamp(line)
    const type = rawLineType(line)
    for (const chunk of chunkText(line)) {
      chunks.push({
        lineNumber: offset + 1,
        part: chunk.part,
        timestamp,
        type: chunk.part === 0 ? type : `${type}#${chunk.part}`,
        text: chunk.text,
        paths: []
      })
    }
  })
  return chunks
}

const deleteSourceChunks = (db: Database, sourceId: string): void => {
  const rows = db.query("SELECT chunk_id FROM chunks WHERE source_id = ?").all(sourceId) as Array<{ readonly chunk_id: string }>
  const deleteFts = db.query("DELETE FROM chunks_fts WHERE chunk_id = ?")
  for (const row of rows) {
    deleteFts.run(row.chunk_id)
  }
  db.query("DELETE FROM chunks WHERE source_id = ?").run(sourceId)
}

const upsertRollout = (
  db: Database,
  thread: ThreadRecord,
  text: string,
  fingerprint: FileFingerprint,
  force: boolean
): { readonly indexed: boolean; readonly chunks: number } => {
  const sourceId = sourceIdFor(thread)
  const existing = db
    .query("SELECT mtime_ms, size_bytes FROM sources WHERE source_id = ?")
    .get(sourceId) as ExistingSourceRow | null
  if (!force && existing !== null && existing.mtime_ms === fingerprint.mtimeMs && existing.size_bytes === fingerprint.sizeBytes) {
    return { indexed: false, chunks: 0 }
  }

  db.exec("BEGIN")
  try {
    deleteSourceChunks(db, sourceId)
    db.query(`
      INSERT INTO sources (source_id, thread_id, rollout_path, thread_json, mtime_ms, size_bytes, indexed_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(source_id) DO UPDATE SET
        thread_id = excluded.thread_id,
        rollout_path = excluded.rollout_path,
        thread_json = excluded.thread_json,
        mtime_ms = excluded.mtime_ms,
        size_bytes = excluded.size_bytes,
        indexed_at_ms = excluded.indexed_at_ms
    `).run(
      sourceId,
      thread.id,
      thread.rolloutPath,
      JSON.stringify(thread),
      fingerprint.mtimeMs,
      fingerprint.sizeBytes,
      Date.now()
    )

    const insertChunk = db.query(`
      INSERT INTO chunks (chunk_id, source_id, thread_id, rollout_path, line_number, part, timestamp, type, text, paths_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    const insertFts = db.query(`
      INSERT INTO chunks_fts (chunk_id, thread_id, rollout_path, type, paths, text)
      VALUES (?, ?, ?, ?, ?, ?)
    `)
    const chunks = indexedChunksForText(thread, text)
    for (const chunk of chunks) {
      const chunkId = `${sourceId}:${chunk.lineNumber}:${chunk.part}`
      const paths = chunk.paths.join(" ")
      const pathsJson = JSON.stringify(chunk.paths)
      insertChunk.run(
        chunkId,
        sourceId,
        thread.id,
        thread.rolloutPath,
        chunk.lineNumber,
        chunk.part,
        chunk.timestamp,
        chunk.type,
        chunk.text,
        pathsJson
      )
      insertFts.run(chunkId, thread.id, thread.rolloutPath, chunk.type, paths, chunk.text)
    }
    db.exec("COMMIT")
    return { indexed: true, chunks: chunks.length }
  } catch (cause) {
    db.exec("ROLLBACK")
    throw cause
  }
}

const errorMessage = (cause: unknown): string => {
  if (cause instanceof Error) {
    return cause.message
  }
  const record = typeof cause === "object" && cause !== null ? cause as Record<string, unknown> : null
  return maybeString(record?.message) ?? jsonString(cause)
}

const buildIndex = (
  options: IndexOptions,
  fs: FileSystem.FileSystem
): Effect.Effect<IndexBuildResult, StoreError, ThreadIndex> =>
  Effect.gen(function*() {
    const threadIndex = yield* ThreadIndex
    const threads = yield* threadIndex.discover({
      codexHome: options.codexHome,
      includeArchived: options.includeArchived,
      includeBackups: options.includeBackups,
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      limit: options.scanLimit
    })

    const result = yield* Effect.try({
      try: () => {
        const db = openWritableIndex(options.indexPath)
        try {
          if (options.force) {
            resetSchema(db)
          }
          ensureSchema(db)
          return db
        } catch (cause) {
          db.close()
          throw cause
        }
      },
      catch: mapStoreError(`failed to open history index ${options.indexPath}`, options.indexPath)
    })

    const db = result
    let indexedThreads = 0
    let skippedThreads = 0
    let chunks = 0
    const failedThreads: Array<IndexBuildResult["failedThreads"][number]> = []

    try {
      for (const thread of threads) {
        const fingerprint = yield* fileFingerprint(thread.rolloutPath, fs).pipe(
          Effect.catch((cause) => Effect.succeed({ _tag: "failure" as const, cause }))
        )
        if ("_tag" in fingerprint) {
          failedThreads.push({
            threadId: thread.id,
            rolloutPath: thread.rolloutPath,
            message: errorMessage(fingerprint.cause)
          })
          continue
        }
        if (!options.force && isSourceUnchanged(db, thread, fingerprint)) {
          skippedThreads += 1
          continue
        }
        const text = yield* fs.readFileString(thread.rolloutPath).pipe(
          Effect.mapError(mapStoreError(`failed to read rollout ${thread.rolloutPath}`, thread.rolloutPath)),
          Effect.catch((cause) => Effect.succeed({ _tag: "failure" as const, cause }))
        )
        if (typeof text !== "string") {
          failedThreads.push({
            threadId: thread.id,
            rolloutPath: thread.rolloutPath,
            message: errorMessage(text.cause)
          })
          continue
        }
        const upserted = yield* Effect.try({
          try: () => upsertRollout(db, thread, text, fingerprint, options.force),
          catch: mapStoreError(`failed to index rollout ${thread.rolloutPath}`, thread.rolloutPath)
        }).pipe(Effect.catch((cause) => Effect.succeed({ _tag: "failure" as const, cause })))
        if ("_tag" in upserted) {
          failedThreads.push({
            threadId: thread.id,
            rolloutPath: thread.rolloutPath,
            message: errorMessage(upserted.cause)
          })
          continue
        }
        if (upserted.indexed) {
          indexedThreads += 1
          chunks += upserted.chunks
        } else {
          skippedThreads += 1
        }
      }
    } finally {
      db.close()
    }

    return {
      indexPath: options.indexPath,
      discoveredThreads: threads.length,
      indexedThreads,
      skippedThreads,
      failedThreads,
      chunks
    }
  })

const tableCount = (db: Database, tableName: string): number => {
  try {
    const row = db.query(`SELECT COUNT(*) AS count FROM ${tableName}`).get() as { readonly count: number } | null
    return row?.count ?? 0
  } catch {
    return 0
  }
}

const indexStats = (indexPath: string, fs: FileSystem.FileSystem): Effect.Effect<IndexStats, StoreError> =>
  Effect.gen(function*() {
    const exists = yield* fs.exists(indexPath).pipe(Effect.mapError(mapStoreError(`failed to inspect history index ${indexPath}`, indexPath)))
    if (!exists) {
      return {
        indexPath,
        exists: false,
        schemaVersion: null,
        sources: 0,
        chunks: 0,
        lastIndexedAt: null
      }
    }
    return yield* Effect.try({
      try: () => {
        const db = openReadonlyIndex(indexPath)
        try {
          const last = db.query("SELECT MAX(indexed_at_ms) AS lastIndexedAt FROM sources").get() as { readonly lastIndexedAt: number | null } | null
          return {
            indexPath,
            exists: true,
            schemaVersion: schemaVersion(db),
            sources: tableCount(db, "sources"),
            chunks: tableCount(db, "chunks"),
            lastIndexedAt: last?.lastIndexedAt ?? null
          }
        } catch {
          return {
            indexPath,
            exists: true,
            schemaVersion: schemaVersion(db),
            sources: 0,
            chunks: 0,
            lastIndexedAt: null
          }
        } finally {
          db.close()
        }
      },
      catch: mapStoreError(`failed to read history index ${indexPath}`, indexPath)
    })
  })

const ftsQueryFor = (query: string): string =>
  queryTerms(query, false)
    .map((term) => `"${term.replaceAll("\"", "\"\"")}"`)
    .join(" OR ")

const parseThread = (value: string): ThreadRecord | null => {
  try {
    const parsed = JSON.parse(value) as unknown
    if (typeof parsed !== "object" || parsed === null) {
      return null
    }
    const record = parsed as Record<string, unknown>
    if (typeof record.id !== "string" || typeof record.rolloutPath !== "string") {
      return null
    }
    return parsed as ThreadRecord
  } catch {
    return null
  }
}

const parsePaths = (value: string): ReadonlyArray<string> => {
  try {
    const parsed = JSON.parse(value) as unknown
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : []
  } catch {
    return []
  }
}

const searchIndex = (
  options: SearchOptions & { readonly indexPath: string },
  fs: FileSystem.FileSystem
): Effect.Effect<ReadonlyArray<SearchResult> | null, StoreError> =>
  Effect.gen(function*() {
    const exists = yield* fs.exists(options.indexPath).pipe(
      Effect.mapError(mapStoreError(`failed to inspect history index ${options.indexPath}`, options.indexPath))
    )
    if (!exists) {
      return null
    }
    const ftsQuery = ftsQueryFor(options.query)
    if (ftsQuery.trim().length === 0) {
      return []
    }
    return yield* Effect.try({
      try: () => {
        const db = openReadonlyIndex(options.indexPath)
        try {
          if (!hasCurrentSchema(db)) {
            return null
          }
          if (tableCount(db, "sources") === 0 || tableCount(db, "chunks") === 0) {
            return null
          }
          const rows = db.query(`
            SELECT sources.thread_json,
                   chunks.line_number,
                   chunks.timestamp,
                   chunks.type,
                   chunks.text,
                   chunks.paths_json
            FROM chunks_fts
            JOIN chunks ON chunks.chunk_id = chunks_fts.chunk_id
            JOIN sources ON sources.source_id = chunks.source_id
            WHERE chunks_fts MATCH ?
            ORDER BY bm25(chunks_fts)
            LIMIT ?
          `).all(ftsQuery, Math.max(100, options.resultLimit * options.hitsPerThread * 12)) as ReadonlyArray<SearchRow>

          const terms = queryTerms(options.query, options.caseSensitive)
          const byThread = new Map<string, {
            readonly thread: ThreadRecord
            readonly hits: Array<SearchHit>
            score: number
          }>()

          for (const row of rows) {
            const thread = parseThread(row.thread_json)
            if (thread === null) {
              continue
            }
            if (options.cwd !== undefined && thread.cwd !== "" && thread.cwd !== options.cwd) {
              continue
            }
            const score = scoreSearchText(row.text, options.query, terms, options.caseSensitive)
            if (score === 0) {
              continue
            }
            const hit: SearchHit = {
              lineNumber: row.line_number,
              timestamp: row.timestamp,
              type: row.type,
              score,
              snippet: snippetForSearch(row.text, terms, options.contextChars, options.caseSensitive),
              paths: unique([...parsePaths(row.paths_json), ...extractSearchPaths(row.text)])
            }
            const existing = byThread.get(thread.id)
            if (existing === undefined) {
              byThread.set(thread.id, { thread, hits: [hit], score })
            } else {
              existing.hits.push(hit)
              existing.score += score
            }
          }

          return Array.from(byThread.values())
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
        } finally {
          db.close()
        }
      },
      catch: mapStoreError(`failed to search history index ${options.indexPath}`, options.indexPath)
    })
  })
