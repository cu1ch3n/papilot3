// @effect-diagnostics nodeBuiltinImport:off cryptoRandomUUID:off extendsNativeError:off globalDate:off -- Core Overleaf sync engine with injected filesystem, clock, persistence, transport, and logger.
import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import * as NodePath from "node:path";
import { carry, type Span } from "./authors.ts";
import {
  blobHash,
  decode,
  ignored,
  lineEnding,
  linked,
  localOnly,
  move,
  normalize,
  present,
  read,
  remove,
  sameFile,
  scan,
  stat,
  unsafeName,
  write,
  type LocalFile,
} from "./files.ts";
import { AccessError, ConnectionError, NotFoundError, OverleafHttp, SignInError } from "./http.ts";
import { merge3, restore, type Conflict } from "./merge.ts";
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
  type OverleafSync,
  type OverleafSyncState,
  type OverleafTimerHandle,
  type OverleafWebSocketFactory,
  type SourceAuthor,
  type StoredAuthors,
  type StoredConflict,
} from "./types.ts";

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
  /** True during initial reconcile when no base exists yet and local content already matches remote. */
  localMatchesRemote?: boolean | undefined;
  persistedMode?: Exclude<EntitySyncMode, "sync"> | undefined;
  caseCollision?: boolean | undefined;
}

