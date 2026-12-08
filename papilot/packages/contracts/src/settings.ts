import * as Schema from "effect/Schema";

import { QuickNote } from "./annotations.ts";
import { LatexCompiler } from "./paper.ts";

export const PapilotSettings = Schema.Struct({
  compiler: LatexCompiler,
  quickNotes: Schema.Array(QuickNote),
  indirectChanges: Schema.Boolean,
});
export type PapilotSettings = typeof PapilotSettings.Type;

export const PapilotSettingsPatch = Schema.Struct({
  compiler: Schema.optionalKey(LatexCompiler),
  quickNotes: Schema.optionalKey(Schema.Array(QuickNote)),
  indirectChanges: Schema.optionalKey(Schema.Boolean),
});
export type PapilotSettingsPatch = typeof PapilotSettingsPatch.Type;

export const PapilotSetCompilerInput = Schema.Struct({
  compiler: LatexCompiler,
});
export type PapilotSetCompilerInput = typeof PapilotSetCompilerInput.Type;

export const PapilotSetQuickNotesInput = Schema.Struct({
  quickNotes: Schema.Array(QuickNote),
});
export type PapilotSetQuickNotesInput = typeof PapilotSetQuickNotesInput.Type;
