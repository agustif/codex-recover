export type JsonObject = Record<string, unknown>

export interface ThreadRecord {
  readonly id: string
  readonly rolloutPath: string
  readonly cwd: string
  readonly title: string
  readonly source: string
  readonly archived: boolean
  readonly updatedAt: number | null
  readonly cliVersion: string | null
  readonly gitBranch: string | null
  readonly gitSha: string | null
}

export interface DiscoverOptions {
  readonly codexHome: string
  readonly includeArchived: boolean
  readonly includeBackups: boolean
  readonly cwd?: string
  readonly query?: string
  readonly limit: number
}

export interface RecoverOptions {
  readonly codexHome: string
  readonly outputPath: string
  readonly mode: RecoveryMode
  readonly includeChildren: boolean
  readonly includeArchived: boolean
  readonly includeBackups: boolean
  readonly targets: ReadonlyArray<string>
  readonly pathFilters: ReadonlyArray<string>
  readonly cwd?: string
  readonly useLiveBase: boolean
  readonly versionSinceMs: number | null
  readonly versionUntilMs: number | null
}

export type RecoveryMode = "compact" | "maximal"

export interface SearchOptions {
  readonly codexHome: string
  readonly includeArchived: boolean
  readonly includeBackups: boolean
  readonly cwd?: string
  readonly query: string
  readonly scanLimit: number
  readonly resultLimit: number
  readonly hitsPerThread: number
  readonly contextChars: number
  readonly caseSensitive: boolean
}

export interface IndexOptions {
  readonly codexHome: string
  readonly includeArchived: boolean
  readonly includeBackups: boolean
  readonly cwd?: string
  readonly scanLimit: number
  readonly indexPath: string
  readonly force: boolean
}

export interface IndexBuildResult {
  readonly indexPath: string
  readonly discoveredThreads: number
  readonly indexedThreads: number
  readonly skippedThreads: number
  readonly failedThreads: ReadonlyArray<{
    readonly threadId: string
    readonly rolloutPath: string
    readonly message: string
  }>
  readonly chunks: number
}

export interface IndexStats {
  readonly indexPath: string
  readonly exists: boolean
  readonly schemaVersion: number | null
  readonly sources: number
  readonly chunks: number
  readonly lastIndexedAt: number | null
}

export interface RolloutEnvelope {
  readonly rolloutPath: string
  readonly lineNumber: number
  readonly timestamp: string | null
  readonly type: string
  readonly payload: unknown
}

export interface ThreadRollout {
  readonly thread: ThreadRecord
  readonly records: ReadonlyArray<RolloutEnvelope>
  readonly parseErrors: ReadonlyArray<ParseErrorRecord>
}

export interface ParseErrorRecord {
  readonly rolloutPath: string
  readonly lineNumber: number
  readonly message: string
  readonly linePrefix: string
}

export interface ToolCallRecord {
  readonly threadId: string
  readonly rolloutPath: string
  readonly lineNumber: number
  readonly timestamp: string | null
  readonly callId: string
  readonly name: string
  readonly input: string
  readonly kind: "function_call" | "custom_tool_call"
}

export interface ToolOutputRecord {
  readonly threadId: string
  readonly rolloutPath: string
  readonly lineNumber: number
  readonly timestamp: string | null
  readonly callId: string
  readonly output: string
  readonly kind: "function_call_output" | "custom_tool_call_output"
}

export interface ToolEventRecord {
  readonly threadId: string
  readonly rolloutPath: string
  readonly lineNumber: number
  readonly timestamp: string | null
  readonly callId: string
  readonly eventType: string
  readonly exitCode: number | null
  readonly output: string | null
}

export type PatchOperation =
  | {
      readonly kind: "add"
      readonly path: string
      readonly content: string
    }
  | {
      readonly kind: "delete"
      readonly path: string
    }
  | {
      readonly kind: "update"
      readonly path: string
      readonly moveTo?: string
      readonly patchText: string
    }

export interface PatchDocument {
  readonly operations: ReadonlyArray<PatchOperation>
}

export interface EvidenceRecord {
  readonly threadId: string
  readonly rolloutPath: string
  readonly lineNumber: number
  readonly timestamp: string | null
  readonly callId: string
  readonly toolName: string
  readonly path: string
  readonly operation: string
  readonly confidence: number
  readonly status: "exact" | "partial" | "patch_only" | "deleted" | "unresolved"
  readonly message: string
}

export interface SearchHit {
  readonly lineNumber: number
  readonly timestamp: string | null
  readonly type: string
  readonly score: number
  readonly snippet: string
  readonly paths: ReadonlyArray<string>
}

export interface SearchResult {
  readonly thread: ThreadRecord
  readonly score: number
  readonly hits: ReadonlyArray<SearchHit>
  readonly paths: ReadonlyArray<string>
  readonly commands: {
    readonly inspect: string
    readonly recover: string
    readonly recoverPaths: string | null
    readonly explainPaths: ReadonlyArray<string>
  }
}

export interface RecoveredFile {
  readonly path: string
  readonly safeZipPath: string
  readonly status: "exact" | "partial" | "patch_only" | "deleted" | "unresolved"
  readonly confidence: number
  readonly threadIds: ReadonlyArray<string>
  readonly sourceRollouts: ReadonlyArray<string>
  readonly operations: ReadonlyArray<string>
  readonly warnings: ReadonlyArray<string>
  readonly sha256: string | null
  readonly content?: string
  readonly patchTexts: ReadonlyArray<string>
}

export interface RecoveredFileVersion {
  readonly sequence: number
  readonly versionIndex: number
  readonly path: string
  readonly safeZipPath: string | null
  readonly status: RecoveredFile["status"]
  readonly confidence: number
  readonly threadId: string
  readonly sourceRollout: string
  readonly lineNumber: number
  readonly timestamp: string | null
  readonly callId: string
  readonly toolName: string
  readonly operation: string
  readonly message: string
  readonly sha256: string | null
  readonly warnings: ReadonlyArray<string>
  readonly content?: string
  readonly patchText?: string
}

export interface RecoveryResult {
  readonly threads: ReadonlyArray<ThreadRecord>
  readonly files: ReadonlyArray<RecoveredFile>
  readonly versions: ReadonlyArray<RecoveredFileVersion>
  readonly evidence: ReadonlyArray<EvidenceRecord>
  readonly parseErrors: ReadonlyArray<ParseErrorRecord>
  readonly unresolvedMutations: ReadonlyArray<EvidenceRecord>
}
