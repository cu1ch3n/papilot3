import { MutationAbortedError, NotFoundError, type OverleafHttp } from "./http.ts";
import type { OverleafSocket } from "./socket.ts";
import type { EntitySyncMode } from "./types.ts";

interface BoundEntityGateFields {
  readOnly: boolean;
  entityBound: boolean;
  entityKind: "doc" | "file" | "folder";
  classifiedMode: EntitySyncMode;
  operationalSkipped: boolean;
  localOutput: boolean;
}

export type RemoteMutationGateInput =
  | (BoundEntityGateFields & {
      action: "delete";
      source: "live" | "cold";
      observedMissingCount?: number | undefined;
      legacyMigration?: boolean | undefined;
      idBaseAtSamePath?: boolean | undefined;
      remoteMatchesBase?: boolean | undefined;
    })
  | (BoundEntityGateFields & { action: "flush" })
  | (BoundEntityGateFields & { action: "overwrite" })
  | (BoundEntityGateFields & { action: "move" })
  | {
      action: "create";
      readOnly: boolean;
      classifiedMode: EntitySyncMode;
      localOutput: boolean;
    }
  | {
      action: "create-folder";
      readOnly: boolean;
      classifiedMode: EntitySyncMode;
      localOutput: boolean;
    };

/**
 * Single authorization gate for every remote-mutating Overleaf operation
 * (DELETE doc/file, OT flush/retry, upload/create/overwrite, create folder, move/rename).
 * Automatic remote folder deletion is intentionally unsupported.
 */
export function canMutateRemote(input: RemoteMutationGateInput): boolean {
  if (input.readOnly) return false;
  if (input.action === "create" || input.action === "create-folder") {
    return input.classifiedMode === "sync" && !input.localOutput;
  }
  if (!input.entityBound || input.entityKind === "folder") return false;
  if (input.classifiedMode !== "sync" || input.operationalSkipped || input.localOutput) {
    return false;
  }
  if (input.action === "delete") {
    if (input.source === "live") {
      return (input.observedMissingCount ?? 0) >= 2;
    }
    return (
      !input.legacyMigration && Boolean(input.idBaseAtSamePath) && Boolean(input.remoteMatchesBase)
    );
  }
  return true;
}

export interface UploadResult {
  success: boolean;
  entity_id?: string;
  entity_type?: "doc" | "file";
  hash?: string;
}

export interface SendTimeIgnoreChecks {
  /** Synchronously evaluates built-in ignores, sticky exclusions, local-output, and sync ignore hooks. */
  isPathAllowedSync(path: string, kind: "doc" | "file" | "folder", entityId?: string): boolean;
  /** Fresh async ignore check run right before an HTTP mutation after all prior awaits. */
  isPathIgnoredAsync(path: string): Promise<boolean>;
}

/**
 * Sole internal transport boundary permitted to execute mutating Overleaf HTTP and Socket.IO requests.
 * Not exported from `src/index.ts`. Enforces `canMutateRemote()` and fresh send-time ignore checks
 * right before every socket or HTTP send.
 */
export class RemoteMutator {
  private readonly overleafId: string;
  private readonly getHttp: () => OverleafHttp | null;
  private readonly getSocket: () => OverleafSocket | null;
  private readonly checks: SendTimeIgnoreChecks;

  constructor(
    overleafId: string,
    getHttp: () => OverleafHttp | null,
    getSocket: () => OverleafSocket | null,
    checks: SendTimeIgnoreChecks,
  ) {
    this.overleafId = overleafId;
    this.getHttp = getHttp;
    this.getSocket = getSocket;
    this.checks = checks;
  }

  applyOtUpdate(
    docId: string,
    sourcePath: string,
    update: Record<string, unknown>,
    gate: Extract<RemoteMutationGateInput, { action: "flush" }>,
  ): Promise<unknown[]> | null {
    if (!canMutateRemote(gate)) return null;
    if (!this.checks.isPathAllowedSync(sourcePath, "doc", docId)) return null;
    const socket = this.getSocket();
    if (!socket) return null;
    return socket.call("applyOtUpdate", docId, update);
  }

