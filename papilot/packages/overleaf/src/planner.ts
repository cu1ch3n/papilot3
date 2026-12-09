import { ignored, localOnly, unsafeName } from "./files.ts";
import type { EntitySyncMode, ExcludedEntity, PendingMove, SkipReason } from "./types.ts";

export interface PlanEntity {
  id: string;
  kind: "doc" | "file" | "folder";
  path: string;
  fromPath?: string | undefined;
}

export interface PlanLocal {
  exists: boolean;
  linked: boolean;
  matchesRemote?: boolean | undefined;
  changedFromBase?: boolean | undefined;
  remoteChangedFromBase?: boolean | undefined;
  hardlinkDuplicate?: boolean | undefined;
}

export interface PlanRemote {
  present: boolean;
  caseCollision?: boolean | undefined;
}

export interface PlanJournal {
  hasBaseAtPath: boolean;
  excluded?: ExcludedEntity | undefined;
  excludedSamePath?: boolean | undefined;
  remoteDeleted?: boolean | undefined;
  pendingMove?: PendingMove | undefined;
}

export interface PlanRules {
  windows: boolean;
  gitIgnored: boolean;
  texStemsLower: ReadonlySet<string>;
  allPathsLower?: ReadonlySet<string> | undefined;
  uploadBbl?: boolean | undefined;
  hasLinkChoice?: boolean | undefined;
  explicitRelease?: boolean | undefined;
}

export type PlanAction =
  | {
      kind: "skip";
      mode: Exclude<EntitySyncMode, "sync">;
      reason: SkipReason;
      sticky?: boolean | undefined;
    }
  | {
      kind: "remote-deleted";
      reason: "remote-deleted" | "local-output" | "git-ignored" | "linked" | "excluded";
      recordStickyRemoteDeleted: boolean;
    }
  | {
      kind: "conflict";
      reason: "local-collision" | "diverged" | "interrupted-move";
      mode: "skip-local-owned" | "sync";
    }
  | { kind: "sync"; rebinding: boolean; backupBeforeOverwrite: boolean };

export function isLocalOutputPath(
  file: string,
  rules: Pick<PlanRules, "texStemsLower" | "allPathsLower" | "uploadBbl">,
): boolean {
  return localOnly(file, (sibling) => Boolean(rules.allPathsLower?.has(sibling.toLowerCase())), {
    texStems: rules.texStemsLower,
    uploadBbl: rules.uploadBbl,
  });
}

/** Pure, synchronous planner shared by cold reconcile, live events, and retries. */
export function plan(
  entity: PlanEntity,
  local: PlanLocal,
  remote: PlanRemote,
  journal: PlanJournal,
  rules: PlanRules,
): PlanAction {
  if (entity.path === "" && entity.kind === "folder") {
    return { kind: "sync", rebinding: false, backupBeforeOverwrite: false };
  }
  if (unsafeName(entity.path, rules.windows) || ignored(entity.path) || remote.caseCollision) {
    return { kind: "skip", mode: "skip-remote-only", reason: "unsafe" };
  }

  const isLocalOutput = entity.kind !== "folder" && isLocalOutputPath(entity.path, rules);
  const isRemoteDeleted = Boolean(
    journal.remoteDeleted || journal.excluded?.reason === "remote-deleted",
  );
  const reversibleLifted = Boolean(
    rules.explicitRelease ||
    (journal.excluded &&
      journal.excludedSamePath &&
      !journal.excluded.sticky &&
      ((journal.excluded.reason === "git-ignored" && !rules.gitIgnored) ||
        (journal.excluded.reason === "linked" && !local.linked))),
  );

  if (!remote.present) {
    if (local.linked)
      return { kind: "remote-deleted", reason: "linked", recordStickyRemoteDeleted: false };
    if (rules.gitIgnored)
      return { kind: "remote-deleted", reason: "git-ignored", recordStickyRemoteDeleted: false };
    if (isLocalOutput)
      return { kind: "remote-deleted", reason: "local-output", recordStickyRemoteDeleted: false };
    if (journal.excluded && !isRemoteDeleted) {
      return { kind: "remote-deleted", reason: "excluded", recordStickyRemoteDeleted: false };
    }
    return {
      kind: "remote-deleted",
      reason: "remote-deleted",
      recordStickyRemoteDeleted: entity.kind !== "folder",
    };
  }

  if (local.linked) return { kind: "skip", mode: "skip-local-owned", reason: "linked" };
  if (entity.kind === "folder") {
    if (journal.excluded && !reversibleLifted) {
      return {
        kind: "skip",
        mode: journal.excluded.mode,
        reason: journal.excluded.reason ?? "legacy",
        sticky: journal.excluded.sticky,
      };
    }
    return { kind: "sync", rebinding: false, backupBeforeOverwrite: false };
  }

  const skipMode = (
    fallback: Exclude<EntitySyncMode, "sync"> = "skip-remote-only",
  ): Exclude<EntitySyncMode, "sync"> => (local.exists ? "skip-local-owned" : fallback);

  if (isLocalOutput) return { kind: "skip", mode: skipMode(), reason: "local-output" };
  if (rules.gitIgnored) return { kind: "skip", mode: skipMode(), reason: "git-ignored" };
  if (isRemoteDeleted && !rules.explicitRelease) {
    return { kind: "skip", mode: skipMode(), reason: "remote-deleted", sticky: true };
  }
  if (journal.excluded && !reversibleLifted) {
    return {
      kind: "skip",
      mode: skipMode(journal.excluded.mode),
      reason: journal.excluded.reason ?? "legacy",
      sticky: Boolean(journal.excluded.sticky || entity.fromPath),
    };
  }
  if (local.hardlinkDuplicate && !journal.pendingMove) {
    return { kind: "conflict", reason: "interrupted-move", mode: "skip-local-owned" };
  }

  const hasIntent = Boolean(
    journal.pendingMove &&
    journal.pendingMove.id === entity.id &&
    journal.pendingMove.to.toLowerCase() === entity.path.toLowerCase(),
  );
  const rebinding = Boolean(reversibleLifted && journal.excluded);
  if (
    local.exists &&
    !journal.hasBaseAtPath &&
    !hasIntent &&
    !rules.hasLinkChoice &&
    !local.matchesRemote &&
    !rebinding
  ) {
    return { kind: "conflict", reason: "local-collision", mode: "skip-local-owned" };
  }
  if (
    local.exists &&
    !local.matchesRemote &&
    ((!journal.hasBaseAtPath && !hasIntent && rebinding) ||
      (local.changedFromBase && local.remoteChangedFromBase))
  ) {
    return { kind: "conflict", reason: "diverged", mode: "sync" };
  }
  return {
    kind: "sync",
    rebinding,
    backupBeforeOverwrite: Boolean(local.exists && !local.matchesRemote),
  };
}
