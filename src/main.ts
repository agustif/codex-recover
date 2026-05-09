#!/usr/bin/env bun
import { BunRuntime } from "@effect/platform-bun"
import { program } from "./app.ts"

BunRuntime.runMain(program)
