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
  localOnly,
  move,
  moveNoClobber,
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
import {
  OverleafSocket,
  type OverleafFolder,
  type OverleafUser,
  type ProjectJoin,
} from "./socket.ts";
import {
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
  type OverleafDirEntry,
  type OverleafFileSystem,
  type OverleafHttpTransport,
  type OverleafLogger,
  type OverleafPersistence,
  type OverleafStat,
  type OverleafPerson,
  type OverleafSkippedItem,
  type OverleafSync,
  type OverleafSyncState,
  type OverleafTimerHandle,
  type OverleafWebSocketFactory,
  type SkipReason,
  type SourceAuthor,
  type StoredAuthors,
  type StoredConflict,
} from "./types.ts";

export { canMutateRemote, type RemoteMutationGateInput };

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

export interface ClassifyEntityInput {
  path: string;
  kind: "doc" | "file" | "folder";
  windows: boolean;
  linked: boolean;
  gitIgnored: boolean;
  localOnly: boolean;
  localExists: boolean;
  hasBase: boolean;
  hasLinkChoice: boolean;
  isRename: boolean;
  /** True during initial/legacy reconcile when local content already matches remote. */
  localMatchesRemote?: boolean | undefined;
  /** True when a previously git-ignored/linked entity is re-binding after that rule was removed. */
  rebinding?: boolean | undefined;
  persistedMode?: Exclude<EntitySyncMode, "sync"> | undefined;
  persistedReason?: SkipReason | undefined;
  caseCollision?: boolean | undefined;
}

export interface EntityClassification {
  mode: EntitySyncMode;
  reason?: SkipReason | undefined;
}

/** Pure single-source-of-truth classifier returning both mode and skip reason. */
export function classifyEntityWithReason(input: ClassifyEntityInput): EntityClassification {
  if (input.path === "" && input.kind === "folder") return { mode: "sync" };
  if (unsafeName(input.path, input.windows) || ignored(input.path) || input.caseCollision) {
    return { mode: "skip-remote-only", reason: "unsafe" };
  }
  if (input.linked) return { mode: "skip-local-owned", reason: "linked" };
  if (input.kind === "folder") return { mode: "sync" };
  if (input.gitIgnored) {
    return {
      mode: input.localExists ? "skip-local-owned" : "skip-remote-only",
      reason: "git-ignored",
    };
  }
  if (
    input.localExists &&
    !input.hasBase &&
    !input.hasLinkChoice &&
    !input.localMatchesRemote &&
    !input.rebinding
  ) {
    return { mode: "skip-local-owned", reason: "local-collision" };
  }
  if (input.persistedMode) {
    return {
      mode: input.localExists ? "skip-local-owned" : input.persistedMode,
      reason: input.persistedReason ?? "legacy",
    };
  }
  if (input.isRename && input.localOnly) {
    return {
      mode: input.localExists ? "skip-local-owned" : "skip-remote-only",
      reason: "local-output",
    };
  }
  return { mode: "sync" };
}

/** Pure single-source-of-truth classifier for every remote entity transition. */
export function classifyEntity(input: ClassifyEntityInput): EntitySyncMode {
  return classifyEntityWithReason(input).mode;
}

interface OutputIndex {
  allPathsLower: Set<string>;
  /** Undefined when compile root is uncertain (fail-closed: every PDF/.bbl beside .tex is local-only). */
  compileRootsLower: Set<string> | undefined;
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
  constructor() {
    super("Syncing stopped.");
    this.name = "StoppedError";
  }
}

class FolderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FolderError";
  }
}

class GitBusyError extends Error {
  constructor() {
    super("Wait for the current Git operation before sending more instructions.");
    this.name = "GitBusyError";
  }
}

const connectionLevel = (error: unknown) =>
  error instanceof ConnectionError ||
  error instanceof SignInError ||
  error instanceof AccessError ||
  error instanceof StoppedError ||
  error instanceof FolderError ||
  error instanceof GitBusyError ||
  (error instanceof Error && error.name === "AbortError");

