// @effect-diagnostics nodeBuiltinImport:off cryptoRandomUUID:off extendsNativeError:off globalDate:off -- Core Overleaf sync engine with injected filesystem, clock, persistence, transport, and logger.
import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import * as NodePath from "node:path";
import { carry, type Span } from "./authors.ts";
import {
  blobHash,
  buildLinkIndex,
  decode,
  DestinationExistsError,
  ignored,
  isCaseInsensitive,
  lineEnding,
  linked,
  moveNoClobber,
  MoveUnsupportedError,
  normalize,
  present,
  read,
  remove,
  sameFile,
  scan,
  stat,
  unsafeName,
  write,
  type LinkIndex,
  type LocalFile,
} from "./files.ts";
import { AccessError, ConnectionError, NotFoundError, OverleafHttp, SignInError } from "./http.ts";
import { merge3, restore, type Conflict } from "./merge.ts";
import { canMutateRemote, RemoteMutator, type RemoteMutationGateInput } from "./mutations.ts";
import {
  applyHistory,
  applyText,
  historyOp,
  sanitizeHistoryOp,
  sanitizeTextOp,
  textOp,
  trackedText,
  transformHistoryX,
  transformTextX,
  visibleText,
  type RawEditOperation,
  type StringFileRaw,
  type TextOp,
  type TrackedText,
} from "./ot.ts";
import { isLocalOutputPath, plan, type PlanAction } from "./planner.ts";
import {
  OverleafSocket,
  type OverleafFolder,
  type OverleafUser,
  type ProjectJoin,
} from "./socket.ts";
import {
  JournalError,
  LEGACY_EXCLUDED_PREFIX,
  PATH_EXCLUDED_PREFIX,
  nodeFileSystem,
  noopLogger,
  systemClock,
  type Base,
  type EntitySyncMode,
  type ExcludedEntities,
  type ExcludedEntity,
  type Link,
  type OverleafClock,
  type OverleafComparison,
  type OverleafCursor,
  type OverleafFileSystem,
  type OverleafHttpTransport,
  type OverleafLogger,
  type OverleafPersistence,
  type OverleafPerson,
  type OverleafSkippedItem,
  type OverleafSync,
  type OverleafSyncState,
  type OverleafTimerHandle,
  type OverleafWebSocketFactory,
  type PendingMove,
  type SkipReason,
  type SourceAuthor,
  type StoredAuthors,
  type StoredConflict,
} from "./types.ts";

export { canMutateRemote, plan, type PlanAction, type RemoteMutationGateInput };

type DocType = "sharejs-text-ot" | "history-ot";
type Op = TextOp | RawEditOperation[];
interface Update {
  doc: string;
  op?: Op;
  v: number;
  meta?: { source?: string; user_id?: string; type?: string };
  dup?: boolean;
}

interface Doc {
  id: string;
  path: string;
  type: DocType;
  server: string | TrackedText;
  version: number;
  inflight: Op | null;
  sentAt: number;
  retried: boolean;
  origins: string[];
  queue: Map<number, Update>;
  gap?: OverleafTimerHandle | undefined;
  local: string | null;
  agreed: string;
  dirty: boolean;
  // Pre-update base kept when a coauthor's edit could not be written to disk yet.
  behind: string | null;
  emptied: number;
  eol: "\n" | "\r\n";
  authors: { text: string; spans: Span[] };
}

interface Visitor {
  id: string;
  name: string;
  doc?: string | undefined;
  line?: number | undefined;
  column?: number | undefined;
  seen: number;
}

interface Entity {
  kind: "doc" | "file" | "folder";
  path: string;
  mode: EntitySyncMode;
  hash?: string | undefined;
  agreed?: string | undefined;
}

const actionMode = (action: PlanAction): EntitySyncMode =>
  action.kind === "sync"
    ? "sync"
    : action.kind === "remote-deleted"
      ? "skip-local-owned"
      : action.mode;

const actionReason = (action: PlanAction): SkipReason | undefined =>
  action.kind === "skip"
    ? action.reason
    : action.kind === "conflict"
      ? "local-collision"
      : action.kind === "remote-deleted"
        ? action.reason === "excluded"
          ? "local-collision"
          : action.reason
        : undefined;

const isRebinding = (action: PlanAction): boolean =>
  (action.kind === "sync" && action.rebinding) ||
  (action.kind === "conflict" && action.reason === "diverged" && action.mode === "sync");

interface OutputIndex {
  allPathsLower: Set<string>;
  /** Lowercased stems of every `.tex` file anywhere in the project (permanent root-free output policy). */
  texStemsLower: Set<string>;
}

type Choice = "overleaf" | "local";

const SCAN_EVERY = 1000;
const BASE_EVERY = 5000;
const NOTIFY_EVERY = 400;
const GAP_PATIENCE = 10_000;
// Matches Overleaf's editor: resend unacked edit after 5s, reconnect after 45s.
const RESEND_AFTER = 5000;
const GIVE_UP_AFTER = 45_000;

const visible = (doc: { type: DocType }, snapshot: string | TrackedText) =>
  doc.type === "history-ot" ? visibleText(snapshot as TrackedText) : (snapshot as string);

function apply(type: DocType, snapshot: string | TrackedText, op: Op) {
  if (type === "history-ot") {
    return (op as RawEditOperation[]).reduce(
      (text, item) => applyHistory(text, item),
      snapshot as TrackedText,
    );
  }
  return applyText(snapshot as string, op as TextOp);
}

function transformX(type: DocType, client: Op, server: Op): [Op, Op] {
  if (type === "sharejs-text-ot") return transformTextX(client as TextOp, server as TextOp);
  const left = [...(client as RawEditOperation[])];
  const right = [...(server as RawEditOperation[])];
  for (let i = 0; i < left.length; i++) {
    for (let j = 0; j < right.length; j++) {
      const [nextLeft, nextRight] = transformHistoryX(left[i]!, right[j]!);
      left[i] = nextLeft;
      right[j] = nextRight;
    }
  }
  return [left, right];
}

function editFor(
  type: DocType,
  snapshot: string | TrackedText,
  text: string,
  tracking?: { userId: string; ts: string },
): Op | null {
  if (type === "history-ot") {
    const op = historyOp(snapshot as TrackedText, text, tracking);
    return op ? [op] : null;
  }
  const op = textOp(snapshot as string, text);
  return op.length ? op : null;
}

const decodeLine = (line: string) => Buffer.from(line, "latin1").toString("utf8");
const fullName = (user: {
  first_name?: string | undefined;
  last_name?: string | undefined;
  name?: string | undefined;
  email?: string | undefined;
}) =>
  (user.name || [user.first_name, user.last_name].filter(Boolean).join(" ")).trim() ||
  user.email ||
  "";

const ANONYMOUS = "anonymous-user";

async function limit<T, R>(items: T[], work: (item: T) => Promise<R>, width = 6): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(width, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await work(items[index]!);
      }
    }),
  );
  return results;
}

class StoppedError extends Error {
  override readonly name = "StoppedError";
  constructor() {
    super("Syncing stopped.");
  }
}
class FolderError extends Error {
  override readonly name = "FolderError";
}
class GitBusyError extends Error {
  override readonly name = "GitBusyError";
  constructor() {
    super("Wait for the current Git operation before sending more instructions.");
  }
}

const connectionLevel = (error: unknown) =>
  error instanceof ConnectionError ||
  error instanceof SignInError ||
  error instanceof AccessError ||
  error instanceof StoppedError ||
  error instanceof FolderError ||
  error instanceof JournalError ||
  error instanceof GitBusyError ||
  (error instanceof Error && error.name === "AbortError");

export interface SyncHooks {
  /** Files of the paper changed on disk. */
  changed(): void;
  /** Whether VCS is in the middle of a merge or rebase in the folder. */
  busy(): boolean;
  /** Which of these files VCS ignores; they stay local. */
  ignored(files: string[]): Promise<Set<string>>;
  /** Optional synchronous ignore predicate re-evaluated immediately before every socket/HTTP send. */
  ignoredSync?: ((file: string) => boolean) | undefined;
  status(): void;
  /** Someone's cursor moved on Overleaf. */
  presence?: (() => void) | undefined;
}

export interface PaperSyncDeps {
  fs?: OverleafFileSystem | undefined;
  clock?: OverleafClock | undefined;
  logger?: OverleafLogger | undefined;
  httpTransport?: OverleafHttpTransport | undefined;
  webSocketFactory?: OverleafWebSocketFactory | undefined;
  proxyForUrl?: ((url: string) => string) | undefined;
}

export class PaperSync extends NodeEvents.EventEmitter {
  readonly link: Link;
  readonly root: string;
  private readonly store: OverleafPersistence;
  private readonly hooks: SyncHooks;
  private readonly fs: OverleafFileSystem;
  private readonly clock: OverleafClock;
  private readonly logger: OverleafLogger;
  private readonly deps: PaperSyncDeps;
  private readonly mutator: RemoteMutator;
  private http: OverleafHttp | null = null;
  private socket: OverleafSocket | null = null;
  private abort: AbortController | null = null;
  private docs = new Map<string, Doc>();
  private entities = new Map<string, Entity>();
  private folders = new Map<string, string>();
  private rootFolder = "";
  private seen = new Map<string, LocalFile>();
  private linkIndex: LinkIndex = buildLinkIndex([], false);
  private missing = new Map<string, number>();
  private publicIds: string[] = [];
  private queue: Promise<unknown> = Promise.resolve();
  private stopped = false;
  private wake: (() => void) | null = null;
  private timers: OverleafTimerHandle[] = [];
  private notifyTimer: OverleafTimerHandle | undefined;
  private baseDirty = false;
  private users = new Map<string, Visitor>();
  private people = new Map<string, string>();
  private authorsDirty = false;
  private storedAuthors: StoredAuthors | undefined;
  private userId = "";
  private saved: StoredConflict[] | undefined;
  state: OverleafSyncState = "connecting";
  message: string | undefined;
  readOnly = false;
  tracking = false;
  private compiler: string | undefined;
  syncedAt: number | null = null;
  skipped = new Set<string>();
  private excluded: ExcludedEntities = {};
  private excludedDirty = false;
  private pendingMoves: PendingMove[] = [];
  private pendingMovesDirty = false;
  private operationalSkipped = new Set<string>();
  private localOutputSkipped = new Set<string>();
  private syncedBaseIds = new Map<string, string>();
  private diskSpelling = new Map<string, string>();
  private liveGitIgnored = new Set<string>();
  name: string;

  constructor(
    link: Link,
    root: string,
    store: OverleafPersistence,
    hooks: SyncHooks,
    deps: PaperSyncDeps = {},
  ) {
    super();
    this.link = link;
    this.root = root;
    this.store = store;
    this.hooks = hooks;
    this.deps = deps;
    this.fs = deps.fs ?? nodeFileSystem;
    this.clock = deps.clock ?? systemClock;
    this.logger = deps.logger ?? noopLogger;
    this.name = link.name;
    this.mutator = new RemoteMutator(
      link.overleafId,
      () => this.http,
      () => this.socket,
      {
        isPathAllowedSync: (path, kind, entityId) =>
          this.isPathAllowedForMutationSync(path, kind, entityId),
        isPathIgnoredAsync: async (path) => {
          const ignoredSet = await this.hooks.ignored([path]);
          if (ignoredSet.has(path)) {
            this.liveGitIgnored.add(path);
            return true;
          }
          this.liveGitIgnored.delete(path);
          return false;
        },
      },
    );
  }

  private planFor(input: {
    id: string;
    kind: "doc" | "file" | "folder";
    path: string;
    fromPath?: string | undefined;
    localExists: boolean;
    linked?: boolean;
    matchesRemote?: boolean;
    hardlinkDuplicate?: boolean;
    present?: boolean;
    caseCollision?: boolean;
    hasBaseAtPath?: boolean;
    excluded?: ExcludedEntity | undefined;
    pendingMove?: PendingMove | undefined;
    gitIgnored?: boolean;
    outputIndex?: OutputIndex;
    hasLinkChoice?: boolean;
  }): PlanAction {
    const excluded = input.excluded;
    return plan(
      { id: input.id, kind: input.kind, path: input.path, fromPath: input.fromPath },
      {
        exists: input.localExists,
        linked: input.linked ?? Boolean(input.path && linked(this.linkIndex, input.path)),
        matchesRemote: input.matchesRemote,
        hardlinkDuplicate: input.hardlinkDuplicate,
      },
      { present: input.present ?? true, caseCollision: input.caseCollision },
      {
        hasBaseAtPath: input.hasBaseAtPath ?? false,
        excluded,
        excludedSamePath: Boolean(
          excluded && excluded.path.toLowerCase() === input.path.toLowerCase(),
        ),
        remoteDeleted: excluded?.reason === "remote-deleted",
        pendingMove: input.pendingMove,
      },
      {
        windows: this.fs.platform === "win32",
        gitIgnored: input.gitIgnored ?? false,
        texStemsLower: input.outputIndex?.texStemsLower ?? new Set(),
        allPathsLower: input.outputIndex?.allPathsLower,
        uploadBbl: this.link.uploadBbl,
        hasLinkChoice: input.hasLinkChoice,
      },
    );
  }

  private lookupExcluded(id: string | undefined, filePath: string): ExcludedEntity | undefined {
    const lower = filePath.toLowerCase();
    return (
      (id ? this.excluded[id] : undefined) ??
      this.excluded[`${PATH_EXCLUDED_PREFIX}${lower}`] ??
      this.excluded[`${LEGACY_EXCLUDED_PREFIX}${lower}`]
    );
  }

  private isPathAllowedForMutationSync(
    filePath: string,
    kind: "doc" | "file" | "folder",
    entityId?: string,
  ): boolean {
    if (this.readOnly) return false;
    if (entityId) {
      const entity = this.entities.get(entityId);
      if (!entity || entity.mode !== "sync" || this.operationalSkipped.has(entityId)) return false;
    }
    return (
      this.planFor({
        id: entityId ?? "",
        kind,
        path: filePath,
        localExists: Boolean(entityId),
        hasBaseAtPath: Boolean(entityId),
        excluded: this.lookupExcluded(entityId, filePath),
        gitIgnored: Boolean(
          this.hooks.ignoredSync?.(filePath) || this.liveGitIgnored.has(filePath),
        ),
        outputIndex: this.buildOutputIndex(),
      }).kind === "sync"
    );
  }

  private explain(error: unknown) {
    if (connectionLevel(error) || (error as { statusCode?: number })?.statusCode === 422) {
      return (error as Error).message;
    }
    this.logger.warn("Overleaf sync:", error);
    return undefined;
  }

  private pause(ms: number) {
    return new Promise<void>((resolve) => {
      this.clock.setTimeout(resolve, ms);
    });
  }

  private isCaseInsensitive(subDir?: string): boolean {
    if (this.fs.caseInsensitive !== undefined) return this.fs.caseInsensitive;
    const probeDir = (candidate: string): boolean | "missing" => {
      try {
        if (!this.fs.lstatSync(candidate).isDirectory()) return true;
        return isCaseInsensitive(candidate, this.fs);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ENOTDIR") return "missing";
        // Unreadable mount / EIO / EACCES: fail safe to case-insensitive without walking up or caching.
        return true;
      }
    };
    if (subDir && subDir !== ".") {
      let current = subDir;
      while (current && current !== ".") {
        const result = probeDir(NodePath.join(this.root, current));
        if (result !== "missing") return result;
        const parent = NodePath.posix.dirname(current);
        if (parent === current) break;
        current = parent;
      }
    }
    const rootResult = probeDir(this.root);
    return rootResult === "missing" ? true : rootResult;
  }

  private isCaseInsensitiveForFile(file: string): boolean {
    const dir = NodePath.posix.dirname(file);
    return this.isCaseInsensitive(dir === "." ? undefined : dir);
  }

  private pathKey(file: string): string {
    return this.isCaseInsensitiveForFile(file) ? file.toLowerCase() : file;
  }

  private setLinks(links: Set<string>, ci = this.isCaseInsensitive()) {
    this.linkIndex = buildLinkIndex(links, ci);
  }

