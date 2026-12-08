import { NotFoundError, type OverleafHttp } from "./http.ts";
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

  async uploadFile(
    folderId: string,
    filePath: string,
    name: string,
    data: Buffer,
    gate: Extract<RemoteMutationGateInput, { action: "create" | "overwrite" }>,
    entityId?: string,
  ): Promise<UploadResult | null> {
    if (!canMutateRemote(gate)) return null;
    if (await this.checks.isPathIgnoredAsync(filePath)) return null;
    if (!this.checks.isPathAllowedSync(filePath, "file", entityId)) return null;
    const http = this.getHttp();
    if (!http) return null;
    return http.json<UploadResult>(`/Project/${this.overleafId}/upload?folder_id=${folderId}`, {
      method: "POST",
      entity: true,
      body: {
        form: { name },
        file: { field: "qqfile", name, data },
      },
      limit: 1024 * 1024,
    });
  }

  async createFolder(
    parentFolderId: string,
    folderPath: string,
    name: string,
    gate: Extract<RemoteMutationGateInput, { action: "create-folder" }>,
  ): Promise<{ _id: string } | null> {
    if (!canMutateRemote(gate)) return null;
    if (await this.checks.isPathIgnoredAsync(folderPath)) return null;
    if (!this.checks.isPathAllowedSync(folderPath, "folder")) return null;
    const http = this.getHttp();
    if (!http) return null;
    return http.json<{ _id: string }>(`/project/${this.overleafId}/folder`, {
      method: "POST",
      entity: true,
      body: { json: { name, parent_folder_id: parentFolderId } },
    });
  }

  async moveEntity(
    kind: "doc" | "file",
    id: string,
    fromPath: string,
    toPath: string,
    folderId: string,
    gate: Extract<RemoteMutationGateInput, { action: "move" }>,
  ): Promise<boolean> {
    if (!canMutateRemote(gate)) return false;
    if (await this.checks.isPathIgnoredAsync(fromPath)) return false;
    if (await this.checks.isPathIgnoredAsync(toPath)) return false;
    if (!this.checks.isPathAllowedSync(fromPath, kind, id)) return false;
    if (!this.checks.isPathAllowedSync(toPath, kind, id)) return false;
    const http = this.getHttp();
    if (!http) return false;
    await http.json(`/project/${this.overleafId}/${kind}/${id}/move`, {
      method: "POST",
      entity: true,
      body: { json: { folder_id: folderId } },
    });
    return true;
  }

  async renameEntity(
    kind: "doc" | "file",
    id: string,
    fromPath: string,
    toPath: string,
    name: string,
    gate: Extract<RemoteMutationGateInput, { action: "move" }>,
  ): Promise<boolean> {
    if (!canMutateRemote(gate)) return false;
    if (await this.checks.isPathIgnoredAsync(fromPath)) return false;
    if (await this.checks.isPathIgnoredAsync(toPath)) return false;
    if (!this.checks.isPathAllowedSync(fromPath, kind, id)) return false;
    if (!this.checks.isPathAllowedSync(toPath, kind, id)) return false;
    const http = this.getHttp();
    if (!http) return false;
    await http.json(`/project/${this.overleafId}/${kind}/${id}/rename`, {
      method: "POST",
      entity: true,
      body: { json: { name } },
    });
    return true;
  }

  async deleteEntity(
    kind: "doc" | "file",
    id: string,
    sourcePath: string,
    gate: Extract<RemoteMutationGateInput, { action: "delete" }>,
  ): Promise<boolean> {
    if (!canMutateRemote(gate)) return false;
    if (await this.checks.isPathIgnoredAsync(sourcePath)) return false;
    if (!this.checks.isPathAllowedSync(sourcePath, kind, id)) return false;
    const http = this.getHttp();
    if (!http) return false;
    try {
      await http.json(`/project/${this.overleafId}/${kind}/${id}`, {
        method: "DELETE",
        entity: true,
      });
    } catch (error) {
      if (!(error instanceof NotFoundError)) throw error;
    }
    return true;
  }
}