export interface SyncHooks {
  /** Files of the paper changed on disk. */
  changed(): void;
  /** Whether VCS is in the middle of a merge or rebase in the folder. */
  busy(): boolean;
  /** Which of these new files VCS ignores; they stay local. */
  ignored(files: string[]): Promise<Set<string>>;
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
  private links = new Set<string>();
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
  private rootDocId: string | undefined;
  private configuredRootIds = new Set<string>();
  private compiler: string | undefined;
  syncedAt: number | null = null;
  skipped = new Set<string>();
  private excluded: ExcludedEntities = {};
  private excludedDirty = false;
  private operationalSkipped = new Set<string>();
  private localOutputSkipped = new Set<string>();
  private syncedBaseIds = new Map<string, string>();
  private pendingRemoteTreeEvents = 0;
  private treeEventEpoch = 0;
  private folderDeleteCandidates = new Set<string>();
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
    const targetDir = subDir ? NodePath.join(this.root, subDir) : this.root;
    if (present(targetDir, this.fs)) {
      return isCaseInsensitive(targetDir, this.fs);
    }
    if (subDir && present(this.root, this.fs)) {
      return isCaseInsensitive(this.root, this.fs);
    }
    return true;
  }

  private pathKey(file: string): string {
    return this.isCaseInsensitive() ? file.toLowerCase() : file;
  }

  private setLinks(links: Set<string>, ci = this.isCaseInsensitive()) {
    this.links = links;
    this.linkIndex = buildLinkIndex(links, ci);
  }

  private currentRootDocPath(): string | undefined {
    if (!this.rootDocId) return undefined;
    const entity = this.entities.get(this.rootDocId);
    return entity && entity.kind !== "folder" ? entity.path : undefined;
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
    const drainWork = async () => {
      for (let step = 0; step < 8; step++) {
        await syncBarrier();
        await this.work(async () => {});
        if (this.folderDeleteCandidates.size === 0 && this.pendingRemoteTreeEvents === 0) break;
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
      await drainWork();
    }
    await drainWork();
  }

  private skippedDetails(): OverleafSkippedItem[] {
    const byPath = new Map<string, SkipReason>();
    for (const [id, entry] of Object.entries(this.excluded)) {
      if (!entry.path) continue;
      const reason: SkipReason =
        entry.reason ??
        (id.startsWith(LEGACY_EXCLUDED_PREFIX)
          ? "legacy"
          : id.startsWith(PATH_EXCLUDED_PREFIX)
            ? "local-collision"
            : "local-collision");
      byPath.set(entry.path, reason);
    }
    for (const entity of this.entities.values()) {
      if (entity.mode !== "sync" && entity.path && !byPath.has(entity.path)) {
        byPath.set(entity.path, "local-collision");
      }
    }
    for (const file of this.localOutputSkipped) {
      if (!byPath.has(file)) byPath.set(file, "local-output");
    }
    for (const file of this.skipped) {
      if (!byPath.has(file)) byPath.set(file, "error");
    }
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

  private async run() {
    let delay = 1000;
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
        if (closed instanceof GitBusyError) {
          this.set("paused");
          await this.sleep(2000);
          continue;
        }
        if (closed instanceof FolderError) {
          this.set("paused", closed.message);
          await this.sleep(5000);
          continue;
        }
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
        if (error instanceof GitBusyError) {
          this.set("paused");
          await this.sleep(2000);
          continue;
        }
        if (error instanceof SignInError) {
          this.set("signed-out", error.message);
          await this.sleep(10 * 60_000);
          continue;
        }
        if (error instanceof AccessError) {
          this.set("no-access", error.message);
          await this.sleep(5 * 60_000);
          continue;
        }
        if (error instanceof FolderError) {
          this.set("paused", error.message);
          await this.sleep(5000);
          continue;
        }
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
    const treeMutationEvents = new Set([
      "reciveNewDoc",
      "reciveNewFile",
      "reciveNewFolder",
      "reciveEntityRename",
      "reciveEntityMove",
      "removeEntity",
      "rootDocUpdated",
      "setRootDoc",
    ]);
    socket.on("event", (name: string, args: unknown[]) => {
      const isTreeEvent = treeMutationEvents.has(name);
      if (isTreeEvent) {
        this.pendingRemoteTreeEvents++;
        this.treeEventEpoch++;
      }
      void this.work(async () => {
        try {
          await this.event(name, args);
        } finally {
          if (isTreeEvent)
            this.pendingRemoteTreeEvents = Math.max(0, this.pendingRemoteTreeEvents - 1);
        }
      }).catch((error) => this.fail(error));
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
    return { main: this.currentRootDocPath(), compiler: this.compiler };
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
      const windows = this.fs.platform === "win32";
      const remotePaths = tree.entries.map((entry) => entry.path);
      const rootDocEntry = join.project.rootDoc_id
        ? tree.entries.find((entry) => entry.id === join.project.rootDoc_id)
        : undefined;
      const outputIndex = this.buildOutputIndex(local.keys(), remotePaths, rootDocEntry?.path);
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
        const mode = classifyEntity({
          path: entry.path,
          kind: entry.kind,
          windows,
          linked: linked(linkIdx, entry.path),
          gitIgnored: gitIgnoredAll.has(entry.path),
          localOnly: this.isLocalOutput(entry.path, outputIndex),
          localExists: Boolean(localHit),
          hasBase: false,
          hasLinkChoice: true,
          isRename: false,
          caseCollision: entry.caseCollision,
        });
        if (mode !== "sync") continue;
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
    write(this.root, doc.path, doc.eol === "\r\n" ? text.replace(/\n/g, "\r\n") : text, this.fs);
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
    explicitRootPath?: string,
  ): OutputIndex {
    const allPathsLower = new Set<string>();
    if (localPaths) {
      for (const item of localPaths) allPathsLower.add(item.toLowerCase());
    }
    if (remotePaths) {
      for (const item of remotePaths) allPathsLower.add(item.toLowerCase());
    } else {
      for (const entity of this.entities.values()) {
        if (entity.kind !== "folder") allPathsLower.add(entity.path.toLowerCase());
      }
    }
    const configuredRoots: string[] = [];
    let rootUncertain = false;
    if (explicitRootPath) {
      configuredRoots.push(explicitRootPath);
    } else if (this.rootDocId) {
      const resolved = this.currentRootDocPath();
      if (resolved) configuredRoots.push(resolved);
      else rootUncertain = true;
    }
    if (this.configuredRootIds.size > 0) {
      for (const rootId of this.configuredRootIds) {
        const entity = this.entities.get(rootId);
        if (entity && entity.kind !== "folder") configuredRoots.push(entity.path);
      }
    }
    if (this.link.compileRoots?.length) {
      for (const rootFile of this.link.compileRoots) configuredRoots.push(rootFile);
    }
    // Fail closed when compile root is uncertain: treat every PDF/.bbl next to a .tex as local-only.
    if (rootUncertain) {
      return { allPathsLower, compileRootsLower: undefined };
    }
    const compileRootsLower = new Set<string>();
    if (configuredRoots.length > 0) {
      for (const rootFile of configuredRoots) {
        const lower = rootFile.toLowerCase();
        if (lower.endsWith(".tex")) compileRootsLower.add(lower);
      }
    } else if (allPathsLower.has("main.tex")) {
      compileRootsLower.add("main.tex");
    } else {
      // No configured rootDoc or main.tex: root is uncertain, so fail closed.
      return { allPathsLower, compileRootsLower: undefined };
    }
    return { allPathsLower, compileRootsLower };
  }

  private isLocalOutput(file: string, index?: OutputIndex): boolean {
    const idx = index ?? this.buildOutputIndex();
    return localOnly(file, (sibling) => idx.allPathsLower.has(sibling.toLowerCase()), {
      compileRoots: idx.compileRootsLower,
      uploadBbl: this.link.uploadBbl,
    });
  }

  private markLocalOutputSkipped(file: string, skipped: boolean) {
    const had = this.localOutputSkipped.has(file);
    if (skipped === had) return;
    if (skipped) this.localOutputSkipped.add(file);
    else this.localOutputSkipped.delete(file);
    this.hooks.status();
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
          this.clearExcluded(id);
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
    this.folderDeleteCandidates.clear();
    const ci = this.isCaseInsensitive();
    const key = (file: string) => (ci ? file.toLowerCase() : file);
    const snapshot = this.store.syncState
      ? this.store.syncState(this.link.id)
      : { base: this.store.base(this.link.id), excluded: this.store.excluded(this.link.id) };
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
    this.rootDocId = join.project.rootDoc_id;
    this.configuredRootIds.clear();
    if (this.link.compileRoots?.length) {
      const configuredLower = new Set(this.link.compileRoots.map((file) => file.toLowerCase()));
      for (const entry of tree.entries) {
        if (configuredLower.has(entry.path.toLowerCase())) {
          this.configuredRootIds.add(entry.id);
        }
      }
    }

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
    const localByKey = new Map<string, { path: string; stat: LocalFile }>();
    for (const [file, value] of local) localByKey.set(key(file), { path: file, stat: value });
    const windows = this.fs.platform === "win32";
    const remotePaths = tree.entries.map((entry) => entry.path);
    const remoteKeys = new Set(remotePaths.map(key));
    const remoteLower = new Set(remotePaths.map((file) => file.toLowerCase()));
    const rootDocEntry = this.rootDocId
      ? tree.entries.find((entry) => entry.id === this.rootDocId)
      : undefined;
    const outputIndex = this.buildOutputIndex(local.keys(), remotePaths, rootDocEntry?.path);
    const allPathsToCheck = new Set<string>([...remotePaths, ...local.keys()]);
    const gitIgnoredAll = allPathsToCheck.size
      ? await this.hooks.ignored([...allPathsToCheck])
      : new Set<string>();
    this.check();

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
      const persisted = persistedExcluded[id] ?? pathHit?.value;
      const persistedMatches = Boolean(
        persisted && persisted.path.toLowerCase() === folder.toLowerCase(),
      );
      const isLinked = Boolean(folder && linked(linkIdx, folder));
      const reversibleLifted = Boolean(
        persistedMatches && persisted?.reason === "linked" && !isLinked,
      );
      const classification = classifyEntityWithReason({
        path: folder,
        kind: "folder",
        windows,
        linked: isLinked,
        gitIgnored: false,
        localOnly: false,
        localExists: false,
        hasBase: false,
        hasLinkChoice: choice !== undefined,
        isRename: false,
        persistedMode: persistedMatches && !reversibleLifted ? persisted!.mode : undefined,
        persistedReason: persistedMatches && !reversibleLifted ? persisted!.reason : undefined,
      });
      this.folders.set(id, folder);
      this.entities.set(id, { kind: "folder", path: folder, mode: classification.mode });
      if (classification.mode !== "sync") {
        nextExcluded[id] = {
          path: folder,
          mode: classification.mode,
          ...(classification.reason ? { reason: classification.reason } : {}),
        };
      }
    }

    const initialSync = baseById.size === 0 && !hasLegacyBase;
    const treeEntryIds = new Set(tree.entries.map((entry) => entry.id));
    const preJoined = new Map<string, Awaited<ReturnType<PaperSync["joinDoc"]>>>();
    const replacedBaseById = new Map<string, { kind: "doc" | "file"; hash: string }>();
    const followedRenameBaseById = new Map<string, { kind: "doc" | "file"; hash: string }>();
    const samePathBaseIds = new Set<string>();
    const rebindingIds = new Set<string>();
    const moveLocalSafe = (fromPath: string, toPath: string): boolean => {
      try {
        moveNoClobber(this.root, fromPath, toPath, this.fs);
      } catch (error) {
        if (error instanceof DestinationExistsError) return false;
        throw error;
      }
      const value = local.get(fromPath) ?? stat(this.root, toPath, this.fs);
      local.delete(fromPath);
      if (value) {
        local.set(toPath, value);
        localByKey.delete(key(fromPath));
        localByKey.set(key(toPath), { path: toPath, stat: value });
        this.seen.delete(key(fromPath));
        this.seen.set(key(toPath), value);
      } else {
        localByKey.delete(key(fromPath));
        this.seen.delete(key(fromPath));
      }
      return true;
    };

    const claimedDualRenamePaths = new Set<string>();
    const findDualOfflineLocalRename = (
      kind: "doc" | "file",
      hash: string,
    ): { path: string; data: Buffer } | undefined => {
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
        if (!data) continue;
        const matched =
          kind === "doc"
            ? (() => {
                const text = decode(data);
                return text !== null && blobHash(normalize(text)) === hash;
              })()
            : blobHash(data) === hash;
        if (matched) return { path: candidate, data };
      }
      return undefined;
    };

    for (const entry of tree.entries) {
      const pathHit = pathExcludedByLower.get(entry.path.toLowerCase());
      if (pathHit) matchedExcludedKeys.add(pathHit.key);
      if (entry.id in persistedExcluded) matchedExcludedKeys.add(entry.id);
      const persisted = persistedExcluded[entry.id] ?? pathHit?.value;
      const persistedMatches = Boolean(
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
      const reversibleLifted = Boolean(
        persistedMatches &&
        ((persisted?.reason === "git-ignored" && !isGitIgnored) ||
          (persisted?.reason === "linked" && !isLinked)),
      );
      if (reversibleLifted) rebindingIds.add(entry.id);
      const persistedMode = persistedMatches && !reversibleLifted ? persisted!.mode : undefined;
      const persistedReason = persistedMatches && !reversibleLifted ? persisted!.reason : undefined;
      const hasLegacyAtPath = !prevBase && localExists && legacyBaseByPathKey.has(key(entry.path));
      let localMatchesRemote = false;
      if (
        (initialSync || hasLegacyAtPath) &&
        localExists &&
        !samePathBase &&
        !replacedPathBase &&
        choice === undefined &&
        !isLinked &&
        !isGitIgnored &&
        !persistedMode &&
        !reversibleLifted &&
        !isRename &&
        !entry.caseCollision &&
        !unsafeName(entry.path, windows) &&
        !ignored(entry.path)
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
      let classification = classifyEntityWithReason({
        path: entry.path,
        kind: entry.kind,
        windows,
        linked: isLinked,
        gitIgnored: isGitIgnored,
        localOnly: this.isLocalOutput(entry.path, outputIndex),
        localExists,
        hasBase: Boolean(samePathBase || replacedPathBase) && !reversibleLifted,
        hasLinkChoice: choice !== undefined,
        isRename,
        localMatchesRemote,
        rebinding: reversibleLifted,
        persistedMode,
        persistedReason,
        caseCollision: entry.caseCollision,
      });

      if (classification.mode === "sync") {
        // Offline remote rename + local edit (or dual rename a->b remotely & a->c locally) on the same entity ID.
        if (prevBase && isRename && !localExists) {
          const oldLocal = localByKey.get(key(prevBase.path));
          if (
            oldLocal &&
            !remoteKeys.has(key(prevBase.path)) &&
            !gitIgnoredAll.has(oldLocal.path) &&
            !linked(linkIdx, oldLocal.path) &&
            !unsafeName(oldLocal.path, windows) &&
            !ignored(oldLocal.path)
          ) {
            if (moveLocalSafe(oldLocal.path, entry.path)) {
              followedRenameBaseById.set(entry.id, { kind: prevBase.kind, hash: prevBase.hash });
            } else {
              // Concurrent file appeared at destination during async ignore pass: never overwrite it.
              const sourceBytes = read(this.root, oldLocal.path, this.fs);
              if (sourceBytes) {
                this.conflict(entry.path, "file", {
                  backup: this.store.backup(this.link.id, sourceBytes),
                });
              }
              classification = { mode: "skip-local-owned", reason: "local-collision" };
            }
          } else if (!oldLocal) {
            // Dual offline rename (a -> b remotely, a -> c locally): prefer remote name b, keep local content, record conflict.
            const dualLocal = findDualOfflineLocalRename(prevBase.kind, prevBase.hash);
            if (dualLocal) {
              claimedDualRenamePaths.add(key(dualLocal.path));
              if (moveLocalSafe(dualLocal.path, entry.path)) {
                this.conflict(entry.path, "file", {
                  backup: this.store.backup(this.link.id, dualLocal.data),
                });
                followedRenameBaseById.set(entry.id, { kind: prevBase.kind, hash: prevBase.hash });
              } else {
                this.conflict(entry.path, "file", {
                  backup: this.store.backup(this.link.id, dualLocal.data),
                });
                classification = { mode: "skip-local-owned", reason: "local-collision" };
              }
            }
          }
        } else if (ci && localHit && localHit.path !== entry.path) {
          // Case-only spelling update on a case-insensitive volume; avoid renaming parent dirs holding untracked files.
          const oldDir = NodePath.posix.dirname(localHit.path);
          const newDir = NodePath.posix.dirname(entry.path);
          const canUpdateSpelling =
            oldDir === newDir ||
            this.inspectLocalTree(oldDir).files.every((file) => remoteKeys.has(key(file)));
          if (canUpdateSpelling) {
            moveLocalSafe(localHit.path, entry.path);
          }
        }
      }

      this.entities.set(entry.id, {
        kind: entry.kind,
        path: entry.path,
        mode: classification.mode,
        hash: entry.hash,
      });
      if (classification.mode !== "sync") {
        nextExcluded[entry.id] = {
          path: entry.path,
          mode: classification.mode,
          ...(classification.reason ? { reason: classification.reason } : {}),
        };
      }
    }

    // Never drop exclusions silently: keep unmatched path exclusions and convert unmatched ID exclusions
    // whose remote entity disappeared into persisted path exclusions.
    for (const [excludedKey, value] of Object.entries(persistedExcluded)) {
      if (matchedExcludedKeys.has(excludedKey)) continue;
      if (
        excludedKey.startsWith(LEGACY_EXCLUDED_PREFIX) ||
        excludedKey.startsWith(PATH_EXCLUDED_PREFIX)
      ) {
        nextExcluded[excludedKey] = value;
        continue;
      }
      const localStillExists = localByKey.has(key(value.path));
      const liftedWithoutLocal =
        value.reason === "git-ignored" && !localStillExists && !gitIgnoredAll.has(value.path);
      if (liftedWithoutLocal) continue;
      const pathKeyId = `${PATH_EXCLUDED_PREFIX}${value.path.toLowerCase()}`;
      if (!(pathKeyId in nextExcluded)) {
        nextExcluded[pathKeyId] = {
          path: value.path,
          mode: localStillExists ? "skip-local-owned" : value.mode,
          reason: value.reason ?? "local-collision",
        };
      }
    }
    this.excluded = nextExcluded;
    this.excludedDirty = JSON.stringify(persistedExcluded) !== JSON.stringify(nextExcluded);

    this.syncedBaseIds = new Map<string, string>();
    for (const [id, prev] of baseById) {
      if (this.entities.get(id)?.mode === "sync" && !rebindingIds.has(id)) {
        this.syncedBaseIds.set(id, prev.path);
      }
    }

    // Detect local moves made while offline by matching base content hashes per synced ID.
    const byKey = new Map<string, string>();
    for (const [id, entity] of this.entities) {
      if (entity.kind !== "folder" && entity.mode === "sync") byKey.set(key(entity.path), id);
    }
    const goneIds: string[] = [];
    if (!hasLegacyBase) {
      for (const [id, prev] of baseById) {
        const entity = this.entities.get(id);
        if (
          entity?.mode === "sync" &&
          !rebindingIds.has(id) &&
          key(entity.path) === key(prev.path) &&
          !localByKey.has(key(prev.path)) &&
          !linked(linkIdx, prev.path) &&
          !this.isLocalOutput(prev.path, outputIndex)
        ) {
          goneIds.push(id);
        }
      }
    }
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
    const entriesById = new Map(tree.entries.map((entry) => [entry.id, entry]));
    if (!this.readOnly) {
      for (const movedId of goneIds) {
        const entryBase = baseById.get(movedId)!;
        const file = entryBase.path;
        const hash = entryBase.hash;
        const kind = entryBase.kind;
        const target = unknown.find((candidate) => {
          const data = read(this.root, candidate, this.fs);
          const text = data && kind === "doc" ? decode(data) : null;
          return (
            data &&
            (kind === "doc"
              ? text !== null && blobHash(normalize(text)) === hash
              : blobHash(data) === hash)
          );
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
        const entry = entriesById.get(movedId);
        if (entry) entry.path = target;
        byKey.delete(key(file));
        byKey.set(key(target), movedId);
        remoteKeys.delete(key(file));
        remoteKeys.add(key(target));
        remoteLower.add(target.toLowerCase());
      }
    }
    // Abort rather than delete everything when all synced files vanish at once.
    const synced = [
      ...[...baseById]
        .filter(([id, prev]) => {
          const entity = this.entities.get(id);
          return entity?.mode === "sync" && key(entity.path) === key(prev.path);
        })
        .map(([, prev]) => prev.path),
      ...[...this.entities.values()]
        .filter(
          (entity) =>
            entity.kind !== "folder" &&
            entity.mode === "sync" &&
            legacyBaseByPathKey.has(key(entity.path)),
        )
        .map((entity) => entity.path),
    ];
    if (
      synced.length &&
      synced.every((file) => !localByKey.has(key(file)) && !linked(linkIdx, file))
    ) {
      throw new FolderError(
        "None of the synced files are in the paper folder. Syncing resumes when they are back.",
      );
    }
    const baseTextForId = (id: string, currentPath: string) => {
      // Privacy rule: rebinding a lifted ignore rule is always conflict-first (never merge against stale base).
      if (rebindingIds.has(id)) return undefined;
      const prev = baseById.get(id);
      if (prev && key(prev.path) === key(currentPath) && prev.kind === "doc") {
        return this.store.baseText(this.link.id, prev.hash);
      }
      const followed = followedRenameBaseById.get(id);
      if (followed && followed.kind === "doc") {
        return this.store.baseText(this.link.id, followed.hash);
      }
      const replaced = replacedBaseById.get(id);
      if (replaced && replaced.kind === "doc") {
        return this.store.baseText(this.link.id, replaced.hash);
      }
      return undefined;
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
            outputIndex,
          }),
        doc.id,
      );
    }
    for (const entry of tree.entries) {
      const entity = this.entities.get(entry.id);
      if (entry.kind === "file" && entity?.mode === "sync") {
        const prev = baseById.get(entry.id);
        const samePathHash = rebindingIds.has(entry.id)
          ? undefined
          : prev && key(prev.path) === key(entry.path)
            ? prev.hash
            : (followedRenameBaseById.get(entry.id)?.hash ?? replacedBaseById.get(entry.id)?.hash);
        await this.attempt(
          entry.path,
          () =>
            this.resolveFile(
              entry.path,
              entry.id,
              entry.hash,
              samePathHash,
              localByKey.has(key(entry.path)),
              this.isLocalOutput(entry.path, outputIndex),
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
          await this.attempt(file, () => this.create(file));
        }
        continue;
      }
      const data = read(this.root, file, this.fs);
      if (!data) continue;
      const text = entry.kind === "doc" ? decode(data) : null;
      const unchanged =
        entry.kind === "doc"
          ? text !== null && blobHash(normalize(text)) === entry.hash
          : blobHash(data) === entry.hash;
      if (unchanged) {
        remove(this.root, file, this.fs);
        this.seen.delete(fileKey);
      } else if (!this.readOnly && !gitIgnoredAll.has(file)) {
        await this.attempt(file, () => this.create(file, data));
      }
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
    context?: {
      idBaseAtSamePath?: boolean | undefined;
      legacyMigration?: boolean | undefined;
      outputIndex?: OutputIndex | undefined;
    },
  ) {
    const remote = visible(doc, doc.server);
    const local = isPresent ? await this.readStable(doc.path) : null;
    if (isPresent && !local && this.fs.existsSync(NodePath.join(this.root, doc.path))) {
      this.skipped.add(doc.path);
      return;
    }
    const isOutput = this.isLocalOutput(doc.path, context?.outputIndex);
    if (!local) {
      const entity = this.entities.get(doc.id);
      const deleteGate = {
        action: "delete" as const,
        source: "cold" as const,
        readOnly: this.readOnly,
        entityBound: Boolean(entity),
        entityKind: entity?.kind ?? "doc",
        classifiedMode: entity?.mode ?? "skip-remote-only",
        operationalSkipped: this.operationalSkipped.has(doc.id),
        localOutput: isOutput,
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
      this.markLocalOutputSkipped(doc.path, false);
      return;
    }
    doc.eol = local.eol;
    doc.local = normalize(local.text);
    this.attribute(doc, doc.local);
    const mine = doc.local;
    if (mine === remote) {
      doc.agreed = remote;
      this.markLocalOutputSkipped(doc.path, false);
      if (local.text !== remote && doc.eol === "\n") this.writeLocal(doc, remote);
      return;
    }
    if (isOutput) {
      // Tracked text build outputs (e.g. root .bbl/.aux) are never uploaded and never merged into
      // locally rebuilt output; only fast-forward when local still matches the last remote base.
      if (base !== undefined && mine === normalize(base)) {
        this.writeLocal(doc, remote);
        this.markLocalOutputSkipped(doc.path, false);
      } else {
        this.markLocalOutputSkipped(doc.path, true);
      }
      doc.agreed = remote;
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
    isLocalOnly: boolean,
    choice?: Choice,
    context?: {
      idBaseAtSamePath?: boolean | undefined;
      legacyMigration?: boolean | undefined;
    },
  ) {
    const data = isPresent ? read(this.root, file, this.fs) : null;
    const mine = data ? blobHash(data) : null;
    if (!data) {
      const entity = this.entities.get(id);
      const deleteGate = {
        action: "delete" as const,
        source: "cold" as const,
        readOnly: this.readOnly,
        entityBound: Boolean(entity),
        entityKind: entity?.kind ?? "file",
        classifiedMode: entity?.mode ?? "skip-remote-only",
        operationalSkipped: this.operationalSkipped.has(id),
        localOutput: isLocalOnly,
        legacyMigration: context?.legacyMigration,
        idBaseAtSamePath: context?.idBaseAtSamePath,
        remoteMatchesBase: Boolean(base && base === remote),
      };
      if (canMutateRemote(deleteGate)) {
        await this.removeRemote(id, deleteGate);
      } else {
        await this.download(file, id);
      }
      return;
    }
    if (!remote) {
      const theirs = await this.http!.download(`/project/${this.link.overleafId}/file/${id}`);
      remote = blobHash(theirs);
      this.entities.get(id)!.hash = remote;
    }
    if (mine === remote) {
      this.entities.get(id)!.agreed = remote;
      this.markLocalOutputSkipped(file, false);
      return;
    }
    // Local-only build outputs (e.g. root PDF) must NEVER be overwritten from remote or uploaded
    // once present on disk, even if remote replaced the binary ID or hash.
    if (isLocalOnly) {
      this.entities.get(id)!.agreed = remote;
      this.markLocalOutputSkipped(file, true);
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
    if (base !== mine) {
      this.conflict(file, "file", { backup: this.store.backup(this.link.id, data) });
    }
    await this.download(file, id);
    this.markLocalOutputSkipped(file, false);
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

  private async remote(doc: Doc, op: Op, user?: string) {
    const isLinked = linked(this.linkIndex, doc.path);
    const isGitIgnored = !isLinked && (await this.hooks.ignored([doc.path])).has(doc.path);
    this.check();
    if (this.docs.get(doc.id) !== doc) return;
    if (isLinked || isGitIgnored) {
      this.unbindKeepLocal(
        doc.id,
        doc.path,
        "skip-local-owned",
        isLinked ? "linked" : "git-ignored",
      );
      this.commitState();
      this.hooks.status();
      return;
    }
    const predicted = doc.inflight ? apply(doc.type, doc.server, doc.inflight) : doc.server;
    let incoming = op;
    if (doc.inflight) [doc.inflight, incoming] = transformX(doc.type, doc.inflight, op);
    doc.server = apply(doc.type, doc.server, op);
    doc.version++;
    if (this.isLocalOutput(doc.path)) {
      const nextRemote = visible(doc, doc.server);
      const file = await this.readStable(doc.path);
      if (file && normalize(file.text) === visible(doc, predicted)) {
        doc.eol = file.eol;
        this.attribute(doc, nextRemote, user);
        this.writeLocal(doc, nextRemote);
        this.markLocalOutputSkipped(doc.path, false);
      } else {
        this.markLocalOutputSkipped(doc.path, true);
      }
      doc.agreed = nextRemote;
      this.baseDirty = true;
      return;
    }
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
    const isOutput = this.isLocalOutput(doc.path, outputIndex);
    if (isOutput) {
      const current = await this.readStable(doc.path);
      if (current && normalize(current.text) !== visible(doc, doc.server)) {
        this.markLocalOutputSkipped(doc.path, true);
      }
      return;
    }
    // Always re-check classifyEntity for the source path at send time before emitting OT.
    const isGitIgnored = preCheckedIgnored
      ? preCheckedIgnored.has(doc.path)
      : (await this.hooks.ignored([doc.path])).has(doc.path);
    this.check();
    if (this.docs.get(doc.id) !== doc) return;
    const windows = this.fs.platform === "win32";
    const classification = classifyEntityWithReason({
      path: doc.path,
      kind: "doc",
      windows,
      linked: linked(this.linkIndex, doc.path),
      gitIgnored: isGitIgnored,
      localOnly: false,
      localExists: this.fs.existsSync(NodePath.join(this.root, doc.path)),
      hasBase: true,
      hasLinkChoice: false,
      isRename: false,
    });
    if (classification.mode !== "sync") {
      this.unbindKeepLocal(doc.id, doc.path, classification.mode, classification.reason);
      this.commitState();
      this.hooks.status();
      return;
    }
    const flushGate = {
      action: "flush" as const,
      readOnly: this.readOnly,
      entityBound: true,
      entityKind: entity.kind,
      classifiedMode: classification.mode,
      operationalSkipped: this.operationalSkipped.has(doc.id),
      localOutput: isOutput,
    };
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
    const entity = this.entities.get(doc.id);
    const effectiveGate = gate ?? {
      action: "flush" as const,
      readOnly: this.readOnly,
      entityBound: Boolean(entity),
      entityKind: entity?.kind ?? "doc",
      classifiedMode: entity?.mode ?? "skip-remote-only",
      operationalSkipped: this.operationalSkipped.has(doc.id),
      localOutput: this.isLocalOutput(doc.path),
    };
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
    const pending = this.mutator.applyOtUpdate(doc.id, update, effectiveGate);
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
          const prevBase = existingById.agreed ?? existingById.hash;
          const localData = read(this.root, existingById.path, this.fs);
          const localHash = localData ? blobHash(localData) : null;
          if (this.isLocalOutput(existingById.path)) {
            if (!localData) {
              existingById.hash = entity.hash;
              await this.attempt(
                existingById.path,
                () => this.download(existingById.path, entity._id),
                entity._id,
              );
              this.markLocalOutputSkipped(existingById.path, false);
            } else {
              existingById.hash = existingById.agreed = entity.hash;
              this.markLocalOutputSkipped(existingById.path, localHash !== entity.hash);
            }
          } else {
            if (localData && localHash !== entity.hash && prevBase && localHash !== prevBase) {
              this.conflict(existingById.path, "file", {
                backup: this.store.backup(this.link.id, localData),
              });
            }
            existingById.hash = entity.hash;
            await this.attempt(
              existingById.path,
              () => this.download(existingById.path, entity._id),
              entity._id,
            );
          }
          this.notify();
          this.baseDirty = true;
        }
        return;
      }
      const parent = this.folders.get(folder);
      if (parent === undefined) return;
      const file = parent ? `${parent}/${entity.name}` : entity.name;
      const kind = name === "reciveNewDoc" ? "doc" : "file";
      const windows = this.fs.platform === "win32";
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
      const pathEntry = this.excluded[pathKeyId] ?? this.excluded[legacyKey];
      const persisted = this.excluded[entity._id] ?? pathEntry;
      const persistedMatches = Boolean(
        persisted && persisted.path.toLowerCase() === file.toLowerCase(),
      );
      const isLinked = linked(this.linkIndex, file);
      const reversibleLifted = Boolean(
        persistedMatches &&
        ((persisted?.reason === "git-ignored" && !gitIgnored) ||
          (persisted?.reason === "linked" && !isLinked)),
      );
      const persistedMode = persistedMatches && !reversibleLifted ? persisted!.mode : undefined;
      const persistedReason = persistedMatches && !reversibleLifted ? persisted!.reason : undefined;
      const classification = classifyEntityWithReason({
        path: file,
        kind,
        windows,
        linked: isLinked,
        gitIgnored,
        localOnly: this.isLocalOutput(file, outputIndex),
        localExists: this.fs.existsSync(NodePath.join(this.root, file)),
        hasBase: Boolean(replacingSynced),
        hasLinkChoice: false,
        isRename: false,
        rebinding: reversibleLifted,
        persistedMode,
        persistedReason,
        caseCollision,
      });
      if (this.excluded[legacyKey]) this.clearExcluded(legacyKey);
      if (this.excluded[pathKeyId]) this.clearExcluded(pathKeyId);
      if (replacingSynced) {
        this.entities.delete(replacingSynced[0]);
        this.drop(replacingSynced[0]);
        this.clearExcluded(replacingSynced[0]);
      }
      this.entities.set(entity._id, {
        kind,
        path: file,
        mode: classification.mode,
        hash: entity.hash,
      });
      if (classification.mode !== "sync") {
        this.setExcluded(entity._id, file, classification.mode, classification.reason);
        this.commitState();
        this.hooks.status();
        return;
      }
      this.clearExcluded(entity._id);
      this.commitState();
      await this.activateEntity(
        entity._id,
        replacingSynced?.[1]?.agreed ?? replacingSynced?.[1]?.hash,
      );
    } else if (name === "reciveNewFolder") {
      const [folder, entity] = args as [string, { _id: string; name: string }];
      const parent = this.folders.get(folder);
      if (parent === undefined || this.folders.has(entity._id)) return;
      const value = parent ? `${parent}/${entity.name}` : entity.name;
      const windows = this.fs.platform === "win32";
      const classification = classifyEntityWithReason({
        path: value,
        kind: "folder",
        windows,
        linked: linked(this.linkIndex, value),
        gitIgnored: false,
        localOnly: false,
        localExists: false,
        hasBase: false,
        hasLinkChoice: false,
        isRename: false,
      });
      this.folders.set(entity._id, value);
      this.entities.set(entity._id, { kind: "folder", path: value, mode: classification.mode });
      if (classification.mode !== "sync") {
        this.setExcluded(entity._id, value, classification.mode, classification.reason);
        this.commitState();
        this.hooks.status();
      }
    } else if (name === "rootDocUpdated" || name === "setRootDoc") {
      const nextRootId = args[0];
      if (typeof nextRootId === "string" && nextRootId) {
        this.rootDocId = nextRootId;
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
        // Unknown destination folder: classify as excluded and unbind the old local path.
        const unknownClassification = classifyEntityWithReason({
          path: "",
          kind: "doc",
          windows: this.fs.platform === "win32",
          linked: false,
          gitIgnored: false,
          localOnly: false,
          localExists: false,
          hasBase: false,
          hasLinkChoice: false,
          isRename: true,
        });
        if (unknownClassification.mode !== "sync") {
          if (entity.kind === "folder") {
            const children = [...this.entities].filter(
              ([, item]) => item.kind !== "folder" && item.path.startsWith(`${entity.path}/`),
            );
            for (const [childId, child] of children) {
              this.unbindEntity(
                childId,
                child.path,
                unknownClassification.mode,
                unknownClassification.reason,
              );
            }
            entity.mode = unknownClassification.mode;
            this.setExcluded(
              id,
              entity.path,
              unknownClassification.mode,
              unknownClassification.reason,
            );
          } else {
            this.unbindEntity(
              id,
              entity.path,
              unknownClassification.mode,
              unknownClassification.reason,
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
      for (const key of gone) {
        const item = this.entities.get(key);
        if (!item) continue;
        const isIgnoredOrLinked =
          gitIgnoredGone.has(item.path) || linked(this.linkIndex, item.path);
        const existingExcluded = this.excluded[key];
        const localExists = this.fs.existsSync(NodePath.join(this.root, item.path));
        if (item.mode === "sync") {
          if (isIgnoredOrLinked) {
            // Never delete a newly ignored or symlinked local working file on remote deletion.
            this.setExcluded(
              `${PATH_EXCLUDED_PREFIX}${item.path.toLowerCase()}`,
              item.path,
              "skip-local-owned",
              linked(this.linkIndex, item.path) ? "linked" : "git-ignored",
            );
          } else {
            const doc = this.docs.get(key);
            const data = read(this.root, item.path, this.fs);
            const edited =
              data &&
              (doc
                ? normalize(decode(data) ?? "") !== visible(doc, doc.server)
                : item.kind === "file" && blobHash(data) !== item.hash);
            if (edited) {
              this.conflict(item.path, "file", { backup: this.store.backup(this.link.id, data) });
            }
            remove(this.root, item.path, this.fs);
            this.seen.delete(this.pathKey(item.path));
          }
        } else if (
          existingExcluded &&
          (localExists || existingExcluded.reason === "local-collision")
        ) {
          // Convert unmatched ID exclusion to a path exclusion so private local drafts are never auto-uploaded.
          this.setExcluded(
            `${PATH_EXCLUDED_PREFIX}${item.path.toLowerCase()}`,
            item.path,
            "skip-local-owned",
            existingExcluded.reason ?? "local-collision",
          );
        }
        this.localOutputSkipped.delete(item.path);
        this.syncedBaseIds.delete(key);
        this.configuredRootIds.delete(key);
        this.entities.delete(key);
        this.drop(key);
        this.clearExcluded(key);
      }
      if (entity.kind === "folder") {
        for (const [key, item] of Array.from(this.entities)) {
          if (
            item.kind === "folder" &&
            (item.path === entity.path || item.path.startsWith(`${entity.path}/`))
          ) {
            this.entities.delete(key);
            this.folders.delete(key);
            this.clearExcluded(key);
          }
        }
      } else {
        this.entities.delete(id);
        this.clearExcluded(id);
      }
      this.baseDirty = true;
      this.commitState();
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
  ) {
    const existing = this.excluded[id];
    if (
      existing &&
      existing.path === path &&
      existing.mode === mode &&
      existing.reason === reason
    ) {
      return;
    }
    this.excluded[id] = { path, mode, ...(reason ? { reason } : {}) };
    this.excludedDirty = true;
  }

  private clearExcluded(id: string) {
    if (!(id in this.excluded)) return;
    delete this.excluded[id];
    this.excludedDirty = true;
  }

  private unbindEntity(
    id: string,
    newPath: string,
    newMode: Exclude<EntitySyncMode, "sync">,
    reason?: SkipReason,
  ) {
    const entity = this.entities.get(id);
    if (!entity) return;
    if (entity.kind !== "folder" && entity.mode === "sync") {
      const data = read(this.root, entity.path, this.fs);
      if (data) {
        this.conflict(entity.path, "file", { backup: this.store.backup(this.link.id, data) });
        remove(this.root, entity.path, this.fs);
        this.seen.delete(this.pathKey(entity.path));
      }
      this.localOutputSkipped.delete(entity.path);
      this.drop(id);
    }
    this.syncedBaseIds.delete(id);
    entity.path = newPath;
    entity.mode = newMode;
    delete entity.agreed;
    this.setExcluded(id, newPath, newMode, reason);
    this.baseDirty = true;
  }

  /** Unbinds a previously synced entity when local rules (e.g. git-ignore) exclude it without deleting disk. */
  private unbindKeepLocal(
    id: string,
    path: string,
    newMode: Exclude<EntitySyncMode, "sync">,
    reason?: SkipReason,
  ) {
    const entity = this.entities.get(id);
    if (!entity) return;
    this.drop(id);
    this.missing.delete(this.pathKey(entity.path));
    this.localOutputSkipped.delete(entity.path);
    this.syncedBaseIds.delete(id);
    entity.path = path;
    entity.mode = newMode;
    delete entity.agreed;
    this.setExcluded(id, path, newMode, reason);
    this.baseDirty = true;
  }

  private async activateEntity(id: string, previousHash?: string, rebinding = false) {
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
          if (data && this.isLocalOutput(entity.path)) {
            entity.agreed = entity.hash;
            if (localHash !== entity.hash) this.markLocalOutputSkipped(entity.path, true);
            activated = true;
            return;
          }
          if (!data || localHash !== entity.hash) {
            if (data && (!previousHash || localHash !== previousHash)) {
              this.conflict(entity.path, "file", {
                backup: this.store.backup(this.link.id, data),
              });
            }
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
      this.clearExcluded(id);
      this.syncedBaseIds.set(id, entity.path);
    }
    this.baseDirty = true;
    if (activated && rebinding) {
      this.commitState();
      this.hooks.status();
    }
  }

  private inspectLocalTree(prefix: string): { files: string[]; hasSymlink: boolean } {
    const files: string[] = [];
    let hasSymlink = false;
    const queue = [prefix];
    while (queue.length) {
      const current = queue.pop()!;
      const abs = NodePath.join(this.root, current);
      let statCurrent: OverleafStat;
      try {
        statCurrent = this.fs.lstatSync(abs);
      } catch {
        continue;
      }
      if (statCurrent.isSymbolicLink()) {
        hasSymlink = true;
        continue;
      }
      if (!statCurrent.isDirectory()) continue;
      let entries: OverleafDirEntry[];
      try {
        entries = this.fs.readdirWithFileTypesSync(abs);
      } catch {
        hasSymlink = true;
        continue;
      }
      for (const entry of entries) {
        const rel = `${current}/${entry.name}`;
        if (entry.isSymbolicLink()) hasSymlink = true;
        else if (entry.isDirectory()) queue.push(rel);
        else if (entry.isFile()) files.push(rel);
      }
    }
    return { files, hasSymlink };
  }

  private moveLocalTrackedFile(
    id: string,
    from: string,
    to: string,
    keepInPlaceOnCaseInsensitive = false,
  ): boolean {
    const source = NodePath.join(this.root, from);
    const target = NodePath.join(this.root, to);
    const sourceStat = this.fs.existsSync(source) ? this.fs.lstatSync(source) : null;
    if (
      !keepInPlaceOnCaseInsensitive &&
      sourceStat &&
      !sourceStat.isSymbolicLink() &&
      sourceStat.isFile()
    ) {
      if (this.fs.existsSync(target) && !sameFile(source, target, this.fs)) {
        return false;
      }
      try {
        moveNoClobber(this.root, from, to, this.fs);
      } catch (error) {
        if (error instanceof DestinationExistsError) return false;
        throw error;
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
    return true;
  }

  private async relocateFile(id: string, from: string, to: string) {
    this.check();
    const entity = this.entities.get(id);
    if (!entity || entity.kind === "folder") return;
    const windows = this.fs.platform === "win32";
    const sourcePath = NodePath.join(this.root, from);
    const targetPath = NodePath.join(this.root, to);
    const gitIgnoredSet = await this.hooks.ignored(from === to ? [to] : [from, to]);
    this.check();
    // Re-check the source path at relocation time so newly ignored private text is never moved to an allowed path.
    const sourceNewlyExcluded =
      entity.mode === "sync" && (gitIgnoredSet.has(from) || linked(this.linkIndex, from));
    if (sourceNewlyExcluded) {
      this.drop(id);
      this.missing.delete(this.pathKey(from));
      this.localOutputSkipped.delete(from);
      this.syncedBaseIds.delete(id);
      delete entity.agreed;
    }
    const wasSynced = entity.mode === "sync" && !sourceNewlyExcluded;
    const isCaseOnlyRename = from.toLowerCase() === to.toLowerCase();
    const distinctLocalExists =
      this.fs.existsSync(targetPath) && !(wasSynced && sameFile(sourcePath, targetPath, this.fs));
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
    const lowerTo = to.toLowerCase();
    const legacyKey = `${LEGACY_EXCLUDED_PREFIX}${lowerTo}`;
    const pathKey = `${PATH_EXCLUDED_PREFIX}${lowerTo}`;
    const persistedPathKey = this.excluded[pathKey]
      ? pathKey
      : this.excluded[legacyKey]
        ? legacyKey
        : undefined;
    const persistedPathEntry = persistedPathKey ? this.excluded[persistedPathKey] : undefined;
    const classification = classifyEntityWithReason({
      path: to,
      kind: entity.kind,
      windows,
      linked: linked(this.linkIndex, to),
      gitIgnored: gitIgnoredSet.has(to),
      localOnly: this.isLocalOutput(to, outputIndex),
      localExists: distinctLocalExists,
      hasBase: false,
      hasLinkChoice: false,
      isRename: !isCaseOnlyRename,
      persistedMode: persistedPathEntry?.mode,
      persistedReason: persistedPathEntry?.reason,
      caseCollision,
    });
    if (persistedPathKey) this.clearExcluded(persistedPathKey);
    if (classification.mode !== "sync") {
      if (sourceNewlyExcluded) {
        this.unbindKeepLocal(id, to, classification.mode, classification.reason);
      } else {
        this.unbindEntity(id, to, classification.mode, classification.reason);
      }
      this.commitState();
      this.hooks.status();
      this.notify();
      return;
    }
    this.clearExcluded(id);
    if (wasSynced) {
      const moved = this.moveLocalTrackedFile(id, from, to);
      if (!moved) {
        this.unbindEntity(id, to, "skip-local-owned", "local-collision");
        this.commitState();
        this.hooks.status();
        this.notify();
        return;
      }
      this.commitState();
      this.notify();
    } else {
      entity.path = to;
      entity.mode = "sync";
      this.commitState();
      await this.activateEntity(id);
      this.notify();
    }
  }

  private async relocateFolder(folderId: string, from: string, to: string) {
    this.check();
    const windows = this.fs.platform === "win32";
    const ci = this.isCaseInsensitive();
    const renamePrefix = (entryPath: string) =>
      entryPath === from
        ? to
        : entryPath.startsWith(`${from}/`)
          ? to + entryPath.slice(from.length)
          : entryPath;

    const children = [...this.entities].filter(
      ([, item]) => item.kind !== "folder" && item.path.startsWith(`${from}/`),
    );
    const source = NodePath.join(this.root, from);
    const target = NodePath.join(this.root, to);
    const sourceSafe =
      !unsafeName(from, windows) && !ignored(from) && !linked(this.linkIndex, from);
    const sourceStat = sourceSafe && this.fs.existsSync(source) ? this.fs.lstatSync(source) : null;
    const inspected =
      sourceStat && !sourceStat.isSymbolicLink() && sourceStat.isDirectory()
        ? this.inspectLocalTree(from)
        : { files: [], hasSymlink: false };

    const pathsToCheck = new Set<string>();
    for (const [, child] of children) {
      pathsToCheck.add(child.path);
      pathsToCheck.add(renamePrefix(child.path));
    }
    const gitIgnoredSet = pathsToCheck.size
      ? await this.hooks.ignored([...pathsToCheck])
      : new Set<string>();
    this.check();

    const sourceNewlyExcludedIds = new Set<string>();
    const syncedSourceKeys = new Set<string>();
    for (const [childId, child] of children) {
      if (child.mode !== "sync") continue;
      if (gitIgnoredSet.has(child.path) || linked(this.linkIndex, child.path)) {
        sourceNewlyExcludedIds.add(childId);
        this.drop(childId);
        this.missing.delete(this.pathKey(child.path));
        this.localOutputSkipped.delete(child.path);
        this.syncedBaseIds.delete(childId);
        delete child.agreed;
      } else {
        syncedSourceKeys.add(this.pathKey(child.path));
      }
    }

    const untracked = inspected.files.filter((file) => !syncedSourceKeys.has(this.pathKey(file)));
    const projectedLocalDests = inspected.files.map(renamePrefix);
    const projectedRemoteDests = [...this.entities.values()]
      .filter((item) => item.kind !== "folder")
      .map((item) => renamePrefix(item.path));
    const outputIndex = this.buildOutputIndex(projectedLocalDests, projectedRemoteDests);

    const outsideSyncedLower = new Set(
      [...this.entities.values()]
        .filter(
          (item) =>
            item.kind !== "folder" && item.mode === "sync" && !item.path.startsWith(`${from}/`),
        )
        .map((item) => item.path.toLowerCase()),
    );
    const seenDestLower = new Set(outsideSyncedLower);

    const targetSafe = !unsafeName(to, windows) && !ignored(to) && !linked(this.linkIndex, to);
    const targetExistsDistinct =
      targetSafe &&
      sourceStat !== null &&
      this.fs.existsSync(target) &&
      !sameFile(source, target, this.fs);
    const isCaseOnlyRename = from.toLowerCase() === to.toLowerCase();
    const caseOnlyKeepFolderInPlace =
      isCaseOnlyRename &&
      untracked.length > 0 &&
      ci &&
      sourceStat !== null &&
      !sourceStat.isSymbolicLink() &&
      sourceStat.isDirectory() &&
      sameFile(source, target, this.fs);

    const transitions: {
      id: string;
      from: string;
      to: string;
      wasSynced: boolean;
      sourceNewlyExcluded: boolean;
      nextMode: EntitySyncMode;
      nextReason?: SkipReason | undefined;
    }[] = [];
    for (const [childId, child] of children) {
      const dest = renamePrefix(child.path);
      const sourceNewlyExcluded = sourceNewlyExcludedIds.has(childId);
      const wasSynced = child.mode === "sync" && !sourceNewlyExcluded;
      const childSource = NodePath.join(this.root, child.path);
      const childTarget = NodePath.join(this.root, dest);
      const distinctLocalExists =
        !unsafeName(dest, windows) &&
        this.fs.existsSync(childTarget) &&
        !(wasSynced && sameFile(childSource, childTarget, this.fs));
      const lower = dest.toLowerCase();
      const caseCollision = seenDestLower.has(lower);
      const legacyKey = `${LEGACY_EXCLUDED_PREFIX}${lower}`;
      const pathKey = `${PATH_EXCLUDED_PREFIX}${lower}`;
      const persistedPathKey = this.excluded[pathKey]
        ? pathKey
        : this.excluded[legacyKey]
          ? legacyKey
          : undefined;
      const persistedPathEntry = persistedPathKey ? this.excluded[persistedPathKey] : undefined;
      const classification = classifyEntityWithReason({
        path: dest,
        kind: child.kind,
        windows,
        linked: linked(this.linkIndex, dest),
        gitIgnored: gitIgnoredSet.has(dest),
        localOnly: this.isLocalOutput(dest, outputIndex),
        localExists: distinctLocalExists,
        hasBase: false,
        hasLinkChoice: false,
        isRename: !isCaseOnlyRename,
        persistedMode: persistedPathEntry?.mode,
        persistedReason: persistedPathEntry?.reason,
        caseCollision,
      });
      if (persistedPathKey) this.clearExcluded(persistedPathKey);
      if (classification.mode === "sync") seenDestLower.add(lower);
      transitions.push({
        id: childId,
        from: child.path,
        to: dest,
        wasSynced,
        sourceNewlyExcluded,
        nextMode: classification.mode,
        nextReason: classification.reason,
      });
    }

    const updateFolders = () => {
      for (const [id, entity] of this.entities) {
        if (entity.kind !== "folder") continue;
        if (id !== folderId && !entity.path.startsWith(`${from}/`)) continue;
        const nextPath = renamePrefix(entity.path);
        const classification = classifyEntityWithReason({
          path: nextPath,
          kind: "folder",
          windows,
          linked: linked(this.linkIndex, nextPath),
          gitIgnored: false,
          localOnly: false,
          localExists: false,
          hasBase: false,
          hasLinkChoice: false,
          isRename: !isCaseOnlyRename,
        });
        entity.path = nextPath;
        entity.mode = classification.mode;
        if (classification.mode !== "sync") {
          this.setExcluded(id, nextPath, classification.mode, classification.reason);
        } else {
          this.clearExcluded(id);
        }
      }
      for (const [id, folder] of this.folders) this.folders.set(id, renamePrefix(folder));
    };

    // Case-only folder rename updates the directory entry itself via a two-step rename only when
    // no untracked or newly-ignored files exist inside (symlinks alone stay in place unfollowed).
    if (
      sourceSafe &&
      targetSafe &&
      isCaseOnlyRename &&
      untracked.length === 0 &&
      sourceStat &&
      !sourceStat.isSymbolicLink() &&
      sourceStat.isDirectory() &&
      !targetExistsDistinct
    ) {
      for (const item of transitions) {
        if (item.nextMode !== "sync") {
          if (item.sourceNewlyExcluded) {
            this.unbindKeepLocal(item.id, item.to, item.nextMode, item.nextReason);
          } else {
            this.unbindEntity(item.id, item.to, item.nextMode, item.nextReason);
          }
        }
      }
      move(this.root, from, to, this.fs);
      this.setLinks(new Set([...this.links].map((entry) => renamePrefix(entry))), ci);
      for (const item of transitions) {
        if (item.wasSynced && item.nextMode === "sync") {
          const entity = this.entities.get(item.id);
          if (entity) entity.path = item.to;
          const doc = this.docs.get(item.id);
          if (doc) doc.path = item.to;
          this.syncedBaseIds.set(item.id, item.to);
          const fromKey = this.pathKey(item.from);
          const toKey = this.pathKey(item.to);
          const seenValue = this.seen.get(fromKey);
          if (seenValue) {
            this.seen.delete(fromKey);
            this.seen.set(toKey, seenValue);
          }
          this.clearExcluded(item.id);
        } else if (!item.wasSynced && item.nextMode === "sync") {
          const entity = this.entities.get(item.id);
          if (entity) {
            entity.path = item.to;
            entity.mode = "sync";
          }
          this.clearExcluded(item.id);
        }
      }
      updateFolders();
      this.commitState();
      for (const item of transitions) {
        if (!item.wasSynced && item.nextMode === "sync") {
          await this.activateEntity(item.id);
        }
      }
      this.hooks.status();
      this.notify();
      return;
    }

    const allChildrenStaySynced = transitions.every(
      (item) => item.wasSynced && item.nextMode === "sync",
    );
    // Untracked local files and symlinks must never be moved by a remote folder rename.
    const canMoveWholeDir =
      sourceSafe &&
      targetSafe &&
      Boolean(sourceStat && !sourceStat.isSymbolicLink() && sourceStat.isDirectory()) &&
      !inspected.hasSymlink &&
      untracked.length === 0 &&
      allChildrenStaySynced &&
      !targetExistsDistinct;

    if (canMoveWholeDir) {
      move(this.root, from, to, this.fs);
      for (const item of transitions) {
        const entity = this.entities.get(item.id);
        if (entity) entity.path = item.to;
        const doc = this.docs.get(item.id);
        if (doc) doc.path = item.to;
        this.syncedBaseIds.set(item.id, item.to);
        const fromKey = this.pathKey(item.from);
        const toKey = this.pathKey(item.to);
        const seenValue = this.seen.get(fromKey);
        if (seenValue) {
          this.seen.delete(fromKey);
          this.seen.set(toKey, seenValue);
        }
        this.clearExcluded(item.id);
      }
      updateFolders();
      this.commitState();
      this.hooks.status();
      this.notify();
      return;
    }

    if (inspected.hasSymlink || untracked.length > 0) {
      this.logger.warn(
        "Overleaf sync: moved tracked files individually from %s to %s; untracked or symlinked entries were left behind.",
        from,
        to,
      );
    }
    for (const item of transitions) {
      if (item.nextMode !== "sync") {
        if (item.sourceNewlyExcluded) {
          this.unbindKeepLocal(item.id, item.to, item.nextMode, item.nextReason);
        } else {
          this.unbindEntity(item.id, item.to, item.nextMode, item.nextReason);
        }
      } else if (item.wasSynced) {
        this.clearExcluded(item.id);
        const moved = this.moveLocalTrackedFile(
          item.id,
          item.from,
          item.to,
          caseOnlyKeepFolderInPlace,
        );
        if (!moved) {
          this.unbindEntity(item.id, item.to, "skip-local-owned", "local-collision");
        }
      } else {
        const entity = this.entities.get(item.id);
        if (entity) {
          entity.path = item.to;
          entity.mode = "sync";
        }
        this.clearExcluded(item.id);
      }
    }
    updateFolders();
    this.commitState();
    if (
      !caseOnlyKeepFolderInPlace &&
      sourceStat &&
      !sourceStat.isSymbolicLink() &&
      sourceStat.isDirectory()
    ) {
      try {
        this.fs.rmdirSync(source);
      } catch {
        // Non-empty folder still holds untracked or excluded local files.
      }
    }
    for (const item of transitions) {
      if (!item.wasSynced && item.nextMode === "sync") {
        await this.activateEntity(item.id);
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
    for (const doc of this.docs.values()) {
      if (!doc.inflight) continue;
      if (now - doc.sentAt > GIVE_UP_AFTER) {
        this.fail(new ConnectionError("Overleaf did not confirm an edit. Papilot reconnects."));
        return;
      }
      if (!doc.retried && now - doc.sentAt > RESEND_AFTER) this.send(doc, true);
    }
    const files = scan(this.root, this.fs);
    const windows = this.fs.platform === "win32";
    const ci = this.isCaseInsensitive();
    const key = (file: string) => (ci ? file.toLowerCase() : file);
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

    // Re-classify every non-folder entity (synced and skipped) so adding an ignore rule stops
    // uploads immediately and removing an ignore rule re-binds through the normal conflict path.
    let statusChanged = false;
    const toActivate: string[] = [];
    for (const [id, entity] of this.entities) {
      if (entity.kind === "folder" || this.operationalSkipped.has(id)) continue;
      const entityKey = key(entity.path);
      const localHit = localByKey.get(entityKey);
      const isLinked = linked(this.linkIndex, entity.path);
      const isGitIgnored =
        gitIgnoredAll.has(entity.path) || Boolean(localHit && gitIgnoredAll.has(localHit.path));
      if (entity.mode === "sync") {
        const classification = classifyEntityWithReason({
          path: entity.path,
          kind: entity.kind,
          windows,
          linked: isLinked,
          gitIgnored: isGitIgnored,
          localOnly: this.isLocalOutput(entity.path, outputIndex),
          localExists: Boolean(localHit),
          hasBase:
            this.syncedBaseIds.get(id) !== undefined || Boolean(entity.agreed) || this.docs.has(id),
          hasLinkChoice: false,
          isRename: false,
        });
        if (classification.mode !== "sync") {
          this.unbindKeepLocal(id, entity.path, classification.mode, classification.reason);
          statusChanged = true;
        }
      } else {
        const prevExcluded = this.excluded[id];
        const reversibleLifted = Boolean(
          prevExcluded &&
          ((prevExcluded.reason === "git-ignored" && !isGitIgnored) ||
            (prevExcluded.reason === "linked" && !isLinked)),
        );
        if (!reversibleLifted) continue;
        const classification = classifyEntityWithReason({
          path: entity.path,
          kind: entity.kind,
          windows,
          linked: isLinked,
          gitIgnored: isGitIgnored,
          localOnly: this.isLocalOutput(entity.path, outputIndex),
          localExists: Boolean(localHit),
          hasBase: false,
          hasLinkChoice: false,
          isRename: false,
          rebinding: true,
        });
        if (classification.mode === "sync") {
          toActivate.push(id);
        } else {
          this.setExcluded(id, entity.path, classification.mode, classification.reason);
        }
      }
    }
    for (const id of toActivate) {
      await this.activateEntity(id, undefined, true);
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
        !remoteLower.has(file.toLowerCase()) &&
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
        // On a case-insensitive volume, a local basename-only casing change renames in place on Overleaf.
        if (
          ci &&
          !this.readOnly &&
          file !== entity.path &&
          NodePath.posix.dirname(file) === NodePath.posix.dirname(entity.path)
        ) {
          await this.attempt(file, () => this.moveRemote(id, entity.path, file), id);
        }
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
      if (this.isLocalOutput(entity.path, outputIndex)) {
        if (entity.kind === "doc") {
          const doc = this.docs.get(id);
          const data = read(this.root, file, this.fs);
          const text = data ? decode(data) : null;
          if (doc && text !== null) {
            this.markLocalOutputSkipped(entity.path, normalize(text) !== visible(doc, doc.server));
          }
        } else {
          const data = read(this.root, file, this.fs);
          if (data) this.markLocalOutputSkipped(entity.path, blobHash(data) !== entity.hash);
        }
        continue;
      }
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
      let movedKey: string | undefined;
      if (text !== null) {
        const candidates = missingDocByText.get(normalize(text));
        if (candidates) {
          for (let i = 0; i < candidates.length; i++) {
            const candidate = candidates[i]!;
            if (missingSet.has(candidate)) {
              candidates.splice(0, i + 1);
              movedKey = candidate;
              break;
            }
          }
        }
      }
      if (!movedKey) {
        const hash = blobHash(data);
        const candidates = missingFileByHash.get(hash);
        if (candidates) {
          for (let i = 0; i < candidates.length; i++) {
            const candidate = candidates[i]!;
            if (missingSet.has(candidate)) {
              candidates.splice(0, i + 1);
              movedKey = candidate;
              break;
            }
          }
        }
      }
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
      const isOutput = this.isLocalOutput(entity.path, outputIndex);
      const deleteGate: Extract<RemoteMutationGateInput, { action: "delete" }> = {
        action: "delete",
        source: "live",
        readOnly: this.readOnly,
        entityBound: true,
        entityKind: entity.kind,
        classifiedMode: entity.mode,
        operationalSkipped: this.operationalSkipped.has(id),
        localOutput: isOutput,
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
    const created = await this.mutator.createFolder(parent, NodePath.posix.basename(folder), {
      action: "create-folder",
      readOnly: this.readOnly,
      classifiedMode: "sync",
      localOutput: false,
    });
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
    const isOutput = this.isLocalOutput(file, outputIndex);
    if (isOutput) {
      this.markLocalOutputSkipped(file, true);
      return;
    }
    const isGitIgnored = preCheckedIgnored
      ? preCheckedIgnored.has(file)
      : (await this.hooks.ignored([file])).has(file);
    this.check();
    const entity = existingId ? this.entities.get(existingId) : undefined;
    const classification = classifyEntityWithReason({
      path: file,
      kind: entity?.kind ?? (decode(data) !== null ? "doc" : "file"),
      windows: this.fs.platform === "win32",
      linked: linked(this.linkIndex, file),
      gitIgnored: isGitIgnored,
      localOnly: isOutput,
      localExists: Boolean(existingId),
      hasBase: Boolean(existingId),
      hasLinkChoice: false,
      isRename: false,
    });
    if (classification.mode !== "sync") {
      if (existingId) {
        this.unbindKeepLocal(existingId, file, classification.mode, classification.reason);
        this.commitState();
        this.hooks.status();
      }
      return;
    }
    const gate: Extract<RemoteMutationGateInput, { action: "create" | "overwrite" }> = existingId
      ? {
          action: "overwrite",
          readOnly: this.readOnly,
          entityBound: Boolean(entity),
          entityKind: entity?.kind ?? "file",
          classifiedMode: classification.mode,
          operationalSkipped: this.operationalSkipped.has(existingId),
          localOutput: isOutput,
        }
      : {
          action: "create",
          readOnly: this.readOnly,
          classifiedMode: classification.mode,
          localOutput: isOutput,
        };
    if (!canMutateRemote(gate)) return;
    if (data.length > 50 * 1024 * 1024) {
      this.skipped.add(file);
      this.hooks.status();
      return;
    }
    const folder = await this.folderFor(NodePath.posix.dirname(file));
    this.check();
    const result = await this.mutator.uploadFile(folder, NodePath.posix.basename(file), data, gate);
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
    const before = read(this.root, file, this.fs);
    const data = await this.http!.download(`/project/${this.link.overleafId}/file/${id}`);
    this.check();
    const current = read(this.root, file, this.fs);
    if (current && !current.equals(data) && (!before || !current.equals(before))) {
      this.conflict(file, "file", { backup: this.store.backup(this.link.id, current) });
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
    const deleted = await this.mutator.deleteEntity(entity.kind, id, gate);
    if (!deleted) return;
    this.entities.delete(id);
    this.drop(id);
    this.syncedBaseIds.delete(id);
    this.localOutputSkipped.delete(entity.path);
    this.clearExcluded(id);
    this.baseDirty = true;
    // Never issue a recursive folder DELETE inline while concurrent coauthor events could be in flight.
    let queuedFolderCandidate = false;
    for (
      let folder = NodePath.posix.dirname(entity.path);
      folder !== ".";
      folder = NodePath.posix.dirname(folder)
    ) {
      const folderId = [...this.folders].find(([, value]) => value === folder)?.[0];
      if (!folderId) continue;
      this.folderDeleteCandidates.add(folderId);
      queuedFolderCandidate = true;
    }
    if (queuedFolderCandidate) {
      void this.work(() => this.pruneEmptyFolders()).catch((error) => this.fail(error));
    }
  }

  private async pruneEmptyFolders() {
    if (!this.folderDeleteCandidates.size || !this.socket || this.socket.closed) return;
    const candidates = [...this.folderDeleteCandidates];
    this.folderDeleteCandidates.clear();
    try {
      await this.socket.call("clientTracking.getConnectedUsers");
    } catch {
      return;
    }
    this.check();
    if (this.pendingRemoteTreeEvents > 0) {
      for (const id of candidates) this.folderDeleteCandidates.add(id);
      void this.work(() => this.pruneEmptyFolders()).catch((error) => this.fail(error));
      return;
    }
    const epochBefore = this.treeEventEpoch;
    const sorted = candidates
      .map((folderId) => ({ folderId, path: this.folders.get(folderId) ?? "" }))
      .filter((entry) => entry.path !== "")
      .sort((a, b) => b.path.split("/").length - a.path.split("/").length);
    for (let i = 0; i < sorted.length; i++) {
      const { folderId, path: folder } = sorted[i]!;
      const folderEntity = this.entities.get(folderId);
      const hasRemainingRemoteChildren = [...this.entities.values()].some(
        (item) => item.kind !== "folder" && item.path.startsWith(`${folder}/`),
      );
      const hasRemainingRemoteSubfolders =
        [...this.folders].some(
          ([id, value]) => id !== folderId && value.startsWith(`${folder}/`),
        ) ||
        [...this.entities].some(
          ([id, item]) =>
            id !== folderId && item.kind === "folder" && item.path.startsWith(`${folder}/`),
        );
      const localFolderExists = this.fs.existsSync(NodePath.join(this.root, folder));
      const freshRemoteStateVerified =
        this.treeEventEpoch === epochBefore && this.pendingRemoteTreeEvents === 0;
      const folderGate: Extract<RemoteMutationGateInput, { action: "delete-folder" }> = {
        action: "delete-folder",
        readOnly: this.readOnly,
        entityBound: Boolean(folderEntity),
        entityKind: folderEntity?.kind ?? "folder",
        classifiedMode: folderEntity?.mode ?? "skip-remote-only",
        localFolderExists,
        hasRemainingRemoteChildren,
        hasRemainingRemoteSubfolders,
        deletedSyncedChildByUs: true,
        freshRemoteStateVerified,
        pendingRemoteTreeEvents: this.pendingRemoteTreeEvents,
      };
      if (!canMutateRemote(folderGate)) continue;
      this.check();
      try {
        const deleted = await this.mutator.deleteFolder(folderId, folderGate);
        if (!deleted) continue;
      } catch (error) {
        if (connectionLevel(error)) throw error;
        break;
      }
      this.folders.delete(folderId);
      this.entities.delete(folderId);
      this.baseDirty = true;
      // Re-run a fresh FIFO barrier before pruning any parent folder above the deleted folder.
      const remaining = sorted.slice(i + 1);
      if (remaining.length > 0) {
        for (const next of remaining) this.folderDeleteCandidates.add(next.folderId);
        void this.work(() => this.pruneEmptyFolders()).catch((error) => this.fail(error));
      }
      break;
    }
  }

  private async moveRemote(id: string, from: string, to: string) {
    this.check();
    const entity = this.entities.get(id);
    if (!entity || entity.kind === "folder") return;
    const isOutput = this.isLocalOutput(to);
    const gitIgnoredSet = await this.hooks.ignored([from, to]);
    this.check();
    const classification = classifyEntityWithReason({
      path: to,
      kind: entity.kind,
      windows: this.fs.platform === "win32",
      linked: linked(this.linkIndex, to),
      gitIgnored: gitIgnoredSet.has(to),
      localOnly: isOutput,
      localExists: true,
      hasBase: true,
      hasLinkChoice: false,
      isRename: from.toLowerCase() !== to.toLowerCase(),
    });
    const moveGate: Extract<RemoteMutationGateInput, { action: "move" }> = {
      action: "move",
      readOnly: this.readOnly,
      entityBound: true,
      entityKind: entity.kind,
      classifiedMode: classification.mode,
      operationalSkipped: this.operationalSkipped.has(id),
      localOutput: isOutput,
    };
    if (!canMutateRemote(moveGate)) return;
    if (NodePath.posix.dirname(from) !== NodePath.posix.dirname(to)) {
      const folder = await this.folderFor(NodePath.posix.dirname(to));
      this.check();
      const moved = await this.mutator.moveEntity(entity.kind, id, folder, moveGate);
      if (!moved) return;
    }
    this.check();
    if (NodePath.posix.basename(from) !== NodePath.posix.basename(to)) {
      const renamed = await this.mutator.renameEntity(
        entity.kind,
        id,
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
    if (!this.baseDirty && !this.excludedDirty && !this.authorsDirty && !force) return;
    if (!this.entities.size && !this.excludedDirty && !force) return;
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
    if (this.store.saveSyncState) {
      this.store.saveSyncState(this.link.id, { base, excluded: { ...this.excluded } }, texts, {
        value: authors,
        texts: authorTexts,
      });
    } else {
      this.store.saveBase(this.link.id, base, texts, { value: authors, texts: authorTexts });
      this.store.saveExcluded(this.link.id, this.excluded);
    }
    this.storedAuthors = authors;
    this.baseDirty = false;
    this.excludedDirty = false;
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
