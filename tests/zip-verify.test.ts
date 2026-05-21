import { describe, expect, test } from "bun:test"
import type { RecoveryResult } from "../src/domain.ts"
import { verifyRecoveryZip } from "../src/zip-verify.ts"
import { buildRecoveryZip } from "../src/zip-writer.ts"

describe("zip verify", () => {
  test("checks manifest content hashes", () => {
    const result: RecoveryResult = {
      threads: [],
      evidence: [],
      parseErrors: [],
      unresolvedMutations: [],
      versions: [
        {
          sequence: 1,
          versionIndex: 1,
          path: "/repo/a.ts",
          safeZipPath: "versions/repo/a.ts/0001-2026-05-08T00-00-00-000Z-add.ts",
          status: "exact",
          confidence: 1,
          threadId: "t",
          sourceRollout: "/rollout.jsonl",
          lineNumber: 1,
          timestamp: "2026-05-08T00:00:00.000Z",
          callId: "c",
          toolName: "apply_patch",
          operation: "add",
          message: "exact Add File content",
          sha256: "edeaaff3f1774ad2888673770c6d64097e391bc362d7d6fb34982ddf0efd18cb",
          warnings: [],
          content: "abc\n"
        }
      ],
      files: [
        {
          path: "/repo/a.ts",
          safeZipPath: "recovered/exact/repo/a.ts",
          status: "exact",
          confidence: 1,
          threadIds: ["t"],
          sourceRollouts: ["/rollout.jsonl"],
          operations: ["add:c:0"],
          warnings: [],
          sha256: "edeaaff3f1774ad2888673770c6d64097e391bc362d7d6fb34982ddf0efd18cb",
          content: "abc\n",
          patchTexts: []
        }
      ]
    }

    const report = verifyRecoveryZip("/tmp/test.zip", buildRecoveryZip(result))
    expect(report.ok).toBe(true)
    expect(report.checkedContent).toBe(2)
    expect(report.files).toBe(1)
  })
})
