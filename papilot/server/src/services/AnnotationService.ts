// @effect-diagnostics nodeBuiltinImport:off cryptoRandomUUID:off -- Uses node:crypto UUIDs for Papilot annotation and batch IDs.
import * as NodeCrypto from "node:crypto";

import {
  canonicalGroup,
  PapilotRpcError,
  type Annotation,
  type AnnotationBatchClearInput,
  type AnnotationBatchResult,
  type AnnotationBatchUndoClearInput,
  type AnnotationCreateInput,
  type AnnotationDeleteInput,
  type AnnotationRegroupInput,
  type AnnotationRestoreInput,
  type AnnotationSetGroupInstructionsInput,
  type AnnotationSetGroupInstructionsResult,
  type AnnotationUpdateInput,
  type AnnotationsListInput,
  type AnnotationsListResult,
} from "@papilot/contracts";
import { isNoteGroup, regroupAnnotation } from "@papilot/latex/notes";
import type { ProjectId, ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { PapilotSqlite } from "../persistence/PapilotSqlite.ts";
import { ManuscriptEvents } from "./ManuscriptEvents.ts";

interface AnnotationRow {
  readonly id: string;
  readonly project_id: string;
  readonly document: string | null;
  readonly build_key: string;
  readonly data: string;
  readonly thread_id: string | null;
  readonly created_at: number;
  readonly updated_at: number;
  readonly deleted_at: number | null;
  readonly deleted_batch: string | null;
}

interface StoredAnnotationData {
  readonly kind?: Annotation["kind"];
  readonly page: number;
  readonly rect: Annotation["rect"];
  readonly rects?: Annotation["rects"];
  readonly comment: string;
  readonly quote: string;
  readonly group?: Annotation["group"];
  readonly groupInstruction?: string;
  readonly stamp?: string;
  readonly context?: ReadonlyArray<string>;
  readonly source: Annotation["source"];
}

function nextId(): string {
  return NodeCrypto.randomUUID();
}

function rowToAnnotation(row: AnnotationRow): Annotation {
  const parsed = JSON.parse(row.data) as StoredAnnotationData;
  return {
    id: row.id,
    projectId: row.project_id as ProjectId,
    key: row.build_key,
    ...(row.document !== null ? { document: row.document } : {}),
    kind: parsed.kind ?? "text",
    page: parsed.page,
    rect: parsed.rect,
    ...(parsed.rects !== undefined ? { rects: parsed.rects } : {}),
    comment: parsed.comment,
    quote: parsed.quote,
    ...(parsed.group !== undefined ? { group: parsed.group } : {}),
    ...(parsed.groupInstruction !== undefined ? { groupInstruction: parsed.groupInstruction } : {}),
    ...(parsed.stamp !== undefined ? { stamp: parsed.stamp } : {}),
    ...(parsed.context !== undefined ? { context: parsed.context } : {}),
    source: parsed.source ?? null,
    ...(row.thread_id !== null ? { threadId: row.thread_id as ThreadId } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.deleted_at !== null ? { deletedAt: row.deleted_at } : {}),
    ...(row.deleted_batch !== null ? { deletedBatch: row.deleted_batch } : {}),
  };
}

function serializeAnnotationData(annotation: Annotation): string {
  const payload: StoredAnnotationData = {
    kind: annotation.kind,
    page: annotation.page,
    rect: annotation.rect,
    ...(annotation.rects !== undefined ? { rects: annotation.rects } : {}),
    comment: annotation.comment,
    quote: annotation.quote,
    ...(annotation.group !== undefined ? { group: annotation.group } : {}),
    ...(annotation.groupInstruction !== undefined
      ? { groupInstruction: annotation.groupInstruction }
      : {}),
    ...(annotation.stamp !== undefined ? { stamp: annotation.stamp } : {}),
    ...(annotation.context !== undefined ? { context: annotation.context } : {}),
    source: annotation.source,
  };
  return JSON.stringify(payload);
}

export class AnnotationService extends Context.Service<
  AnnotationService,
  {
    readonly list: (
      input: AnnotationsListInput,
    ) => Effect.Effect<AnnotationsListResult, PapilotRpcError>;
    readonly create: (input: AnnotationCreateInput) => Effect.Effect<Annotation, PapilotRpcError>;
    readonly update: (input: AnnotationUpdateInput) => Effect.Effect<Annotation, PapilotRpcError>;
    readonly delete: (input: AnnotationDeleteInput) => Effect.Effect<Annotation, PapilotRpcError>;
    readonly restore: (input: AnnotationRestoreInput) => Effect.Effect<Annotation, PapilotRpcError>;
    readonly regroup: (
      input: AnnotationRegroupInput,
    ) => Effect.Effect<AnnotationBatchResult, PapilotRpcError>;
    readonly batchClear: (
      input: AnnotationBatchClearInput,
    ) => Effect.Effect<AnnotationBatchResult, PapilotRpcError>;
    readonly batchUndoClear: (
      input: AnnotationBatchUndoClearInput,
    ) => Effect.Effect<AnnotationBatchResult, PapilotRpcError>;
    readonly getGroupInstructions: (
      projectId: ProjectId,
    ) => Effect.Effect<Record<string, string>, PapilotRpcError>;
    readonly setGroupInstructions: (
      input: AnnotationSetGroupInstructionsInput,
    ) => Effect.Effect<AnnotationSetGroupInstructionsResult, PapilotRpcError>;
    readonly saveAnchorSource: (
      projectId: ProjectId,
      revision: string,
      text: string,
    ) => Effect.Effect<void, PapilotRpcError>;
    readonly getAnchorSource: (
      projectId: ProjectId,
      revision: string,
    ) => Effect.Effect<string | null, PapilotRpcError>;
    readonly deleteForProject: (projectId: ProjectId) => Effect.Effect<void, PapilotRpcError>;
  }
>()("@papilot/server/services/AnnotationService") {}

const makeAnnotationService = Effect.gen(function* () {
  const sql = yield* PapilotSqlite;
  const events = yield* ManuscriptEvents;

  const mapSqlError = (operation: string) => (error: unknown) =>
    new PapilotRpcError({
      code: "internal_error",
      message: `Failed to ${operation}: ${error instanceof Error ? error.message : String(error)}`,
    });

  const getGroupInstructions = Effect.fn("AnnotationService.getGroupInstructions")(function* (
    projectId: ProjectId,
  ) {
    const rows = yield* sql<{
      readonly color_group: string;
      readonly instruction: string;
    }>`
      SELECT color_group, instruction
      FROM annotation_group_instructions
      WHERE project_id = ${projectId}
      ORDER BY color_group ASC
    `.pipe(Effect.mapError(mapSqlError("load group instructions")));
    const result: Record<string, string> = {};
    for (const row of rows) {
      if (row.instruction.trim()) result[row.color_group] = row.instruction;
    }
    return result;
  });

  const listActiveForProject = Effect.fn("AnnotationService.listActiveForProject")(
    function* (projectId: ProjectId, document?: string) {
      const rows =
        document !== undefined
          ? yield* sql<AnnotationRow>`
              SELECT id, project_id, document, build_key, data, thread_id, created_at, updated_at, deleted_at, deleted_batch
              FROM annotations
              WHERE project_id = ${projectId}
                AND deleted_at IS NULL
                AND (document = ${document} OR document IS NULL)
              ORDER BY created_at ASC, rowid ASC
            `
          : yield* sql<AnnotationRow>`
              SELECT id, project_id, document, build_key, data, thread_id, created_at, updated_at, deleted_at, deleted_batch
              FROM annotations
              WHERE project_id = ${projectId}
                AND deleted_at IS NULL
              ORDER BY created_at ASC, rowid ASC
            `;
      return rows.map(rowToAnnotation);
    },
    Effect.mapError(mapSqlError("list annotations")),
  );

  const list = Effect.fn("AnnotationService.list")(function* (input: AnnotationsListInput) {
    const rows = input.includeDeleted
      ? yield* (
          input.document !== undefined
            ? sql<AnnotationRow>`
              SELECT id, project_id, document, build_key, data, thread_id, created_at, updated_at, deleted_at, deleted_batch
              FROM annotations
              WHERE project_id = ${input.projectId}
                AND (document = ${input.document} OR document IS NULL)
              ORDER BY created_at ASC, rowid ASC
            `
            : sql<AnnotationRow>`
              SELECT id, project_id, document, build_key, data, thread_id, created_at, updated_at, deleted_at, deleted_batch
              FROM annotations
              WHERE project_id = ${input.projectId}
              ORDER BY created_at ASC, rowid ASC
            `
        ).pipe(Effect.mapError(mapSqlError("list annotations")))
      : null;

    const [annotations, groupInstructions] = yield* Effect.all([
      rows !== null
        ? Effect.succeed(rows.map(rowToAnnotation))
        : listActiveForProject(input.projectId, input.document),
      getGroupInstructions(input.projectId),
    ]);

    return {
      annotations,
      groupInstructions,
    } satisfies AnnotationsListResult;
  });

  const findRow = Effect.fn("AnnotationService.findRow")(function* (
    projectId: ProjectId,
    annotationId: string,
  ) {
    const rows = yield* sql<AnnotationRow>`
      SELECT id, project_id, document, build_key, data, thread_id, created_at, updated_at, deleted_at, deleted_batch
      FROM annotations
      WHERE id = ${annotationId} AND project_id = ${projectId}
    `.pipe(Effect.mapError(mapSqlError("load annotation")));
    const row = rows[0];
    if (!row) {
      return yield* new PapilotRpcError({
        code: "not_found",
        message: `Annotation '${annotationId}' was not found.`,
      });
    }
    return row;
  });

  const create = Effect.fn("AnnotationService.create")(function* (input: AnnotationCreateInput) {
    if (!Number.isInteger(input.page) || input.page < 0) {
      return yield* new PapilotRpcError({
        code: "invalid_input",
        message: "Annotation page must be a non-negative integer.",
      });
    }
    const now = yield* Clock.currentTimeMillis;
    const id = nextId();
    const normalizedGroup =
      input.group !== undefined && input.group !== null ? canonicalGroup(input.group) : undefined;
    const annotation: Annotation = {
      id,
      projectId: input.projectId,
      key: input.key,
      ...(input.document !== undefined ? { document: input.document } : {}),
      kind: input.kind ?? "text",
      page: input.page,
      rect: input.rect,
      ...(input.rects !== undefined ? { rects: input.rects } : {}),
      comment: input.comment,
      quote: input.quote ?? "",
      ...(normalizedGroup !== undefined ? { group: normalizedGroup } : {}),
      ...(normalizedGroup !== undefined && input.groupInstruction !== undefined
        ? { groupInstruction: input.groupInstruction }
        : {}),
      ...(input.stamp !== undefined ? { stamp: input.stamp } : {}),
      ...(input.context !== undefined ? { context: input.context } : {}),
      source: input.source ?? null,
      createdAt: now,
      updatedAt: now,
    };

    const data = serializeAnnotationData(annotation);
    yield* sql`
      INSERT INTO annotations (id, project_id, document, build_key, data, thread_id, created_at, updated_at, deleted_at, deleted_batch)
      VALUES (${id}, ${input.projectId}, ${input.document ?? null}, ${input.key}, ${data}, ${null}, ${now}, ${now}, ${null}, ${null})
    `.pipe(Effect.mapError(mapSqlError("create annotation")));

    yield* events.publish(input.projectId, {
      type: "annotation_upserted",
      annotation,
    });
    return annotation;
  });

  const update = Effect.fn("AnnotationService.update")(function* (input: AnnotationUpdateInput) {
    const existing = rowToAnnotation(yield* findRow(input.projectId, input.annotationId));
    if (existing.deletedAt !== undefined) {
      return yield* new PapilotRpcError({
        code: "conflict",
        message: "Cannot update a deleted annotation. Restore it first.",
      });
    }

    const now = yield* Clock.currentTimeMillis;
    let next: Annotation = {
      ...existing,
      ...(input.comment !== undefined ? { comment: input.comment } : {}),
      ...(input.rect !== undefined ? { rect: input.rect } : {}),
      ...(input.rects !== undefined ? { rects: input.rects } : {}),
      ...(input.quote !== undefined ? { quote: input.quote } : {}),
      ...(input.source !== undefined ? { source: input.source } : {}),
      updatedAt: now,
    };

    if (input.group !== undefined) {
      const grouped = regroupAnnotation(next, input.group, input.groupInstruction ?? undefined);
      next = { ...grouped, updatedAt: now };
    } else if (input.groupInstruction !== undefined) {
      if (input.groupInstruction === null) {
        const { groupInstruction: _removed, ...rest } = next;
        next = rest;
      } else {
        next = { ...next, groupInstruction: input.groupInstruction };
      }
    }

    if (input.stamp !== undefined) {
      if (input.stamp === null) {
        const { stamp: _removed, ...rest } = next;
        next = rest;
      } else {
        next = { ...next, stamp: input.stamp };
      }
    }

    const data = serializeAnnotationData(next);
    yield* sql`
      UPDATE annotations
      SET data = ${data}, updated_at = ${now}
      WHERE id = ${input.annotationId} AND project_id = ${input.projectId}
    `.pipe(Effect.mapError(mapSqlError("update annotation")));

    yield* events.publish(input.projectId, {
      type: "annotation_upserted",
      annotation: next,
    });
    return next;
  });

  const deleteAnnotation = Effect.fn("AnnotationService.delete")(function* (
    input: AnnotationDeleteInput,
  ) {
    const existing = rowToAnnotation(yield* findRow(input.projectId, input.annotationId));
    const now = yield* Clock.currentTimeMillis;
    const deleted: Annotation = {
      ...existing,
      deletedAt: existing.deletedAt ?? now,
      updatedAt: now,
    };
    yield* sql`
      UPDATE annotations
      SET deleted_at = ${deleted.deletedAt ?? now}, updated_at = ${now}
      WHERE id = ${input.annotationId} AND project_id = ${input.projectId}
    `.pipe(Effect.mapError(mapSqlError("delete annotation")));

    yield* events.publish(input.projectId, {
      type: "annotation_removed",
      annotationId: input.annotationId,
    });
    return deleted;
  });

  const restore = Effect.fn("AnnotationService.restore")(function* (input: AnnotationRestoreInput) {
    const existing = rowToAnnotation(yield* findRow(input.projectId, input.annotationId));
    const now = yield* Clock.currentTimeMillis;
    const { deletedAt: _d, deletedBatch: _b, ...rest } = existing;
    const restored: Annotation = {
      ...rest,
      updatedAt: now,
    };
    yield* sql`
      UPDATE annotations
      SET deleted_at = NULL, deleted_batch = NULL, updated_at = ${now}
      WHERE id = ${input.annotationId} AND project_id = ${input.projectId}
    `.pipe(Effect.mapError(mapSqlError("restore annotation")));

    yield* events.publish(input.projectId, {
      type: "annotation_upserted",
      annotation: restored,
    });
    return restored;
  });

  const regroup = Effect.fn("AnnotationService.regroup")(function* (input: AnnotationRegroupInput) {
    if (input.group !== null && !isNoteGroup(input.group)) {
      return yield* new PapilotRpcError({
        code: "invalid_input",
        message: "Invalid annotation color group.",
      });
    }
    const now = yield* Clock.currentTimeMillis;
    const changed: string[] = [];
    const failed: Array<{ id: string; error: string }> = [];

    for (const id of input.ids) {
      const rows = yield* sql<AnnotationRow>`
        SELECT id, project_id, document, build_key, data, thread_id, created_at, updated_at, deleted_at, deleted_batch
        FROM annotations
        WHERE id = ${id} AND project_id = ${input.projectId} AND deleted_at IS NULL
      `.pipe(Effect.mapError(mapSqlError("load annotation for regroup")));
      const row = rows[0];
      if (!row) {
        failed.push({ id, error: "Annotation not found." });
        continue;
      }
      const existing = rowToAnnotation(row);
      const updated = {
        ...regroupAnnotation(existing, input.group, input.groupInstruction),
        updatedAt: now,
      };
      const data = serializeAnnotationData(updated);
      yield* sql`
        UPDATE annotations
        SET data = ${data}, updated_at = ${now}
        WHERE id = ${id} AND project_id = ${input.projectId}
      `.pipe(Effect.mapError(mapSqlError("regroup annotation")));
      changed.push(id);
    }

    const [annotations, groupInstructions] = yield* Effect.all([
      listActiveForProject(input.projectId),
      getGroupInstructions(input.projectId),
    ]);
    if (changed.length > 0) {
      yield* events.publish(input.projectId, {
        type: "annotations_replaced",
        annotations,
        groupInstructions,
      });
    }
    return {
      changed,
      failed,
      annotations,
    } satisfies AnnotationBatchResult;
  });

  const batchClear = Effect.fn("AnnotationService.batchClear")(function* (
    input: AnnotationBatchClearInput,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const batch = nextId();
    const active = yield* listActiveForProject(input.projectId, input.document);
    const wanted = input.ids !== undefined ? new Set(input.ids) : null;
    const targets = wanted ? active.filter((item) => wanted.has(item.id)) : active;
    const changed: string[] = [];
    const failed: Array<{ id: string; error: string }> = [];

    if (wanted) {
      const present = new Set(targets.map((item) => item.id));
      for (const id of wanted) {
        if (!present.has(id)) failed.push({ id, error: "Annotation not found." });
      }
    }

    for (const target of targets) {
      yield* sql`
        UPDATE annotations
        SET deleted_at = ${now}, deleted_batch = ${batch}, updated_at = ${now}
        WHERE id = ${target.id} AND project_id = ${input.projectId} AND deleted_at IS NULL
      `.pipe(Effect.mapError(mapSqlError("clear annotation")));
      changed.push(target.id);
    }

    const [annotations, groupInstructions] = yield* Effect.all([
      listActiveForProject(input.projectId),
      getGroupInstructions(input.projectId),
    ]);
    if (changed.length > 0) {
      yield* events.publish(input.projectId, {
        type: "annotations_replaced",
        annotations,
        groupInstructions,
      });
    }
    return {
      batch,
      changed,
      failed,
      annotations,
    } satisfies AnnotationBatchResult;
  });

  const batchUndoClear = Effect.fn("AnnotationService.batchUndoClear")(function* (
    input: AnnotationBatchUndoClearInput,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const rows = yield* sql<{ readonly id: string }>`
      SELECT id
      FROM annotations
      WHERE project_id = ${input.projectId} AND deleted_batch = ${input.batch} AND deleted_at IS NOT NULL
      ORDER BY created_at ASC, rowid ASC
    `.pipe(Effect.mapError(mapSqlError("load cleared annotation batch")));

    const restoredIds = rows.map((row) => row.id);
    if (restoredIds.length > 0) {
      yield* sql`
        UPDATE annotations
        SET deleted_at = NULL, deleted_batch = NULL, updated_at = ${now}
        WHERE project_id = ${input.projectId} AND deleted_batch = ${input.batch} AND deleted_at IS NOT NULL
      `.pipe(Effect.mapError(mapSqlError("restore cleared annotation batch")));
    }

    const [annotations, groupInstructions] = yield* Effect.all([
      listActiveForProject(input.projectId),
      getGroupInstructions(input.projectId),
    ]);
    if (restoredIds.length > 0) {
      yield* events.publish(input.projectId, {
        type: "annotations_replaced",
        annotations,
        groupInstructions,
      });
    }
    return {
      batch: input.batch,
      changed: restoredIds,
      restoredIds,
      failed: [],
      annotations,
    } satisfies AnnotationBatchResult;
  });

  const setGroupInstructions = Effect.fn("AnnotationService.setGroupInstructions")(function* (
    input: AnnotationSetGroupInstructionsInput,
  ) {
    const now = yield* Clock.currentTimeMillis;
    for (const [key, value] of Object.entries(input.instructions)) {
      if (!isNoteGroup(key)) {
        return yield* new PapilotRpcError({
          code: "invalid_input",
          message: `Unknown annotation color group '${key}'.`,
        });
      }
      const group = canonicalGroup(key);
      const trimmed = value?.trim() ?? "";
      if (!trimmed) {
        yield* sql`
          DELETE FROM annotation_group_instructions
          WHERE project_id = ${input.projectId} AND color_group = ${group}
        `.pipe(Effect.mapError(mapSqlError("delete group instruction")));
      } else {
        yield* sql`
          INSERT INTO annotation_group_instructions (project_id, color_group, instruction, updated_at)
          VALUES (${input.projectId}, ${group}, ${trimmed}, ${now})
          ON CONFLICT(project_id, color_group) DO UPDATE
          SET instruction = excluded.instruction, updated_at = excluded.updated_at
        `.pipe(Effect.mapError(mapSqlError("save group instruction")));
      }
    }

    const [annotations, groupInstructions] = yield* Effect.all([
      listActiveForProject(input.projectId),
      getGroupInstructions(input.projectId),
    ]);
    yield* events.publish(input.projectId, {
      type: "annotations_replaced",
      annotations,
      groupInstructions,
    });
    return { groupInstructions } satisfies AnnotationSetGroupInstructionsResult;
  });

  const saveAnchorSource = Effect.fn("AnnotationService.saveAnchorSource")(function* (
    projectId: ProjectId,
    revision: string,
    text: string,
  ) {
    yield* sql`
      INSERT INTO anchor_sources (project_id, revision, text)
      VALUES (${projectId}, ${revision}, ${text})
      ON CONFLICT(project_id, revision) DO NOTHING
    `.pipe(Effect.mapError(mapSqlError("save anchor source")));
  });

  const getAnchorSource = Effect.fn("AnnotationService.getAnchorSource")(function* (
    projectId: ProjectId,
    revision: string,
  ) {
    const rows = yield* sql<{ readonly text: string }>`
      SELECT text FROM anchor_sources WHERE project_id = ${projectId} AND revision = ${revision}
    `.pipe(Effect.mapError(mapSqlError("load anchor source")));
    return rows[0]?.text ?? null;
  });

  const deleteForProject = Effect.fn("AnnotationService.deleteForProject")(
    function* (projectId: ProjectId) {
      yield* sql`DELETE FROM annotations WHERE project_id = ${projectId}`;
      yield* sql`DELETE FROM annotation_group_instructions WHERE project_id = ${projectId}`;
      yield* sql`DELETE FROM anchor_sources WHERE project_id = ${projectId}`;
    },
    Effect.mapError(mapSqlError("delete project annotation data")),
  );

  return AnnotationService.of({
    list,
    create,
    update,
    delete: deleteAnnotation,
    restore,
    regroup,
    batchClear,
    batchUndoClear,
    getGroupInstructions,
    setGroupInstructions,
    saveAnchorSource,
    getAnchorSource,
    deleteForProject,
  });
});

export const layer = Layer.effect(AnnotationService, makeAnnotationService);