  status(projectId: string): OverleafSync {
    let pending = 0;
    for (const doc of this.docs.values()) if (doc.inflight || doc.dirty) pending++;
    const conflicts = this.conflicts().map(({ id, path: file, kind, at, ours, theirs }) => ({
      id,
      path: file,
      kind,
      at,
      ...(kind === "text" ? { ours: ours.slice(0, 2000), theirs: theirs.slice(0, 2000) } : {}),
    }));
    const skippedDetails = this.skippedDetails();
    const skipped = skippedDetails.map((item) => item.path);
    const state: OverleafSyncState =
      this.state === "synced"
        ? pending
          ? "syncing"
          : skippedDetails.length > 0
            ? "synced-with-skips"
            : "synced"
        : this.state;
    const skippedSummary =
      skippedDetails.length > 0
        ? {
            count: skippedDetails.length,
            reasons: [...new Set(skippedDetails.map((item) => item.reason))].sort(),
          }
        : undefined;
    return {
      projectId,
      origin: this.link.origin,
      overleafId: this.link.overleafId,
      name: this.name,
      url: `${this.link.origin}/project/${this.link.overleafId}`,
      state,
      ...(this.message ? { message: this.message } : {}),
      readOnly: this.readOnly,
      tracking: this.tracking,
      pending,
      syncedAt: this.syncedAt,
      collaborators: this.present(),
      cursors: this.cursors(),
      conflicts,
      skipped,
      skippedDetails,
      ...(skippedSummary ? { skippedSummary } : {}),
    };
  }

  /**
   * Synchronizes with the server over the live socket (FIFO barrier), drains queued remote events,
   * and executes `polls` deterministic scan passes when synced.
   */
  async quiesce(polls = 1): Promise<void> {
    const syncBarrier = async () => {
      const socket = this.socket;
      if (!socket || socket.closed || this.state !== "synced") return;
      try {
        await socket.call("clientTracking.getConnectedUsers");
      } catch {
        // Socket closed or disconnected during barrier; let the normal reconnect path handle it.
      }
    };
    await syncBarrier();
    const count = Math.max(0, polls);
    for (let i = 0; i < count; i++) {
      await this.work(async () => {
        if (this.socket && !this.socket.closed && this.state === "synced") {
          await this.tick();
        }
      });
      await syncBarrier();
    }
    await this.work(async () => {});
  }

  private skippedDetails(): OverleafSkippedItem[] {
    const byPath = new Map<string, SkipReason>();
    for (const [id, entry] of Object.entries(this.excluded)) {
      if (!entry.path) continue;
      byPath.set(
        entry.path,
        entry.reason ?? (id.startsWith(LEGACY_EXCLUDED_PREFIX) ? "legacy" : "local-collision"),
      );
    }
    for (const file of this.localOutputSkipped)
      if (!byPath.has(file)) byPath.set(file, "local-output");
    let outputIndex: OutputIndex | undefined;
    for (const entity of this.entities.values()) {
      if (entity.mode !== "sync" && entity.path && !byPath.has(entity.path)) {
        outputIndex ??= this.buildOutputIndex();
        byPath.set(
          entity.path,
          this.isLocalOutput(entity.path, outputIndex) ? "local-output" : "local-collision",
        );
      }
    }
    for (const file of this.skipped) if (!byPath.has(file)) byPath.set(file, "error");
    return [...byPath.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([path, reason]) => ({ path, reason }));
  }

  private skippedPaths() {
    return this.skippedDetails().map((item) => item.path);
  }

  private person(client: string, visitor: Visitor): OverleafPerson {
    const entity = visitor.doc ? this.entities.get(visitor.doc) : undefined;
    const file = entity?.mode === "sync" ? entity.path : undefined;
    return {
      id: visitor.id && visitor.id !== ANONYMOUS ? visitor.id : client,
      name: visitor.name || this.people.get(visitor.id) || "",
      ...(visitor.id === this.userId ? { you: true } : {}),
      ...(file ? { file } : {}),
    };
  }

  private present(): OverleafPerson[] {
    const accounts = new Map<string, { person: OverleafPerson; seen: number }>();
    for (const [client, visitor] of this.users) {
      const person = this.person(client, visitor);
      const known = accounts.get(person.id);
      if (!known || visitor.seen >= known.seen) {
        accounts.set(person.id, { person, seen: visitor.seen });
      }
    }
    return [...accounts.values()]
      .map((entry) => entry.person)
      .sort(
        (a, b) => Number(Boolean(a.you)) - Number(Boolean(b.you)) || a.name.localeCompare(b.name),
      );
  }

  /** Where each connection's cursor is, in files that sync. */
  cursors(): OverleafCursor[] {
    const cursors: OverleafCursor[] = [];
    for (const [client, visitor] of this.users) {
      const person = this.person(client, visitor);
      if (person.file && visitor.line !== undefined) {
        cursors.push({
          ...person,
          file: person.file,
          client,
          line: visitor.line,
          column: visitor.column ?? 0,
        });
      }
    }
    return cursors;
  }

  private visit(client: string, visitor: Visitor | null) {
    const before = this.users.get(client);
    const was = before && JSON.stringify(this.person(client, before));
    if (visitor) {
      this.users.set(client, visitor);
      if (
        visitor.name &&
        visitor.id &&
        visitor.id !== ANONYMOUS &&
        this.people.get(visitor.id) !== visitor.name
      ) {
        this.people.set(visitor.id, visitor.name);
        this.authorsDirty = true;
      }
    } else if (!this.users.delete(client)) {
      return;
    }
    if (was !== (visitor ? JSON.stringify(this.person(client, visitor)) : undefined)) {
      this.hooks.status();
    }
    this.hooks.presence?.();
  }

  private attribute(doc: Doc, text: string, user?: string) {
    if (doc.authors.text === text) return;
    const spans = carry(doc.authors.text, text, doc.authors.spans, user, this.clock.now());
    if (spans.length || doc.authors.spans.length) this.authorsDirty = true;
    doc.authors = { text, spans };
  }

  /** Who wrote what in a file as it reads now. */
  authors(file: string, text: string): SourceAuthor[] {
    const doc = [...this.docs.values()].find((item) => item.path === file);
    if (!doc?.authors.spans.length) return [];
    return carry(
      doc.authors.text,
      normalize(text),
      doc.authors.spans,
      undefined,
      this.clock.now(),
    ).map((span) => ({
      from: span.from,
      to: span.to,
      id: span.user,
      name: this.people.get(span.user) || "",
      ...(span.user === this.userId ? { you: true } : {}),
      at: span.at,
    }));
  }

  private restoreAuthors(doc: Doc) {
    this.storedAuthors ??= this.store.authors(this.link.id) ?? { people: {}, docs: {} };
    for (const [id, name] of Object.entries(this.storedAuthors.people)) {
      if (!this.people.has(id)) this.people.set(id, name);
    }
    const stored = this.storedAuthors.docs[doc.id];
    const text = stored && this.store.baseText(this.link.id, stored.hash);
    if (stored && text !== undefined && Array.isArray(stored.spans)) {
      doc.authors = {
        text,
        spans: stored.spans
          .filter(
            (span) =>
              Array.isArray(span) &&
              Number.isInteger(span[0]) &&
              Number.isInteger(span[1]) &&
              span[0] < span[1] &&
              span[1] <= text.length &&
              typeof span[2] === "string",
          )
          .map(([from, to, user, at]) => ({ from, to, user, at: Number(at) || 0 })),
      };
    }
  }

  private set(state: OverleafSyncState, message?: string) {
    if (this.state === state && this.message === message) return;
    this.state = state;
    this.message = message;
    this.hooks.status();
  }

  private work<T>(task: () => Promise<T> | T): Promise<T> {
    const run = this.queue
      .catch(() => undefined)
      .then(() => {
        this.check();
        return task();
      });
    this.queue = run.catch(() => undefined);
    return run;
  }

  private check() {
    if (this.stopped) throw new StoppedError();
    if (!present(this.root, this.fs)) {
      throw new FolderError("The paper folder is missing. Syncing resumes when it is back.");
    }
    if (this.hooks.busy()) throw new GitBusyError();
  }

  private notify() {
    this.notifyTimer ??= this.clock.setTimeout(() => {
      this.notifyTimer = undefined;
      this.hooks.changed();
    }, NOTIFY_EVERY);
  }

  /** Keeps the folder in sync until stopped, reconnecting after failures. */
  start() {
    void this.run();
    return this;
  }

  /** Wakes a sync waiting for a sign-in or a retry. */
  retry() {
    this.wake?.();
  }

  async stop() {
    this.stopped = true;
    this.wake?.();
    this.socket?.close();
    this.abort?.abort();
    this.clock.clearTimeout(this.notifyTimer);
    for (const doc of this.docs.values()) this.clock.clearTimeout(doc.gap);
    await this.queue.catch(() => undefined);
    try {
      this.commitState(true);
    } catch {
      // Next sync merges from the older atomic state snapshot.
    }
  }

  private sleep(ms: number) {
    return new Promise<void>((resolve) => {
      const done = () => {
        this.clock.clearTimeout(timer);
        resolve();
      };
      const timer = this.clock.setTimeout(done, ms);
      this.wake = () => {
        this.wake = null;
        done();
      };
    });
  }

  private entityGate(id: string, fallbackKind: "doc" | "file" = "doc") {
    const entity = this.entities.get(id);
    return {
      readOnly: this.readOnly,
      entityBound: Boolean(entity),
      entityKind: entity?.kind ?? fallbackKind,
      classifiedMode: entity?.mode ?? ("skip-remote-only" as const),
      operationalSkipped: this.operationalSkipped.has(id),
      localOutput: false,
    };
  }

  private async run() {
    let delay = 1000;
    const handlePause = async (error: unknown): Promise<boolean> => {
      if (error instanceof GitBusyError) {
        this.set("paused");
        await this.sleep(2000);
        return true;
      }
      if (error instanceof FolderError || error instanceof JournalError) {
        this.set("paused", error.message);
        await this.sleep(5000);
        return true;
      }
      if (error instanceof SignInError) {
        this.set("signed-out", error.message);
        await this.sleep(10 * 60_000);
        return true;
      }
      if (error instanceof AccessError) {
        this.set("no-access", error.message);
        await this.sleep(5 * 60_000);
        return true;
      }
      return false;
    };
    while (!this.stopped) {
      try {
        if (!present(this.root, this.fs)) {
          throw new FolderError("The paper folder is missing. Syncing resumes when it is back.");
        }
        if (this.hooks.busy()) {
          this.set("paused");
          await this.sleep(2000);
          continue;
        }
        const started = this.clock.now();
        await this.connect();
        const closed = await this.socket!.done;
        if (this.stopped) break;
        if (await handlePause(closed)) continue;
        if (this.state !== "paused") this.set("offline", this.explain(closed) ?? this.message);
        if (this.clock.now() - started < 30_000) {
          await this.sleep(delay);
          delay = Math.min(delay * 2, 60_000);
        } else {
          delay = 1000;
        }
      } catch (error) {
        this.socket?.close();
        if (this.stopped || error instanceof StoppedError) break;
        if (await handlePause(error)) continue;
        this.set("offline", this.explain(error));
        await this.sleep(delay);
        delay = Math.min(delay * 2, 60_000);
      } finally {
        this.abort?.abort();
        for (const timer of this.timers) this.clock.clearInterval(timer);
        this.timers = [];
        if (this.users.size) {
          this.users.clear();
          this.hooks.status();
          this.hooks.presence?.();
        }
      }
    }
  }

  private session() {
    const account = this.store.account(this.link.origin);
    if (!account) throw new SignInError("Sign in to Overleaf to keep this paper in sync.");
    this.userId = account.userId;
    this.abort = new AbortController();
    return new OverleafHttp(
      this.link.origin,
      account.cookies,
      (delta) => this.store.updateCookies(account, delta),
      this.abort.signal,
      {
        transport: this.deps.httpTransport,
        clock: this.clock,
        proxyForUrl: this.deps.proxyForUrl,
      },
    );
  }

  private async open(): Promise<ProjectJoin> {
    this.check();
    this.set("connecting");
    this.http = this.session();
    const meta = await this.http.page(`/project/${this.link.overleafId}`);
    this.check();
    const socket = (this.socket = new OverleafSocket(
      this.http,
      this.link.overleafId,
      typeof meta.wsUrl === "string" && meta.wsUrl ? meta.wsUrl : "/socket.io",
      {
        webSocketFactory: this.deps.webSocketFactory,
        clock: this.clock,
      },
    ));
    const abort = this.abort!;
    void socket.done.then(() => abort.abort());
    socket.on("event", (name: string, args: unknown[]) => {
      void this.work(() => this.event(name, args)).catch((error) => this.fail(error));
    });
    const join = await socket.connect();
    this.check();
    return join;
  }

  private async connect() {
    const join = await this.open();
    await this.work(() => this.reconcile(join, this.link.choice));
    if (this.link.choice) {
      delete this.link.choice;
      this.store.saveLink(this.link);
    }
    let ticking = false;
    this.timers.push(
      this.clock.setInterval(() => {
        if (ticking) return;
        ticking = true;
        void this.work(() => this.tick())
          .catch((error) => this.fail(error))
          .finally(() => {
            ticking = false;
          });
      }, SCAN_EVERY),
    );
    this.timers.push(
      this.clock.setInterval(() => {
        void this.work(() => this.commitState()).catch((error) => this.fail(error));
      }, BASE_EVERY),
    );
    void this.socket!.call("clientTracking.getConnectedUsers")
      .then(([users]) => {
        type Connected = OverleafUser & {
          client_id: string;
          user_id: string;
          cursorData?: { doc_id?: string; row?: number; column?: number };
        };
        for (const user of (users as Connected[]) || []) {
          if (user?.client_id && user.client_id !== this.socket?.publicId) {
            this.visit(user.client_id, {
              id: user.user_id,
              name: fullName(user),
              doc: user.cursorData?.doc_id,
              line: user.cursorData?.row,
              column: user.cursorData?.column,
              seen: this.clock.now(),
            });
          }
        }
      })
      .catch(() => undefined);
  }

  private fail(error: unknown) {
    if (this.stopped || error instanceof StoppedError) return;
    this.message = this.explain(error);
    this.socket?.close(error instanceof Error ? error : undefined);
  }

  /** Downloads the project once into an empty folder for import. */
  async fetchAll() {
    const join = await this.open();
    try {
      await this.work(() => this.reconcile(join, "overleaf"));
      await this.work(() => this.commitState(true));
    } finally {
      this.socket?.close();
    }
    const rootDoc = join.project.rootDoc_id
      ? this.entities.get(join.project.rootDoc_id)
      : undefined;
    return {
      main: rootDoc && rootDoc.kind !== "folder" ? rootDoc.path : undefined,
      compiler: this.compiler,
    };
  }

