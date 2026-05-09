import { describe, expect, test } from "bun:test"
import { applyUpdatePatch, parseApplyPatch } from "../src/patch.ts"

describe("Codex apply_patch parsing", () => {
  test("recovers exact Add File content", () => {
    const parsed = parseApplyPatch(`*** Begin Patch
*** Add File: src/example.ts
+export const value = 1
+
*** End Patch
`)

    expect(parsed.ok).toBe(true)
    if (parsed.ok) {
      expect(parsed.document.operations).toEqual([
        {
          kind: "add",
          path: "src/example.ts",
          content: "export const value = 1\n\n"
        }
      ])
    }
  })

  test("replays simple Update File hunks against known content", () => {
    const result = applyUpdatePatch(
      "one\ntwo\nthree\n",
      `*** Update File: note.txt
@@
 one
-two
+TWO
 three
`
    )

    expect(result).toEqual({
      ok: true,
      content: "one\nTWO\nthree\n"
    })
  })

  test("replays hunkless Codex Update File change blocks", () => {
    const result = applyUpdatePatch(
      "alpha\nbeta\ngamma\n",
      `*** Update File: note.txt
 alpha
-beta
+BETA
 gamma
`
    )

    expect(result).toEqual({
      ok: true,
      content: "alpha\nBETA\ngamma\n"
    })
  })

  test("rejects update patches with no replayable hunks", () => {
    const result = applyUpdatePatch(
      "alpha\n",
      `*** Update File: note.txt
*** Move to: renamed.txt
`
    )

    expect(result).toEqual({
      ok: false,
      message: "update patch had no replayable hunks"
    })
  })
})
