import { describe, expect, test } from "bun:test"
import type { ThreadRecord, ThreadRollout } from "../src/domain.ts"
import { reconstruct } from "../src/recover.ts"

const thread: ThreadRecord = {
  id: "thread-1",
  rolloutPath: "/tmp/rollout-thread-1.jsonl",
  cwd: "/tmp/project",
  title: "test",
  source: "fixture",
  archived: false,
  updatedAt: 1,
  cliVersion: null,
  gitBranch: null,
  gitSha: null
}

describe("reconstruct", () => {
  test("aggregates exact add-file tool calls", () => {
    const rollout: ThreadRollout = {
      thread,
      parseErrors: [],
      records: [
        {
          rolloutPath: thread.rolloutPath,
          lineNumber: 1,
          timestamp: "2026-05-08T00:00:00.000Z",
          type: "response_item",
          payload: {
            type: "custom_tool_call",
            name: "apply_patch",
            call_id: "call-1",
            input: `*** Begin Patch
*** Add File: recovered.ts
+export const recovered = true
*** End Patch
`
          }
        },
        {
          rolloutPath: thread.rolloutPath,
          lineNumber: 2,
          timestamp: "2026-05-08T00:00:01.000Z",
          type: "response_item",
          payload: {
            type: "custom_tool_call_output",
            call_id: "call-1",
            output: { output: "Success. Updated the following files:\nA recovered.ts" }
          }
        }
      ]
    }

    const result = reconstruct([thread], [rollout])
    expect(result.files).toHaveLength(1)
    expect(result.files[0]?.status).toBe("exact")
    expect(result.files[0]?.path).toBe("/tmp/project/recovered.ts")
    expect(result.files[0]?.content).toBe("export const recovered = true\n")
    expect(result.unresolvedMutations).toHaveLength(0)
  })

  test("preserves patch-only updates when base content is unavailable", () => {
    const rollout: ThreadRollout = {
      thread,
      parseErrors: [],
      records: [
        {
          rolloutPath: thread.rolloutPath,
          lineNumber: 1,
          timestamp: "2026-05-08T00:00:00.000Z",
          type: "response_item",
          payload: {
            type: "custom_tool_call",
            name: "apply_patch",
            call_id: "call-2",
            input: `*** Begin Patch
*** Update File: existing.ts
@@
-old
+new
*** End Patch
`
          }
        },
        {
          rolloutPath: thread.rolloutPath,
          lineNumber: 2,
          timestamp: "2026-05-08T00:00:01.000Z",
          type: "response_item",
          payload: {
            type: "custom_tool_call_output",
            call_id: "call-2",
            output: { output: "Success. Updated the following files:\nM existing.ts" }
          }
        }
      ]
    }

    const result = reconstruct([thread], [rollout])
    expect(result.files).toHaveLength(1)
    expect(result.files[0]?.status).toBe("patch_only")
    expect(result.files[0]?.patchTexts[0]).toContain("*** Update File: existing.ts")
    expect(result.unresolvedMutations).toHaveLength(1)
  })

  test("captures timestamped file versions in maximal recovery mode", () => {
    const rollout: ThreadRollout = {
      thread,
      parseErrors: [],
      records: [
        {
          rolloutPath: thread.rolloutPath,
          lineNumber: 1,
          timestamp: "2026-05-08T00:00:00.000Z",
          type: "response_item",
          payload: {
            type: "custom_tool_call",
            name: "apply_patch",
            call_id: "call-add-version",
            input: `*** Begin Patch
*** Add File: versioned.ts
+old
*** End Patch
`
          }
        },
        {
          rolloutPath: thread.rolloutPath,
          lineNumber: 2,
          timestamp: "2026-05-08T00:00:01.000Z",
          type: "response_item",
          payload: {
            type: "custom_tool_call_output",
            call_id: "call-add-version",
            output: { output: "Success. Updated the following files:\nA versioned.ts" }
          }
        },
        {
          rolloutPath: thread.rolloutPath,
          lineNumber: 3,
          timestamp: "2026-05-08T00:05:00.000Z",
          type: "response_item",
          payload: {
            type: "custom_tool_call",
            name: "apply_patch",
            call_id: "call-update-version",
            input: `*** Begin Patch
*** Update File: versioned.ts
@@
-old
+new
*** End Patch
`
          }
        },
        {
          rolloutPath: thread.rolloutPath,
          lineNumber: 4,
          timestamp: "2026-05-08T00:05:01.000Z",
          type: "response_item",
          payload: {
            type: "custom_tool_call_output",
            call_id: "call-update-version",
            output: { output: "Success. Updated the following files:\nM versioned.ts" }
          }
        }
      ]
    }

    const result = reconstruct([thread], [rollout], {
      captureVersions: true,
      versionSinceMs: null,
      versionUntilMs: null
    })
    expect(result.files[0]?.content).toBe("new\n")
    expect(result.versions).toHaveLength(2)
    expect(result.versions[0]?.operation).toBe("add")
    expect(result.versions[0]?.content).toBe("old\n")
    expect(result.versions[0]?.safeZipPath).toContain("versions/tmp/project/versioned.ts/0001-")
    expect(result.versions[1]?.operation).toBe("update")
    expect(result.versions[1]?.content).toBe("new\n")
  })

  test("filters maximal recovery versions by timestamp slice without changing final file replay", () => {
    const rollout: ThreadRollout = {
      thread,
      parseErrors: [],
      records: [
        {
          rolloutPath: thread.rolloutPath,
          lineNumber: 1,
          timestamp: "2026-05-08T00:00:00.000Z",
          type: "response_item",
          payload: {
            type: "custom_tool_call",
            name: "apply_patch",
            call_id: "call-slice-add",
            input: `*** Begin Patch
*** Add File: sliced.ts
+old
*** End Patch
`
          }
        },
        {
          rolloutPath: thread.rolloutPath,
          lineNumber: 2,
          timestamp: "2026-05-08T00:00:01.000Z",
          type: "response_item",
          payload: {
            type: "custom_tool_call_output",
            call_id: "call-slice-add",
            output: { output: "Success. Updated the following files:\nA sliced.ts" }
          }
        },
        {
          rolloutPath: thread.rolloutPath,
          lineNumber: 3,
          timestamp: "2026-05-08T00:10:00.000Z",
          type: "response_item",
          payload: {
            type: "custom_tool_call",
            name: "apply_patch",
            call_id: "call-slice-update",
            input: `*** Begin Patch
*** Update File: sliced.ts
@@
-old
+new
*** End Patch
`
          }
        },
        {
          rolloutPath: thread.rolloutPath,
          lineNumber: 4,
          timestamp: "2026-05-08T00:10:01.000Z",
          type: "response_item",
          payload: {
            type: "custom_tool_call_output",
            call_id: "call-slice-update",
            output: { output: "Success. Updated the following files:\nM sliced.ts" }
          }
        }
      ]
    }

    const result = reconstruct([thread], [rollout], {
      captureVersions: true,
      versionSinceMs: Date.parse("2026-05-08T00:05:00.000Z"),
      versionUntilMs: null
    })
    expect(result.files[0]?.content).toBe("new\n")
    expect(result.versions).toHaveLength(1)
    expect(result.versions[0]?.operation).toBe("update")
    expect(result.versions[0]?.content).toBe("new\n")
  })

  test("records successful update-and-move versions under the moved path", () => {
    const rollout: ThreadRollout = {
      thread,
      parseErrors: [],
      records: [
        {
          rolloutPath: thread.rolloutPath,
          lineNumber: 1,
          timestamp: "2026-05-08T00:00:00.000Z",
          type: "response_item",
          payload: {
            type: "custom_tool_call",
            name: "apply_patch",
            call_id: "call-move-add",
            input: `*** Begin Patch
*** Add File: before.ts
+old
*** End Patch
`
          }
        },
        {
          rolloutPath: thread.rolloutPath,
          lineNumber: 2,
          timestamp: "2026-05-08T00:00:01.000Z",
          type: "response_item",
          payload: {
            type: "custom_tool_call_output",
            call_id: "call-move-add",
            output: { output: "Success. Updated the following files:\nA before.ts" }
          }
        },
        {
          rolloutPath: thread.rolloutPath,
          lineNumber: 3,
          timestamp: "2026-05-08T00:05:00.000Z",
          type: "response_item",
          payload: {
            type: "custom_tool_call",
            name: "apply_patch",
            call_id: "call-move-update",
            input: `*** Begin Patch
*** Update File: before.ts
*** Move to: after.ts
@@
-old
+new
*** End Patch
`
          }
        },
        {
          rolloutPath: thread.rolloutPath,
          lineNumber: 4,
          timestamp: "2026-05-08T00:05:01.000Z",
          type: "response_item",
          payload: {
            type: "custom_tool_call_output",
            call_id: "call-move-update",
            output: { output: "Success. Updated the following files:\nM before.ts => after.ts" }
          }
        }
      ]
    }

    const result = reconstruct([thread], [rollout], {
      captureVersions: true,
      versionSinceMs: null,
      versionUntilMs: null
    })
    expect(result.files.map((file) => file.path)).toEqual(["/tmp/project/after.ts"])
    expect(result.files[0]?.content).toBe("new\n")
    expect(result.versions.map((version) => version.path)).toEqual(["/tmp/project/before.ts", "/tmp/project/after.ts"])
    expect(result.versions[1]?.safeZipPath).toContain("versions/tmp/project/after.ts/0001-")
  })

  test("can replay patch-only updates against an explicit live base", () => {
    const rollout: ThreadRollout = {
      thread,
      parseErrors: [],
      records: [
        {
          rolloutPath: thread.rolloutPath,
          lineNumber: 1,
          timestamp: "2026-05-08T00:00:00.000Z",
          type: "response_item",
          payload: {
            type: "custom_tool_call",
            name: "apply_patch",
            call_id: "call-live-base",
            input: `*** Begin Patch
*** Update File: existing.ts
@@
-old
+new
*** End Patch
`
          }
        },
        {
          rolloutPath: thread.rolloutPath,
          lineNumber: 2,
          timestamp: "2026-05-08T00:00:01.000Z",
          type: "response_item",
          payload: {
            type: "custom_tool_call_output",
            call_id: "call-live-base",
            output: { output: "Success. Updated the following files:\nM existing.ts" }
          }
        }
      ]
    }

    const result = reconstruct([thread], [rollout], {
      liveBases: new Map([["/tmp/project/existing.ts", "old\n"]])
    })
    expect(result.files[0]?.status).toBe("exact")
    expect(result.files[0]?.confidence).toBe(0.9)
    expect(result.files[0]?.content).toBe("new\n")
    expect(result.evidence[0]?.operation).toBe("update-live-base")
  })

  test("recovers exact files from shell heredoc writes", () => {
    const rollout: ThreadRollout = {
      thread,
      parseErrors: [],
      records: [
        {
          rolloutPath: thread.rolloutPath,
          lineNumber: 1,
          timestamp: null,
          type: "response_item",
          payload: {
            type: "function_call",
            name: "exec_command",
            call_id: "call-shell-write",
            arguments: JSON.stringify({
              cmd: `cat > generated.ts <<'EOF'
export const generated = true
EOF`,
              workdir: "/tmp/project"
            })
          }
        },
        {
          rolloutPath: thread.rolloutPath,
          lineNumber: 2,
          timestamp: null,
          type: "response_item",
          payload: {
            type: "function_call_output",
            call_id: "call-shell-write",
            output: "Process exited with code 0\nOutput:\n"
          }
        }
      ]
    }

    const result = reconstruct([thread], [rollout])
    expect(result.files[0]?.path).toBe("/tmp/project/generated.ts")
    expect(result.files[0]?.status).toBe("exact")
    expect(result.files[0]?.content).toBe("export const generated = true\n")
  })

  test("recovers exact full-file reads from command output", () => {
    const rollout: ThreadRollout = {
      thread,
      parseErrors: [],
      records: [
        {
          rolloutPath: thread.rolloutPath,
          lineNumber: 1,
          timestamp: null,
          type: "response_item",
          payload: {
            type: "function_call",
            name: "exec_command",
            call_id: "call-read",
            arguments: JSON.stringify({ cmd: "cat src/read.ts", workdir: "/tmp/project" })
          }
        },
        {
          rolloutPath: thread.rolloutPath,
          lineNumber: 2,
          timestamp: null,
          type: "response_item",
          payload: {
            type: "function_call_output",
            call_id: "call-read",
            output: `Chunk ID: abc
Process exited with code 0
Original token count: 4
Output:
export const read = true
`
          }
        }
      ]
    }

    const result = reconstruct([thread], [rollout])
    expect(result.files[0]?.path).toBe("/tmp/project/src/read.ts")
    expect(result.files[0]?.status).toBe("exact")
    expect(result.files[0]?.confidence).toBe(0.85)
    expect(result.files[0]?.content).toBe("export const read = true\n")
  })

  test("does not create partial files from empty partial-read output", () => {
    const rollout: ThreadRollout = {
      thread,
      parseErrors: [],
      records: [
        {
          rolloutPath: thread.rolloutPath,
          lineNumber: 1,
          timestamp: null,
          type: "response_item",
          payload: {
            type: "function_call",
            name: "exec_command",
            call_id: "call-empty-read",
            arguments: JSON.stringify({ cmd: "sed -n '1,20p' src/empty.ts", workdir: "/tmp/project" })
          }
        },
        {
          rolloutPath: thread.rolloutPath,
          lineNumber: 2,
          timestamp: null,
          type: "response_item",
          payload: {
            type: "function_call_output",
            call_id: "call-empty-read",
            output: "Process exited with code 0\nOutput:\n"
          }
        }
      ]
    }

    const result = reconstruct([thread], [rollout])
    expect(result.files).toHaveLength(0)
    expect(result.evidence[0]?.operation).toBe("read-empty")
  })

  test("records successful but opaque shell mutations as unresolved evidence", () => {
    const rollout: ThreadRollout = {
      thread,
      parseErrors: [],
      records: [
        {
          rolloutPath: thread.rolloutPath,
          lineNumber: 1,
          timestamp: null,
          type: "response_item",
          payload: {
            type: "function_call",
            name: "exec_command",
            call_id: "call-opaque",
            arguments: JSON.stringify({ cmd: "sed -i 's/old/new/' src/a.ts", workdir: "/tmp/project" })
          }
        },
        {
          rolloutPath: thread.rolloutPath,
          lineNumber: 2,
          timestamp: null,
          type: "response_item",
          payload: {
            type: "function_call_output",
            call_id: "call-opaque",
            output: "Process exited with code 0\nOutput:\n"
          }
        }
      ]
    }

    const result = reconstruct([thread], [rollout])
    expect(result.files[0]?.path).toBe("/tmp/project/src/a.ts")
    expect(result.files[0]?.status).toBe("unresolved")
    expect(result.unresolvedMutations[0]?.operation).toBe("in_place_edit")
  })

  test("recovers shell_command heredoc writes using event exit status", () => {
    const rollout: ThreadRollout = {
      thread,
      parseErrors: [],
      records: [
        {
          rolloutPath: thread.rolloutPath,
          lineNumber: 1,
          timestamp: null,
          type: "response_item",
          payload: {
            type: "function_call",
            name: "shell_command",
            call_id: "call-shell-command",
            arguments: JSON.stringify({
              command: `cat > shell-command.ts <<'EOF'
export const fromShellCommand = true
EOF`,
              cwd: "/tmp/project"
            })
          }
        },
        {
          rolloutPath: thread.rolloutPath,
          lineNumber: 2,
          timestamp: null,
          type: "event_msg",
          payload: {
            type: "exec_command_end",
            call_id: "call-shell-command",
            exit_code: 0
          }
        }
      ]
    }

    const result = reconstruct([thread], [rollout])
    expect(result.files[0]?.path).toBe("/tmp/project/shell-command.ts")
    expect(result.files[0]?.status).toBe("exact")
    expect(result.files[0]?.content).toBe("export const fromShellCommand = true\n")
  })

  test("does not recover exact shell writes from failed or unverified commands", () => {
    const failed: ThreadRollout = {
      thread,
      parseErrors: [],
      records: [
        {
          rolloutPath: thread.rolloutPath,
          lineNumber: 1,
          timestamp: null,
          type: "response_item",
          payload: {
            type: "function_call",
            name: "exec_command",
            call_id: "call-failed-write",
            arguments: JSON.stringify({
              cmd: `cat > failed.ts <<'EOF'
export const failed = true
EOF`,
              workdir: "/tmp/project"
            })
          }
        },
        {
          rolloutPath: thread.rolloutPath,
          lineNumber: 2,
          timestamp: null,
          type: "response_item",
          payload: {
            type: "function_call_output",
            call_id: "call-failed-write",
            output: "Exit code: 1\nOutput:\nno match\n"
          }
        }
      ]
    }
    const missingOutput: ThreadRollout = {
      thread,
      parseErrors: [],
      records: [
        {
          rolloutPath: thread.rolloutPath,
          lineNumber: 3,
          timestamp: null,
          type: "response_item",
          payload: {
            type: "function_call",
            name: "exec_command",
            call_id: "call-no-output-write",
            arguments: JSON.stringify({
              cmd: `cat > no-output.ts <<'EOF'
export const noOutput = true
EOF`,
              workdir: "/tmp/project"
            })
          }
        }
      ]
    }

    const result = reconstruct([thread], [failed, missingOutput])
    expect(result.files).toHaveLength(0)
    expect(result.unresolvedMutations).toHaveLength(2)
  })
})
