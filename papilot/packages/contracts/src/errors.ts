import * as Schema from "effect/Schema";

export const PapilotErrorCode = Schema.Literals([
  "not_found",
  "invalid_input",
  "conflict",
  "build_failed",
  "unavailable",
  "internal_error",
]);
export type PapilotErrorCode = typeof PapilotErrorCode.Type;

export class PapilotRpcError extends Schema.TaggedError<PapilotRpcError>()("PapilotRpcError", {
  code: PapilotErrorCode,
  message: Schema.String,
  details: Schema.optionalKey(Schema.Array(Schema.String)),
}) {}
