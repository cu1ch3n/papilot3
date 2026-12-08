import {
  PRESET_QUICK_NOTES,
  QUICK_NOTE_LIMIT,
  PapilotRpcError,
  type CompilerChoice,
  type LatexCompiler,
  type LatexDetectResult,
  type PapilotSettings,
  type PapilotSettingsPatch,
  type QuickNote,
  type SystemRequirements,
} from "@papilot/contracts";
import { checkSystemRequirements, detectLatex, detectPhitex } from "@papilot/latex/installation";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { PapilotSqlite } from "../persistence/PapilotSqlite.ts";

const DEFAULT_QUICK_NOTES: ReadonlyArray<QuickNote> = PRESET_QUICK_NOTES.map((id) => ({ id }));

const DEFAULT_SETTINGS: PapilotSettings = {
  compiler: "latexmk",
  quickNotes: DEFAULT_QUICK_NOTES,
  indirectChanges: false,
};

const SETTINGS_KEY = "papilot_settings";

const isPapilotRpcError = Schema.is(PapilotRpcError);

function parseStoredSettings(raw: string | undefined): PapilotSettings {
  if (!raw) return DEFAULT_SETTINGS;
  try {
    const parsed = JSON.parse(raw) as Partial<PapilotSettings>;
    return {
      compiler: parsed.compiler === "phitex" ? "phitex" : "latexmk",
      quickNotes: Array.isArray(parsed.quickNotes) ? parsed.quickNotes : DEFAULT_QUICK_NOTES,
      indirectChanges: Boolean(parsed.indirectChanges),
    };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

function serializeSettings(settings: PapilotSettings): string {
  return JSON.stringify(settings);
}

function normalizeQuickNotes(notes: ReadonlyArray<QuickNote>): ReadonlyArray<QuickNote> {
  if (notes.length > QUICK_NOTE_LIMIT) {
    throw new PapilotRpcError({
      code: "invalid_input",
      message: `At most ${QUICK_NOTE_LIMIT} quick notes are allowed.`,
    });
  }
  const seen = new Set<string>();
  const result: QuickNote[] = [];
  for (const note of notes) {
    const id = note.id.trim();
    if (!id || seen.has(id)) {
      throw new PapilotRpcError({
        code: "invalid_input",
        message: "Each quick note must have a unique non-empty id.",
      });
    }
    seen.add(id);
    const label = note.label?.trim();
    const instruction = note.instruction?.trim();
    const icon = note.icon?.trim();
    result.push({
      id,
      ...(label ? { label } : {}),
      ...(instruction ? { instruction } : {}),
      ...(icon ? { icon } : {}),
    });
  }
  return result;
}

export class PapilotSettingsService extends Context.Service<
  PapilotSettingsService,
  {
    readonly getSettings: () => Effect.Effect<PapilotSettings, PapilotRpcError>;
    readonly updateSettings: (
      patch: PapilotSettingsPatch,
    ) => Effect.Effect<PapilotSettings, PapilotRpcError>;
    readonly getQuickNotes: () => Effect.Effect<ReadonlyArray<QuickNote>, PapilotRpcError>;
    readonly setQuickNotes: (
      quickNotes: ReadonlyArray<QuickNote>,
    ) => Effect.Effect<ReadonlyArray<QuickNote>, PapilotRpcError>;
    readonly getCompiler: () => Effect.Effect<LatexCompiler, PapilotRpcError>;
    readonly setCompiler: (
      compiler: LatexCompiler,
    ) => Effect.Effect<CompilerChoice, PapilotRpcError>;
    readonly detectLatexInstallation: () => Effect.Effect<LatexDetectResult, PapilotRpcError>;
    readonly getSystemRequirements: () => Effect.Effect<SystemRequirements, PapilotRpcError>;
  }
>()("@papilot/server/services/PapilotSettingsService") {}

const makePapilotSettingsService = Effect.gen(function* () {
  const sql = yield* PapilotSqlite;

  const mapSqlError = (operation: string) => (error: unknown) =>
    new PapilotRpcError({
      code: "internal_error",
      message: `Failed to ${operation}: ${error instanceof Error ? error.message : String(error)}`,
    });

  const readStoredSettings = Effect.fn("PapilotSettingsService.readStored")(function* () {
    const rows = yield* sql<{ readonly data: string }>`
      SELECT data FROM papilot_settings WHERE key = ${SETTINGS_KEY}
    `.pipe(Effect.mapError(mapSqlError("read Papilot settings")));
    return parseStoredSettings(rows[0]?.data);
  });

  const writeStoredSettings = Effect.fn("PapilotSettingsService.writeStored")(function* (
    settings: PapilotSettings,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const data = serializeSettings(settings);
    yield* sql`
      INSERT INTO papilot_settings (key, data, updated_at)
      VALUES (${SETTINGS_KEY}, ${data}, ${now})
      ON CONFLICT(key) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at
    `.pipe(Effect.mapError(mapSqlError("save Papilot settings")));
    return settings;
  });

  const getSettings = Effect.fn("PapilotSettingsService.getSettings")(function* () {
    return yield* readStoredSettings();
  });

  const updateSettings = Effect.fn("PapilotSettingsService.updateSettings")(function* (
    patch: PapilotSettingsPatch,
  ) {
    const current = yield* readStoredSettings();
    const nextQuickNotes =
      patch.quickNotes !== undefined
        ? yield* Effect.try({
            try: () => normalizeQuickNotes(patch.quickNotes!),
            catch: (error) =>
              isPapilotRpcError(error)
                ? error
                : new PapilotRpcError({ code: "invalid_input", message: String(error) }),
          })
        : current.quickNotes;
    const next: PapilotSettings = {
      compiler: patch.compiler ?? current.compiler,
      quickNotes: nextQuickNotes,
      indirectChanges: patch.indirectChanges ?? current.indirectChanges,
    };
    return yield* writeStoredSettings(next);
  });

  const getQuickNotes = Effect.fn("PapilotSettingsService.getQuickNotes")(function* () {
    const settings = yield* readStoredSettings();
    return settings.quickNotes;
  });

  const setQuickNotes = Effect.fn("PapilotSettingsService.setQuickNotes")(function* (
    quickNotes: ReadonlyArray<QuickNote>,
  ) {
    const updated = yield* updateSettings({ quickNotes });
    return updated.quickNotes;
  });

  const getCompiler = Effect.fn("PapilotSettingsService.getCompiler")(function* () {
    const settings = yield* readStoredSettings();
    return settings.compiler;
  });

  const setCompiler = Effect.fn("PapilotSettingsService.setCompiler")(function* (
    compiler: LatexCompiler,
  ) {
    const phitex = yield* Effect.promise(() => detectPhitex());
    if (compiler === "phitex" && !phitex) {
      return yield* new PapilotRpcError({
        code: "unavailable",
        message: "PhiTeX was not found on PATH. Install PhiTeX or choose latexmk.",
      });
    }
    const updated = yield* updateSettings({ compiler });
    return { compiler: updated.compiler, phitex } satisfies CompilerChoice;
  });

  const detectLatexInstallation = Effect.fn("PapilotSettingsService.detectLatex")(function* () {
    const [settings, phitex, installation] = yield* Effect.all([
      readStoredSettings(),
      Effect.promise(() => detectPhitex()),
      Effect.tryPromise({
        try: () => detectLatex(),
        catch: (error) =>
          new PapilotRpcError({
            code: "unavailable",
            message: error instanceof Error ? error.message : String(error),
          }),
      }),
    ]);
    return {
      installation,
      compiler: settings.compiler,
      phitex,
    } satisfies LatexDetectResult;
  });

  const getSystemRequirements = Effect.fn("PapilotSettingsService.systemRequirements")(
    function* () {
      return yield* Effect.tryPromise({
        try: () => checkSystemRequirements(),
        catch: (error) =>
          new PapilotRpcError({
            code: "internal_error",
            message: error instanceof Error ? error.message : String(error),
          }),
      });
    },
  );

  return PapilotSettingsService.of({
    getSettings,
    updateSettings,
    getQuickNotes,
    setQuickNotes,
    getCompiler,
    setCompiler,
    detectLatexInstallation,
    getSystemRequirements,
  });
});

export const layer = Layer.effect(PapilotSettingsService, makePapilotSettingsService);