  /** Computes what linking would change without modifying local or remote files. */
  async compare(): Promise<OverleafComparison> {
    const join = await this.open();
    try {
      const tree = this.flatten(join.project.rootFolder[0]!);
      const local = scan(this.root, this.fs);
      const ci = this.isCaseInsensitive();
      const linkIdx = buildLinkIndex(local.links, ci);
      const key = (file: string) => (ci ? file.toLowerCase() : file);
      const localByKey = new Map<string, { path: string; stat: LocalFile }>();
      for (const [file, value] of local) localByKey.set(key(file), { path: file, stat: value });
      const remotePaths = tree.entries.map((entry) => entry.path);
      const outputIndex = this.buildOutputIndex(local.keys(), remotePaths);
      const allPaths = [...new Set([...remotePaths, ...local.keys()])];
      const gitIgnoredAll = allPaths.length
        ? await this.hooks.ignored(allPaths)
        : new Set<string>();
      const remoteKeys = new Set(remotePaths.map(key));
      const result: OverleafComparison = {
        name: join.project.name,
        same: 0,
        overleaf: [],
        local: [],
        different: [],
      };
      const syncedRemoteKeys = new Set<string>();
      for (const entry of tree.entries) {
        const localHit = localByKey.get(key(entry.path));
        const action = this.planFor({
          id: entry.id,
          kind: entry.kind,
          path: entry.path,
          localExists: Boolean(localHit),
          linked: linked(linkIdx, entry.path),
          caseCollision: entry.caseCollision,
          gitIgnored: gitIgnoredAll.has(entry.path),
          outputIndex,
          hasLinkChoice: true,
        });
        if (action.kind !== "sync") continue;
        syncedRemoteKeys.add(key(entry.path));
        const data = localHit ? read(this.root, localHit.path, this.fs) : null;
        if (!data) {
          result.overleaf.push(entry.path);
          continue;
        }
        let same: boolean;
        if (entry.kind === "doc") {
          const doc = await this.joinDoc(entry.id, entry.path);
          const text = decode(data);
          same = text !== null && normalize(text) === visible(doc, doc.server);
        } else {
          same = blobHash(data) === entry.hash;
        }
        if (same) result.same++;
        else result.different.push(entry.path);
      }
      for (const file of local.keys()) {
        const fileKey = key(file);
        if (syncedRemoteKeys.has(fileKey) || remoteKeys.has(fileKey)) continue;
        if (!gitIgnoredAll.has(file) && !this.isLocalOutput(file, outputIndex)) {
          result.local.push(file);
        }
      }
      return result;
    } finally {
      this.socket?.close();
    }
  }

  /** Flattens every remote folder, doc, and file by ID so excluded entries remain addressable. */
  private flatten(root: OverleafFolder) {
    const entries: {
      id: string;
      kind: "doc" | "file";
      path: string;
      hash?: string | undefined;
      caseCollision: boolean;
    }[] = [];
    const folders = new Map<string, string>();
    const byLower = new Set<string>();
    const windows = this.fs.platform === "win32";
    const walk = (folder: OverleafFolder, prefix: string) => {
      folders.set(folder._id, prefix);
      const add = (name: string, value: { kind: "doc" | "file"; id: string; hash?: string }) => {
        const file = prefix ? `${prefix}/${name}` : name;
        const lower = file.toLowerCase();
        const safe = !unsafeName(file, windows) && !ignored(file);
        const caseCollision = safe && byLower.has(lower);
        if (safe && !caseCollision) byLower.add(lower);
        entries.push({
          id: value.id,
          kind: value.kind,
          path: file,
          ...(value.hash !== undefined ? { hash: value.hash } : {}),
          caseCollision,
        });
      };
      for (const doc of folder.docs) add(doc.name, { kind: "doc", id: doc._id });
      for (const file of folder.fileRefs) {
        add(file.name, {
          kind: "file",
          id: file._id,
          ...(file.hash !== undefined ? { hash: file.hash } : {}),
        });
      }
      for (const child of folder.folders) {
        const name = prefix ? `${prefix}/${child.name}` : child.name;
        walk(child, name);
      }
    };
    walk(root, "");
    return { entries, folders };
  }

  private async joinDoc(id: string, file: string, fromVersion = -1) {
    const [lines, version, updates, , type] = (await this.socket!.call("joinDoc", id, fromVersion, {
      encodeRanges: true,
      supportsHistoryOT: true,
    })) as [string[] | StringFileRaw, number, Update[], unknown, DocType | undefined];
    const kind: DocType = type === "history-ot" ? "history-ot" : "sharejs-text-ot";
    const server =
      kind === "history-ot"
        ? trackedText(lines as StringFileRaw)
        : (lines as string[]).map(decodeLine).join("\n");
    return { id, path: file, type: kind, server, version, updates: updates || [] };
  }

  private newDoc(joined: Awaited<ReturnType<PaperSync["joinDoc"]>>): Doc {
    const text = visible(joined, joined.server);
    return {
      id: joined.id,
      path: joined.path,
      type: joined.type,
      server: joined.server,
      version: joined.version,
      inflight: null,
      sentAt: 0,
      retried: false,
      origins: [],
      queue: new Map(),
      local: null,
      agreed: text,
      dirty: false,
      behind: null,
      emptied: 0,
      eol: "\n",
      authors: { text, spans: [] },
    };
  }

  private drop(id: string) {
    const doc = this.docs.get(id);
    if (doc) this.clock.clearTimeout(doc.gap);
    this.docs.delete(id);
  }

  // Waits until size/mtime settle so editors that truncate-then-write aren't read half-written.
  private async readStable(file: string) {
    for (let attempt = 0; ; attempt++) {
      this.check();
      const before = stat(this.root, file, this.fs);
      const data = read(this.root, file, this.fs);
      const after = stat(this.root, file, this.fs);
      if (!data || !before || !after) return null;
      const known = this.seen.get(this.pathKey(file));
      const steady =
        before.size === after.size &&
        before.mtimeMs === after.mtimeMs &&
        before.size === data.length;
      const settled =
        steady &&
        ((known?.size === after.size && known.mtimeMs === after.mtimeMs) ||
          this.clock.now() - after.mtimeMs > 150);
      if (settled || attempt >= 20) {
        const text = decode(data);
        return text === null ? null : { text, eol: lineEnding(text) as "\n" | "\r\n", stat: after };
      }
      await this.pause(100);
    }
  }

  private writeLocal(doc: Doc, text: string) {
    this.check();
    const nextText = doc.eol === "\r\n" ? text.replace(/\n/g, "\r\n") : text;
    const nextBytes = Buffer.from(nextText, "utf8");
    const existing = read(this.root, doc.path, this.fs);
    if (existing && !existing.equals(nextBytes)) {
      this.store.backup(this.link.id, existing);
    }
    write(this.root, doc.path, nextText, this.fs);
    doc.local = text;
    this.attribute(doc, text);
    const value = stat(this.root, doc.path, this.fs);
    if (value) this.seen.set(this.pathKey(doc.path), value);
    this.notify();
  }

  private writeFile(file: string, data: Buffer) {
    this.check();
    write(this.root, file, data, this.fs);
    const value = stat(this.root, file, this.fs);
    if (value) this.seen.set(this.pathKey(file), value);
    this.notify();
  }

  private conflicts() {
    return (this.saved ??= this.store.conflicts(this.link.id));
  }

  private saveConflicts(conflicts: StoredConflict[]) {
    this.saved = conflicts;
    this.store.saveConflicts(this.link.id, conflicts);
    this.hooks.status();
  }

  private conflict(file: string, kind: "text" | "file", value: Conflict | { backup: string }) {
    this.saveConflicts([
      ...this.conflicts(),
      {
        id: NodeCrypto.randomUUID(),
        path: file,
        kind,
        at: this.clock.now(),
        ours: "",
        theirs: "",
        before: "",
        after: "",
        ...value,
      } as StoredConflict,
    ]);
  }

  private buildOutputIndex(
    localPaths?: Iterable<string>,
    remotePaths?: Iterable<string>,
  ): OutputIndex {
    const allPathsLower = new Set<string>();
    const texStemsLower = new Set<string>();
    const record = (item: string) => {
      const lower = item.toLowerCase();
      allPathsLower.add(lower);
      if (lower.endsWith(".tex")) {
        texStemsLower.add(NodePath.posix.basename(lower, ".tex"));
      }
    };
    if (localPaths) {
      for (const item of localPaths) record(item);
    } else {
      try {
        for (const item of scan(this.root, this.fs).keys()) record(item);
      } catch {
        // Root missing or unreadable: fall back to known remote paths.
      }
    }
    if (remotePaths) {
      for (const item of remotePaths) record(item);
    } else {
      for (const entity of this.entities.values()) {
        if (entity.kind !== "folder") record(entity.path);
      }
    }
    return { allPathsLower, texStemsLower };
  }

  private isLocalOutput(file: string, index?: OutputIndex): boolean {
    const idx = index ?? this.buildOutputIndex();
    return isLocalOutputPath(file, {
      texStemsLower: idx.texStemsLower,
      allPathsLower: idx.allPathsLower,
      uploadBbl: this.link.uploadBbl,
    });
  }

  private async attempt(file: string, step: () => Promise<void>, id?: string) {
    try {
      await step();
    } catch (error) {
      if (connectionLevel(error)) throw error;
      // Stop syncing the failing file for this connection so a half-done merge is never sent.
      if (id) {
        this.drop(id);
        if (error instanceof NotFoundError) {
          this.entities.delete(id);
          this.operationalSkipped.delete(id);
          return;
        }
        this.operationalSkipped.add(id);
      }
      this.logger.warn("Overleaf sync:", file, error);
      this.skipped.add(file);
      this.hooks.status();
    }
  }

