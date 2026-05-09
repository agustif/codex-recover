import { describe, expect, test } from "bun:test"
import {
  detectShellMutationIntents,
  detectShellRead,
  extractCommandOutput,
  extractShellWrites,
  isSuccessfulCommandOutput,
  parseExecCommandInput
} from "../src/shell-parser.ts"

describe("shell parser", () => {
  test("extracts exact heredoc writes", () => {
    const writes = extractShellWrites(
      `cat > src/generated.ts <<'EOF'
export const generated = true
EOF`,
      "/repo"
    )

    expect(writes).toEqual([
      {
        kind: "write",
        path: "/repo/src/generated.ts",
        content: "export const generated = true\n",
        command: `cat > src/generated.ts <<'EOF'
export const generated = true
EOF`
      }
    ])
  })

  test("extracts append heredocs from tee -a", () => {
    const writes = extractShellWrites(
      `tee -a notes.txt <<EOF
later
EOF`,
      "/repo"
    )

    expect(writes[0]?.kind).toBe("append")
    expect(writes[0]?.path).toBe("/repo/notes.txt")
    expect(writes[0]?.content).toBe("later\n")
  })

  test("detects full and partial file reads", () => {
    expect(detectShellRead("cat src/a.ts", "/repo")).toMatchObject({
      kind: "exact_read",
      path: "/repo/src/a.ts"
    })
    expect(detectShellRead("sed -n '1,20p' src/a.ts", "/repo")).toMatchObject({
      kind: "partial_read",
      path: "/repo/src/a.ts"
    })
  })

  test("strips exec wrapper output and detects truncation", () => {
    const parsed = extractCommandOutput(`Chunk ID: abc
Wall time: 0.1 seconds
Process exited with code 0
Original token count: 10
Output:
hello
`)

    expect(parsed).toEqual({
      output: "hello\n",
      exitCode: 0,
      truncated: false
    })

    expect(extractCommandOutput("Output:\nTotal output lines: 100\n\nabc").truncated).toBe(true)
  })

  test("parses shell tool call input variants", () => {
    expect(parseExecCommandInput(JSON.stringify({ cmd: "cat a.ts", workdir: "/repo" }), "/fallback")).toEqual({
      cmd: "cat a.ts",
      workdir: "/repo"
    })
    expect(parseExecCommandInput(JSON.stringify({ command: "cat b.ts", cwd: "/repo2" }), "/fallback")).toEqual({
      cmd: "cat b.ts",
      workdir: "/repo2"
    })
    expect(parseExecCommandInput(JSON.stringify({ command: ["bash", "-lc", "cat c.ts"] }), "/fallback")).toEqual({
      cmd: "cat c.ts",
      workdir: "/fallback"
    })
  })

  test("parses current and JSON exit-code shapes conservatively", () => {
    expect(extractCommandOutput("Exit code: 1\nOutput:\nno match\n")).toMatchObject({
      output: "no match\n",
      exitCode: 1
    })
    expect(extractCommandOutput(JSON.stringify({ output: "done\n", metadata: { exit_code: 0 } }))).toEqual({
      output: "done\n",
      exitCode: 0,
      truncated: false
    })
    expect(isSuccessfulCommandOutput(undefined)).toBe(false)
    expect(isSuccessfulCommandOutput("Exit code: 1\nOutput:\nno match\n")).toBe(false)
  })

  test("detects opaque shell mutation intents without claiming bytes", () => {
    expect(detectShellMutationIntents("sed -i 's/old/new/' src/a.ts", "/repo")[0]).toMatchObject({
      operation: "in_place_edit",
      path: "/repo/src/a.ts"
    })
    expect(detectShellMutationIntents("mv src/a.ts src/b.ts", "/repo")[0]).toMatchObject({
      operation: "move",
      path: "/repo/src/b.ts",
      relatedPath: "/repo/src/a.ts"
    })
    expect(detectShellMutationIntents("perl -0pi -e 's/old/new/' src/a.ts", "/repo")[0]).toMatchObject({
      operation: "in_place_edit",
      path: "/repo/src/a.ts"
    })
    expect(detectShellMutationIntents("node -e \"require('fs').writeFileSync('x', 'y')\"", "/repo")[0]).toMatchObject({
      operation: "opaque_command",
      path: "(shell)"
    })
  })
})
