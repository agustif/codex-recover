import { Effect, Layer, Context } from "effect"
import * as FileSystem from "effect/FileSystem"
import type {
  EvidenceRecord,
  ParseErrorRecord,
  RecoveredFile,
  RecoveredFileVersion,
  RecoveryResult,
  RecoverOptions,
  ThreadRecord,
  ThreadRollout,
  ToolCallRecord,
  ToolEventRecord,
  ToolOutputRecord
} from "./domain.ts"
import { applyUpdatePatch, parseApplyPatch } from "./patch.ts"
import { matchesPathFilters, resolveRecoveredPath } from "./path-resolver.ts"
import { extractToolRecords, RolloutReader } from "./rollout.ts"
import {
  detectShellRead,
  detectShellMutationIntents,
  extractCommandOutput,
  extractHereDocPatches,
  extractShellWrites,
  isSuccessfulCommandOutput,
  isShellToolName,
  parseExecCommandInput
} from "./shell-parser.ts"
import { ThreadIndex } from "./thread-index.ts"
import type { DecodeError, StoreError } from "./errors.ts"
import { sha256Text, safeZipPathForFile, safeZipPathForVersion, unique } from "./utils.ts"

export class RecoveryEngine extends Context.Service<RecoveryEngine, {
  readonly recover: (options: RecoverOptions) => Effect.Effect<RecoveryResult, StoreError | DecodeError, ThreadIndex | RolloutReader>
}>()("codex-recover/RecoveryEngine") {}

export const RecoveryEngineLive = Layer.effect(RecoveryEngine)(
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    return {
      recover: (options) =>
        Effect.gen(function*() {
      const threadIndex = yield* ThreadIndex
      const rolloutReader = yield* RolloutReader
      const byThreadId = new Map<string, ThreadRecord>()
      for (const target of options.targets) {
        const threads = yield* threadIndex.resolve(target, {
          codexHome: options.codexHome,
          includeArchived: options.includeArchived,
          includeBackups: options.includeBackups,
          includeChildren: options.includeChildren,
          ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
          limit: 1_000
        })
        for (const thread of threads) {
          byThreadId.set(thread.id, thread)
        }
      }
      const threads = Array.from(byThreadId.values())
      const rollouts: Array<ThreadRollout> = []
      for (const thread of threads) {
        const rollout = yield* rolloutReader.read(thread)
        rollouts.push(rollout)
      }
          const liveBases = options.useLiveBase ? yield* readLiveBases(collectLiveBaseCandidates(threads, rollouts), fs) : new Map()
          return filterRecoveryResult(
            reconstruct(threads, rollouts, {
              liveBases,
              captureVersions: options.mode === "maximal",
              versionSinceMs: options.versionSinceMs,
              versionUntilMs: options.versionUntilMs
            }),
            options.pathFilters
          )
        })
    }
  })
)

interface FileState {
  path: string
  status: RecoveredFile["status"]
  confidence: number
  content: string | undefined
  patchTexts: Array<string>
  threadIds: Set<string>
  sourceRollouts: Set<string>
  operations: Array<string>
  warnings: Array<string>
  lastLine: number
}

interface ToolCommandResult {
  readonly rawOutput: string | undefined
  readonly exitCode: number | null
  readonly truncated: boolean
  readonly success: boolean
}

const toolCommandResult = (
  output: ToolOutputRecord | undefined,
  event: ToolEventRecord | undefined
): ToolCommandResult => {
  const rawOutput = output?.output ?? event?.output ?? undefined
  const parsed = rawOutput === undefined ? null : extractCommandOutput(rawOutput)
  const exitCode = event?.exitCode ?? parsed?.exitCode ?? null
  return {
    rawOutput,
    exitCode,
    truncated: parsed?.truncated ?? false,
    success: exitCode !== null ? exitCode === 0 : isSuccessfulCommandOutput(rawOutput)
  }
}

