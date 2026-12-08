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
  | {
      action: "delete-folder";
      readOnly: boolean;
      entityBound: boolean;
      entityKind: "doc" | "file" | "folder";
      classifiedMode: EntitySyncMode;
      localFolderExists: boolean;
      hasRemainingRemoteChildren: boolean;
      hasRemainingRemoteSubfolders: boolean;
      deletedSyncedChildByUs: boolean;
      freshRemoteStateVerified: boolean;
      pendingRemoteTreeEvents: number;
    }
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
 * (DELETE doc/file, DELETE folder, OT flush, upload/create/overwrite, move/rename).
 * Returns true only with positive evidence.
 */
export function canMutateRemote(input: RemoteMutationGateInput): boolean {
  if (input.readOnly) return false;
  if (input.action === "delete-folder") {
    return (
      input.entityBound &&
      input.entityKind === "folder" &&
      input.classifiedMode === "sync" &&
      !input.localFolderExists &&
      !input.hasRemainingRemoteChildren &&
      !input.hasRemainingRemoteSubfolders &&
      input.deletedSyncedChildByUs &&
      input.freshRemoteStateVerified &&
      input.pendingRemoteTreeEvents === 0
    );
  }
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

/**
 * Sole transport boundary in `@papilot/overleaf` permitted to execute mutating
 * Overleaf HTTP and Socket.IO requests. Every method enforces `canMutateRemote()`.
 */
export class RemoteMutator {
  private readonly overleafId: string;
  private readonly getHttp: () => OverleafHttp | null;
  private readonly getSocket: () => OverleafSocket | null;

  constructor(
    overleafId: string,
    getHttp: () => OverleafHttp | null,
    getSocket: () => OverleafSocket | null,
  ) {
    this.overleafId = overleafId;
    this.getHttp = getHttp;
    this.getSocket = getSocket;
  }

  applyOtUpdate(
    docId: string,
    update: Record<string, unknown>,
    gate: Extract<RemoteMutationGateInput, { action: "flush" }>,
  ): Promise<unknown[]> | null {
    if (!canMutateRemote(gate)) return null;
    const socket = this.getSocket();
    if (!socket) return null;
    return socket.call("applyOtUpdate", docId, update);
  }

  async uploadFile(
    folderId: string,
    name: string,
    data: Buffer,
    gate: Extract<RemoteMutationGateInput, { action: "create" | "overwrite" }>,
  ): Promise<UploadResult | null> {
    if (!canMutateRemote(gate)) return null;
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
    name: string,
    gate: Extract<RemoteMutationGateInput, { action: "create-folder" }>,
  ): Promise<{ _id: string } | null> {
    if (!canMutateRemote(gate)) return null;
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
    folderId: string,
    gate: Extract<RemoteMutationGateInput, { action: "move" }>,
  ): Promise<boolean> {
    if (!canMutateRemote(gate)) return false;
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
    name: string,
    gate: Extract<RemoteMutationGateInput, { action: "move" }>,
  ): Promise<boolean> {
    if (!canMutateRemote(gate)) return false;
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
    gate: Extract<RemoteMutationGateInput, { action: "delete" }>,
  ): Promise<boolean> {
    if (!canMutateRemote(gate)) return false;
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

  async deleteFolder(
    folderId: string,
    gate: Extract<RemoteMutationGateInput, { action: "delete-folder" }>,
  ): Promise<boolean> {
    if (!canMutateRemote(gate)) return false;
    const http = this.getHttp();
    if (!http) return false;
    await http.json(`/project/${this.overleafId}/folder/${folderId}`, {
      method: "DELETE",
      entity: true,
    });
    return true;
  }
}
