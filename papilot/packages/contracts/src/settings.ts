import * as Schema from "effect/Schema";

import { QuickNote } from "./annotations.ts";

export const PapilotSettings = Schema.Struct({
  quickNotes: Schema.Array(QuickNote),
  indirectChanges: Schema.Boolean,
});
export type PapilotSettings = typeof PapilotSettings.Type;

export const PapilotSettingsPatch = Schema.Struct({
  quickNotes: Schema.optionalKey(Schema.Array(QuickNote)),
  indirectChanges: Schema.optionalKey(Schema.Boolean),
});
export type PapilotSettingsPatch = typeof PapilotSettingsPatch.Type;

export const PapilotSetQuickNotesInput = Schema.Struct({
  quickNotes: Schema.Array(QuickNote),
});
export type PapilotSetQuickNotesInput = typeof PapilotSetQuickNotesInput.Type;