  private async guardedJson<T>(
    gate: RemoteMutationGateInput,
    paths: readonly string[],
    authorize: () => boolean,
    urlPath: string,
    options: Omit<NonNullable<Parameters<OverleafHttp["json"]>[1]>, "authorize">,
  ): Promise<T | null> {
    if (!canMutateRemote(gate)) return null;
    for (const p of paths) {
      if (await this.checks.isPathIgnoredAsync(p)) return null;
    }
    if (!authorize()) return null;
    const http = this.getHttp();
    if (!http) return null;
    try {
      return await http.json<T>(urlPath, { ...options, authorize });
    } catch (error) {
      if (error instanceof MutationAbortedError) return null;
      throw error;
    }
  }

  uploadFile(
    folderId: string,
    filePath: string,
    name: string,
    data: Buffer,
    gate: Extract<RemoteMutationGateInput, { action: "create" | "overwrite" }>,
    entityId?: string,
  ): Promise<UploadResult | null> {
    return this.guardedJson<UploadResult>(
      gate,
      [filePath],
      () => this.checks.isPathAllowedSync(filePath, "file", entityId),
      `/Project/${this.overleafId}/upload?folder_id=${folderId}`,
      {
        method: "POST",
        entity: true,
        body: { form: { name }, file: { field: "qqfile", name, data } },
        limit: 1024 * 1024,
      },
    );
  }

  createFolder(
    parentFolderId: string,
    folderPath: string,
    name: string,
    gate: Extract<RemoteMutationGateInput, { action: "create-folder" }>,
  ): Promise<{ _id: string } | null> {
    return this.guardedJson<{ _id: string }>(
      gate,
      [folderPath],
      () => this.checks.isPathAllowedSync(folderPath, "folder"),
      `/project/${this.overleafId}/folder`,
      { method: "POST", entity: true, body: { json: { name, parent_folder_id: parentFolderId } } },
    );
  }

  private async relocateEntity(
    kind: "doc" | "file",
    id: string,
    fromPath: string,
    toPath: string,
    op: "move" | "rename",
    payload: Record<string, string>,
    gate: Extract<RemoteMutationGateInput, { action: "move" }>,
  ): Promise<boolean> {
    return (
      (await this.guardedJson(
        gate,
        [fromPath, toPath],
        () =>
          this.checks.isPathAllowedSync(fromPath, kind, id) &&
          this.checks.isPathAllowedSync(toPath, kind, id),
        `/project/${this.overleafId}/${kind}/${id}/${op}`,
        { method: "POST", entity: true, body: { json: payload } },
      )) !== null
    );
  }

  moveEntity(
    kind: "doc" | "file",
    id: string,
    fromPath: string,
    toPath: string,
    folderId: string,
    gate: Extract<RemoteMutationGateInput, { action: "move" }>,
  ): Promise<boolean> {
    return this.relocateEntity(kind, id, fromPath, toPath, "move", { folder_id: folderId }, gate);
  }

  renameEntity(
    kind: "doc" | "file",
    id: string,
    fromPath: string,
    toPath: string,
    name: string,
    gate: Extract<RemoteMutationGateInput, { action: "move" }>,
  ): Promise<boolean> {
    return this.relocateEntity(kind, id, fromPath, toPath, "rename", { name }, gate);
  }

  async deleteEntity(
    kind: "doc" | "file",
    id: string,
    sourcePath: string,
    gate: Extract<RemoteMutationGateInput, { action: "delete" }>,
  ): Promise<boolean> {
    try {
      return (
        (await this.guardedJson(
          gate,
          [sourcePath],
          () => this.checks.isPathAllowedSync(sourcePath, kind, id),
          `/project/${this.overleafId}/${kind}/${id}`,
          { method: "DELETE", entity: true },
        )) !== null
      );
    } catch (error) {
      if (!(error instanceof NotFoundError)) throw error;
      return true;
    }
  }
}