  private async reconcile(join: ProjectJoin, choice?: Choice) {
    if (!present(this.root, this.fs)) {
      throw new FolderError("The paper folder is missing. Syncing resumes when it is back.");
    }
    this.publicIds = [...this.publicIds, join.publicId].slice(-20);
    this.readOnly = join.permissionsLevel === "readOnly" || join.permissionsLevel === "review";
    this.track(join.project.trackChangesState ?? false);
    this.compiler = join.project.compiler;
    this.name = join.project.name;
    for (const user of [join.project.owner, ...(join.project.members || [])]) {
      const name = user?._id ? fullName(user) : "";
      if (name && this.people.get(user!._id) !== name) {
        this.people.set(user!._id, name);
        this.authorsDirty = true;
      }
    }
    if (this.link.name !== this.name) {
      this.link.name = this.name;
      this.store.saveLink(this.link);
    }
    this.skipped.clear();
    this.operationalSkipped.clear();
    this.localOutputSkipped.clear();
    this.diskSpelling.clear();
    const ci = this.isCaseInsensitive();
    const key = (file: string) => (this.isCaseInsensitiveForFile(file) ? file.toLowerCase() : file);
    const snapshot = this.store.syncState(this.link.id);
    const rawBase = snapshot.base;
    const persistedExcluded = snapshot.excluded;
    const pathExcludedByLower = new Map<string, { key: string; value: ExcludedEntity }>();
    for (const [excludedKey, value] of Object.entries(persistedExcluded)) {
      if (
        excludedKey.startsWith(LEGACY_EXCLUDED_PREFIX) ||
        excludedKey.startsWith(PATH_EXCLUDED_PREFIX)
      ) {
        pathExcludedByLower.set(value.path.toLowerCase(), { key: excludedKey, value });
      }
    }
    const matchedExcludedKeys = new Set<string>();
    const root = join.project.rootFolder[0]!;
    this.rootFolder = root._id;
    const tree = this.flatten(root);

    const baseById = new Map<string, { kind: "doc" | "file"; hash: string; path: string }>();
    const baseByPathKey = new Map<
      string,
      { id: string; kind: "doc" | "file"; hash: string; path: string }
    >();
    const legacyBaseByPathKey = new Map<string, { kind: "doc" | "file"; hash: string }>();
    let hasLegacyBase = false;
    for (const [baseKey, entry] of Object.entries(rawBase)) {
      if (entry.path) {
        const record = { kind: entry.kind, hash: entry.hash, path: entry.path };
        baseById.set(baseKey, record);
        baseByPathKey.set(key(entry.path), { id: baseKey, ...record });
      } else {
        // Legacy path-keyed base entries have unknown entity identity and are advisory-only.
        hasLegacyBase = true;
        legacyBaseByPathKey.set(key(baseKey), { kind: entry.kind, hash: entry.hash });
      }
    }

    const local = scan(this.root, this.fs);
    const linkIdx = buildLinkIndex(local.links, ci);
    const windows = this.fs.platform === "win32";
    const remotePaths = tree.entries.map((entry) => entry.path);
    const remoteKeys = new Set(remotePaths.map(key));
    const remoteLower = new Set(remotePaths.map((file) => file.toLowerCase()));

    // Resolve interrupted moves ONLY from explicit persisted journal intents (never infer moves from inodes).
    const remoteEntryById = new Map(tree.entries.map((entry) => [entry.id, entry]));
    const followedRenameBaseById = new Map<string, { kind: "doc" | "file"; hash: string }>();
    const intentById = new Map<string, PendingMove>();
    for (const intent of snapshot.pendingMoves ?? []) {
      const remoteEntry = remoteEntryById.get(intent.id);
      if (!remoteEntry || remoteEntry.path.toLowerCase() !== intent.to.toLowerCase()) continue;
      const fromAbs = NodePath.join(this.root, intent.from);
      const toAbs = NodePath.join(this.root, intent.to);
      const hasFrom = local.has(intent.from);
      const hasTo = local.has(intent.to);
      if (hasFrom && hasTo && sameFile(fromAbs, toAbs, this.fs)) {
        try {
          this.fs.rmSync(fromAbs, { force: true });
          local.delete(intent.from);
        } catch {
          // Leave on disk if unlink fails; still excluded from duplicate upload below.
          local.delete(intent.from);
        }
      }
      if (hasTo) {
        intentById.set(intent.id, intent);
        const prev = baseById.get(intent.id);
        if (prev) followedRenameBaseById.set(intent.id, { kind: prev.kind, hash: prev.hash });
      }
    }
    this.pendingMoves = [];
    this.pendingMovesDirty = Boolean(snapshot.pendingMoves?.length);

    // Any remaining hardlink pair sharing (dev, ino) without a journal intent is left untouched and reported as a conflict.
    const hardlinkConflicts = new Map<string, string>();
    const byInode = new Map<string, string[]>();
    for (const [file, value] of local) {
      if (!value.ino) continue;
      const inodeKey = `${value.dev}:${value.ino}`;
      const list = byInode.get(inodeKey);
      if (list) list.push(file);
      else byInode.set(inodeKey, [file]);
    }
    for (const paths of byInode.values()) {
      if (paths.length < 2) continue;
      for (const file of paths) {
        hardlinkConflicts.set(file.toLowerCase(), file);
        const data = read(this.root, file, this.fs);
        if (data) this.conflict(file, "file", { backup: this.store.backup(this.link.id, data) });
      }
    }

    const localByKey = new Map<string, { path: string; stat: LocalFile }>();
    for (const [file, value] of local) localByKey.set(key(file), { path: file, stat: value });
    const outputIndex = this.buildOutputIndex(local.keys(), remotePaths);
    const allPathsToCheck = new Set<string>([...remotePaths, ...local.keys()]);
    const gitIgnoredAll = allPathsToCheck.size
      ? await this.hooks.ignored([...allPathsToCheck])
      : new Set<string>();
    this.check();
    this.liveGitIgnored = new Set(gitIgnoredAll);

    this.setLinks(local.links, ci);
    this.seen = new Map<string, LocalFile>();
    for (const [file, value] of local) this.seen.set(key(file), value);
    this.entities.clear();
    this.folders = new Map();
    const nextExcluded: ExcludedEntities = {};

    for (const [id, folder] of tree.folders) {
      const pathHit = pathExcludedByLower.get(folder.toLowerCase());
      if (pathHit) matchedExcludedKeys.add(pathHit.key);
      if (id in persistedExcluded) matchedExcludedKeys.add(id);
      const persistedById = persistedExcluded[id];
      const persisted = persistedById ?? pathHit?.value;
      const samePath = Boolean(persisted && persisted.path.toLowerCase() === folder.toLowerCase());
      const action = this.planFor({
        id,
        kind: "folder",
        path: folder,
        localExists: false,
        linked: Boolean(folder && linked(linkIdx, folder)),
        excluded: persisted,
        outputIndex,
        hasLinkChoice: choice !== undefined,
      });
      const mode = actionMode(action);
      this.folders.set(id, folder);
      this.entities.set(id, { kind: "folder", path: folder, mode });
      if (action.kind === "skip") {
        const entryValue: ExcludedEntity = {
          path: folder,
          mode: action.mode,
          reason: action.reason,
          ...(action.sticky ? { sticky: true } : {}),
        };
        nextExcluded[id] = entryValue;
        if (folder) nextExcluded[`${PATH_EXCLUDED_PREFIX}${folder.toLowerCase()}`] = entryValue;
      }
      if (persistedById && !samePath && persistedById.path) {
        nextExcluded[`${PATH_EXCLUDED_PREFIX}${persistedById.path.toLowerCase()}`] = {
          ...persistedById,
          sticky: true,
        };
      }
    }

    const initialSync = baseById.size === 0 && !hasLegacyBase;
    const treeEntryIds = new Set(tree.entries.map((entry) => entry.id));
    const preJoined = new Map<string, Awaited<ReturnType<PaperSync["joinDoc"]>>>();
    const replacedBaseById = new Map<string, { kind: "doc" | "file"; hash: string }>();
    const samePathBaseIds = new Set<string>();
    const rebindingIds = new Set<string>();
    const moveLocalSafe = (entityId: string, fromPath: string, toPath: string): boolean => {
      if (this.moveWithJournalIntent(entityId, fromPath, toPath) !== "moved") return false;
      const value = local.get(fromPath) ?? stat(this.root, toPath, this.fs);
      local.delete(fromPath);
      localByKey.delete(key(fromPath));
      this.seen.delete(key(fromPath));
      if (value) {
        local.set(toPath, value);
        localByKey.set(key(toPath), { path: toPath, stat: value });
        this.seen.set(key(toPath), value);
      }
      return true;
    };

    const matchesContentHash = (data: Buffer, kind: "doc" | "file", hash: string) => {
      if (kind === "file") return blobHash(data) === hash;
      const text = decode(data);
      return text !== null && blobHash(normalize(text)) === hash;
    };
    const claimedDualRenamePaths = new Set<string>();
    const findDualOfflineLocalRename = (kind: "doc" | "file", hash: string) => {
      for (const candidate of local.keys()) {
        const candKey = key(candidate);
        if (
          claimedDualRenamePaths.has(candKey) ||
          remoteKeys.has(candKey) ||
          remoteLower.has(candidate.toLowerCase()) ||
          baseByPathKey.has(candKey) ||
          legacyBaseByPathKey.has(candKey) ||
          gitIgnoredAll.has(candidate) ||
          this.isLocalOutput(candidate, outputIndex)
        ) {
          continue;
        }
        const data = read(this.root, candidate, this.fs);
        if (data && matchesContentHash(data, kind, hash)) return { path: candidate, data };
      }
      return undefined;
    };

    for (const entry of tree.entries) {
      const pathHit = pathExcludedByLower.get(entry.path.toLowerCase());
      if (pathHit) matchedExcludedKeys.add(pathHit.key);
      if (entry.id in persistedExcluded) matchedExcludedKeys.add(entry.id);
      const persistedById = persistedExcluded[entry.id];
      const replacedRemoteDeleted = !persistedById && pathHit?.value.reason === "remote-deleted";
      const persisted = persistedById ?? (replacedRemoteDeleted ? undefined : pathHit?.value);
      const samePath = Boolean(
        persisted && persisted.path.toLowerCase() === entry.path.toLowerCase(),
      );
      const prevBase = baseById.get(entry.id);
      const isCaseOnlyRename = Boolean(
        prevBase &&
        prevBase.path !== entry.path &&
        prevBase.path.toLowerCase() === entry.path.toLowerCase(),
      );
      const isRename = Boolean(prevBase && prevBase.path !== entry.path && !isCaseOnlyRename);
      const samePathBase =
        prevBase && key(prevBase.path) === key(entry.path) ? prevBase : undefined;
      if (samePathBase) samePathBaseIds.add(entry.id);
      const localHit = localByKey.get(key(entry.path));
      const localExists = Boolean(localHit);
      const pathBase = !prevBase && localExists ? baseByPathKey.get(key(entry.path)) : undefined;
      // Overleaf replaces binaries by deleting the old ID and creating a new ID at the same path.
      // Only attribute that prior non-legacy base when local still exists (never carry deletes across IDs).
      const replacedPathBase =
        pathBase && !treeEntryIds.has(pathBase.id) && pathBase.kind === entry.kind
          ? pathBase
          : undefined;
      if (replacedPathBase) {
        replacedBaseById.set(entry.id, {
          kind: replacedPathBase.kind,
          hash: replacedPathBase.hash,
        });
      }
      const isLinked = linked(linkIdx, entry.path);
      const isGitIgnored =
        gitIgnoredAll.has(entry.path) || Boolean(localHit && gitIgnoredAll.has(localHit.path));
      const hasLegacyAtPath = !prevBase && localExists && legacyBaseByPathKey.has(key(entry.path));
      const pendingMove = intentById.get(entry.id);
      const hardlinkDuplicate =
        hardlinkConflicts.has(entry.path.toLowerCase()) ||
        Boolean(localHit && hardlinkConflicts.has(localHit.path.toLowerCase()));
      let localMatchesRemote = false;
      if (
        (initialSync || hasLegacyAtPath) &&
        localExists &&
        !samePathBase &&
        !replacedPathBase &&
        !pendingMove &&
        !hardlinkDuplicate &&
        choice === undefined &&
        !isLinked &&
        !isGitIgnored &&
        !persisted &&
        !isRename &&
        !entry.caseCollision &&
        !unsafeName(entry.path, windows) &&
        !ignored(entry.path) &&
        !this.isLocalOutput(entry.path, outputIndex)
      ) {
        if (entry.kind === "file") {
          const data = read(this.root, localHit!.path, this.fs);
          localMatchesRemote = Boolean(data && entry.hash && blobHash(data) === entry.hash);
        } else {
          const joined = await this.joinDoc(entry.id, entry.path);
          this.check();
          preJoined.set(entry.id, joined);
          const data = read(this.root, localHit!.path, this.fs);
          const text = data ? decode(data) : null;
          localMatchesRemote = text !== null && normalize(text) === visible(joined, joined.server);
        }
      }
      const action = this.planFor({
        id: entry.id,
        kind: entry.kind,
        path: entry.path,
        fromPath: isRename ? prevBase?.path : undefined,
        localExists,
        linked: isLinked,
        matchesRemote: localMatchesRemote,
        hardlinkDuplicate,
        caseCollision: entry.caseCollision,
        hasBaseAtPath: Boolean(samePathBase || replacedPathBase || replacedRemoteDeleted),
        excluded: persisted,
        pendingMove,
        gitIgnored: isGitIgnored,
        outputIndex,
        hasLinkChoice: choice !== undefined,
      });
      if (isRebinding(action)) rebindingIds.add(entry.id);
      let mode = actionMode(action);
      let skipReason = actionReason(action);
      const sticky = action.kind === "skip" ? action.sticky : undefined;

      const recordMoveCollision = (sourcePath: string, bytes?: Buffer | null) => {
        const data = bytes ?? read(this.root, sourcePath, this.fs);
        if (data)
          this.conflict(entry.path, "file", { backup: this.store.backup(this.link.id, data) });
        nextExcluded[`${PATH_EXCLUDED_PREFIX}${sourcePath.toLowerCase()}`] = {
          path: sourcePath,
          mode: "skip-local-owned",
          reason: "local-collision",
        };
        mode = "skip-local-owned";
        skipReason = "local-collision";
      };
      if (mode === "sync" && prevBase && isRename && !localExists) {
        const oldLocal = localByKey.get(key(prevBase.path));
        if (
          oldLocal &&
          !remoteKeys.has(key(prevBase.path)) &&
          !gitIgnoredAll.has(oldLocal.path) &&
          !linked(linkIdx, oldLocal.path) &&
          !unsafeName(oldLocal.path, windows) &&
          !ignored(oldLocal.path)
        ) {
          if (moveLocalSafe(entry.id, oldLocal.path, entry.path)) {
            followedRenameBaseById.set(entry.id, { kind: prevBase.kind, hash: prevBase.hash });
          } else {
            recordMoveCollision(oldLocal.path);
          }
        } else if (!oldLocal) {
          const dualLocal = findDualOfflineLocalRename(prevBase.kind, prevBase.hash);
          if (dualLocal) {
            claimedDualRenamePaths.add(key(dualLocal.path));
            if (moveLocalSafe(entry.id, dualLocal.path, entry.path)) {
              this.conflict(entry.path, "file", {
                backup: this.store.backup(this.link.id, dualLocal.data),
              });
              followedRenameBaseById.set(entry.id, { kind: prevBase.kind, hash: prevBase.hash });
            } else {
              recordMoveCollision(dualLocal.path, dualLocal.data);
            }
          }
        }
      }

      this.entities.set(entry.id, {
        kind: entry.kind,
        path: entry.path,
        mode,
        hash: entry.hash,
      });
      if (mode !== "sync") {
        const entryValue: ExcludedEntity = {
          path: entry.path,
          mode,
          ...(skipReason ? { reason: skipReason } : {}),
          ...(sticky || persisted?.sticky || (persistedById && !samePath) ? { sticky: true } : {}),
        };
        if (skipReason === "local-output" && localExists) this.localOutputSkipped.add(entry.path);
        if (skipReason !== "local-output" || persisted) {
          nextExcluded[entry.id] = entryValue;
          nextExcluded[`${PATH_EXCLUDED_PREFIX}${entry.path.toLowerCase()}`] = entryValue;
        }
        if (prevBase && isRename && !remoteKeys.has(key(prevBase.path))) {
          const oldHit = localByKey.get(key(prevBase.path));
          if (
            oldHit &&
            !hardlinkConflicts.has(oldHit.path.toLowerCase()) &&
            !gitIgnoredAll.has(oldHit.path) &&
            !linked(linkIdx, oldHit.path)
          ) {
            const oldData = read(this.root, oldHit.path, this.fs);
            if (oldData) {
              this.conflict(oldHit.path, "file", {
                backup: this.store.backup(this.link.id, oldData),
              });
            }
            remove(this.root, oldHit.path, this.fs);
            local.delete(oldHit.path);
            localByKey.delete(key(oldHit.path));
            this.seen.delete(key(oldHit.path));
          }
        }
      }
      if (persistedById && !samePath && persistedById.path) {
        nextExcluded[`${PATH_EXCLUDED_PREFIX}${persistedById.path.toLowerCase()}`] = {
          ...persistedById,
          sticky: true,
        };
      }
    }

    for (const [conflictLower, hit] of hardlinkConflicts) {
      if (!(`${PATH_EXCLUDED_PREFIX}${conflictLower}` in nextExcluded)) {
        nextExcluded[`${PATH_EXCLUDED_PREFIX}${conflictLower}`] = {
          path: hit,
          mode: "skip-local-owned",
          reason: "local-collision",
        };
      }
    }

    // Sticky exclusions: preserve BOTH entity ID and path records across deletion and restart.
    const syncedLower = new Set(
      [...this.entities.values()]
        .filter((entity) => entity.kind !== "folder" && entity.mode === "sync")
        .map((entity) => entity.path.toLowerCase()),
    );
    for (const [excludedKey, value] of Object.entries(persistedExcluded)) {
      if (matchedExcludedKeys.has(excludedKey)) continue;
      if (syncedLower.has(value.path.toLowerCase()) && !value.sticky) continue;
      nextExcluded[excludedKey] = value;
      if (
        !excludedKey.startsWith(LEGACY_EXCLUDED_PREFIX) &&
        !excludedKey.startsWith(PATH_EXCLUDED_PREFIX)
      ) {
        const pathKeyId = `${PATH_EXCLUDED_PREFIX}${value.path.toLowerCase()}`;
        if (!(pathKeyId in nextExcluded)) {
          nextExcluded[pathKeyId] = {
            path: value.path,
            mode: localByKey.has(key(value.path)) ? "skip-local-owned" : value.mode,
            reason: value.reason ?? "local-collision",
            ...(value.sticky ? { sticky: true } : {}),
          };
        }
      }
    }
    this.excluded = nextExcluded;
    this.excludedDirty = JSON.stringify(persistedExcluded) !== JSON.stringify(nextExcluded);

    this.syncedBaseIds = new Map<string, string>();
    const byKey = new Map<string, string>();
    for (const [id, entity] of this.entities) {
      if (entity.kind === "folder" || entity.mode !== "sync") continue;
      byKey.set(key(entity.path), id);
      const hit = localByKey.get(key(entity.path));
      if (hit) this.diskSpelling.set(id, hit.path);
    }
    for (const [id, prev] of baseById) {
      if (this.entities.get(id)?.mode === "sync" && !rebindingIds.has(id)) {
        this.syncedBaseIds.set(id, prev.path);
      }
    }

    // Detect local moves made while offline by matching base content hashes per synced ID.
    const goneIds = hasLegacyBase
      ? []
      : [...baseById]
          .filter(([id, prev]) => {
            const entity = this.entities.get(id);
            return (
              entity?.mode === "sync" &&
              !rebindingIds.has(id) &&
              key(entity.path) === key(prev.path) &&
              !localByKey.has(key(prev.path)) &&
              !linked(linkIdx, prev.path) &&
              !this.isLocalOutput(prev.path, outputIndex)
            );
          })
          .map(([id]) => id);
    const skippedLower = new Set(this.skippedPaths().map((file) => file.toLowerCase()));
    const unknown = [...local.keys()].filter(
      (file) =>
        !remoteKeys.has(key(file)) &&
        !remoteLower.has(file.toLowerCase()) &&
        !baseByPathKey.has(key(file)) &&
        !legacyBaseByPathKey.has(key(file)) &&
        !gitIgnoredAll.has(file) &&
        !skippedLower.has(file.toLowerCase()) &&
        !this.isLocalOutput(file, outputIndex),
    );
    if (!this.readOnly) {
      for (const movedId of goneIds) {
        const { path: file, hash, kind } = baseById.get(movedId)!;
        const target = unknown.find((candidate) => {
          const data = read(this.root, candidate, this.fs);
          return Boolean(data && matchesContentHash(data, kind, hash));
        });
        if (!target) continue;
        await this.attempt(target, () => this.moveRemote(movedId, file, target));
        if (this.entities.get(movedId)?.path !== target) continue;
        unknown.splice(unknown.indexOf(target), 1);
        const updated = { kind, hash, path: target };
        baseById.set(movedId, updated);
        this.syncedBaseIds.set(movedId, target);
        baseByPathKey.delete(key(file));
        baseByPathKey.set(key(target), { id: movedId, ...updated });
        const entry = remoteEntryById.get(movedId);
        if (entry) entry.path = target;
        byKey.delete(key(file));
        byKey.set(key(target), movedId);
        remoteKeys.delete(key(file));
        remoteKeys.add(key(target));
        remoteLower.add(target.toLowerCase());
      }
    }
    // Abort rather than delete everything when all synced files vanish at once.
    const synced: string[] = [];
    for (const [id, entity] of this.entities) {
      if (entity.kind === "folder" || entity.mode !== "sync") continue;
      const prev = baseById.get(id);
      if (
        (prev && key(entity.path) === key(prev.path)) ||
        legacyBaseByPathKey.has(key(entity.path))
      ) {
        synced.push(entity.path);
      }
    }
    if (
      synced.length &&
      synced.every((file) => !localByKey.has(key(file)) && !linked(linkIdx, file))
    ) {
      throw new FolderError(
        "None of the synced files are in the paper folder. Syncing resumes when they are back.",
      );
    }
    const baseRecordForId = (id: string, currentPath: string) => {
      if (rebindingIds.has(id)) return undefined;
      const prev = baseById.get(id);
      if (prev && key(prev.path) === key(currentPath)) return prev;
      return followedRenameBaseById.get(id) ?? replacedBaseById.get(id);
    };
    const baseTextForId = (id: string, currentPath: string) => {
      const record = baseRecordForId(id, currentPath);
      return record?.kind === "doc" ? this.store.baseText(this.link.id, record.hash) : undefined;
    };
    const known = new Map(this.docs);
    for (const doc of known.values()) this.clock.clearTimeout(doc.gap);
    this.docs.clear();
    const docs = tree.entries.filter((entry) => {
      const entity = this.entities.get(entry.id);
      return entry.kind === "doc" && entity?.mode === "sync" && !linked(linkIdx, entry.path);
    });
    const fresh = await limit(docs, async (entry) => {
      const previous = known.get(entry.id);
      if (previous && (await this.catchUp(previous, entry.path))) return null;
      return {
        joined: preJoined.get(entry.id) ?? (await this.joinDoc(entry.id, entry.path)),
        base: previous ? previous.agreed : baseTextForId(entry.id, entry.path),
        idBaseAtSamePath: !previous && !rebindingIds.has(entry.id) && samePathBaseIds.has(entry.id),
        authors: previous?.authors,
      };
    });
    this.check();
    for (const item of fresh) {
      if (!item) continue;
      const doc = this.newDoc(item.joined);
      if (item.authors) doc.authors = item.authors;
      else this.restoreAuthors(doc);
      this.docs.set(doc.id, doc);
      await this.attempt(
        doc.path,
        () =>
          this.resolveText(doc, item.base, localByKey.has(key(doc.path)), choice, {
            idBaseAtSamePath: item.idBaseAtSamePath,
            legacyMigration: hasLegacyBase,
          }),
        doc.id,
      );
    }
    for (const entry of tree.entries) {
      const entity = this.entities.get(entry.id);
      if (entry.kind === "file" && entity?.mode === "sync") {
        const samePathHash = baseRecordForId(entry.id, entry.path)?.hash;
        await this.attempt(
          entry.path,
          () =>
            this.resolveFile(
              entry.path,
              entry.id,
              entry.hash,
              samePathHash,
              localByKey.has(key(entry.path)),
              choice,
              {
                idBaseAtSamePath: !rebindingIds.has(entry.id) && samePathBaseIds.has(entry.id),
                legacyMigration: hasLegacyBase,
              },
            ),
          entry.id,
        );
      }
    }
    const skippedAfter = new Set(this.skippedPaths().map((file) => file.toLowerCase()));
    for (const file of local.keys()) {
      this.check();
      const fileKey = key(file);
      if (
        remoteKeys.has(fileKey) ||
        remoteLower.has(file.toLowerCase()) ||
        skippedAfter.has(file.toLowerCase())
      ) {
        continue;
      }
      if (this.isLocalOutput(file, outputIndex)) {
        this.localOutputSkipped.add(file);
        continue;
      }
      const entry = baseByPathKey.get(fileKey);
      if (!entry) {
        // Legacy path-keyed base entries are advisory only: keep local copy without uploading stale deleted files.
        if (legacyBaseByPathKey.has(fileKey)) continue;
        if (!gitIgnoredAll.has(file)) {
          await this.attempt(file, () => this.create(file, undefined, gitIgnoredAll, outputIndex));
        }
        continue;
      }
      // Cold remote delete: route through the pure planner. Never move or remove the local file.
      this.applyRemoteDeleted(entry.id, entry.kind, file, true, gitIgnoredAll, outputIndex);
    }
    this.missing.clear();
    this.baseDirty = true;
    this.commitState(true);
    for (const doc of this.docs.values()) {
      await this.flush(doc, gitIgnoredAll, outputIndex);
    }
    this.commitState();
    this.syncedAt = this.clock.now();
    this.set("synced");
    this.notify();
  }