const isPatchSuccess = (result: ToolCommandResult): boolean => {
  if (result.exitCode !== null) {
    return result.exitCode === 0
  }
  if (result.rawOutput === undefined) {
    return false
  }
  const normalized = result.rawOutput.toLowerCase()
  if (normalized.includes("verification failed") || normalized.includes("failed to find expected lines")) {
    return false
  }
  return normalized.includes("success") || !normalized.includes("error")
}

const parseFunctionCallPatchInput = (call: ToolCallRecord, exec: { readonly cmd: string } | null): ReadonlyArray<string> => {
  if (call.name === "apply_patch") {
    const parsed = tryJson(call.input)
    if (typeof parsed === "string") {
      return [parsed]
    }
    if (isRecord(parsed)) {
      for (const key of ["patch", "input", "content"]) {
        const value = parsed[key]
        if (typeof value === "string" && value.includes("*** Begin Patch")) {
          return [value]
        }
      }
    }
    return [call.input]
  }

  if (exec === null) {
    return []
  }
  return extractHereDocPatches(exec.cmd)
}

const tryJson = (value: string): unknown => {
  try {
    return JSON.parse(value)
  } catch {
    return value
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)

interface ReconstructOptions {
  readonly liveBases: ReadonlyMap<string, string>
  readonly captureVersions: boolean
  readonly versionSinceMs: number | null
  readonly versionUntilMs: number | null
}

type ReconstructInputOptions = Partial<ReconstructOptions>

interface VersionRecordInput {
  readonly path: string
  readonly status: RecoveredFile["status"]
  readonly confidence: number
  readonly thread: ThreadRecord
  readonly call: ToolCallRecord
  readonly operation: string
  readonly message: string
  readonly warnings?: ReadonlyArray<string>
  readonly content?: string
  readonly patchText?: string
}

type RecordVersion = (input: VersionRecordInput) => void

const defaultReconstructOptions: ReconstructOptions = {
  liveBases: new Map(),
  captureVersions: false,
  versionSinceMs: null,
  versionUntilMs: null
}

const normalizeReconstructOptions = (options: ReconstructInputOptions): ReconstructOptions => ({
  liveBases: options.liveBases ?? defaultReconstructOptions.liveBases,
  captureVersions: options.captureVersions ?? defaultReconstructOptions.captureVersions,
  versionSinceMs: options.versionSinceMs ?? defaultReconstructOptions.versionSinceMs,
  versionUntilMs: options.versionUntilMs ?? defaultReconstructOptions.versionUntilMs
})

const timestampMs = (timestamp: string | null): number | null => {
  if (timestamp === null) {
    return null
  }
  const parsed = Date.parse(timestamp)
  return Number.isNaN(parsed) ? null : parsed
}

const isInsideVersionSlice = (call: ToolCallRecord, options: ReconstructOptions): boolean => {
  if (options.versionSinceMs === null && options.versionUntilMs === null) {
    return true
  }
  const parsed = timestampMs(call.timestamp)
  if (parsed === null) {
    return false
  }
  if (options.versionSinceMs !== null && parsed < options.versionSinceMs) {
    return false
  }
  return options.versionUntilMs === null || parsed <= options.versionUntilMs
}

const createVersionRecorder = (
  versions: Array<RecoveredFileVersion>,
  versionCounts: Map<string, number>,
  options: ReconstructOptions
): RecordVersion => {
  if (!options.captureVersions) {
    return () => {}
  }

  return (input) => {
    if (!isInsideVersionSlice(input.call, options)) {
      return
    }
    const versionIndex = (versionCounts.get(input.path) ?? 0) + 1
    versionCounts.set(input.path, versionIndex)
    const safeZipPath =
      input.content === undefined
        ? null
        : safeZipPathForVersion(input.path, versionIndex, input.call.timestamp, input.call.lineNumber, input.operation)
    versions.push({
      sequence: versions.length + 1,
      versionIndex,
      path: input.path,
      safeZipPath,
      status: input.status,
      confidence: input.confidence,
      threadId: input.thread.id,
      sourceRollout: input.thread.rolloutPath,
      lineNumber: input.call.lineNumber,
      timestamp: input.call.timestamp,
      callId: input.call.callId,
      toolName: input.call.name,
      operation: input.operation,
      message: input.message,
      sha256: input.content === undefined ? null : sha256Text(input.content),
      warnings: input.warnings ?? [],
      ...(input.content === undefined ? {} : { content: input.content }),
      ...(input.patchText === undefined ? {} : { patchText: input.patchText })
    })
  }
}

const collectLiveBaseCandidates = (
  threads: ReadonlyArray<ThreadRecord>,
  rollouts: ReadonlyArray<ThreadRollout>
): ReadonlyArray<string> => {
  const paths = new Set<string>()
  const threadById = new Map(threads.map((thread) => [thread.id, thread] as const))
  for (const rollout of rollouts) {
    const thread = threadById.get(rollout.thread.id) ?? rollout.thread
    const { calls, outputs, events } = extractToolRecords(rollout)
    const outputsByCall = new Map(outputs.map((output) => [output.callId, output] as const))
    const eventsByCall = new Map(events.map((event) => [event.callId, event] as const))
    for (const call of calls) {
      const result = toolCommandResult(outputsByCall.get(call.callId), eventsByCall.get(call.callId))
      if (!isPatchSuccess(result)) {
        continue
      }
      const exec = isShellToolName(call.name) ? parseExecCommandInput(call.input, thread.cwd) : null
      for (const patchInput of parseFunctionCallPatchInput(call, exec)) {
        const parsed = parseApplyPatch(patchInput)
        if (!parsed.ok) {
          continue
        }
        for (const operation of parsed.document.operations) {
          if (operation.kind === "update") {
            paths.add(resolveRecoveredPath(operation.path, exec?.workdir ?? thread.cwd))
          }
        }
      }
    }
  }
  return Array.from(paths)
}

const readLiveBases = (
  paths: ReadonlyArray<string>,
  fs: FileSystem.FileSystem
): Effect.Effect<ReadonlyMap<string, string>, StoreError> =>
  Effect.gen(function*() {
    const liveBases = new Map<string, string>()
    for (const path of paths) {
      const content = yield* fs.readFileString(path).pipe(Effect.catch(() => Effect.succeed(null)))
      if (content !== null) {
        liveBases.set(path, content)
      }
    }
    return liveBases
  })

const fileState = (states: Map<string, FileState>, filePath: string): FileState => {
  const existing = states.get(filePath)
  if (existing !== undefined) {
    return existing
  }
  const created: FileState = {
    path: filePath,
    status: "unresolved",
    confidence: 0.4,
    content: undefined,
    patchTexts: [],
    threadIds: new Set(),
    sourceRollouts: new Set(),
    operations: [],
    warnings: [],
    lastLine: 0
  }
  states.set(filePath, created)
  return created
}

const evidence = (
  thread: ThreadRecord,
  call: ToolCallRecord,
  filePath: string,
  operation: string,
  status: EvidenceRecord["status"],
  confidence: number,
  message: string
): EvidenceRecord => ({
  threadId: thread.id,
  rolloutPath: thread.rolloutPath,
  lineNumber: call.lineNumber,
  timestamp: call.timestamp,
  callId: call.callId,
  toolName: call.name,
  path: filePath,
  operation,
  confidence,
  status,
  message
})

const moveStateAfterSuccessfulUpdate = (
  states: Map<string, FileState>,
  state: FileState,
  fromPath: string,
  moveTo: string | undefined,
  baseCwd: string
): string => {
  if (moveTo === undefined) {
    return fromPath
  }
  const moveToPath = resolveRecoveredPath(moveTo, baseCwd)
  states.delete(fromPath)
  state.path = moveToPath
  states.set(moveToPath, state)
  return moveToPath
}

const applyOperation = (
  states: Map<string, FileState>,
  evidenceRecords: Array<EvidenceRecord>,
  unresolved: Array<EvidenceRecord>,
  thread: ThreadRecord,
  call: ToolCallRecord,
  operationPatchText: string,
  operationIndex: number,
  baseCwd: string,
  recordVersion: RecordVersion,
  options: ReconstructOptions
) => {
  const parsed = parseApplyPatch(operationPatchText)
  if (!parsed.ok) {
    const record = evidence(thread, call, "(patch)", "parse", "unresolved", 0.4, parsed.message)
    evidenceRecords.push(record)
    unresolved.push(record)
    return
  }

  for (const operation of parsed.document.operations) {
    const operationPath = resolveRecoveredPath(operation.path, baseCwd)
    if (operation.kind === "add") {
      const state = fileState(states, operationPath)
      state.status = "exact"
      state.confidence = 1
      state.content = operation.content
      state.threadIds.add(thread.id)
      state.sourceRollouts.add(thread.rolloutPath)
      state.operations.push(`add:${call.callId}:${operationIndex}`)
      state.lastLine = call.lineNumber
      evidenceRecords.push(evidence(thread, call, operationPath, "add", "exact", 1, "exact Add File content"))
      recordVersion({
        path: operationPath,
        status: "exact",
        confidence: 1,
        thread,
        call,
        operation: "add",
        message: "exact Add File content",
        content: operation.content
      })
      continue
    }

    if (operation.kind === "delete") {
      const state = fileState(states, operationPath)
      state.status = "deleted"
      state.confidence = Math.max(state.confidence, 1)
      state.threadIds.add(thread.id)
      state.sourceRollouts.add(thread.rolloutPath)
      state.operations.push(`delete:${call.callId}:${operationIndex}`)
      state.lastLine = call.lineNumber
      evidenceRecords.push(evidence(thread, call, operationPath, "delete", "deleted", 1, "exact Delete File operation"))
      recordVersion({
        path: operationPath,
        status: "deleted",
        confidence: 1,
        thread,
        call,
        operation: "delete",
        message: "exact Delete File operation"
      })
      continue
    }

    const state = fileState(states, operationPath)
    state.threadIds.add(thread.id)
    state.sourceRollouts.add(thread.rolloutPath)
    state.operations.push(`update:${call.callId}:${operationIndex}`)
    state.patchTexts.push(operation.patchText)
    state.lastLine = call.lineNumber

    if (state.content !== undefined && state.status === "exact") {
      const applied = applyUpdatePatch(state.content, operation.patchText)
      if (applied.ok) {
        state.content = applied.content
        state.status = "exact"
        state.confidence = Math.max(state.confidence, 1)
        const versionPath = moveStateAfterSuccessfulUpdate(states, state, operationPath, operation.moveTo, baseCwd)
        evidenceRecords.push(evidence(thread, call, operationPath, "update", "exact", 1, "update replayed against known content"))
        recordVersion({
          path: versionPath,
          status: "exact",
          confidence: 1,
          thread,
          call,
          operation: "update",
          message: "update replayed against known content",
          content: state.content
        })
        continue
      }
      state.warnings.push(applied.message)
    }

    const liveBase = options.liveBases.get(operationPath)
    if ((state.content === undefined || state.status !== "exact") && liveBase !== undefined) {
      const applied = applyUpdatePatch(liveBase, operation.patchText)
      if (applied.ok) {
        state.content = applied.content
        state.status = "exact"
        state.confidence = Math.max(state.confidence, 0.9)
        state.warnings.push("used current live disk content as patch base; verify if the live file drifted after the conversation")
        const versionPath = moveStateAfterSuccessfulUpdate(states, state, operationPath, operation.moveTo, baseCwd)
        evidenceRecords.push(evidence(thread, call, operationPath, "update-live-base", "exact", 0.9, "update replayed against current live disk content"))
        recordVersion({
          path: versionPath,
          status: "exact",
          confidence: 0.9,
          thread,
          call,
          operation: "update-live-base",
          message: "update replayed against current live disk content",
          warnings: ["used current live disk content as patch base; verify if the live file drifted after the conversation"],
          content: state.content
        })
        continue
      }
      state.warnings.push(`live-base replay failed: ${applied.message}`)
    }

    const missingExactBase = state.content === undefined || state.status !== "exact"
    state.status = state.content === undefined ? "patch_only" : state.status
    state.confidence = Math.max(state.confidence, state.content === undefined ? 0.75 : missingExactBase ? 0.6 : 0.9)
    const record = evidence(
      thread,
      call,
      operationPath,
      "update",
      missingExactBase ? "patch_only" : "exact",
      state.content === undefined ? 0.75 : missingExactBase ? 0.6 : 0.9,
      state.content === undefined
        ? "exact patch preserved; base content missing"
        : missingExactBase
          ? "exact patch preserved; only partial base content known"
          : "patch preserved; replay failed against known content"
    )
    evidenceRecords.push(record)
    if (missingExactBase) {
      unresolved.push(record)
    }
    recordVersion({
      path: operationPath,
      status: missingExactBase ? "patch_only" : "exact",
      confidence: state.content === undefined ? 0.75 : missingExactBase ? 0.6 : 0.9,
      thread,
      call,
      operation: "update",
      message: record.message,
      warnings: state.warnings,
      patchText: operation.patchText
    })
  }
}

const applyShellWrite = (
  states: Map<string, FileState>,
  evidenceRecords: Array<EvidenceRecord>,
  unresolved: Array<EvidenceRecord>,
  thread: ThreadRecord,
  call: ToolCallRecord,
  path: string,
  content: string,
  kind: "write" | "append",
  index: number,
  recordVersion: RecordVersion
) => {
  const state = fileState(states, path)
  state.threadIds.add(thread.id)
  state.sourceRollouts.add(thread.rolloutPath)
  state.lastLine = call.lineNumber
  if (kind === "write") {
    state.status = "exact"
    state.confidence = 1
    state.content = content
    state.operations.push(`shell-write:${call.callId}:${index}`)
    evidenceRecords.push(evidence(thread, call, path, "shell-write", "exact", 1, "exact shell heredoc write"))
    recordVersion({
      path,
      status: "exact",
      confidence: 1,
      thread,
      call,
      operation: "shell-write",
      message: "exact shell heredoc write",
      content
    })
    return
  }

  state.operations.push(`shell-append:${call.callId}:${index}`)
  if (state.content !== undefined && state.status === "exact") {
    state.status = "exact"
    state.confidence = Math.max(state.confidence, 1)
    state.content = `${state.content}${content}`
    evidenceRecords.push(evidence(thread, call, path, "shell-append", "exact", 1, "exact shell append replayed against known content"))
    recordVersion({
      path,
      status: "exact",
      confidence: 1,
      thread,
      call,
      operation: "shell-append",
      message: "exact shell append replayed against known content",
      content: state.content
    })
    return
  }

  state.status = "partial"
  state.confidence = Math.max(state.confidence, 0.6)
  state.content = content
  const record = evidence(thread, call, path, "shell-append", "partial", 0.6, "append content known; prior file content missing")
  evidenceRecords.push(record)
  unresolved.push(record)
  recordVersion({
    path,
    status: "partial",
    confidence: 0.6,
    thread,
    call,
    operation: "shell-append",
    message: "append content known; prior file content missing",
    content
  })
}

const applyShellRead = (
  states: Map<string, FileState>,
  evidenceRecords: Array<EvidenceRecord>,
  thread: ThreadRecord,
  call: ToolCallRecord,
  path: string,
  output: string,
  kind: "exact_read" | "partial_read",
  recordVersion: RecordVersion
) => {
  const state = fileState(states, path)
  state.threadIds.add(thread.id)
  state.sourceRollouts.add(thread.rolloutPath)
  state.lastLine = call.lineNumber
  if (kind === "exact_read") {
    if (state.status !== "exact" || state.confidence < 1) {
      state.status = "exact"
      state.confidence = Math.max(state.confidence, 0.85)
      state.content = output
    }
    state.operations.push(`read-exact:${call.callId}`)
    evidenceRecords.push(evidence(thread, call, path, "read-exact", "exact", 0.85, "exact command output from full-file read"))
    recordVersion({
      path,
      status: "exact",
      confidence: 0.85,
      thread,
      call,
      operation: "read-exact",
      message: "exact command output from full-file read",
      content: output
    })
    return
  }

  if (state.status !== "exact") {
    state.status = "partial"
    state.confidence = Math.max(state.confidence, 0.6)
    state.content = output
  }
  state.operations.push(`read-partial:${call.callId}`)
  evidenceRecords.push(evidence(thread, call, path, "read-partial", "partial", 0.6, "partial command output observed"))
  recordVersion({
    path,
    status: "partial",
    confidence: 0.6,
    thread,
    call,
    operation: "read-partial",
    message: "partial command output observed",
    content: output
  })
}

const applyShellMutationIntent = (
  states: Map<string, FileState>,
  evidenceRecords: Array<EvidenceRecord>,
  unresolved: Array<EvidenceRecord>,
  thread: ThreadRecord,
  call: ToolCallRecord,
  intentPath: string,
  operation: string,
  confidence: number,
  message: string,
  index: number,
  recordVersion: RecordVersion
) => {
  const record = evidence(thread, call, intentPath, operation, "unresolved", confidence, message)
  evidenceRecords.push(record)
  unresolved.push(record)

  if (intentPath === "(shell)") {
    recordVersion({
      path: intentPath,
      status: "unresolved",
      confidence,
      thread,
      call,
      operation,
      message
    })
    return
  }

  const state = fileState(states, intentPath)
  state.threadIds.add(thread.id)
  state.sourceRollouts.add(thread.rolloutPath)
  state.lastLine = call.lineNumber
  state.operations.push(`${operation}:${call.callId}:${index}`)
  state.warnings.push(message)
  if (state.status !== "exact") {
    state.status = "unresolved"
    state.confidence = Math.max(state.confidence, confidence)
  }
  recordVersion({
    path: intentPath,
    status: "unresolved",
    confidence,
    thread,
    call,
    operation,
    message,
    warnings: [message]
  })
}

export const reconstruct = (
  threads: ReadonlyArray<ThreadRecord>,
  rollouts: ReadonlyArray<ThreadRollout>,
  inputOptions: ReconstructInputOptions = {}
): RecoveryResult => {
  const options = normalizeReconstructOptions(inputOptions)
  const states = new Map<string, FileState>()
  const versions: Array<RecoveredFileVersion> = []
  const versionCounts = new Map<string, number>()
  const recordVersion = createVersionRecorder(versions, versionCounts, options)
  const evidenceRecords: Array<EvidenceRecord> = []
  const unresolvedMutations: Array<EvidenceRecord> = []
  const parseErrors: Array<ParseErrorRecord> = []

  const threadById = new Map(threads.map((thread) => [thread.id, thread] as const))

  for (const rollout of rollouts) {
    parseErrors.push(...rollout.parseErrors)
    const thread = threadById.get(rollout.thread.id) ?? rollout.thread
    const { calls, outputs, events } = extractToolRecords(rollout)
    const outputsByCall = new Map(outputs.map((output) => [output.callId, output] as const))
    const eventsByCall = new Map(events.map((event) => [event.callId, event] as const))

    for (const call of calls) {
      const exec = isShellToolName(call.name) ? parseExecCommandInput(call.input, thread.cwd) : null
      const result = toolCommandResult(outputsByCall.get(call.callId), eventsByCall.get(call.callId))
      const patchInputs = parseFunctionCallPatchInput(call, exec).filter((input) => input.includes("*** Begin Patch"))
      if (patchInputs.length === 0) {
        if (exec === null) {
          continue
        }
        if (!result.success) {
          const record = evidence(thread, call, "(shell)", "exec_command", "unresolved", 0.1, "shell command did not succeed")
          evidenceRecords.push(record)
          unresolvedMutations.push(record)
          continue
        }
        const writes = extractShellWrites(exec.cmd, exec.workdir)
        writes.forEach((write, index) => {
          applyShellWrite(
            states,
            evidenceRecords,
            unresolvedMutations,
            thread,
            call,
            write.path,
            write.content,
            write.kind,
            index,
            recordVersion
          )
        })
        let observedRead = false
        if (result.rawOutput !== undefined) {
          const read = detectShellRead(exec.cmd, exec.workdir)
          const commandOutput = extractCommandOutput(result.rawOutput)
          if (read !== null && !commandOutput.truncated) {
            if (read.kind === "partial_read" && commandOutput.output.length === 0) {
              evidenceRecords.push(evidence(thread, call, read.path, "read-empty", "partial", 0.2, "partial read produced no captured bytes"))
              continue
            }
            applyShellRead(states, evidenceRecords, thread, call, read.path, commandOutput.output, read.kind, recordVersion)
            observedRead = true
          } else if (read !== null && commandOutput.truncated) {
            const record = evidence(thread, call, read.path, "read-truncated", "partial", 0.4, "read output was truncated by the tool transcript")
            evidenceRecords.push(record)
            unresolvedMutations.push(record)
          }
        }
        const recoveredPaths = new Set(writes.map((write) => write.path))
        detectShellMutationIntents(exec.cmd, exec.workdir)
          .filter((intent) => !(intent.path === "(shell)" && (writes.length > 0 || observedRead)))
          .filter((intent) => !recoveredPaths.has(intent.path))
          .forEach((intent, index) => {
            applyShellMutationIntent(
              states,
              evidenceRecords,
              unresolvedMutations,
              thread,
              call,
              intent.path,
              intent.operation,
              intent.confidence,
              intent.relatedPath === undefined ? intent.message : `${intent.message}; related path: ${intent.relatedPath}`,
              index,
              recordVersion
            )
          })
      } else {
        if (!isPatchSuccess(result)) {
          const record = evidence(thread, call, "(patch)", "apply_patch", "unresolved", 0.1, "patch call did not succeed")
          evidenceRecords.push(record)
          unresolvedMutations.push(record)
          continue
        }
        patchInputs.forEach((patchInput, index) => {
          applyOperation(
            states,
            evidenceRecords,
            unresolvedMutations,
            thread,
            call,
            patchInput,
            index,
            exec?.workdir ?? thread.cwd,
            recordVersion,
            options
          )
        })
      }
    }
  }

  const files = Array.from(states.values()).map((state): RecoveredFile => ({
    path: state.path,
    safeZipPath: safeZipPathForFile(state.status, state.path),
    status: state.status,
    confidence: state.confidence,
    threadIds: unique(state.threadIds),
    sourceRollouts: unique(state.sourceRollouts),
    operations: state.operations,
    warnings: state.warnings,
    sha256: state.content === undefined ? null : sha256Text(state.content),
    ...(state.content === undefined ? {} : { content: state.content }),
    patchTexts: state.patchTexts
  }))

  return {
    threads,
    files,
    versions,
    evidence: evidenceRecords,
    parseErrors,
    unresolvedMutations
  }
}

export const filterRecoveryResult = (result: RecoveryResult, pathFilters: ReadonlyArray<string>): RecoveryResult => {
  if (pathFilters.length === 0) {
    return result
  }
  const files = result.files.filter((file) => matchesPathFilters(file.path, pathFilters))
  const selectedPaths = new Set(files.map((file) => file.path))
  const keepEvidence = (record: EvidenceRecord) => selectedPaths.has(record.path) || matchesPathFilters(record.path, pathFilters)
  return {
    ...result,
    files,
    versions: result.versions.filter((version) => selectedPaths.has(version.path) || matchesPathFilters(version.path, pathFilters)),
    evidence: result.evidence.filter(keepEvidence),
    unresolvedMutations: result.unresolvedMutations.filter(keepEvidence)
  }
}