/** Pure single-source-of-truth classifier for every remote entity transition. */
export function classifyEntity(input: ClassifyEntityInput): EntitySyncMode {
  if (input.path === "" && input.kind === "folder") return "sync";
  if (unsafeName(input.path, input.windows) || ignored(input.path) || input.caseCollision) {
    return "skip-remote-only";
  }
  if (input.linked) return "skip-local-owned";
  if (input.kind === "folder") return "sync";
  if (input.gitIgnored) {
    return input.localExists ? "skip-local-owned" : "skip-remote-only";
  }
  if (input.localExists && !input.hasBase && !input.hasLinkChoice && !input.localMatchesRemote) {
    return "skip-local-owned";
  }
  if (input.persistedMode) {
    return input.localExists ? "skip-local-owned" : input.persistedMode;
  }
  if (input.isRename && input.localOnly) {
    return input.localExists ? "skip-local-owned" : "skip-remote-only";
  }
  return "sync";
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
  private http: OverleafHttp | null = null;
  private socket: OverleafSocket | null = null;
  private abort: AbortController | null = null;
  private docs = new Map<string, Doc>();
  private entities = new Map<string, Entity>();
  private folders = new Map<string, string>();
  private rootFolder = "";
  private seen = new Map<string, LocalFile>();
  private links = new Set<string>();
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
  private rootDoc: string | undefined;
  private compiler: string | undefined;
  syncedAt: number | null = null;
  skipped = new Set<string>();
  private excluded: ExcludedEntities = {};
  private operationalSkipped = new Set<string>();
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
    const state = this.state === "synced" && pending ? "syncing" : this.state;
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
      skipped: this.skippedPaths(),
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

  private skippedPaths() {
    const paths = new Set(this.skipped);
    for (const entity of this.entities.values()) {
      if (entity.mode !== "sync" && entity.path) paths.add(entity.path);
    }
    return [...paths].sort();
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
      this.saveBase(true);
    } catch {
      // Next sync merges from the older base.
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
        void this.work(() => this.saveBase()).catch((error) => this.fail(error));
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
      await this.work(() => this.saveBase(true));
    } finally {
      this.socket?.close();
    }
    return { main: this.rootDoc, compiler: this.compiler };
  }

  /** Computes what linking would change without modifying local or remote files. */
  async compare(): Promise<OverleafComparison> {
    const join = await this.open();
    try {
      const tree = this.flatten(join.project.rootFolder[0]!);
      const local = scan(this.root, this.fs);
      const windows = this.fs.platform === "win32";
      const remotePaths = tree.entries.map((entry) => entry.path);
      const gitIgnoredRemote = remotePaths.length
        ? await this.hooks.ignored(remotePaths)
        : new Set<string>();
      const remoteSet = new Set(remotePaths);
      const siblingExists = (sibling: string) => local.has(sibling) || remoteSet.has(sibling);
      const result: OverleafComparison = {
        name: join.project.name,
        same: 0,
        overleaf: [],
        local: [],
        different: [],
      };
      const syncedRemote = new Set<string>();
      for (const entry of tree.entries) {
        const mode = classifyEntity({
          path: entry.path,
          kind: entry.kind,
          windows,
          linked: linked(local.links, entry.path),
          gitIgnored: gitIgnoredRemote.has(entry.path),
          localOnly: localOnly(entry.path, siblingExists),
          localExists: local.has(entry.path),
          hasBase: false,
          hasLinkChoice: true,
          isRename: false,
          caseCollision: entry.caseCollision,
        });
        if (mode !== "sync") continue;
        syncedRemote.add(entry.path);
        const data = local.has(entry.path) ? read(this.root, entry.path, this.fs) : null;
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
      const localCandidates = [...local.keys()].filter(
        (file) => !syncedRemote.has(file) && !remoteSet.has(file),
      );
      const gitIgnoredLocal = localCandidates.length
        ? await this.hooks.ignored(localCandidates)
        : new Set<string>();
      for (const file of localCandidates) {
        if (!gitIgnoredLocal.has(file) && !localOnly(file, (sibling) => local.has(sibling))) {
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
      const known = this.seen.get(file);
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
    if (value) this.seen.set(doc.path, value);
    this.notify();
  }

  private writeFile(file: string, data: Buffer) {
    this.check();
    write(this.root, file, data, this.fs);
    const value = stat(this.root, file, this.fs);
    if (value) this.seen.set(file, value);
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

  private isLocalOutput(file: string, extraLocal?: Iterable<string>) {
    const hasSibling = (sibling: string) => {
      const lower = sibling.toLowerCase();
      if (this.fs.existsSync(NodePath.join(this.root, sibling))) return true;
      if (extraLocal) {
        for (const item of extraLocal) {
          if (item.toLowerCase() === lower) return true;
        }
      }
      for (const entity of this.entities.values()) {
        if (entity.kind !== "folder" && entity.path.toLowerCase() === lower) return true;
      }
      return false;
    };
    return localOnly(file, hasSibling);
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
    const persistedExcluded = this.store.excluded(this.link.id);
    const legacyExcluded = new Map<string, ExcludedEntity>();
    for (const [key, value] of Object.entries(persistedExcluded)) {
      if (key.startsWith(LEGACY_EXCLUDED_PREFIX)) {
        legacyExcluded.set(value.path.toLowerCase(), value);
      }
    }
    const root = join.project.rootFolder[0]!;
    this.rootFolder = root._id;
    const tree = this.flatten(root);
    const rawBase = this.store.base(this.link.id);
    const entriesByPath = new Map(tree.entries.map((entry) => [entry.path, entry]));
    const baseById = new Map<string, { kind: "doc" | "file"; hash: string; path: string }>();
    const baseByPath = new Map<
      string,
      { id: string; kind: "doc" | "file"; hash: string; path: string }
    >();
    for (const [key, entry] of Object.entries(rawBase)) {
      if (entry.path) {
        const record = { kind: entry.kind, hash: entry.hash, path: entry.path };
        baseById.set(key, record);
        baseByPath.set(entry.path, { id: key, ...record });
      } else {
        // Legacy path-keyed base.json entry: migrate to entity ID when present on Overleaf.
        const matched = entriesByPath.get(key);
        const id = matched ? matched.id : key;
        const record = { kind: entry.kind, hash: entry.hash, path: key };
        if (matched) baseById.set(id, record);
        baseByPath.set(key, { id, ...record });
      }
    }

    const local = scan(this.root, this.fs);
    const windows = this.fs.platform === "win32";
    const remotePaths = tree.entries.map((entry) => entry.path);
    const remotePathSet = new Set(remotePaths);
    const remoteLower = new Set(remotePaths.map((file) => file.toLowerCase()));
    const gitIgnoredRemote = remotePaths.length
      ? await this.hooks.ignored(remotePaths)
      : new Set<string>();
    const siblingExists = (sibling: string) => {
      const lower = sibling.toLowerCase();
      if (local.has(sibling) || remotePathSet.has(sibling) || remoteLower.has(lower)) return true;
      for (const file of local.keys()) if (file.toLowerCase() === lower) return true;
      return false;
    };

    this.links = local.links;
    this.seen = new Map(local);
    this.entities.clear();
    this.folders = new Map();
    const nextExcluded: ExcludedEntities = {};

    for (const [id, folder] of tree.folders) {
      const persisted = persistedExcluded[id] ?? legacyExcluded.get(folder.toLowerCase());
      const persistedMode =
        persisted && persisted.path.toLowerCase() === folder.toLowerCase()
          ? persisted.mode
          : undefined;
      const mode = classifyEntity({
        path: folder,
        kind: "folder",
        windows,
        linked: Boolean(folder && linked(local.links, folder)),
        gitIgnored: false,
        localOnly: false,
        localExists: false,
        hasBase: false,
        hasLinkChoice: choice !== undefined,
        isRename: false,
        persistedMode,
      });
      this.folders.set(id, folder);
      this.entities.set(id, { kind: "folder", path: folder, mode });
      if (mode !== "sync") nextExcluded[id] = { path: folder, mode };
    }

    const initialSync = baseById.size === 0 && baseByPath.size === 0;
    const treeEntryIds = new Set(tree.entries.map((entry) => entry.id));
    const preJoined = new Map<string, Awaited<ReturnType<PaperSync["joinDoc"]>>>();
    const replacedBaseById = new Map<string, { kind: "doc" | "file"; hash: string }>();
    for (const entry of tree.entries) {
      const persisted = persistedExcluded[entry.id] ?? legacyExcluded.get(entry.path.toLowerCase());
      const persistedMode =
        persisted && persisted.path.toLowerCase() === entry.path.toLowerCase()
          ? persisted.mode
          : undefined;
      const prevBase = baseById.get(entry.id);
      const samePathBase = prevBase && prevBase.path === entry.path ? prevBase : undefined;
      const localExists = local.has(entry.path);
      const pathBase = !prevBase && localExists ? baseByPath.get(entry.path) : undefined;
      // Overleaf replaces binaries by deleting the old ID and creating a new ID at the same path.
      // Only attribute that prior base when the local copy still exists (never carry a local delete across IDs).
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
      const isRename = Boolean(prevBase && prevBase.path !== entry.path);
      const isLinked = linked(local.links, entry.path);
      const isGitIgnored = gitIgnoredRemote.has(entry.path);
      let localMatchesRemote = false;
      if (
        initialSync &&
        localExists &&
        !samePathBase &&
        !replacedPathBase &&
        choice === undefined &&
        !isLinked &&
        !isGitIgnored &&
        !persistedMode &&
        !isRename &&
        !entry.caseCollision &&
        !unsafeName(entry.path, windows) &&
        !ignored(entry.path)
      ) {
        if (entry.kind === "file") {
          const data = read(this.root, entry.path, this.fs);
          localMatchesRemote = Boolean(data && entry.hash && blobHash(data) === entry.hash);
        } else {
          const joined = await this.joinDoc(entry.id, entry.path);
          this.check();
          preJoined.set(entry.id, joined);
          const data = read(this.root, entry.path, this.fs);
          const text = data ? decode(data) : null;
          localMatchesRemote = text !== null && normalize(text) === visible(joined, joined.server);
        }
      }
      const mode = classifyEntity({
        path: entry.path,
        kind: entry.kind,
        windows,
        linked: isLinked,
        gitIgnored: isGitIgnored,
        localOnly: localOnly(entry.path, siblingExists),
        localExists,
        hasBase: Boolean(samePathBase || replacedPathBase),
        hasLinkChoice: choice !== undefined,
        isRename,
        localMatchesRemote,
        persistedMode,
        caseCollision: entry.caseCollision,
      });
      this.entities.set(entry.id, {
        kind: entry.kind,
        path: entry.path,
        mode,
        hash: entry.hash,
      });
      if (mode !== "sync") nextExcluded[entry.id] = { path: entry.path, mode };
    }
    this.excluded = nextExcluded;
    if (JSON.stringify(persistedExcluded) !== JSON.stringify(nextExcluded)) {
      this.store.saveExcluded(this.link.id, this.excluded);
    }

    const rootDocEntity = join.project.rootDoc_id
      ? this.entities.get(join.project.rootDoc_id)
      : undefined;
    this.rootDoc = rootDocEntity?.mode === "sync" ? rootDocEntity.path : undefined;

    // Detect local moves made while offline by matching base content hashes per synced ID.
    const byPath = new Map<string, string>();
    for (const [id, entity] of this.entities) {
      if (entity.kind !== "folder" && entity.mode === "sync") byPath.set(entity.path, id);
    }
    const goneIds: string[] = [];
    for (const [id, prev] of baseById) {
      const entity = this.entities.get(id);
      if (
        entity?.mode === "sync" &&
        entity.path === prev.path &&
        !local.has(prev.path) &&
        !linked(local.links, prev.path) &&
        !localOnly(prev.path, siblingExists)
      ) {
        goneIds.push(id);
      }
    }
    const skippedLower = new Set(this.skippedPaths().map((file) => file.toLowerCase()));
    const rawUnknown = [...local.keys()].filter(
      (file) => !remoteLower.has(file.toLowerCase()) && !baseByPath.has(file),
    );
    const ignoredUnknown = rawUnknown.length
      ? await this.hooks.ignored(rawUnknown)
      : new Set<string>();
    const unknown = rawUnknown.filter(
      (file) =>
        !ignoredUnknown.has(file) &&
        !skippedLower.has(file.toLowerCase()) &&
        !localOnly(file, siblingExists),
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
        baseByPath.delete(file);
        baseByPath.set(target, { id: movedId, ...updated });
        const entry = entriesById.get(movedId);
        if (entry) entry.path = target;
        byPath.delete(file);
        byPath.set(target, movedId);
        remotePathSet.delete(file);
        remotePathSet.add(target);
        remoteLower.add(target.toLowerCase());
      }
    }
    // Abort rather than delete everything when all synced files vanish at once.
    const synced = [...baseById]
      .filter(([id, prev]) => {
        const entity = this.entities.get(id);
        return entity?.mode === "sync" && entity.path === prev.path;
      })
      .map(([, prev]) => prev.path);
    if (synced.length && synced.every((file) => !local.has(file) && !linked(local.links, file))) {
      throw new FolderError(
        "None of the synced files are in the paper folder. Syncing resumes when they are back.",
      );
    }
    const baseTextForId = (id: string, currentPath: string) => {
      const prev = baseById.get(id);
      if (prev && prev.path === currentPath && prev.kind === "doc") {
        return this.store.baseText(this.link.id, prev.hash);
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
      return entry.kind === "doc" && entity?.mode === "sync" && !linked(local.links, entry.path);
    });
    const fresh = await limit(docs, async (entry) => {
      const previous = known.get(entry.id);
      if (previous && (await this.catchUp(previous, entry.path))) return null;
      return {
        joined: preJoined.get(entry.id) ?? (await this.joinDoc(entry.id, entry.path)),
        base: previous ? previous.agreed : baseTextForId(entry.id, entry.path),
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
        () => this.resolveText(doc, item.base, local.has(doc.path), choice),
        doc.id,
      );
    }
    for (const entry of tree.entries) {
      const entity = this.entities.get(entry.id);
      if (entry.kind === "file" && entity?.mode === "sync") {
        const prev = baseById.get(entry.id);
        const samePathHash =
          prev && prev.path === entry.path ? prev.hash : replacedBaseById.get(entry.id)?.hash;
        await this.attempt(
          entry.path,
          () =>
            this.resolveFile(
              entry.path,
              entry.id,
              entry.hash,
              samePathHash,
              local.has(entry.path),
              localOnly(entry.path, siblingExists),
              choice,
            ),
          entry.id,
        );
      }
    }
    const skipped = new Set(this.skippedPaths().map((file) => file.toLowerCase()));
    const localCandidates = [...local.keys()].filter(
      (file) => !remoteLower.has(file.toLowerCase()) && !skipped.has(file.toLowerCase()),
    );
    const ignoredByGit = localCandidates.length
      ? await this.hooks.ignored(localCandidates)
      : new Set<string>();
    for (const file of local.keys()) {
      this.check();
      if (remoteLower.has(file.toLowerCase()) || skipped.has(file.toLowerCase())) {
        continue;
      }
      const entry = baseByPath.get(file);
      if (!entry) {
        if (!ignoredByGit.has(file) && !localOnly(file, siblingExists)) {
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
        this.seen.delete(file);
      } else if (!this.readOnly && !ignoredByGit.has(file) && !localOnly(file, siblingExists)) {
        await this.attempt(file, () => this.create(file, data));
      }
    }
    this.missing.clear();
    this.baseDirty = true;
    this.saveBase();
    for (const doc of this.docs.values()) {
      if (!this.isLocalOutput(doc.path, local.keys())) await this.flush(doc);
    }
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
  ) {
    const remote = visible(doc, doc.server);
    const local = isPresent ? await this.readStable(doc.path) : null;
    if (isPresent && !local && this.fs.existsSync(NodePath.join(this.root, doc.path))) {
      this.skipped.add(doc.path);
      return;
    }
    if (!local) {
      if (
        base !== undefined &&
        base === remote &&
        !this.readOnly &&
        !this.isLocalOutput(doc.path)
      ) {
        await this.removeRemote(doc.id);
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
    if (this.isLocalOutput(doc.path)) {
      // Tracked text build outputs (e.g. .bbl/.aux) are never uploaded and never merged into
      // locally rebuilt output; only fast-forward when local still matches the last remote base.
      if (base !== undefined && mine === normalize(base)) this.writeLocal(doc, remote);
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
  ) {
    const data = isPresent ? read(this.root, file, this.fs) : null;
    const mine = data ? blobHash(data) : null;
    if (!data) {
      if (base && base === remote && !this.readOnly && !isLocalOnly) await this.removeRemote(id);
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
      // Local-output assets (e.g. rebuilt PDFs) are download-only and never overwrite Overleaf.
      if (isLocalOnly) {
        this.entities.get(id)!.agreed = base ?? remote;
        return;
      }
      if (!this.readOnly) await this.upload(file, data);
      return;
    }
    if (base !== mine) {
      this.conflict(file, "file", { backup: this.store.backup(this.link.id, data) });
    }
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
    this.settle(doc);
    if (!replay) await this.flush(doc);
  }

  private async remote(doc: Doc, op: Op, user?: string) {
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
    const dirty = doc.local !== null && doc.local !== remote;
    if (!doc.inflight && !dirty && doc.agreed !== remote) {
      doc.agreed = remote;
      this.baseDirty = true;
    }
    if (dirty !== doc.dirty) {
      doc.dirty = dirty;
      this.hooks.status();
    }
  }

  private async flush(doc: Doc) {
    if (
      doc.inflight ||
      this.readOnly ||
      !this.socket ||
      doc.queue.size ||
      this.isLocalOutput(doc.path)
    ) {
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
    this.send(doc);
    this.hooks.status();
  }

  private send(doc: Doc, again = false) {
    this.check();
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
    this.socket!.call("applyOtUpdate", doc.id, update).catch((error) => {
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
      if (this.entities.has(entity._id)) return;
      const parent = this.folders.get(folder);
      if (parent === undefined) return;
      const file = parent ? `${parent}/${entity.name}` : entity.name;
      const kind = name === "reciveNewDoc" ? "doc" : "file";
      const windows = this.fs.platform === "win32";
      const replacingSynced = [...this.entities].find(
        ([, known]) => known.kind !== "folder" && known.mode === "sync" && known.path === file,
      );
      const caseCollision =
        !replacingSynced &&
        [...this.entities.values()].some(
          (known) =>
            known.kind !== "folder" &&
            known.mode === "sync" &&
            known.path.toLowerCase() === file.toLowerCase(),
        );
      const siblingExists = (sibling: string) =>
        this.fs.existsSync(NodePath.join(this.root, sibling)) ||
        [...this.entities.values()].some((item) => item.kind !== "folder" && item.path === sibling);
      const gitIgnored = (await this.hooks.ignored([file])).has(file);
      this.check();
      const persisted = this.excluded[entity._id];
      const persistedMode = persisted && persisted.path === file ? persisted.mode : undefined;
      const mode = classifyEntity({
        path: file,
        kind,
        windows,
        linked: linked(this.links, file),
        gitIgnored,
        localOnly: localOnly(file, siblingExists),
        localExists: this.fs.existsSync(NodePath.join(this.root, file)),
        hasBase: Boolean(replacingSynced),
        hasLinkChoice: false,
        isRename: false,
        persistedMode,
        caseCollision,
      });
      if (replacingSynced) {
        this.entities.delete(replacingSynced[0]);
        this.drop(replacingSynced[0]);
        this.clearExcluded(replacingSynced[0]);
      }
      this.entities.set(entity._id, {
        kind,
        path: file,
        mode,
        hash: entity.hash,
      });
      if (mode !== "sync") {
        this.setExcluded(entity._id, file, mode);
        this.hooks.status();
        return;
      }
      this.clearExcluded(entity._id);
      await this.activateEntity(entity._id);
    } else if (name === "reciveNewFolder") {
      const [folder, entity] = args as [string, { _id: string; name: string }];
      const parent = this.folders.get(folder);
      if (parent === undefined || this.folders.has(entity._id)) return;
      const value = parent ? `${parent}/${entity.name}` : entity.name;
      const windows = this.fs.platform === "win32";
      const mode = classifyEntity({
        path: value,
        kind: "folder",
        windows,
        linked: linked(this.links, value),
        gitIgnored: false,
        localOnly: false,
        localExists: false,
        hasBase: false,
        hasLinkChoice: false,
        isRename: false,
      });
      this.folders.set(entity._id, value);
      this.entities.set(entity._id, { kind: "folder", path: value, mode });
      if (mode !== "sync") {
        this.setExcluded(entity._id, value, mode);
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
        // Unknown destination folder: classify as excluded and unbind the old local path.
        const unknownMode = classifyEntity({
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
        if (unknownMode !== "sync") {
          if (entity.kind === "folder") {
            const children = [...this.entities].filter(
              ([, item]) => item.kind !== "folder" && item.path.startsWith(`${entity.path}/`),
            );
            for (const [childId, child] of children) {
              this.unbindEntity(childId, child.path, unknownMode);
            }
            entity.mode = unknownMode;
            this.setExcluded(id, entity.path, unknownMode);
          } else {
            this.unbindEntity(id, entity.path, unknownMode);
          }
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
      for (const key of gone) {
        const item = this.entities.get(key)!;
        if (item.mode === "sync") {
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
          this.seen.delete(item.path);
        }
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
      this.notify();
      this.baseDirty = true;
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

  private setExcluded(id: string, path: string, mode: Exclude<EntitySyncMode, "sync">) {
    const existing = this.excluded[id];
    if (existing && existing.path === path && existing.mode === mode) return;
    this.excluded[id] = { path, mode };
    this.store.saveExcluded(this.link.id, this.excluded);
  }

  private clearExcluded(id: string) {
    if (!(id in this.excluded)) return;
    delete this.excluded[id];
    this.store.saveExcluded(this.link.id, this.excluded);
  }

  private unbindEntity(id: string, newPath: string, newMode: Exclude<EntitySyncMode, "sync">) {
    const entity = this.entities.get(id);
    if (!entity) return;
    if (entity.kind !== "folder" && entity.mode === "sync") {
      const data = read(this.root, entity.path, this.fs);
      if (data) {
        this.conflict(entity.path, "file", { backup: this.store.backup(this.link.id, data) });
        remove(this.root, entity.path, this.fs);
        this.seen.delete(entity.path);
      }
      this.drop(id);
    }
    entity.path = newPath;
    entity.mode = newMode;
    delete entity.agreed;
    this.setExcluded(id, newPath, newMode);
    this.baseDirty = true;
  }

  /** Unbinds a previously synced entity when local rules (e.g. git-ignore) exclude it without deleting disk. */
  private unbindKeepLocal(id: string, path: string, newMode: Exclude<EntitySyncMode, "sync">) {
    const entity = this.entities.get(id);
    if (!entity) return;
    this.drop(id);
    this.missing.delete(entity.path);
    entity.path = path;
    entity.mode = newMode;
    delete entity.agreed;
    this.setExcluded(id, path, newMode);
    this.baseDirty = true;
    this.hooks.status();
  }

  private async activateEntity(id: string) {
    const entity = this.entities.get(id);
    if (!entity || entity.kind === "folder" || entity.mode !== "sync") return;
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
          if (!data || blobHash(data) !== entity.hash) {
            if (data) {
              this.conflict(entity.path, "file", {
                backup: this.store.backup(this.link.id, data),
              });
            }
            await this.download(entity.path, id);
          } else {
            entity.agreed = entity.hash;
          }
        }
      },
      id,
    );
    this.baseDirty = true;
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

  private moveLocalTrackedFile(id: string, from: string, to: string) {
    const source = NodePath.join(this.root, from);
    const target = NodePath.join(this.root, to);
    const sourceStat = this.fs.existsSync(source) ? this.fs.lstatSync(source) : null;
    if (
      sourceStat &&
      !sourceStat.isSymbolicLink() &&
      sourceStat.isFile() &&
      (!this.fs.existsSync(target) || sameFile(source, target, this.fs))
    ) {
      move(this.root, from, to, this.fs);
    }
    const entity = this.entities.get(id);
    if (entity) {
      entity.path = to;
      entity.mode = "sync";
    }
    const doc = this.docs.get(id);
    if (doc) doc.path = to;
    const seenValue = this.seen.get(from);
    if (seenValue) {
      this.seen.delete(from);
      this.seen.set(to, seenValue);
    }
  }

  private async relocateFile(id: string, from: string, to: string) {
    this.check();
    const entity = this.entities.get(id);
    if (!entity || entity.kind === "folder") return;
    const windows = this.fs.platform === "win32";
    const sourcePath = NodePath.join(this.root, from);
    const targetPath = NodePath.join(this.root, to);
    const distinctLocalExists =
      this.fs.existsSync(targetPath) &&
      !(entity.mode === "sync" && sameFile(sourcePath, targetPath, this.fs));
    const caseCollision = [...this.entities].some(
      ([otherId, known]) =>
        otherId !== id &&
        known.kind !== "folder" &&
        known.mode === "sync" &&
        known.path.toLowerCase() === to.toLowerCase(),
    );
    const siblingExists = (sibling: string) =>
      this.fs.existsSync(NodePath.join(this.root, sibling)) ||
      [...this.entities].some(
        ([otherId, item]) =>
          item.kind !== "folder" && (otherId === id ? to : item.path) === sibling,
      );
    const gitIgnored = (await this.hooks.ignored([to])).has(to);
    this.check();
    const nextMode = classifyEntity({
      path: to,
      kind: entity.kind,
      windows,
      linked: linked(this.links, to),
      gitIgnored,
      localOnly: localOnly(to, siblingExists),
      localExists: distinctLocalExists,
      hasBase: false,
      hasLinkChoice: false,
      isRename: true,
      caseCollision,
    });
    if (nextMode !== "sync") {
      this.unbindEntity(id, to, nextMode);
      this.notify();
      return;
    }
    this.clearExcluded(id);
    if (entity.mode === "sync") {
      this.moveLocalTrackedFile(id, from, to);
      this.notify();
    } else {
      entity.path = to;
      entity.mode = "sync";
      await this.activateEntity(id);
      this.notify();
    }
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
    const syncedSourcePaths = new Set(
      children.filter(([, item]) => item.mode === "sync").map(([, item]) => item.path),
    );
    const source = NodePath.join(this.root, from);
    const target = NodePath.join(this.root, to);
    const sourceSafe = !unsafeName(from, windows) && !ignored(from) && !linked(this.links, from);
    const sourceStat = sourceSafe && this.fs.existsSync(source) ? this.fs.lstatSync(source) : null;
    const inspected =
      sourceStat && !sourceStat.isSymbolicLink() && sourceStat.isDirectory()
        ? this.inspectLocalTree(from)
        : { files: [], hasSymlink: false };
    const untracked = inspected.files.filter((file) => !syncedSourcePaths.has(file));
    const projectedLocalDests = new Set(inspected.files.map(renamePrefix));
    const siblingExistsAtDest = (sibling: string) =>
      this.fs.existsSync(NodePath.join(this.root, sibling)) ||
      projectedLocalDests.has(sibling) ||
      [...this.entities.values()].some(
        (item) => item.kind !== "folder" && renamePrefix(item.path) === sibling,
      );

    const childDests = children.map(([, child]) => renamePrefix(child.path));
    const gitIgnoredTo = childDests.length
      ? await this.hooks.ignored(childDests)
      : new Set<string>();
    this.check();

    const outsideSyncedLower = new Set(
      [...this.entities.values()]
        .filter(
          (item) =>
            item.kind !== "folder" && item.mode === "sync" && !item.path.startsWith(`${from}/`),
        )
        .map((item) => item.path.toLowerCase()),
    );
    const seenDestLower = new Set(outsideSyncedLower);

    const targetSafe = !unsafeName(to, windows) && !ignored(to) && !linked(this.links, to);
    const targetExistsDistinct =
      targetSafe &&
      sourceStat !== null &&
      this.fs.existsSync(target) &&
      !sameFile(source, target, this.fs);
    const isCaseOnlyRename = from.toLowerCase() === to.toLowerCase();
    const caseOnlyBlockedByUntracked =
      isCaseOnlyRename &&
      untracked.length > 0 &&
      sourceStat !== null &&
      !sourceStat.isSymbolicLink() &&
      sourceStat.isDirectory() &&
      sameFile(source, target, this.fs);

    const transitions: {
      id: string;
      from: string;
      to: string;
      prevMode: EntitySyncMode;
      nextMode: EntitySyncMode;
    }[] = [];
    for (const [childId, child] of children) {
      const dest = renamePrefix(child.path);
      const childSource = NodePath.join(this.root, child.path);
      const childTarget = NodePath.join(this.root, dest);
      const distinctLocalExists =
        !unsafeName(dest, windows) &&
        this.fs.existsSync(childTarget) &&
        !(child.mode === "sync" && sameFile(childSource, childTarget, this.fs));
      const lower = dest.toLowerCase();
      const caseCollision = seenDestLower.has(lower);
      const nextMode = classifyEntity({
        path: dest,
        kind: child.kind,
        windows,
        linked: linked(this.links, dest),
        gitIgnored: gitIgnoredTo.has(dest),
        localOnly: localOnly(dest, siblingExistsAtDest),
        localExists: distinctLocalExists || caseOnlyBlockedByUntracked,
        hasBase: false,
        hasLinkChoice: false,
        isRename: true,
        caseCollision,
      });
      if (nextMode === "sync") seenDestLower.add(lower);
      transitions.push({ id: childId, from: child.path, to: dest, prevMode: child.mode, nextMode });
    }

    const updateFolders = () => {
      for (const [id, entity] of this.entities) {
        if (entity.kind !== "folder") continue;
        if (id !== folderId && !entity.path.startsWith(`${from}/`)) continue;
        const nextPath = renamePrefix(entity.path);
        const nextMode = classifyEntity({
          path: nextPath,
          kind: "folder",
          windows,
          linked: linked(this.links, nextPath),
          gitIgnored: false,
          localOnly: false,
          localExists: false,
          hasBase: false,
          hasLinkChoice: false,
          isRename: true,
        });
        entity.path = nextPath;
        entity.mode = nextMode;
        if (nextMode !== "sync") this.setExcluded(id, nextPath, nextMode);
        else this.clearExcluded(id);
      }
      for (const [id, folder] of this.folders) this.folders.set(id, renamePrefix(folder));
    };

    // Case-only folder rename updates the directory entry itself via a two-step rename only when
    // no untracked files exist inside (symlinks alone stay in place without being followed).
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
        if (item.nextMode !== "sync") this.unbindEntity(item.id, item.to, item.nextMode);
      }
      move(this.root, from, to, this.fs);
      this.links = new Set([...this.links].map((entry) => renamePrefix(entry)));
      for (const item of transitions) {
        if (item.prevMode === "sync" && item.nextMode === "sync") {
          const entity = this.entities.get(item.id);
          if (entity) entity.path = item.to;
          const doc = this.docs.get(item.id);
          if (doc) doc.path = item.to;
          const seenValue = this.seen.get(item.from);
          if (seenValue) {
            this.seen.delete(item.from);
            this.seen.set(item.to, seenValue);
          }
          this.clearExcluded(item.id);
        } else if (item.prevMode !== "sync" && item.nextMode === "sync") {
          const entity = this.entities.get(item.id);
          if (entity) {
            entity.path = item.to;
            entity.mode = "sync";
          }
          this.clearExcluded(item.id);
        }
      }
      updateFolders();
      for (const item of transitions) {
        if (item.prevMode !== "sync" && item.nextMode === "sync") {
          await this.activateEntity(item.id);
        }
      }
      this.notify();
      return;
    }

    const allChildrenStaySynced = transitions.every(
      (item) => item.prevMode === "sync" && item.nextMode === "sync",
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
        const seenValue = this.seen.get(item.from);
        if (seenValue) {
          this.seen.delete(item.from);
          this.seen.set(item.to, seenValue);
        }
        this.clearExcluded(item.id);
      }
      updateFolders();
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
        this.unbindEntity(item.id, item.to, item.nextMode);
      } else if (item.prevMode === "sync") {
        this.clearExcluded(item.id);
        this.moveLocalTrackedFile(item.id, item.from, item.to);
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
    if (sourceStat && !sourceStat.isSymbolicLink() && sourceStat.isDirectory()) {
      try {
        this.fs.rmdirSync(source);
      } catch {
        // Non-empty folder still holds untracked or excluded local files.
      }
    }
    for (const item of transitions) {
      if (item.prevMode !== "sync" && item.nextMode === "sync") {
        await this.activateEntity(item.id);
      }
    }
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
    this.links = files.links;
    const allPathsToCheck = new Set<string>(files.keys());
    for (const entity of this.entities.values()) {
      if (entity.kind !== "folder") allPathsToCheck.add(entity.path);
    }
    const gitIgnoredAll = allPathsToCheck.size
      ? await this.hooks.ignored([...allPathsToCheck])
      : new Set<string>();
    this.check();

    // Re-classify every synced entity through classifyEntity on every poll so newly added ignore
    // rules or symlinks immediately stop uploads and unbind without deleting the local file.
    const storedBase = this.store.base(this.link.id);
    for (const [id, entity] of this.entities) {
      if (entity.kind === "folder" || entity.mode !== "sync" || this.operationalSkipped.has(id)) {
        continue;
      }
      const nextMode = classifyEntity({
        path: entity.path,
        kind: entity.kind,
        windows,
        linked: linked(files.links, entity.path),
        gitIgnored: gitIgnoredAll.has(entity.path),
        localOnly: this.isLocalOutput(entity.path, files.keys()),
        localExists: files.has(entity.path),
        hasBase:
          Boolean(storedBase[id] && storedBase[id].path === entity.path) ||
          Boolean(entity.agreed) ||
          this.docs.has(id),
        hasLinkChoice: false,
        isRename: false,
      });
      if (nextMode !== "sync") {
        this.unbindKeepLocal(id, entity.path, nextMode);
      }
    }

    const byPath = new Map<string, string>();
    const remoteLower = new Set<string>();
    for (const [id, entity] of this.entities) {
      if (entity.kind === "folder") continue;
      remoteLower.add(entity.path.toLowerCase());
      if (entity.mode === "sync" && !this.operationalSkipped.has(id)) byPath.set(entity.path, id);
    }
    const missing: string[] = [];
    for (const file of byPath.keys()) {
      if (files.has(file) || linked(files.links, file) || this.isLocalOutput(file, files.keys())) {
        continue;
      }
      this.missing.set(file, (this.missing.get(file) || 0) + 1);
      missing.push(file);
    }
    const added: string[] = [];
    for (const [file, value] of files) {
      const before = this.seen.get(file);
      if (before && before.size === value.size && before.mtimeMs === value.mtimeMs) continue;
      this.seen.set(file, value);
      this.missing.delete(file);
      const id = byPath.get(file);
      if (!id) {
        added.push(file);
        continue;
      }
      if (this.readOnly || this.isLocalOutput(file, files.keys())) continue;
      const entity = this.entities.get(id)!;
      if (entity.kind === "doc") {
        const doc = this.docs.get(id);
        if (doc) await this.flush(doc);
      } else {
        const data = read(this.root, file, this.fs);
        if (data && blobHash(data) !== entity.hash) {
          await this.attempt(file, () => this.upload(file, data), id);
        }
      }
    }
    for (const file of Array.from(this.seen.keys())) {
      if (!files.has(file) && !byPath.has(file)) this.seen.delete(file);
    }
    for (const doc of this.docs.values()) {
      if (doc.emptied && !this.isLocalOutput(doc.path, files.keys())) await this.flush(doc);
    }
    if (this.readOnly) return;
    const skippedLower = new Set(this.skippedPaths().map((file) => file.toLowerCase()));
    const moves: [string, string][] = [];
    const creations: [string, Buffer][] = [];
    for (const file of added) {
      if (
        this.isLocalOutput(file, files.keys()) ||
        gitIgnoredAll.has(file) ||
        skippedLower.has(file.toLowerCase()) ||
        remoteLower.has(file.toLowerCase())
      ) {
        continue;
      }
      const data = read(this.root, file, this.fs);
      if (!data) continue;
      const hash = blobHash(data);
      const text = decode(data);
      const moved = missing.find((old) => {
        const id = byPath.get(old)!;
        const entity = this.entities.get(id)!;
        const doc = this.docs.get(id);
        return entity.kind === "doc"
          ? doc && text !== null && normalize(text) === visible(doc, doc.server)
          : entity.hash === hash;
      });
      if (moved) {
        missing.splice(missing.indexOf(moved), 1);
        moves.push([moved, file]);
      } else {
        creations.push([file, data]);
      }
    }
    if (missing.length && missing.length === byPath.size) {
      this.fail(
        new FolderError(
          "None of the synced files are in the paper folder. Syncing resumes when they are back.",
        ),
      );
      return;
    }
    for (const [from, to] of moves) {
      this.missing.delete(from);
      await this.attempt(to, () => this.moveRemote(byPath.get(from)!, from, to));
    }
    for (const [file, data] of creations) {
      await this.attempt(file, () => this.create(file, data));
    }
    // Require two consecutive missing scans before deleting remotely.
    for (const file of missing) {
      if ((this.missing.get(file) ?? 0) >= 2) {
        this.missing.delete(file);
        await this.attempt(file, () => this.removeRemote(byPath.get(file)!));
      }
    }
  }

  private async folderFor(folder: string): Promise<string> {
    if (folder === "" || folder === ".") return this.rootFolder;
    for (const [id, value] of this.folders) if (value === folder) return id;
    const parent = await this.folderFor(NodePath.posix.dirname(folder));
    this.check();
    const created = await this.http!.json<{ _id: string }>(
      `/project/${this.link.overleafId}/folder`,
      {
        method: "POST",
        entity: true,
        body: { json: { name: NodePath.posix.basename(folder), parent_folder_id: parent } },
      },
    );
    this.folders.set(created._id, folder);
    this.entities.set(created._id, { kind: "folder", path: folder, mode: "sync" });
    return created._id;
  }

  private async upload(file: string, data: Buffer) {
    if (this.isLocalOutput(file)) return;
    if (data.length > 50 * 1024 * 1024) {
      this.skipped.add(file);
      return;
    }
    const folder = await this.folderFor(NodePath.posix.dirname(file));
    this.check();
    const result = await this.http!.json<{
      success: boolean;
      entity_id?: string;
      entity_type?: "doc" | "file";
      hash?: string;
    }>(`/Project/${this.link.overleafId}/upload?folder_id=${folder}`, {
      method: "POST",
      entity: true,
      body: {
        form: { name: NodePath.posix.basename(file) },
        file: { field: "qqfile", name: NodePath.posix.basename(file), data },
      },
      limit: 1024 * 1024,
    });
    if (!result.success || !result.entity_id) throw new Error("Overleaf refused the change.");
    for (const [id, entity] of this.entities) {
      if (entity.path === file && id !== result.entity_id) {
        this.entities.delete(id);
        this.drop(id);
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
    if (result.entity_type === "doc") {
      const doc = this.newDoc(await this.joinDoc(result.entity_id, file));
      this.docs.set(doc.id, doc);
      await this.flush(doc);
    }
    this.baseDirty = true;
  }

  private async create(file: string, data: Buffer | null = read(this.root, file, this.fs)) {
    if (!data || this.readOnly) return;
    try {
      await this.upload(file, data);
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

  private async removeRemote(id: string) {
    this.check();
    const entity = this.entities.get(id);
    if (!entity) return;
    try {
      await this.http!.json(`/project/${this.link.overleafId}/${entity.kind}/${id}`, {
        method: "DELETE",
        entity: true,
      });
    } catch (error) {
      if (!(error instanceof NotFoundError)) throw error;
    }
    this.entities.delete(id);
    this.drop(id);
    this.clearExcluded(id);
    for (
      let folder = NodePath.posix.dirname(entity.path);
      folder !== ".";
      folder = NodePath.posix.dirname(folder)
    ) {
      const folderId = [...this.folders].find(([, value]) => value === folder)?.[0];
      if (
        !folderId ||
        [...this.entities.values()].some(
          (item) => item.kind !== "folder" && item.path.startsWith(`${folder}/`),
        ) ||
        this.fs.existsSync(NodePath.join(this.root, folder))
      ) {
        break;
      }
      this.check();
      try {
        await this.http!.json(`/project/${this.link.overleafId}/folder/${folderId}`, {
          method: "DELETE",
          entity: true,
        });
      } catch (error) {
        if (connectionLevel(error)) throw error;
        break;
      }
      this.folders.delete(folderId);
      this.entities.delete(folderId);
    }
    this.baseDirty = true;
  }

  private async moveRemote(id: string, from: string, to: string) {
    this.check();
    const entity = this.entities.get(id)!;
    if (NodePath.posix.dirname(from) !== NodePath.posix.dirname(to)) {
      const folder = await this.folderFor(NodePath.posix.dirname(to));
      this.check();
      await this.http!.json(`/project/${this.link.overleafId}/${entity.kind}/${id}/move`, {
        method: "POST",
        entity: true,
        body: { json: { folder_id: folder } },
      });
    }
    this.check();
    if (NodePath.posix.basename(from) !== NodePath.posix.basename(to)) {
      await this.http!.json(`/project/${this.link.overleafId}/${entity.kind}/${id}/rename`, {
        method: "POST",
        entity: true,
        body: { json: { name: NodePath.posix.basename(to) } },
      });
    }
    entity.path = to;
    const doc = this.docs.get(id);
    if (doc) doc.path = to;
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

  private saveBase(force = false) {
    if (!this.baseDirty && !this.authorsDirty && !force) return;
    if (!this.entities.size) return;
    const base: Base = {};
    const texts = new Map<string, string>();
    const excludedIds = new Set(
      [...this.entities].filter(([, entity]) => entity.mode !== "sync").map(([id]) => id),
    );
    if (this.skipped.size || this.operationalSkipped.size) {
      const old = this.store.base(this.link.id);
      for (const [key, entry] of Object.entries(old)) {
        const entryPath = entry.path ?? key;
        if (excludedIds.has(key)) continue;
        if (this.operationalSkipped.has(key) || this.skipped.has(entryPath)) {
          base[key] = entry.path ? entry : { ...entry, path: entryPath };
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
    this.store.saveBase(this.link.id, base, texts, { value: authors, texts: authorTexts });
    this.storedAuthors = authors;
    this.baseDirty = false;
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