  private async catchUp(doc: Doc, file: string) {
    try {
      const joined = await this.joinDoc(doc.id, file, doc.version);
      if (joined.type !== doc.type) return false;
      doc.path = file;
      doc.queue.clear();
      this.clock.clearTimeout(doc.gap);
      doc.gap = undefined;
      this.docs.set(doc.id, doc);
      for (const update of joined.updates.sort((a, b) => a.v - b.v)) {
        if (update.v === doc.version) await this.received(doc, update, true);
      }
      if (
        doc.version !== joined.version ||
        visible(doc, doc.server) !== visible(joined, joined.server)
      ) {
        this.drop(doc.id);
        return false;
      }
      if (doc.inflight) this.send(doc, true);
      return true;
    } catch (error) {
      if (connectionLevel(error)) throw error;
      this.drop(doc.id);
      return false;
    }
  }

  private async resolveText(
    doc: Doc,
    base: string | undefined,
    isPresent: boolean,
    choice?: Choice,
    context?: { idBaseAtSamePath?: boolean | undefined; legacyMigration?: boolean | undefined },
  ) {
    const remote = visible(doc, doc.server);
    const local = isPresent ? await this.readStable(doc.path) : null;
    if (isPresent && !local && this.fs.existsSync(NodePath.join(this.root, doc.path))) {
      this.skipped.add(doc.path);
      return;
    }
    if (!local) {
      const deleteGate = {
        ...this.entityGate(doc.id, "doc"),
        action: "delete" as const,
        source: "cold" as const,
        legacyMigration: context?.legacyMigration,
        idBaseAtSamePath: context?.idBaseAtSamePath,
        remoteMatchesBase: base !== undefined && normalize(base) === remote,
      };
      if (canMutateRemote(deleteGate)) {
        await this.removeRemote(doc.id, deleteGate);
        return;
      }
      this.writeLocal(doc, remote);
      doc.agreed = remote;
      return;
    }
    doc.eol = local.eol;
    doc.local = normalize(local.text);
    this.attribute(doc, doc.local);
    const mine = doc.local;
    if (mine === remote) {
      doc.agreed = remote;
      if (local.text !== remote && doc.eol === "\n") this.writeLocal(doc, remote);
      return;
    }
    if (base === undefined) {
      if (choice === "local" && !this.readOnly) return;
      this.conflict(doc.path, "file", {
        backup: this.store.backup(this.link.id, read(this.root, doc.path, this.fs)!),
      });
      this.writeLocal(doc, remote);
      doc.agreed = remote;
      return;
    }
    const merged = merge3(normalize(base), mine, remote);
    for (const conflict of merged.conflicts) this.conflict(doc.path, "text", conflict);
    if (merged.text !== doc.local) this.writeLocal(doc, merged.text);
    if (merged.text === remote) doc.agreed = remote;
    this.settle(doc);
  }

  private async resolveFile(
    file: string,
    id: string,
    remote: string | undefined,
    base: string | undefined,
    isPresent: boolean,
    choice?: Choice,
    context?: { idBaseAtSamePath?: boolean | undefined; legacyMigration?: boolean | undefined },
  ) {
    const data = isPresent ? read(this.root, file, this.fs) : null;
    const mine = data ? blobHash(data) : null;
    if (!data) {
      const deleteGate = {
        ...this.entityGate(id, "file"),
        action: "delete" as const,
        source: "cold" as const,
        legacyMigration: context?.legacyMigration,
        idBaseAtSamePath: context?.idBaseAtSamePath,
        remoteMatchesBase: Boolean(base && base === remote),
      };
      if (canMutateRemote(deleteGate)) await this.removeRemote(id, deleteGate);
      else await this.download(file, id);
      return;
    }
    if (!remote) {
      const theirs = await this.http!.download(`/project/${this.link.overleafId}/file/${id}`);
      remote = blobHash(theirs);
      this.entities.get(id)!.hash = remote;
    }
    if (mine === remote) {
      this.entities.get(id)!.agreed = remote;
      return;
    }
    if (this.readOnly && base === remote) {
      this.entities.get(id)!.agreed = base;
      return;
    }
    if (base === undefined ? choice === "local" : base === remote) {
      if (!this.readOnly) await this.upload(file, data, id);
      return;
    }
    // Every local overwrite backs up first, with no "matches old base" exemption (handled inside download()).
    await this.download(file, id);
  }

  private async received(doc: Doc, update: Update, replay = false) {
    if (update.v < doc.version) return;
    if (update.v > doc.version) {
      doc.queue.set(update.v, update);
      doc.gap ??= this.clock.setTimeout(() => {
        doc.gap = undefined;
        if (this.docs.get(doc.id) === doc) {
          this.fail(new ConnectionError("Overleaf updates arrived out of order."));
        }
      }, GAP_PATIENCE);
      return;
    }
    const source = update.meta?.source;
    const ours = Boolean(source && this.publicIds.includes(source));
    if (!update.op || (ours && doc.inflight && doc.origins.includes(source!))) {
      if (!doc.inflight) return;
      doc.server = apply(doc.type, doc.server, doc.inflight);
      doc.inflight = null;
      doc.origins = [];
      doc.version++;
    } else if (update.dup) {
      return;
    } else if (ours) {
      if (doc.inflight) [doc.inflight] = transformX(doc.type, doc.inflight, update.op);
      doc.server = apply(doc.type, doc.server, update.op);
      doc.version++;
    } else {
      await this.remote(doc, update.op, update.meta?.user_id);
    }
    for (let next = doc.queue.get(doc.version); next; next = doc.queue.get(doc.version)) {
      doc.queue.delete(doc.version);
      await this.received(doc, next, replay);
    }
    if (!doc.queue.size) {
      this.clock.clearTimeout(doc.gap);
      doc.gap = undefined;
    }
    if (this.docs.get(doc.id) !== doc) return;
    this.settle(doc);
    if (!replay) await this.flush(doc);
  }

  private ensureTrackedSync(
    id: string,
    kind: "doc" | "file",
    filePath: string,
    gitIgnored: boolean,
    outputIndex?: OutputIndex,
  ): boolean {
    const action = this.planFor({
      id,
      kind,
      path: filePath,
      localExists: this.fs.existsSync(NodePath.join(this.root, filePath)),
      hasBaseAtPath: true,
      excluded: this.excluded[id],
      gitIgnored,
      outputIndex: outputIndex ?? this.buildOutputIndex(),
    });
    if (action.kind === "sync") return true;
    this.unbindEntity(
      id,
      filePath,
      actionMode(action) as Exclude<EntitySyncMode, "sync">,
      actionReason(action),
    );
    this.commitState();
    this.hooks.status();
    return false;
  }

  private async remote(doc: Doc, op: Op, user?: string) {
    const isGitIgnored = (await this.hooks.ignored([doc.path])).has(doc.path);
    this.check();
    if (this.docs.get(doc.id) !== doc) return;
    if (!this.ensureTrackedSync(doc.id, "doc", doc.path, isGitIgnored)) return;
    const predicted = doc.inflight ? apply(doc.type, doc.server, doc.inflight) : doc.server;
    let incoming = op;
    if (doc.inflight) [doc.inflight, incoming] = transformX(doc.type, doc.inflight, op);
    doc.server = apply(doc.type, doc.server, op);
    doc.version++;
    if (doc.behind !== null) return;
    // Keep pre-update base until writing succeeds in case VCS pauses or folder vanishes mid-read.
    doc.behind = visible(doc, predicted);
    for (let attempt = 0; attempt < 5; attempt++) {
      const file = await this.readStable(doc.path);
      if (!file) break;
      doc.eol = file.eol;
      const before = normalize(file.text);
      const pending = editFor(doc.type, predicted, before);
      let local = incoming;
      if (pending) [, local] = transformX(doc.type, pending, incoming);
      const snapshot = pending ? apply(doc.type, predicted, pending) : predicted;
      const after = visible(doc, apply(doc.type, snapshot, local));
      this.attribute(doc, before);
      if (after === before) {
        doc.local = after;
        doc.behind = null;
        return;
      }
      const now = stat(this.root, doc.path, this.fs);
      if (now && now.size === file.stat.size && now.mtimeMs === file.stat.mtimeMs) {
        this.attribute(doc, after, user);
        this.writeLocal(doc, after);
        doc.behind = null;
        return;
      }
    }
  }

  private settle(doc: Doc) {
    const remote = visible(doc, doc.server);
    const isOutput = this.isLocalOutput(doc.path);
    const dirty = !isOutput && doc.local !== null && doc.local !== remote;
    if (!doc.inflight && !dirty && doc.agreed !== remote) {
      doc.agreed = remote;
      this.baseDirty = true;
    }
    if (dirty !== doc.dirty) {
      doc.dirty = dirty;
      this.hooks.status();
    }
  }

  private async flush(
    doc: Doc,
    preCheckedIgnored?: ReadonlySet<string>,
    outputIndex?: OutputIndex,
  ) {
    if (
      doc.inflight ||
      this.readOnly ||
      !this.socket ||
      doc.queue.size ||
      this.docs.get(doc.id) !== doc
    ) {
      return;
    }
    const entity = this.entities.get(doc.id);
    if (!entity || entity.mode !== "sync") return;
    const isGitIgnored = preCheckedIgnored
      ? preCheckedIgnored.has(doc.path)
      : (await this.hooks.ignored([doc.path])).has(doc.path);
    this.check();
    if (this.docs.get(doc.id) !== doc) return;
    if (!this.ensureTrackedSync(doc.id, "doc", doc.path, isGitIgnored, outputIndex)) return;
    const flushGate = { ...this.entityGate(doc.id, "doc"), action: "flush" as const };
    if (!canMutateRemote(flushGate)) {
      return;
    }
    const file = await this.readStable(doc.path);
    if (!file || doc.inflight || this.docs.get(doc.id) !== doc) return;
    doc.eol = file.eol;
    doc.local = normalize(file.text);
    this.attribute(doc, doc.local);
    const server = visible(doc, doc.server);
    if (doc.behind !== null) {
      const merged = merge3(doc.behind, doc.local, server);
      for (const conflict of merged.conflicts) this.conflict(doc.path, "text", conflict);
      if (merged.text !== doc.local) this.writeLocal(doc, merged.text);
      doc.behind = null;
    }
    // Require two consecutive empty reads before clearing a non-empty Overleaf doc.
    if (!doc.local && server && ++doc.emptied < 2) return;
    doc.emptied = 0;
    const tracking =
      this.tracking && doc.type === "history-ot"
        ? { userId: this.userId, ts: new Date(this.clock.now()).toISOString() }
        : undefined;
    let op = editFor(doc.type, doc.server, doc.local, tracking);
    if (!op) {
      this.settle(doc);
      return;
    }
    op =
      doc.type === "history-ot"
        ? (op as RawEditOperation[]).map(sanitizeHistoryOp)
        : sanitizeTextOp(op as TextOp);
    const after = visible(doc, apply(doc.type, doc.server, op));
    if (after !== doc.local) this.writeLocal(doc, after);
    if (after === server) {
      this.settle(doc);
      return;
    }
    doc.inflight = op;
    this.send(doc, false, flushGate);
    this.hooks.status();
  }

  private send(
    doc: Doc,
    again = false,
    gate?: Extract<RemoteMutationGateInput, { action: "flush" }>,
  ) {
    this.check();
    const effectiveGate = gate ?? { ...this.entityGate(doc.id, "doc"), action: "flush" as const };
    doc.sentAt = this.clock.now();
    doc.retried = again;
    if (this.socket && !doc.origins.includes(this.socket.publicId)) {
      doc.origins.push(this.socket.publicId);
    }
    const meta =
      this.tracking && doc.type === "sharejs-text-ot"
        ? { meta: { tc: NodeCrypto.randomBytes(9).toString("hex") } }
        : {};
    const update = {
      doc: doc.id,
      op: doc.inflight,
      v: doc.version,
      ...meta,
      ...(again ? { dupIfSource: this.publicIds } : {}),
    };
    const pending = this.mutator.applyOtUpdate(doc.id, doc.path, update, effectiveGate);
    if (!pending) {
      doc.inflight = null;
      return;
    }
    pending.catch((error) => {
      if ((error as { remote?: boolean }).remote) this.drop(doc.id);
      this.fail(error);
    });
  }

