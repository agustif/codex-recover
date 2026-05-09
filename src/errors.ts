import { Data } from "effect"

export class CliError extends Data.TaggedError("CliError")<{
  readonly message: string
  readonly cause?: unknown
}> {}

export class StoreError extends Data.TaggedError("StoreError")<{
  readonly message: string
  readonly path?: string
  readonly cause?: unknown
}> {}

export class DecodeError extends Data.TaggedError("DecodeError")<{
  readonly message: string
  readonly path?: string
  readonly lineNumber?: number
  readonly cause?: unknown
}> {}

export class ZipError extends Data.TaggedError("ZipError")<{
  readonly message: string
  readonly path?: string
  readonly cause?: unknown
}> {}

export type RecoverError = CliError | StoreError | DecodeError | ZipError
