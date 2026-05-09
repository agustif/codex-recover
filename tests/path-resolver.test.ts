import { describe, expect, test } from "bun:test"
import { matchesPathFilters, resolveRecoveredPath, stripShellQuotes } from "../src/path-resolver.ts"

describe("path resolver", () => {
  test("normalizes quoted relative paths against cwd", () => {
    expect(stripShellQuotes("'src/a.ts'")).toBe("src/a.ts")
    expect(resolveRecoveredPath("'src/a.ts'", "/repo")).toBe("/repo/src/a.ts")
  })

  test("matches simple and glob path filters", () => {
    expect(matchesPathFilters("/repo/src/a.ts", ["src/a.ts"])).toBe(true)
    expect(matchesPathFilters("/repo/src/a.ts", ["/repo/src/*.ts"])).toBe(true)
    expect(matchesPathFilters("/repo/src/a.ts", ["docs"])).toBe(false)
  })
})