  private async event(name: string, args: unknown[]) {
    if (name === "otUpdateApplied") {
      const update = args[0] as Update;
      const doc = update && this.docs.get(update.doc);
      if (doc) await this.received(doc, update);
    } else if (name === "otUpdateError") {
      const doc = this.docs.get((args[1] as { doc_id?: string } | undefined)?.doc_id || "");
      if (doc) this.drop(doc.id);
      this.fail(
        new ConnectionError("Overleaf could not apply an edit. Papilot merges the file again."),
      );
    } else if (name === "reciveNewDoc" || name === "reciveNewFile") {
      const [folder, entity] = args as [string, { _id: string; name: string; hash?: string }];
      const existingById = this.entities.get(entity._id);
      if (existingById) {
        if (
          name === "reciveNewFile" &&
          existingById.kind === "file" &&
          existingById.mode === "sync" &&
          entity.hash &&
          entity.hash !== existingById.hash
        ) {
          const isGitIgnored = (await this.hooks.ignored([existingById.path])).has(
            existingById.path,
          );
          this.check();
          if (!this.ensureTrackedSync(entity._id, "file", existingById.path, isGitIgnored)) return;
          existingById.hash = entity.hash;
          await this.attempt(
            existingById.path,
            () => this.download(existingById.path, entity._id),
            entity._id,
          );
          this.notify();
          this.baseDirty = true;
        }
        return;
      }
      const parent = this.folders.get(folder);
      if (parent === undefined) return;
      const file = parent ? `${parent}/${entity.name}` : entity.name;
      const kind = name === "reciveNewDoc" ? "doc" : "file";
      const ci = this.isCaseInsensitive();
      const replacingSynced = [...this.entities].find(
        ([, known]) =>
          known.kind !== "folder" &&
          known.mode === "sync" &&
          (ci ? known.path.toLowerCase() === file.toLowerCase() : known.path === file),
      );
      const caseCollision =
        !replacingSynced &&
        [...this.entities.values()].some(
          (known) =>
            known.kind !== "folder" &&
            known.mode === "sync" &&
            known.path.toLowerCase() === file.toLowerCase(),
        );
      const outputIndex = this.buildOutputIndex(undefined, [
        ...Array.from(this.entities.values())
          .filter((item) => item.kind !== "folder")
          .map((item) => item.path),
        file,
      ]);
      const gitIgnored = (await this.hooks.ignored([file])).has(file);
      this.check();
      const legacyKey = `${LEGACY_EXCLUDED_PREFIX}${file.toLowerCase()}`;
      const pathKeyId = `${PATH_EXCLUDED_PREFIX}${file.toLowerCase()}`;
      const localExists = this.fs.existsSync(NodePath.join(this.root, file));
      const pathEntry = this.excluded[pathKeyId];
      const replacedRemoteDeleted =
        !(entity._id in this.excluded) && pathEntry?.reason === "remote-deleted";
      const action = this.planFor({
        id: entity._id,
        kind,
        path: file,
        localExists,
        caseCollision,
        hasBaseAtPath: Boolean(replacingSynced || replacedRemoteDeleted),
        excluded: replacedRemoteDeleted
          ? this.excluded[legacyKey]
          : this.lookupExcluded(entity._id, file),
        gitIgnored,
        outputIndex,
      });
      const mode = actionMode(action);
      const reason = actionReason(action);
      if (this.excluded[legacyKey] && mode === "sync") this.clearExcluded(legacyKey);
      if (this.excluded[pathKeyId] && mode === "sync") this.clearExcluded(pathKeyId);
      if (replacingSynced && mode === "sync") {
        this.entities.delete(replacingSynced[0]);
        this.drop(replacingSynced[0]);
        this.clearExcluded(replacingSynced[0]);
      }
      this.entities.set(entity._id, { kind, path: file, mode, hash: entity.hash });
      if (mode !== "sync") {
        if (reason === "local-output") {
          if (localExists) this.localOutputSkipped.add(file);
        } else {
          this.setExcluded(
            entity._id,
            file,
            mode,
            reason,
            action.kind === "skip" ? action.sticky : undefined,
          );
        }
        this.commitState();
        this.hooks.status();
        return;
      }
      this.clearExcluded(entity._id);
      this.commitState();
      await this.activateEntity(entity._id);
    } else if (name === "reciveNewFolder") {
      const [folder, entity] = args as [string, { _id: string; name: string }];
      const parent = this.folders.get(folder);
      if (parent === undefined || this.folders.has(entity._id)) return;
      const value = parent ? `${parent}/${entity.name}` : entity.name;
      const action = this.planFor({
        id: entity._id,
        kind: "folder",
        path: value,
        localExists: false,
      });
      const mode = actionMode(action);
      this.folders.set(entity._id, value);
      this.entities.set(entity._id, { kind: "folder", path: value, mode });
      if (action.kind === "skip") {
        this.setExcluded(entity._id, value, action.mode, action.reason);
        this.commitState();
        this.hooks.status();
      }
    } else if (name === "reciveEntityRename" || name === "reciveEntityMove") {
      const [id, value] = args as [string, string];
      const entity = this.entities.get(id);
      if (!entity) return;
      let target: string | null;
      if (name === "reciveEntityRename") {
        target =
          NodePath.posix.dirname(entity.path) === "."
            ? value
            : `${NodePath.posix.dirname(entity.path)}/${value}`;
      } else {
        const parent = this.folders.get(value);
        target =
          parent === undefined
            ? null
            : parent
              ? `${parent}/${NodePath.posix.basename(entity.path)}`
              : NodePath.posix.basename(entity.path);
      }
      if (target === null) {
        const unknownAction = this.planFor({
          id,
          kind: "doc",
          path: "",
          fromPath: entity.path,
          localExists: false,
        });
        if (unknownAction.kind === "skip") {
          if (entity.kind === "folder") {
            const children = [...this.entities].filter(
              ([, item]) => item.kind !== "folder" && item.path.startsWith(`${entity.path}/`),
            );
            for (const [childId, child] of children) {
              this.unbindEntity(
                childId,
                child.path,
                unknownAction.mode,
                unknownAction.reason,
                false,
                true,
              );
            }
            entity.mode = unknownAction.mode;
            this.setExcluded(id, entity.path, unknownAction.mode, unknownAction.reason);
          } else {
            this.unbindEntity(
              id,
              entity.path,
              unknownAction.mode,
              unknownAction.reason,
              false,
              true,
            );
          }
          this.commitState();
        }
        this.notify();
        return;
      }
      if (target === entity.path) return;
      if (entity.kind === "folder") {
        await this.relocateFolder(id, entity.path, target);
      } else {
        await this.relocateFile(id, entity.path, target);
      }
      this.baseDirty = true;
    } else if (name === "removeEntity") {
      const id = args[0] as string;
      const entity = this.entities.get(id);
      if (!entity) return;
      const gone =
        entity.kind === "folder"
          ? [...this.entities]
              .filter(
                ([, item]) => item.kind !== "folder" && item.path.startsWith(`${entity.path}/`),
              )
              .map(([key]) => key)
          : [id];
      const gonePaths = gone
        .map((key) => this.entities.get(key)?.path)
        .filter((file): file is string => Boolean(file));
      const gitIgnoredGone = gonePaths.length
        ? await this.hooks.ignored(gonePaths)
        : new Set<string>();
      this.check();
      const outputIndex = this.buildOutputIndex();
      for (const key of gone) {
        const item = this.entities.get(key);
        if (!item) continue;
        const localExists = this.fs.existsSync(NodePath.join(this.root, item.path));
        this.applyRemoteDeleted(
          key,
          item.kind,
          item.path,
          localExists,
          gitIgnoredGone,
          outputIndex,
        );
      }
      if (entity.kind === "folder") {
        for (const [key, item] of Array.from(this.entities)) {
          if (
            item.kind === "folder" &&
            (item.path === entity.path || item.path.startsWith(`${entity.path}/`))
          ) {
            this.entities.delete(key);
            this.folders.delete(key);
          }
        }
      } else {
        this.entities.delete(id);
      }
      this.baseDirty = true;
      this.commitState();
      this.hooks.status();
      this.notify();
    } else if (name === "clientTracking.clientUpdated") {
      const user = args[0] as {
        id: string;
        user_id?: string;
        name?: string;
        email?: string;
        doc_id?: string;
        row?: number;
        column?: number;
      };
      if (user?.id && user.id !== this.socket?.publicId) {
        this.visit(user.id, {
          id: user.user_id || ANONYMOUS,
          name: fullName(user),
          doc: user.doc_id,
          line: user.row,
          column: user.column,
          seen: this.clock.now(),
        });
      }
    } else if (name === "clientTracking.clientDisconnected") {
      this.visit(args[0] as string, null);
    } else if (name === "toggle-track-changes") {
      this.track(args[0] as boolean | Record<string, boolean>);
    } else if (name === "projectNameUpdated") {
      this.name = String(args[0] || this.name);
      this.link.name = this.name;
      this.store.saveLink(this.link);
      this.hooks.status();
    } else if (name === "project:access:revoked") {
      this.fail(new AccessError("This Overleaf account cannot open the project."));
    }
  }

  private setExcluded(
    id: string,
    path: string,
    mode: Exclude<EntitySyncMode, "sync">,
    reason?: SkipReason,
    sticky?: boolean,
  ) {
    const nextValue: ExcludedEntity = {
      path,
      mode,
      ...(reason ? { reason } : {}),
      ...(sticky ? { sticky: true } : {}),
    };
    const put = (key: string) => {
      const prev = this.excluded[key];
      if (
        prev &&
        prev.path === nextValue.path &&
        prev.mode === nextValue.mode &&
        prev.reason === nextValue.reason &&
        prev.sticky === nextValue.sticky
      ) {
        return;
      }
      this.excluded[key] = nextValue;
      this.excludedDirty = true;
    };
    put(id);
    if (path && !id.startsWith(PATH_EXCLUDED_PREFIX) && !id.startsWith(LEGACY_EXCLUDED_PREFIX)) {
      put(`${PATH_EXCLUDED_PREFIX}${path.toLowerCase()}`);
    }
  }

  private clearExcluded(id: string) {
    if (!(id in this.excluded)) return;
    delete this.excluded[id];
    this.excludedDirty = true;
  }

  private clearExcludedForRebind(id: string, path: string) {
    this.clearExcluded(id);
    if (path) {
      const lower = path.toLowerCase();
      this.clearExcluded(`${PATH_EXCLUDED_PREFIX}${lower}`);
      this.clearExcluded(`${LEGACY_EXCLUDED_PREFIX}${lower}`);
    }
  }

  private applyRemoteDeleted(
    id: string,
    kind: "doc" | "file" | "folder",
    path: string,
    localExists: boolean,
    gitIgnoredSet: ReadonlySet<string>,
    outputIndex: OutputIndex,
  ) {
    const existing = this.lookupExcluded(id, path);
    const action = this.planFor({
      id,
      kind,
      path,
      localExists,
      present: false,
      hasBaseAtPath: this.syncedBaseIds.has(id) || this.entities.get(id)?.mode === "sync",
      excluded: existing,
      gitIgnored: gitIgnoredSet.has(path),
      outputIndex,
    });
    if (action.kind === "remote-deleted") {
      const mode: Exclude<EntitySyncMode, "sync"> = localExists
        ? "skip-local-owned"
        : (existing?.mode ?? "skip-remote-only");
      if (action.reason === "local-output") {
        if (localExists) this.localOutputSkipped.add(path);
        if (existing) this.setExcluded(id, path, mode, existing.reason ?? "local-output", true);
      } else {
        this.localOutputSkipped.delete(path);
        const reason: SkipReason | undefined =
          action.reason === "excluded"
            ? existing && (existing.reason ?? "local-collision")
            : action.reason === "remote-deleted"
              ? action.recordStickyRemoteDeleted
                ? "remote-deleted"
                : undefined
              : action.reason;
        if (reason) this.setExcluded(id, path, mode, reason, true);
      }
    }
    this.syncedBaseIds.delete(id);
    this.entities.delete(id);
    this.drop(id);
    this.baseDirty = true;
  }

  private clearRemoteDeleted(target: string): string | undefined {
    const lower = target.toLowerCase();
    let filePath: string | undefined;
    for (const [k, entry] of Object.entries(this.excluded)) {
      if (
        entry.reason === "remote-deleted" &&
        (k === target || entry.path.toLowerCase() === lower)
      ) {
        filePath = entry.path;
        this.clearExcluded(k);
      }
    }
    if (filePath) this.clearExcluded(`${PATH_EXCLUDED_PREFIX}${filePath.toLowerCase()}`);
    return filePath;
  }

  /** Explicit user action ("Restore to Overleaf") for a file in sticky remoteDeleted state. */
  async restoreRemoteDeleted(target: string) {
    return this.work(async () => {
      const filePath = this.clearRemoteDeleted(target) ?? target;
      this.commitState(true);
      const data = read(this.root, filePath, this.fs);
      if (data && !this.readOnly) await this.attempt(filePath, () => this.create(filePath, data));
      this.hooks.status();
      this.notify();
    });
  }

  /** Explicit user action ("Delete locally") for a file in sticky remoteDeleted state. */
  async deleteRemoteDeleted(target: string) {
    return this.work(() => {
      const filePath = this.clearRemoteDeleted(target);
      if (!filePath) return;
      remove(this.root, filePath, this.fs);
      this.seen.delete(this.pathKey(filePath));
      this.commitState(true);
      this.hooks.status();
      this.notify();
    });
  }

  private persistPendingMoves() {
    if (this.state === "synced") {
      this.pendingMovesDirty = true;
      this.commitState(true);
      return;
    }
    const existing = this.store.syncState(this.link.id);
    const pendingMoves = this.pendingMoves.length ? [...this.pendingMoves] : undefined;
    this.store.saveSyncState(
      this.link.id,
      {
        base: existing.base,
        excluded: existing.excluded,
        ...(pendingMoves ? { pendingMoves } : {}),
      },
      new Map(),
    );
    this.pendingMovesDirty = false;
  }

  private moveWithJournalIntent(
    id: string,
    from: string,
    to: string,
  ): "moved" | "collision" | "unsupported" {
    const intent: PendingMove = { id, from, to };
    this.pendingMoves = [
      ...this.pendingMoves.filter((i) => !(i.id === id && i.from === from && i.to === to)),
      intent,
    ];
    this.persistPendingMoves();
    try {
      moveNoClobber(this.root, from, to, this.fs);
      return "moved";
    } catch (error) {
      if (error instanceof DestinationExistsError) return "collision";
      if (error instanceof MoveUnsupportedError) return "unsupported";
      throw error;
    } finally {
      this.pendingMoves = this.pendingMoves.filter((i) => i !== intent);
      this.persistPendingMoves();
    }
  }

  /** Explicit user action ("Sync this file") releasing a sticky exclusion through conflict-first rebinding. */
  async syncExcluded(target: string) {
    return this.work(async () => {
      const lower = target.toLowerCase();
      const matched = [...this.entities].find(
        ([id, entity]) => id === target || entity.path.toLowerCase() === lower,
      );
      if (matched) {
        const [matchedId, entity] = matched;
        this.clearExcludedForRebind(matchedId, entity.path);
        if (entity.kind !== "folder") {
          await this.activateEntity(matchedId, true);
        } else {
          entity.mode = "sync";
          this.commitState();
          this.hooks.status();
        }
        return;
      }
      this.clearExcluded(`${PATH_EXCLUDED_PREFIX}${lower}`);
      this.clearExcluded(`${LEGACY_EXCLUDED_PREFIX}${lower}`);
      this.commitState();
      this.hooks.status();
    });
  }

  private unbindEntity(
    id: string,
    newPath: string,
    newMode: Exclude<EntitySyncMode, "sync">,
    reason?: SkipReason,
    keepOldLocal = true,
    backupOld = false,
    sticky?: boolean,
  ) {
    const entity = this.entities.get(id);
    if (!entity) return;
    const oldPath = entity.path;
    if (backupOld && entity.kind !== "folder" && entity.mode === "sync") {
      const data = read(this.root, oldPath, this.fs);
      if (data) {
        this.conflict(oldPath, "file", { backup: this.store.backup(this.link.id, data) });
        if (!keepOldLocal) {
          remove(this.root, oldPath, this.fs);
          this.seen.delete(this.pathKey(oldPath));
        }
      }
    }
    this.drop(id);
    this.missing.delete(this.pathKey(oldPath));
    this.localOutputSkipped.delete(oldPath);
    this.syncedBaseIds.delete(id);
    entity.path = newPath;
    entity.mode = newMode;
    delete entity.agreed;
    this.setExcluded(id, newPath, newMode, reason, sticky);
    if (oldPath && oldPath.toLowerCase() !== newPath.toLowerCase() && keepOldLocal) {
      this.setExcluded(
        `${PATH_EXCLUDED_PREFIX}${oldPath.toLowerCase()}`,
        oldPath,
        "skip-local-owned",
        reason ?? "local-collision",
        true,
      );
    }
    this.baseDirty = true;
  }

