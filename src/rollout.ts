import { Context, Effect, Layer } from "effect"
import * as FileSystem from "effect/FileSystem"
import type {
  ParseErrorRecord,
  RolloutEnvelope,
  ThreadRecord,
  ThreadRollout,
  ToolCallRecord,
  ToolEventRecord,
  ToolOutputRecord
} from "./domain.ts"
import { DecodeError } from "./errors.ts"
import { asRecord, jsonString, maybeNumber, maybeString } from "./utils.ts"

export class RolloutReader extends Context.Service<RolloutReader, {
  readonly read: (thread: ThreadRecord) => Effect.Effect<ThreadRollout, DecodeError>
}>()("codex-recover/RolloutReader") {}

export const RolloutReaderLive = Layer.effect(RolloutReader)(
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    return {
      read: (thread) =>
        fs.readFileString(thread.rolloutPath).pipe(
          Effect.map((text) => decodeRolloutText(thread, text)),
          Effect.mapError((cause) =>
            new DecodeError({
              message: `failed to read rollout ${thread.rolloutPath}`,
              path: thread.rolloutPath,
              cause
            })
          )
        )
    }
  })
)

export const decodeRolloutText = (thread: ThreadRecord, text: string): ThreadRollout => {
  const records: Array<RolloutEnvelope> = []
  const parseErrors: Array<ParseErrorRecord> = []

  text.split(/\n/).forEach((line, offset) => {
    const lineNumber = offset + 1
    const trimmed = line.trim()
    if (trimmed.length === 0) {
      return
    }
    try {
      const parsed = JSON.parse(trimmed) as unknown
      const record = asRecord(parsed)
      if (record === null) {
        parseErrors.push({
          rolloutPath: thread.rolloutPath,
          lineNumber,
          message: "line is not a JSON object",
          linePrefix: line.slice(0, 200)
        })
        return
      }
      const type = maybeString(record.type)
      if (type === null) {
        parseErrors.push({
          rolloutPath: thread.rolloutPath,
          lineNumber,
          message: "line is missing type",
          linePrefix: line.slice(0, 200)
        })
        return
      }
      const topLevelResponseItemTypes = new Set([
        "custom_tool_call",
        "custom_tool_call_output",
        "function_call",
        "function_call_output",
        "message",
        "reasoning"
      ])
      records.push({
        rolloutPath: thread.rolloutPath,
        lineNumber,
        timestamp: maybeString(record.timestamp),
        type: record.payload === undefined && topLevelResponseItemTypes.has(type) ? "response_item" : type,
        payload: record.payload === undefined && topLevelResponseItemTypes.has(type) ? record : record.payload
      })
    } catch (cause) {
      parseErrors.push({
        rolloutPath: thread.rolloutPath,
        lineNumber,
        message: cause instanceof Error ? cause.message : String(cause),
        linePrefix: line.slice(0, 200)
      })
    }
  })

  return { thread, records, parseErrors }
}

const outputToString = (value: unknown): string => {
  const record = asRecord(value)
  if (record !== null) {
    const content = record.content
    if (typeof content === "string") {
      return content
    }
    const contentItems = record.content_items
    if (Array.isArray(contentItems)) {
      return JSON.stringify(contentItems)
    }
  }
  return jsonString(value)
}

const eventOutputToString = (record: Record<string, unknown>): string | null => {
  for (const key of ["aggregated_output", "stdout", "stderr", "formatted_output"]) {
    const value = record[key]
    if (typeof value === "string" && value.length > 0) {
      return value
    }
  }
  return null
}

const eventExitCode = (record: Record<string, unknown>): number | null => {
  const direct = maybeNumber(record.exit_code)
  if (direct !== null) {
    return direct
  }
  const metadata = asRecord(record.metadata)
  return metadata === null ? null : maybeNumber(metadata.exit_code)
}

export const extractToolRecords = (
  rollout: ThreadRollout
): {
  readonly calls: ReadonlyArray<ToolCallRecord>
  readonly outputs: ReadonlyArray<ToolOutputRecord>
  readonly events: ReadonlyArray<ToolEventRecord>
} => {
  const calls: Array<ToolCallRecord> = []
  const outputs: Array<ToolOutputRecord> = []
  const events: Array<ToolEventRecord> = []

  for (const envelope of rollout.records) {
    const payload = asRecord(envelope.payload)
    if (payload === null) {
      continue
    }

    if (envelope.type === "response_item") {
      const responseType = maybeString(payload.type)
      if (responseType === "custom_tool_call" || responseType === "function_call") {
        const callId = maybeString(payload.call_id)
        const name = maybeString(payload.name)
        if (callId !== null && name !== null) {
          const input = responseType === "custom_tool_call"
            ? maybeString(payload.input) ?? ""
            : maybeString(payload.arguments) ?? ""
          calls.push({
            threadId: rollout.thread.id,
            rolloutPath: rollout.thread.rolloutPath,
            lineNumber: envelope.lineNumber,
            timestamp: envelope.timestamp,
            callId,
            name,
            input,
            kind: responseType
          })
        }
      }
      if (responseType === "custom_tool_call_output" || responseType === "function_call_output") {
        const callId = maybeString(payload.call_id)
        if (callId !== null) {
          outputs.push({
            threadId: rollout.thread.id,
            rolloutPath: rollout.thread.rolloutPath,
            lineNumber: envelope.lineNumber,
            timestamp: envelope.timestamp,
            callId,
            output: outputToString(payload.output),
            kind: responseType
          })
        }
      }
    }

    if (envelope.type === "event_msg") {
      const eventType = maybeString(payload.type)
      const callId = maybeString(payload.call_id)
      if (eventType !== null && callId !== null) {
        events.push({
          threadId: rollout.thread.id,
          rolloutPath: rollout.thread.rolloutPath,
          lineNumber: envelope.lineNumber,
          timestamp: envelope.timestamp,
          callId,
          eventType,
          exitCode: eventExitCode(payload),
          output: eventOutputToString(payload)
        })
      }
    }
  }

  return { calls, outputs, events }
}
