import { describe, expect, test } from "bun:test"
import type { ThreadRecord } from "../src/domain.ts"
import { decodeRolloutText, extractToolRecords } from "../src/rollout.ts"

const thread: ThreadRecord = {
  id: "thread-rollout",
  rolloutPath: "/tmp/rollout-thread-rollout.jsonl",
  cwd: "/tmp/project",
  title: "rollout fixture",
  source: "fixture",
  archived: false,
  updatedAt: 1,
  cliVersion: null,
  gitBranch: null,
  gitSha: null
}

describe("rollout decoding", () => {
  test("wraps legacy top-level response items for tool extraction", () => {
    const rollout = decodeRolloutText(
      thread,
      [
        JSON.stringify({
          type: "function_call",
          name: "exec_command",
          call_id: "call-legacy",
          arguments: JSON.stringify({ cmd: "cat src/a.ts", workdir: "/tmp/project" })
        }),
        JSON.stringify({
          type: "function_call_output",
          call_id: "call-legacy",
          output: "Process exited with code 0\nOutput:\nhello\n"
        })
      ].join("\n")
    )

    expect(rollout.records).toHaveLength(2)
    expect(rollout.records[0]?.type).toBe("response_item")
    const { calls, outputs } = extractToolRecords(rollout)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({
      callId: "call-legacy",
      name: "exec_command"
    })
    expect(outputs).toHaveLength(1)
    expect(outputs[0]?.callId).toBe("call-legacy")
  })

  test("extracts event exit codes from current and metadata shapes", () => {
    const rollout = decodeRolloutText(
      thread,
      [
        JSON.stringify({
          type: "event_msg",
          payload: {
            type: "exec_command_end",
            call_id: "call-current",
            exit_code: 0
          }
        }),
        JSON.stringify({
          type: "event_msg",
          payload: {
            type: "exec_command_end",
            call_id: "call-legacy",
            metadata: { exit_code: 2 }
          }
        })
      ].join("\n")
    )

    const { events } = extractToolRecords(rollout)
    expect(events.map((event) => [event.callId, event.exitCode])).toEqual([
      ["call-current", 0],
      ["call-legacy", 2]
    ])
  })
})