  private async activateEntity(id: string, rebinding = false) {
    const entity = this.entities.get(id);
    if (!entity || entity.kind === "folder") return;
    if (!rebinding && entity.mode !== "sync") return;
    let activated = false;
    await this.attempt(
      entity.path,
      async () => {
        if (entity.kind === "doc") {
          const doc = this.newDoc(await this.joinDoc(id, entity.path));
          this.docs.set(doc.id, doc);
          await this.resolveText(
            doc,
            undefined,
            this.fs.existsSync(NodePath.join(this.root, entity.path)),
          );
        } else {
          const data = read(this.root, entity.path, this.fs);
          const localHash = data ? blobHash(data) : null;
          if (!data || localHash !== entity.hash) {
            await this.download(entity.path, id);
          } else {
            entity.agreed = entity.hash;
          }
        }
        activated = true;
      },
      id,
    );
    if (activated && rebinding) {
      entity.mode = "sync";
      this.clearExcludedForRebind(id, entity.path);
      this.syncedBaseIds.set(id, entity.path);
    }
    this.baseDirty = true;
    if (activated && rebinding) {
      this.commitState();
      this.hooks.status();
    }
  }

  private moveLocalTrackedFile(
    id: string,
    from: string,
    to: string,
  ): "moved" | "collision" | "unsupported" {
    const source = NodePath.join(this.root, from);
    const target = NodePath.join(this.root, to);
    const sourceStat = this.fs.existsSync(source) ? this.fs.lstatSync(source) : null;
    if (sourceStat && !sourceStat.isSymbolicLink() && sourceStat.isFile()) {
      if (from.toLowerCase() === to.toLowerCase() && sameFile(source, target, this.fs)) {
        // Case-only rename on a case-insensitive volume already points to the same inode: leave disk untouched.
        if (!this.diskSpelling.has(id)) this.diskSpelling.set(id, from);
      } else {
        const result = this.moveWithJournalIntent(id, from, to);
        if (result !== "moved") return result;
        this.diskSpelling.set(id, to);
      }
    }
    const entity = this.entities.get(id);
    if (entity) {
      entity.path = to;
      entity.mode = "sync";
    }
    const doc = this.docs.get(id);
    if (doc) doc.path = to;
    this.syncedBaseIds.set(id, to);
    const fromKey = this.pathKey(from);
    const toKey = this.pathKey(to);
    const seenValue = this.seen.get(fromKey);
    if (seenValue) {
      this.seen.delete(fromKey);
      this.seen.set(toKey, seenValue);
    }
    if (this.localOutputSkipped.delete(from)) {
      this.localOutputSkipped.add(to);
    }
    return "moved";
  }

  private async relocateChild(
    id: string,
    entity: Entity,
    from: string,
    to: string,
    gitIgnoredSet: ReadonlySet<string>,
    outputIndex: OutputIndex,
    caseCollision: boolean,
  ): Promise<boolean> {
    const lowerTo = to.toLowerCase();
    const fromUntouchable = gitIgnoredSet.has(from) || linked(this.linkIndex, from);
    const sameCaseInode =
      from.toLowerCase() === lowerTo &&
      sameFile(NodePath.join(this.root, from), NodePath.join(this.root, to), this.fs);
    const destExists = !sameCaseInode && this.fs.existsSync(NodePath.join(this.root, to));
    const action = this.planFor({
      id,
      kind: entity.kind,
      path: to,
      fromPath: from,
      localExists: destExists,
      caseCollision,
      excluded: this.lookupExcluded(id, to),
      gitIgnored: gitIgnoredSet.has(to),
      outputIndex,
    });
    if (action.kind !== "sync") {
      const nextMode: Exclude<EntitySyncMode, "sync"> =
        action.kind === "skip" ? action.mode : "skip-local-owned";
      const nextReason = actionReason(action) ?? "local-collision";
      const nextSticky = action.kind === "skip" ? action.sticky : undefined;
      if (entity.mode !== "sync" || id in this.excluded) {
        entity.path = to;
        entity.mode = nextMode;
        this.setExcluded(id, to, nextMode, nextReason, true);
        if (from.toLowerCase() !== lowerTo) {
          this.setExcluded(
            `${PATH_EXCLUDED_PREFIX}${from.toLowerCase()}`,
            from,
            this.fs.existsSync(NodePath.join(this.root, from)) ? "skip-local-owned" : nextMode,
            nextReason,
            true,
          );
        }
      } else if (fromUntouchable) {
        this.unbindEntity(id, to, nextMode, nextReason, true, false, nextSticky);
      } else {
        this.unbindEntity(id, to, nextMode, nextReason, false, true, nextSticky);
      }
      return false;
    }
    if (fromUntouchable) {
      this.drop(id);
      this.missing.delete(this.pathKey(from));
      this.syncedBaseIds.delete(id);
      entity.path = to;
      entity.mode = "sync";
      delete entity.agreed;
      this.setExcluded(
        `${PATH_EXCLUDED_PREFIX}${from.toLowerCase()}`,
        from,
        "skip-local-owned",
        linked(this.linkIndex, from) ? "linked" : "git-ignored",
      );
      await this.activateEntity(id);
      return true;
    }
    if (this.moveLocalTrackedFile(id, from, to) !== "moved") {
      this.unbindEntity(id, to, "skip-local-owned", "local-collision", true, true, true);
      return false;
    }
    return true;
  }

  private async refreshGitIgnored(paths: Iterable<string>): Promise<Set<string>> {
    const list = [...paths];
    const ignoredSet = list.length ? await this.hooks.ignored(list) : new Set<string>();
    this.check();
    for (const p of list) {
      if (ignoredSet.has(p)) this.liveGitIgnored.add(p);
      else this.liveGitIgnored.delete(p);
    }
    return ignoredSet;
  }

  private async relocateFile(id: string, from: string, to: string) {
    this.check();
    const entity = this.entities.get(id);
    if (!entity || entity.kind === "folder") return;
    const gitIgnoredSet = await this.refreshGitIgnored(from === to ? [to] : [from, to]);
    const caseCollision = [...this.entities].some(
      ([otherId, known]) =>
        otherId !== id &&
        known.kind !== "folder" &&
        known.mode === "sync" &&
        known.path.toLowerCase() === to.toLowerCase(),
    );
    const projectedRemotePaths = [...this.entities]
      .filter(([, item]) => item.kind !== "folder")
      .map(([otherId, item]) => (otherId === id ? to : item.path));
    const outputIndex = this.buildOutputIndex(undefined, projectedRemotePaths);
    await this.relocateChild(id, entity, from, to, gitIgnoredSet, outputIndex, caseCollision);
    this.commitState();
    this.hooks.status();
    this.notify();
  }

  private async relocateFolder(folderId: string, from: string, to: string) {
    this.check();
    const windows = this.fs.platform === "win32";
    const renamePrefix = (entryPath: string) =>
      entryPath === from
        ? to
        : entryPath.startsWith(`${from}/`)
          ? to + entryPath.slice(from.length)
          : entryPath;

    const children = [...this.entities].filter(
      ([, item]) => item.kind !== "folder" && item.path.startsWith(`${from}/`),
    );
    const pathsToCheck = new Set<string>();
    for (const [, child] of children) {
      pathsToCheck.add(child.path);
      pathsToCheck.add(renamePrefix(child.path));
    }
    const gitIgnoredSet = await this.refreshGitIgnored(pathsToCheck);
    const projectedRemoteDests = [...this.entities.values()]
      .filter((item) => item.kind !== "folder")
      .map((item) => renamePrefix(item.path));
    const outputIndex = this.buildOutputIndex(
      scan(this.root, this.fs).keys(),
      projectedRemoteDests,
    );
    const seenDestLower = new Set(
      [...this.entities.values()]
        .filter(
          (item) =>
            item.kind !== "folder" && item.mode === "sync" && !item.path.startsWith(`${from}/`),
        )
        .map((item) => item.path.toLowerCase()),
    );
    const isCaseOnlyRename = from.toLowerCase() === to.toLowerCase();

    for (const [childId, child] of children) {
      const dest = renamePrefix(child.path);
      const lower = dest.toLowerCase();
      if (
        await this.relocateChild(
          childId,
          child,
          child.path,
          dest,
          gitIgnoredSet,
          outputIndex,
          seenDestLower.has(lower),
        )
      ) {
        seenDestLower.add(lower);
      }
    }
    for (const [id, entity] of this.entities) {
      if (entity.kind !== "folder") continue;
      if (id !== folderId && !entity.path.startsWith(`${from}/`)) continue;
      const nextPath = renamePrefix(entity.path);
      const action = this.planFor({
        id,
        kind: "folder",
        path: nextPath,
        fromPath: entity.path,
        localExists: false,
        excluded: this.excluded[id],
        outputIndex,
      });
      entity.path = nextPath;
      entity.mode = actionMode(action);
      if (action.kind === "skip") {
        this.setExcluded(id, nextPath, action.mode, action.reason, action.sticky);
      }
    }
    for (const [id, folder] of this.folders) this.folders.set(id, renamePrefix(folder));
    this.commitState();
    if (!isCaseOnlyRename && !unsafeName(from, windows) && !ignored(from)) {
      const sourceDir = NodePath.join(this.root, from);
      try {
        if (
          this.fs.existsSync(sourceDir) &&
          !this.fs.lstatSync(sourceDir).isSymbolicLink() &&
          this.fs.lstatSync(sourceDir).isDirectory()
        ) {
          this.fs.rmdirSync(sourceDir);
        }
      } catch {
        // Non-empty folder still holds untracked, symlinked, or excluded local files.
        this.logger.warn(
          "Overleaf sync: moved tracked files individually from %s to %s; untracked or symlinked entries were left behind.",
          from,
          to,
        );
      }
    }
    this.hooks.status();
    this.notify();
  }

  private async tick() {
    if (!this.socket || this.socket.closed) return;
    if (this.hooks.busy()) {
      this.set("paused");
      this.socket.close();
      return;
    }
    if (!present(this.root, this.fs)) {
      this.fail(new FolderError("The paper folder is missing. Syncing resumes when it is back."));
      return;
    }
    const now = this.clock.now();
    const files = scan(this.root, this.fs);
    const ci = this.isCaseInsensitive();
    const key = (file: string) => (this.isCaseInsensitiveForFile(file) ? file.toLowerCase() : file);
    this.setLinks(files.links, ci);

    // Build per-poll O(1) lookup indexes once per tick.
    const localByKey = new Map<string, { path: string; stat: LocalFile }>();
    const allPathsToCheck = new Set<string>();
    for (const [file, value] of files) {
      localByKey.set(key(file), { path: file, stat: value });
      allPathsToCheck.add(file);
    }
    for (const entity of this.entities.values()) {
      if (entity.kind !== "folder") allPathsToCheck.add(entity.path);
    }
    const outputIndex = this.buildOutputIndex(files.keys());
    const gitIgnoredAll = allPathsToCheck.size
      ? await this.hooks.ignored([...allPathsToCheck])
      : new Set<string>();
    this.check();
    this.liveGitIgnored = new Set(gitIgnoredAll);

    for (const doc of this.docs.values()) {
      if (!doc.inflight) continue;
      if (now - doc.sentAt > GIVE_UP_AFTER) {
        this.fail(new ConnectionError("Overleaf did not confirm an edit. Papilot reconnects."));
        return;
      }
      if (!doc.retried && now - doc.sentAt > RESEND_AFTER) this.send(doc, true);
    }

    // Re-plan every non-folder entity (synced and skipped) through the single pure planner.
    let statusChanged = false;
    const toActivate: string[] = [];
    for (const [id, entity] of this.entities) {
      if (entity.kind === "folder" || this.operationalSkipped.has(id)) continue;
      const entityKey = key(entity.path);
      const localHit = localByKey.get(entityKey);
      const isLinked = linked(this.linkIndex, entity.path);
      const isGitIgnored =
        gitIgnoredAll.has(entity.path) || Boolean(localHit && gitIgnoredAll.has(localHit.path));
      const prevExcluded = this.excluded[id];
      const action = this.planFor({
        id,
        kind: entity.kind,
        path: entity.path,
        localExists: Boolean(localHit),
        linked: isLinked,
        hasBaseAtPath:
          entity.mode === "sync" &&
          (this.syncedBaseIds.get(id) !== undefined || Boolean(entity.agreed) || this.docs.has(id)),
        excluded: entity.mode === "sync" ? undefined : prevExcluded,
        gitIgnored: isGitIgnored,
        outputIndex,
      });
      if (entity.mode === "sync") {
        if (action.kind !== "sync") {
          const nextMode: Exclude<EntitySyncMode, "sync"> =
            action.kind === "skip" ? action.mode : "skip-local-owned";
          const nextReason: SkipReason = action.kind === "skip" ? action.reason : "local-collision";
          this.unbindEntity(id, entity.path, nextMode, nextReason);
          statusChanged = true;
        }
      } else if (isRebinding(action)) {
        toActivate.push(id);
      } else if (action.kind === "skip" && prevExcluded) {
        this.setExcluded(id, entity.path, action.mode, action.reason, action.sticky);
      }
    }
    for (const id of toActivate) {
      await this.activateEntity(id, true);
      const activated = this.entities.get(id);
      if (activated?.mode === "sync") {
        statusChanged = true;
        const currentStat = stat(this.root, activated.path, this.fs);
        if (currentStat) {
          this.seen.set(key(activated.path), currentStat);
          localByKey.set(key(activated.path), { path: activated.path, stat: currentStat });
          files.set(activated.path, currentStat);
        }
      }
    }

    const byKey = new Map<string, string>();
    const remoteLower = new Set<string>();
    for (const [id, entity] of this.entities) {
      if (entity.kind === "folder") continue;
      remoteLower.add(entity.path.toLowerCase());
      if (entity.mode === "sync" && !this.operationalSkipped.has(id)) {
        byKey.set(key(entity.path), id);
      }
    }
    // Keep local-only build output skip status accurate for both tracked and newly built outputs.
    for (const outputFile of this.localOutputSkipped) {
      if (!localByKey.has(key(outputFile)) || !this.isLocalOutput(outputFile, outputIndex)) {
        this.localOutputSkipped.delete(outputFile);
        statusChanged = true;
      }
    }
    for (const [file] of files) {
      if (
        !byKey.has(key(file)) &&
        !gitIgnoredAll.has(file) &&
        this.isLocalOutput(file, outputIndex)
      ) {
        if (!this.localOutputSkipped.has(file)) {
          this.localOutputSkipped.add(file);
          statusChanged = true;
        }
      }
    }
    const missing: string[] = [];
    for (const [entityKey, id] of byKey) {
      const entity = this.entities.get(id)!;
      if (
        localByKey.has(entityKey) ||
        linked(this.linkIndex, entity.path) ||
        this.isLocalOutput(entity.path, outputIndex)
      ) {
        this.missing.delete(entityKey);
        continue;
      }
      this.missing.set(entityKey, (this.missing.get(entityKey) ?? 0) + 1);
      missing.push(entityKey);
    }

    const added: string[] = [];
    for (const [file, value] of files) {
      const fileKey = key(file);
      const id = byKey.get(fileKey);
      if (id) {
        const entity = this.entities.get(id)!;
        const prevSpelling = this.diskSpelling.get(id);
        // On a case-insensitive volume, only push a case-only rename when local disk spelling itself changed
        // (never revert a coauthor's remote case-only rename when we intentionally left the local inode in place).
        if (
          this.isCaseInsensitiveForFile(file) &&
          !this.readOnly &&
          file !== entity.path &&
          prevSpelling !== undefined &&
          prevSpelling !== file &&
          NodePath.posix.dirname(file) === NodePath.posix.dirname(entity.path)
        ) {
          await this.attempt(file, () => this.moveRemote(id, entity.path, file), id);
        }
        this.diskSpelling.set(id, file);
      }
      const before = this.seen.get(fileKey);
      if (before && before.size === value.size && before.mtimeMs === value.mtimeMs) continue;
      this.seen.set(fileKey, value);
      this.missing.delete(fileKey);
      if (!id) {
        added.push(file);
        continue;
      }
      const entity = this.entities.get(id)!;
      if (this.readOnly) continue;
      if (entity.kind === "doc") {
        const doc = this.docs.get(id);
        if (doc) await this.flush(doc, gitIgnoredAll, outputIndex);
      } else {
        const data = read(this.root, file, this.fs);
        if (data && blobHash(data) !== entity.hash) {
          await this.attempt(
            entity.path,
            () => this.upload(entity.path, data, id, gitIgnoredAll, outputIndex),
            id,
          );
        }
      }
    }
    for (const seenKey of Array.from(this.seen.keys())) {
      if (!localByKey.has(seenKey) && !byKey.has(seenKey)) this.seen.delete(seenKey);
    }
    for (const doc of this.docs.values()) {
      if (doc.emptied && !this.isLocalOutput(doc.path, outputIndex)) {
        await this.flush(doc, gitIgnoredAll, outputIndex);
      }
    }
    if (statusChanged) this.hooks.status();
    if (this.readOnly) {
      this.commitState();
      return;
    }

    const skippedLower = new Set(this.skippedPaths().map((file) => file.toLowerCase()));
    const moves: [string, string][] = [];
    const creations: [string, Buffer][] = [];
    // Build O(1) lookup maps for missing entities so move-matching stays linear.
    const missingDocByText = new Map<string, string[]>();
    const missingFileByHash = new Map<string, string[]>();
    const missingSet = new Set(missing);
    if (missing.length > 0 && added.length > 0) {
      for (const oldKey of missing) {
        const id = byKey.get(oldKey)!;
        const entity = this.entities.get(id)!;
        if (entity.kind === "doc") {
          const doc = this.docs.get(id);
          if (!doc) continue;
          const text = visible(doc, doc.server);
          const list = missingDocByText.get(text) ?? [];
          list.push(oldKey);
          missingDocByText.set(text, list);
        } else if (entity.hash) {
          const list = missingFileByHash.get(entity.hash) ?? [];
          list.push(oldKey);
          missingFileByHash.set(entity.hash, list);
        }
      }
    }
    const popCandidate = (map: Map<string, string[]>, lookup: string) => {
      const candidates = map.get(lookup);
      if (!candidates) return undefined;
      for (let i = 0; i < candidates.length; i++) {
        const candidate = candidates[i]!;
        if (missingSet.has(candidate)) {
          candidates.splice(0, i + 1);
          return candidate;
        }
      }
      return undefined;
    };
    for (const file of added) {
      if (
        this.isLocalOutput(file, outputIndex) ||
        gitIgnoredAll.has(file) ||
        skippedLower.has(file.toLowerCase()) ||
        remoteLower.has(file.toLowerCase())
      ) {
        continue;
      }
      const data = read(this.root, file, this.fs);
      if (!data) continue;
      const text = decode(data);
      const movedKey =
        (text !== null ? popCandidate(missingDocByText, normalize(text)) : undefined) ??
        popCandidate(missingFileByHash, blobHash(data));
      if (movedKey) {
        missingSet.delete(movedKey);
        moves.push([movedKey, file]);
      } else {
        creations.push([file, data]);
      }
    }
    const remainingMissing = [...missingSet];
    if (remainingMissing.length && remainingMissing.length === byKey.size) {
      this.fail(
        new FolderError(
          "None of the synced files are in the paper folder. Syncing resumes when they are back.",
        ),
      );
      return;
    }
    for (const [fromKey, to] of moves) {
      this.missing.delete(fromKey);
      const id = byKey.get(fromKey)!;
      const fromPath = this.entities.get(id)?.path ?? fromKey;
      await this.attempt(to, () => this.moveRemote(id, fromPath, to));
    }
    for (const [file, data] of creations) {
      await this.attempt(file, () => this.create(file, data, gitIgnoredAll, outputIndex));
    }
    // Require two consecutive missing scans and positive gate authorization before deleting remotely.
    for (const missingKey of remainingMissing) {
      const count = this.missing.get(missingKey) ?? 0;
      if (count < 2) continue;
      const id = byKey.get(missingKey);
      const entity = id ? this.entities.get(id) : undefined;
      if (!id || !entity) {
        this.missing.delete(missingKey);
        continue;
      }
      const deleteGate: Extract<RemoteMutationGateInput, { action: "delete" }> = {
        ...this.entityGate(id, entity.kind === "file" ? "file" : "doc"),
        action: "delete",
        source: "live",
        localOutput: this.isLocalOutput(entity.path, outputIndex),
        observedMissingCount: count,
      };
      if (canMutateRemote(deleteGate)) {
        this.missing.delete(missingKey);
        await this.attempt(entity.path, () => this.removeRemote(id, deleteGate));
      }
    }
    this.commitState();
  }

  private async folderFor(folder: string): Promise<string> {
    if (folder === "" || folder === ".") return this.rootFolder;
    for (const [id, value] of this.folders) if (value === folder) return id;
    const parent = await this.folderFor(NodePath.posix.dirname(folder));
    this.check();
    const created = await this.mutator.createFolder(
      parent,
      folder,
      NodePath.posix.basename(folder),
      {
        action: "create-folder",
        readOnly: this.readOnly,
        classifiedMode: "sync",
        localOutput: false,
      },
    );
    if (!created) throw new Error("Overleaf refused the change.");
    this.folders.set(created._id, folder);
    this.entities.set(created._id, { kind: "folder", path: folder, mode: "sync" });
    return created._id;
  }

  private async upload(
    file: string,
    data: Buffer,
    existingId?: string,
    preCheckedIgnored?: ReadonlySet<string>,
    outputIndex?: OutputIndex,
  ) {
    const isGitIgnored = preCheckedIgnored
      ? preCheckedIgnored.has(file)
      : (await this.hooks.ignored([file])).has(file);
    this.check();
    const entity = existingId ? this.entities.get(existingId) : undefined;
    const action = this.planFor({
      id: existingId ?? "",
      kind: entity?.kind ?? (decode(data) !== null ? "doc" : "file"),
      path: file,
      localExists: Boolean(existingId),
      hasBaseAtPath: Boolean(existingId),
      excluded: this.lookupExcluded(existingId, file),
      gitIgnored: isGitIgnored,
      outputIndex: outputIndex ?? this.buildOutputIndex(),
    });
    if (action.kind !== "sync") {
      if (action.kind === "skip" && action.reason === "local-output") {
        this.localOutputSkipped.add(file);
        this.hooks.status();
      }
      if (existingId) {
        this.unbindEntity(
          existingId,
          file,
          actionMode(action) as Exclude<EntitySyncMode, "sync">,
          actionReason(action),
        );
        this.commitState();
        this.hooks.status();
      }
      return;
    }
    const gate: Extract<RemoteMutationGateInput, { action: "create" | "overwrite" }> = existingId
      ? { ...this.entityGate(existingId, "file"), action: "overwrite" }
      : { action: "create", readOnly: this.readOnly, classifiedMode: "sync", localOutput: false };
    if (!canMutateRemote(gate)) return;
    if (data.length > 50 * 1024 * 1024) {
      this.skipped.add(file);
      this.hooks.status();
      return;
    }
    const folder = await this.folderFor(NodePath.posix.dirname(file));
    this.check();
    const result = await this.mutator.uploadFile(
      folder,
      file,
      NodePath.posix.basename(file),
      data,
      gate,
      existingId,
    );
    if (!result) return;
    if (!result.success || !result.entity_id) throw new Error("Overleaf refused the change.");
    for (const [id, known] of this.entities) {
      if (known.path === file && id !== result.entity_id) {
        this.entities.delete(id);
        this.drop(id);
        this.syncedBaseIds.delete(id);
        this.clearExcluded(id);
      }
    }
    const hash = result.hash ?? blobHash(data);
    this.entities.set(result.entity_id, {
      kind: result.entity_type === "doc" ? "doc" : "file",
      path: file,
      mode: "sync",
      hash,
      agreed: hash,
    });
    this.syncedBaseIds.set(result.entity_id, file);
    if (result.entity_type === "doc") {
      const doc = this.newDoc(await this.joinDoc(result.entity_id, file));
      this.docs.set(doc.id, doc);
      await this.flush(doc, preCheckedIgnored, outputIndex);
    }
    this.baseDirty = true;
    this.commitState();
  }

  private async create(
    file: string,
    data: Buffer | null = read(this.root, file, this.fs),
    preCheckedIgnored?: ReadonlySet<string>,
    outputIndex?: OutputIndex,
  ) {
    if (!data || this.readOnly) return;
    try {
      await this.upload(file, data, undefined, preCheckedIgnored, outputIndex);
    } catch (error) {
      if ((error as { statusCode?: number }).statusCode === 422) this.skipped.add(file);
      else throw error;
    }
  }

  private async download(file: string, id: string) {
    const data = await this.http!.download(`/project/${this.link.overleafId}/file/${id}`);
    this.check();
    const current = read(this.root, file, this.fs);
    // Every local overwrite backs up first, with no "matches old base" exemption.
    if (current && !current.equals(data)) {
      const backup = this.store.backup(this.link.id, current);
      this.conflict(file, "file", { backup });
    }
    this.writeFile(file, data);
    const entity = this.entities.get(id);
    if (entity) entity.hash = entity.agreed = blobHash(data);
    this.baseDirty = true;
  }

  private async removeRemote(
    id: string,
    gate: Extract<RemoteMutationGateInput, { action: "delete" }>,
  ) {
    this.check();
    const entity = this.entities.get(id);
    if (!entity || entity.kind === "folder") return;
    const deleted = await this.mutator.deleteEntity(entity.kind, id, entity.path, gate);
    if (!deleted) return;
    this.entities.delete(id);
    this.drop(id);
    this.syncedBaseIds.delete(id);
    this.localOutputSkipped.delete(entity.path);
    this.clearExcluded(id);
    this.baseDirty = true;
    // Automatic remote folder pruning is intentionally disabled; leaving empty folders is harmless.
  }

  private async moveRemote(id: string, from: string, to: string) {
    this.check();
    const entity = this.entities.get(id);
    if (!entity || entity.kind === "folder") return;
    const gitIgnoredSet = await this.hooks.ignored([from, to]);
    this.check();
    if (gitIgnoredSet.has(from) || linked(this.linkIndex, from)) return;
    const action = this.planFor({
      id,
      kind: entity.kind,
      path: to,
      fromPath: from,
      localExists: true,
      hasBaseAtPath: true,
      excluded: this.excluded[id],
      gitIgnored: gitIgnoredSet.has(to),
      outputIndex: this.buildOutputIndex(),
    });
    if (action.kind !== "sync") return;
    const moveGate: Extract<RemoteMutationGateInput, { action: "move" }> = {
      ...this.entityGate(id, entity.kind),
      action: "move",
    };
    if (!canMutateRemote(moveGate)) return;
    if (NodePath.posix.dirname(from) !== NodePath.posix.dirname(to)) {
      const folder = await this.folderFor(NodePath.posix.dirname(to));
      this.check();
      const moved = await this.mutator.moveEntity(entity.kind, id, from, to, folder, moveGate);
      if (!moved) return;
    }
    this.check();
    if (NodePath.posix.basename(from) !== NodePath.posix.basename(to)) {
      const renamed = await this.mutator.renameEntity(
        entity.kind,
        id,
        from,
        to,
        NodePath.posix.basename(to),
        moveGate,
      );
      if (!renamed) return;
    }
    entity.path = to;
    const doc = this.docs.get(id);
    if (doc) doc.path = to;
    this.syncedBaseIds.set(id, to);
    this.baseDirty = true;
  }

  private track(state: boolean | Record<string, boolean>) {
    const tracking =
      state === true ||
      (typeof state === "object" && state !== null && state[this.userId] === true);
    if (tracking !== this.tracking) {
      this.tracking = tracking;
      this.hooks.status();
    }
  }

  private commitState(force = false) {
    if (
      !this.baseDirty &&
      !this.excludedDirty &&
      !this.pendingMovesDirty &&
      !this.authorsDirty &&
      !force
    ) {
      return;
    }
    if (!this.entities.size && !this.excludedDirty && !this.pendingMovesDirty && !force) return;
    const base: Base = {};
    const texts = new Map<string, string>();
    const excludedIds = new Set(
      [...this.entities].filter(([, entity]) => entity.mode !== "sync").map(([id]) => id),
    );
    if (this.skipped.size || this.operationalSkipped.size) {
      const old = this.store.base(this.link.id);
      for (const [key, entry] of Object.entries(old)) {
        if (!entry.path || excludedIds.has(key)) continue;
        if (this.operationalSkipped.has(key) || this.skipped.has(entry.path)) {
          base[key] = entry;
          const text =
            entry.kind === "doc" ? this.store.baseText(this.link.id, entry.hash) : undefined;
          if (text !== undefined) texts.set(key, text);
        }
      }
    }
    for (const doc of this.docs.values()) {
      const entity = this.entities.get(doc.id);
      if (entity?.mode !== "sync" || this.operationalSkipped.has(doc.id)) continue;
      const hash = blobHash(doc.agreed);
      base[doc.id] = { kind: "doc", hash, path: doc.path };
      texts.set(doc.id, doc.agreed);
    }
    for (const [id, entity] of this.entities) {
      if (
        entity.kind === "file" &&
        entity.mode === "sync" &&
        !this.operationalSkipped.has(id) &&
        entity.agreed
      ) {
        base[id] = { kind: "file", hash: entity.agreed, path: entity.path };
      }
    }
    const authors: StoredAuthors = { people: Object.fromEntries(this.people), docs: {} };
    const authorTexts = new Map<string, string>();
    for (const [id, entity] of this.entities) {
      const doc = this.docs.get(id);
      const kept = this.storedAuthors?.docs[id];
      if (doc?.authors.spans.length) {
        const hash = blobHash(doc.authors.text);
        authors.docs[id] = {
          hash,
          spans: doc.authors.spans.map((span) => [span.from, span.to, span.user, span.at]),
        };
        authorTexts.set(hash, doc.authors.text);
      } else if (!doc && entity.kind === "doc" && kept) {
        const text = this.store.baseText(this.link.id, kept.hash);
        if (text !== undefined) {
          authors.docs[id] = kept;
          authorTexts.set(kept.hash, text);
        }
      }
    }
    this.store.saveSyncState(
      this.link.id,
      {
        base,
        excluded: { ...this.excluded },
        ...(this.pendingMoves.length ? { pendingMoves: [...this.pendingMoves] } : {}),
      },
      texts,
      {
        value: authors,
        texts: authorTexts,
      },
    );
    this.storedAuthors = authors;
    this.baseDirty = false;
    this.excludedDirty = false;
    this.pendingMovesDirty = false;
    this.authorsDirty = false;
  }

  /** Puts the author's version back, which then syncs like any local edit. */
  async useMine(conflictId: string) {
    return this.work(() => {
      const conflicts = this.conflicts();
      const conflict = conflicts.find((item) => item.id === conflictId);
      if (!conflict) throw new Error("This conflict was already resolved.");
      if (conflict.kind === "file") {
        const data = conflict.backup && this.store.readBackup(this.link.id, conflict.backup);
        if (!data) throw new Error("The saved version is no longer available.");
        write(this.root, conflict.path, data, this.fs);
      } else {
        const data = read(this.root, conflict.path, this.fs);
        const current = data && decode(data);
        const text = current !== null ? restore(normalize(current), conflict) : null;
        if (text === null) {
          throw new Error("This passage has changed since. Edit it in the file instead.");
        }
        write(
          this.root,
          conflict.path,
          lineEnding(current!) === "\r\n" ? text.replace(/\n/g, "\r\n") : text,
          this.fs,
        );
      }
      this.notify();
      this.dismiss(conflictId, conflicts);
    });
  }

  dismiss(conflictId: string, conflicts = this.conflicts()) {
    const conflict = conflicts.find((item) => item.id === conflictId);
    if (conflict?.backup) this.store.removeBackup(this.link.id, conflict.backup);
    this.saveConflicts(conflicts.filter((item) => item.id !== conflictId));
  }
}
