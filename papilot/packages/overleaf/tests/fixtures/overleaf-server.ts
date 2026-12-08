// @effect-diagnostics nodeBuiltinImport:off globalDate:off -- Local loopback FakeOverleaf test fixture.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import { WebSocketServer, type WebSocket } from "ws";
import { blobHash } from "../../src/files.ts";
import {
  applyHistory,
  applyText,
  trackedText,
  transformHistoryX,
  transformTextX,
  visibleText,
  type RawEditOperation,
  type TextOp,
  type TrackedText,
} from "../../src/ot.ts";

// Minimal Overleaf server for tests: pages, HTTP endpoints, and socket.io 0.9 OT events.

type Type = "sharejs-text-ot" | "history-ot";
interface Doc {
  kind: "doc";
  id: string;
  name: string;
  type: Type;
  text: string | TrackedText;
  version: number;
  ops: { op: unknown[]; v: number; source: string }[];
}
interface File {
  kind: "file";
  id: string;
  name: string;
  data: Buffer;
  hash: string;
}
interface Folder {
  kind: "folder";
  id: string;
  name: string;
  children: (Doc | File | Folder)[];
}
interface Client {
  socket: WebSocket;
  publicId: string;
}

export interface FakeOperation {
  op: "upload" | "delete" | "rename" | "move" | "ot";
  id: string;
  path: string;
  from?: string | undefined;
  hash?: string | undefined;
}

const objectId = () => NodeCrypto.randomBytes(12).toString("hex");
const encodeLine = (line: string) => Buffer.from(line, "utf8").toString("latin1");

export class FakeOverleaf {
  server = NodeHttp.createServer((request, response) => {
    void this.handle(request, response).catch(() => response.destroy());
  });
  sockets = new WebSocketServer({ noServer: true });
  origin = "";
  projectId = objectId();
  root: Folder = { kind: "folder", id: objectId(), name: "rootFolder", children: [] };
  clients = new Set<Client>();
  session = `session-${objectId()}`;
  csrf = `csrf-${objectId()}`;
  userId = objectId();
  coauthor = {
    _id: objectId(),
    first_name: "Ada",
    last_name: "Lovelace",
    email: "ada@example.com",
  };
  visitors = new Map<
    string,
    {
      user: { _id: string; first_name: string; last_name: string; email: string };
      doc?: string | undefined;
      row?: number | undefined;
      column?: number | undefined;
    }
  >();
  permissions: "owner" | "readOnly" = "owner";
  invite = `invite-${objectId()}`;
  member = true;
  requests: string[] = [];
  operations: FakeOperation[] = [];
  trackChanges: boolean | Record<string, boolean> = false;
  rootDoc = "";
  compiler = "pdflatex";
  seeds: (string | undefined)[] = [];
  before?: ((method: string, path: string) => Promise<void> | void) | undefined;
  dropUpdate = false;
  deferUpdate = false;
  deferred: [Doc, { op: unknown[]; v: number }, string] | null = null;
  failUpload = new Set<string>();
  failUpgrades = 0;
  hold = false;
  private held: (() => void)[] = [];

  async start() {
    this.server.on("upgrade", (request, socket, head) => {
      if (this.failUpgrades > 0) {
        this.failUpgrades--;
        socket.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        return;
      }
      this.sockets.handleUpgrade(request, socket, head, (ws) => {
        if (!this.authorized(request)) {
          ws.send("1::");
          ws.send(
            `5:::${JSON.stringify({ name: "connectionRejected", args: [{ message: "invalid session" }] })}`,
          );
          ws.send("0::");
          ws.close();
          return;
        }
        this.connect(ws);
      });
    });
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    this.origin = `http://127.0.0.1:${(this.server.address() as { port: number }).port}`;
    return this;
  }

  async stop() {
    for (const client of this.clients) client.socket.terminate();
    this.sockets.close();
    await new Promise((resolve) => this.server.close(resolve));
  }

  disconnectAll() {
    for (const client of this.clients) client.socket.terminate();
  }

  forgetUpdates() {
    const walk = (folder: Folder) => {
      for (const entity of folder.children) {
        if (entity.kind === "doc") entity.ops = [];
        if (entity.kind === "folder") walk(entity);
      }
    };
    walk(this.root);
  }

  release() {
    this.hold = false;
    for (const send of this.held.splice(0)) send();
  }

  private find(
    predicate: (entity: Doc | File | Folder, path: string) => boolean,
    folder = this.root,
    prefix = "",
  ): { entity: Doc | File | Folder; parent: Folder; path: string } | null {
    for (const entity of folder.children) {
      const filePath = prefix ? `${prefix}/${entity.name}` : entity.name;
      if (predicate(entity, filePath)) return { entity, parent: folder, path: filePath };
      if (entity.kind === "folder") {
        const found = this.find(predicate, entity, filePath);
        if (found) return found;
      }
    }
    return null;
  }

  byId(id: string) {
    return id === this.root.id
      ? { entity: this.root, parent: this.root, path: "" }
      : this.find((entity) => entity.id === id);
  }

  byPath(filePath: string) {
    return this.find((_, value) => value === filePath);
  }

  private folder(folderPath: string, emit = true): Folder {
    if (!folderPath || folderPath === ".") return this.root;
    const found = this.byPath(folderPath);
    if (found?.entity.kind === "folder") return found.entity;
    const parent = this.folder(folderPath.split("/").slice(0, -1).join("/"), emit);
    const created: Folder = {
      kind: "folder",
      id: objectId(),
      name: folderPath.split("/").pop()!,
      children: [],
    };
    parent.children.push(created);
    if (emit) {
      this.broadcast("reciveNewFolder", [
        parent.id,
        { _id: created.id, name: created.name, docs: [], fileRefs: [], folders: [] },
      ]);
    }
    return created;
  }

  bytes(filePath: string): Buffer | undefined {
    const found = this.byPath(filePath);
    if (!found || found.entity.kind !== "file") return undefined;
    return Buffer.from(found.entity.data);
  }

  text(filePath: string) {
    const found = this.byPath(filePath);
    if (!found) return undefined;
    if (found.entity.kind === "file") return found.entity.data.toString("utf8");
    if (found.entity.kind !== "doc") return undefined;
    return found.entity.type === "history-ot"
      ? visibleText(found.entity.text as TrackedText)
      : (found.entity.text as string);
  }

  paths(): string[] {
    const out: string[] = [];
    const walk = (folder: Folder, prefix: string) => {
      for (const entity of folder.children) {
        const filePath = prefix ? `${prefix}/${entity.name}` : entity.name;
        if (entity.kind === "folder") walk(entity, filePath);
        else out.push(filePath);
      }
    };
    walk(this.root, "");
    return out.sort();
  }

  addFolder(folderPath: string) {
    return this.folder(folderPath);
  }

  setRootDoc(filePath: string) {
    this.rootDoc = filePath;
    const found = this.byPath(filePath);
    if (found?.entity.kind === "doc") {
      this.broadcast("rootDocUpdated", [found.entity.id]);
    }
  }

  addDoc(
    filePath: string,
    text: string,
    type: Type = "sharejs-text-ot",
    trackedDeletes: { pos: number; length: number }[] = [],
  ) {
    const parent = this.folder(filePath.split("/").slice(0, -1).join("/"));
    const doc: Doc = {
      kind: "doc",
      id: objectId(),
      name: filePath.split("/").pop()!,
      type,
      version: 1,
      ops: [],
      text:
        type === "history-ot"
          ? trackedText({
              content: text,
              trackedChanges: trackedDeletes.map((range) => ({
                range,
                tracking: { type: "delete" as const },
              })),
            })
          : text,
    };
    parent.children.push(doc);
    this.broadcast("reciveNewDoc", [
      parent.id,
      { _id: doc.id, name: doc.name },
      "editor",
      this.userId,
    ]);
    return doc;
  }

  addFile(filePath: string, data: Buffer) {
    const existing = this.byPath(filePath);
    if (existing) {
      existing.parent.children.splice(existing.parent.children.indexOf(existing.entity), 1);
      this.broadcast("removeEntity", [existing.entity.id, "replace"]);
    }
    const parent = this.folder(filePath.split("/").slice(0, -1).join("/"));
    const file: File = {
      kind: "file",
      id: objectId(),
      name: filePath.split("/").pop()!,
      data,
      hash: blobHash(data),
    };
    parent.children.push(file);
    this.broadcast("reciveNewFile", [
      parent.id,
      { _id: file.id, name: file.name, hash: file.hash },
      "upload",
      null,
      this.userId,
    ]);
    return file;
  }

  /** Replaces an existing binary file in place, preserving its Overleaf entity ID. */
  replaceFileSameId(filePath: string, data: Buffer) {
    const found = this.byPath(filePath);
    if (!found || found.entity.kind !== "file") {
      throw new Error(`No binary file at ${filePath}`);
    }
    found.entity.data = data;
    found.entity.hash = blobHash(data);
    this.broadcast("reciveNewFile", [
      found.parent.id,
      { _id: found.entity.id, name: found.entity.name, hash: found.entity.hash },
      "upload",
      null,
      this.userId,
    ]);
    return found.entity;
  }

  rename(filePath: string, name: string) {
    const found = this.byPath(filePath)!;
    found.entity.name = name;
    this.broadcast("reciveEntityRename", [found.entity.id, name]);
  }

  move(filePath: string, folder: string) {
    const found = this.byPath(filePath)!;
    const target = this.folder(folder);
    found.parent.children.splice(found.parent.children.indexOf(found.entity), 1);
    target.children.push(found.entity);
    this.broadcast("reciveEntityMove", [found.entity.id, target.id]);
  }

  remove(filePath: string) {
    const found = this.byPath(filePath)!;
    found.parent.children.splice(found.parent.children.indexOf(found.entity), 1);
    this.broadcast("removeEntity", [found.entity.id, "editor"]);
  }

  edit(filePath: string, before: (text: string) => unknown[], user = this.coauthor._id) {
    const doc = this.byPath(filePath)!.entity as Doc;
    const op = before(
      doc.type === "history-ot" ? visibleText(doc.text as TrackedText) : (doc.text as string),
    );
    this.apply(doc, { op, v: doc.version }, "P.coauthor", user);
  }

  visit(client: string, filePath?: string, row?: number, column?: number, user = this.coauthor) {
    const doc = filePath ? (this.byPath(filePath)?.entity as Doc | undefined)?.id : undefined;
    this.visitors.set(client, { user, doc, row, column });
    this.broadcast("clientTracking.clientUpdated", [
      {
        id: client,
        user_id: user._id,
        name: `${user.first_name} ${user.last_name}`.trim(),
        email: user.email,
        ...(doc ? { doc_id: doc, row, column } : {}),
      },
    ]);
  }

  leave(client: string) {
    this.visitors.delete(client);
    this.broadcast("clientTracking.clientDisconnected", [client]);
  }

  private apply(
    doc: Doc,
    update: { op: unknown[]; v: number; dupIfSource?: string[] },
    source: string,
    user = this.userId,
  ) {
    let op = update.op;
    for (const past of doc.ops.filter((item) => item.v >= update.v)) {
      if (update.dupIfSource?.includes(past.source)) return { dup: true, v: past.v };
      op =
        doc.type === "history-ot"
          ? (() => {
              const left = [...op] as RawEditOperation[];
              const right = [...past.op] as RawEditOperation[];
              for (let i = 0; i < left.length; i++) {
                for (let j = 0; j < right.length; j++) {
                  const [nextLeft, nextRight] = transformHistoryX(left[i]!, right[j]!);
                  left[i] = nextLeft;
                  right[j] = nextRight;
                }
              }
              return left;
            })()
          : transformTextX(op as TextOp, past.op as TextOp)[0];
    }
    if (doc.type === "history-ot") {
      doc.text = (op as RawEditOperation[]).reduce(
        (text, item) => applyHistory(text, item),
        doc.text as TrackedText,
      );
    } else {
      op = (op as TextOp).map((c) =>
        "i" in c ? { ...c, i: c.i.replace(/[\uD800-\uDFFF]/g, "\uFFFD") } : c,
      );
      doc.text = applyText(doc.text as string, op as TextOp);
    }
    const v = doc.version++;
    doc.ops.push({ op, v, source });
    for (const client of this.clients) {
      if (client.publicId === source) {
        this.send(client, "otUpdateApplied", [{ v, doc: doc.id }]);
      } else {
        this.send(client, "otUpdateApplied", [
          { doc: doc.id, op, v, meta: { source, user_id: user, ts: Date.now() } },
        ]);
      }
    }
    return { dup: false, v };
  }

  private tree(folder: Folder): unknown {
    return {
      _id: folder.id,
      name: folder.name,
      folders: folder.children
        .filter((e) => e.kind === "folder")
        .map((e) => this.tree(e as Folder)),
      docs: folder.children
        .filter((e) => e.kind === "doc")
        .map((e) => ({ _id: e.id, name: e.name })),
      fileRefs: folder.children
        .filter((e) => e.kind === "file")
        .map((e) => ({ _id: e.id, name: e.name, hash: (e as File).hash })),
    };
  }

  private send(client: Client, name: string, args: unknown[]) {
    const deliver = () => {
      if (client.socket.readyState === 1) {
        client.socket.send(`5:::${JSON.stringify({ name, args })}`);
      }
    };
    if (this.hold && name === "otUpdateApplied") this.held.push(deliver);
    else deliver();
  }

  broadcast(name: string, args: unknown[]) {
    for (const client of this.clients) this.send(client, name, args);
  }

  private connect(socket: WebSocket) {
    const client: Client = { socket, publicId: `P.${objectId()}` };
    this.clients.add(client);
    socket.on("close", () => this.clients.delete(client));
    socket.send("1::");
    this.send(client, "joinProjectResponse", [
      {
        publicId: client.publicId,
        project: {
          _id: this.projectId,
          name: "Fake paper",
          rootFolder: [this.tree(this.root)],
          compiler: this.compiler,
          trackChangesState: this.trackChanges,
          owner: {
            _id: this.userId,
            first_name: "Author",
            last_name: "",
            email: "author@example.com",
          },
          members: [this.coauthor],
          ...(this.rootDoc ? { rootDoc_id: (this.byPath(this.rootDoc)!.entity as Doc).id } : {}),
        },
        permissionsLevel: this.permissions,
        protocolVersion: 2,
      },
    ]);
    socket.on("message", (raw) => {
      const frame = /^(\d):(\d*)(\+?):([^:]*):?([\s\S]*)$/.exec(raw.toString());
      if (!frame || frame[1] !== "5") return;
      const ackId = frame[2];
      const { name, args } = JSON.parse(frame[5]!) as { name: string; args: unknown[] };
      const ack = (...values: unknown[]) => {
        if (ackId) socket.send(`6:::${ackId}+${JSON.stringify(values)}`);
      };
      if (name === "joinDoc") {
        const [id, fromVersion] = args as [string, number];
        const doc = this.byId(id)?.entity as Doc | undefined;
        if (!doc || doc.kind !== "doc") {
          ack({ message: "not found" });
          return;
        }
        const updates =
          fromVersion >= 0
            ? doc.ops
                .filter((item) => item.v >= fromVersion)
                .map((item) => ({
                  doc: doc.id,
                  op: item.op,
                  v: item.v,
                  meta: { source: item.source },
                }))
            : [];
        if (
          fromVersion >= 0 &&
          fromVersion < doc.version &&
          !doc.ops.some((item) => item.v === fromVersion)
        ) {
          ack({ message: "doc updater could not load requested ops" });
          return;
        }
        const lines =
          doc.type === "history-ot"
            ? {
                content: (doc.text as TrackedText).content,
                trackedChanges: this.ranges(doc.text as TrackedText),
              }
            : (doc.text as string).split("\n").map(encodeLine);
        ack(null, lines, doc.version, updates, {}, doc.type, { canSkipLeaveDoc: true });
      } else if (name === "applyOtUpdate") {
        if (this.permissions === "readOnly") {
          ack({ message: "not authorized" });
          return;
        }
        const [id, update] = args as [
          string,
          { op: unknown[]; v: number; dupIfSource?: string[]; meta?: { tc?: string } },
        ];
        this.seeds.push(update.meta?.tc);
        const doc = this.byId(id)?.entity as Doc;
        ack(null);
        if (this.dropUpdate) {
          this.dropUpdate = false;
          return;
        }
        if (this.deferUpdate) {
          this.deferUpdate = false;
          this.deferred = [doc, update, client.publicId];
          return;
        }
        if (this.deferred && update.dupIfSource) {
          const [late, edit, source] = this.deferred;
          this.deferred = null;
          this.apply(late, edit, source);
        }
        const result = this.apply(doc, update, client.publicId);
        if (result.dup) this.send(client, "otUpdateApplied", [{ v: result.v, doc: doc.id }]);
        else {
          const docPath = this.byId(doc.id)?.path ?? doc.name;
          const afterText =
            doc.type === "history-ot" ? visibleText(doc.text as TrackedText) : (doc.text as string);
          this.operations.push({
            op: "ot",
            id: doc.id,
            path: docPath,
            hash: blobHash(afterText),
          });
        }
      } else if (name === "clientTracking.getConnectedUsers") {
        ack(null, [
          ...[...this.clients]
            .filter((other) => other !== client)
            .map((other) => ({
              client_id: other.publicId,
              user_id: this.userId,
              first_name: "Author",
              last_name: "",
              email: "author@example.com",
            })),
          ...[...this.visitors].map(([id, visitor]) => ({
            client_id: id,
            user_id: visitor.user._id,
            first_name: visitor.user.first_name,
            last_name: visitor.user.last_name,
            email: visitor.user.email,
            ...(visitor.doc
              ? { cursorData: { doc_id: visitor.doc, row: visitor.row, column: visitor.column } }
              : {}),
          })),
        ]);
      } else {
        ack(null);
      }
    });
  }

  private ranges(text: TrackedText) {
    const out: {
      range: { pos: number; length: number };
      tracking: { type: "delete"; userId: string; ts: string };
    }[] = [];
    let start = -1;
    for (let i = 0; i <= text.content.length; i++) {
      const hidden = i < text.content.length && text.deleted[i];
      if (hidden && start < 0) start = i;
      else if (!hidden && start >= 0) {
        out.push({
          range: { pos: start, length: i - start },
          tracking: { type: "delete", userId: this.userId, ts: new Date().toISOString() },
        });
        start = -1;
      }
    }
    return out;
  }

  private authorized(request: NodeHttp.IncomingMessage) {
    return (request.headers.cookie || "").includes(`overleaf_session2=${this.session}`);
  }

  private async handle(request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) {
    const url = new URL(request.url!, this.origin);
    const method = request.method!;
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks);
    await this.before?.(method, url.pathname);
    const send = (status: number, value: unknown, type = "application/json") => {
      response.writeHead(status, { "Content-Type": type });
      response.end(
        typeof value === "string" || Buffer.isBuffer(value) ? value : JSON.stringify(value),
      );
    };
    if (method === "GET" && url.pathname === "/socket.io/1/") {
      response.writeHead(200, { "Set-Cookie": "GCLB=affinity; Path=/" });
      response.end(`sid${objectId()}:60:60:websocket,xhr-polling`);
      return;
    }
    if (!this.authorized(request)) {
      response.writeHead(302, { Location: "/login" });
      response.end();
      return;
    }
    const page = (metas: Record<string, string>) =>
      send(
        200,
        `<!doctype html><html><head>${Object.entries(metas)
          .map(([name, content]) => `<meta name="ol-${name}" content="${content}">`)
          .join("")}</head></html>`,
        "text/html",
      );
    if (method === "GET" && url.pathname === "/project") {
      page({ csrfToken: this.csrf, user_id: this.userId, usersEmail: "author@example.com" });
      return;
    }
    if (method === "GET" && url.pathname === `/project/${this.projectId}`) {
      if (this.member) {
        page({ csrfToken: this.csrf, project_id: this.projectId, user_id: this.userId });
      } else {
        response.writeHead(302, { Location: "/restricted" });
        response.end();
      }
      return;
    }
    const file = new RegExp(`^/project/${this.projectId}/file/([a-f0-9]{24})$`, "i").exec(
      url.pathname,
    );
    if (method === "GET" && file) {
      const found = this.byId(file[1]!);
      if (found?.entity.kind === "file") {
        send(200, found.entity.data, "application/octet-stream");
      } else {
        send(404, "Not found", "text/plain");
      }
      return;
    }
    if (method === "POST" && url.pathname === "/api/project") {
      send(200, {
        totalSize: 1,
        projects: [
          {
            id: this.projectId,
            name: "Fake paper",
            lastUpdated: new Date().toISOString(),
            accessLevel: "owner",
            archived: false,
            trashed: false,
            owner: { firstName: "Author", lastName: "" },
          },
        ],
      });
      return;
    }
    if (method !== "GET" && request.headers["x-csrf-token"] !== this.csrf) {
      send(403, "Invalid CSRF token", "text/plain");
      return;
    }
    this.requests.push(`${method} ${url.pathname.replace(this.projectId, ":project")}`);
    const json = () => JSON.parse(body.toString("utf8") || "{}") as Record<string, string>;
    if (method === "POST" && url.pathname === `/project/${this.projectId}/share/validate`) {
      send(
        200,
        json().token !== this.invite
          ? { valid: false }
          : this.member
            ? { valid: true, redirect: true }
            : { valid: true, projectName: "Fake paper" },
      );
      return;
    }
    if (method === "POST" && url.pathname === `/project/${this.projectId}/share`) {
      if (json().token !== this.invite) {
        send(404, "Not found", "text/plain");
        return;
      }
      this.member = true;
      response.writeHead(204);
      response.end();
      return;
    }
    if (method === "POST" && url.pathname === "/logout") {
      this.session = `session-${objectId()}`;
      response.writeHead(302, { Location: "/login" });
      response.end();
      return;
    }
    if (method === "POST" && url.pathname.toLowerCase() === `/project/${this.projectId}/upload`) {
      const parts = this.multipart(request.headers["content-type"]!, body);
      const name = parts.get("name")!.toString("utf8");
      const data = parts.get("qqfile")!;
      if (this.failUpload.has(name)) {
        send(500, "Internal error", "text/plain");
        return;
      }
      const folderFound = this.byId(url.searchParams.get("folder_id") || this.root.id)!;
      const folder = folderFound.entity as Folder;
      const fullPath = folderFound.path ? `${folderFound.path}/${name}` : name;
      const existing = folder.children.find((entity) => entity.name === name);
      const textual =
        /\.(?:tex|bib|cls|sty|bst|txt|md)$/i.test(name) && !existing?.kind.startsWith("file");
      if (existing && existing.kind === "doc" && textual) {
        existing.text = data.toString("utf8").replace(/\r/g, "");
        this.operations.push({
          op: "upload",
          id: existing.id,
          path: fullPath,
          hash: blobHash(data),
        });
        send(200, { success: true, entity_id: existing.id, entity_type: "doc" });
        return;
      }
      if (existing) {
        folder.children.splice(folder.children.indexOf(existing), 1);
        this.broadcast("removeEntity", [existing.id, "replace"]);
      }
      if (textual) {
        const doc: Doc = {
          kind: "doc",
          id: objectId(),
          name,
          type: "sharejs-text-ot",
          text: data.toString("utf8").replace(/\r/g, ""),
          version: 1,
          ops: [],
        };
        folder.children.push(doc);
        this.operations.push({ op: "upload", id: doc.id, path: fullPath, hash: blobHash(data) });
        this.broadcast("reciveNewDoc", [folder.id, { _id: doc.id, name }, "upload", this.userId]);
        send(200, { success: true, entity_id: doc.id, entity_type: "doc" });
        return;
      }
      const created: File = { kind: "file", id: objectId(), name, data, hash: blobHash(data) };
      folder.children.push(created);
      this.operations.push({ op: "upload", id: created.id, path: fullPath, hash: created.hash });
      this.broadcast("reciveNewFile", [
        folder.id,
        { _id: created.id, name, hash: created.hash },
        "upload",
        null,
        this.userId,
      ]);
      send(200, { success: true, entity_id: created.id, entity_type: "file", hash: created.hash });
      return;
    }
    if (method === "POST" && url.pathname === `/project/${this.projectId}/folder`) {
      const parsed = json();
      const parent = this.byId(parsed.parent_folder_id!)!.entity as Folder;
      const created: Folder = { kind: "folder", id: objectId(), name: parsed.name!, children: [] };
      parent.children.push(created);
      this.broadcast("reciveNewFolder", [
        parent.id,
        { _id: created.id, name: created.name, docs: [], fileRefs: [], folders: [] },
      ]);
      send(200, { _id: created.id, name: created.name, docs: [], fileRefs: [], folders: [] });
      return;
    }
    const entity = new RegExp(
      `^/project/${this.projectId}/(doc|file|folder)/([a-f0-9]{24})(?:/(rename|move))?$`,
    ).exec(url.pathname);
    if (entity) {
      const found = this.byId(entity[2]!);
      if (!found) {
        send(404, "Not found", "text/plain");
        return;
      }
      if (method === "DELETE") {
        this.operations.push({ op: "delete", id: found.entity.id, path: found.path });
        found.parent.children.splice(found.parent.children.indexOf(found.entity), 1);
        this.broadcast("removeEntity", [found.entity.id, "editor"]);
        response.writeHead(204);
        response.end();
        return;
      }
      if (entity[3] === "rename") {
        const oldPath = found.path;
        found.entity.name = json().name!;
        const newPath = this.byId(found.entity.id)?.path ?? found.entity.name;
        this.operations.push({ op: "rename", id: found.entity.id, from: oldPath, path: newPath });
        this.broadcast("reciveEntityRename", [found.entity.id, found.entity.name]);
        response.writeHead(204);
        response.end();
        return;
      }
      if (entity[3] === "move") {
        const oldPath = found.path;
        const target = this.byId(json().folder_id!)!.entity as Folder;
        found.parent.children.splice(found.parent.children.indexOf(found.entity), 1);
        target.children.push(found.entity);
        const newPath = this.byId(found.entity.id)?.path ?? found.entity.name;
        this.operations.push({ op: "move", id: found.entity.id, from: oldPath, path: newPath });
        this.broadcast("reciveEntityMove", [found.entity.id, target.id]);
        response.writeHead(204);
        response.end();
        return;
      }
    }
    send(404, "Not found", "text/plain");
  }

  private multipart(type: string, body: Buffer) {
    const boundary = `--${/boundary=(.+)$/.exec(type)![1]}`;
    const parts = new Map<string, Buffer>();
    let at = body.indexOf(boundary);
    while (at >= 0) {
      const next = body.indexOf(boundary, at + boundary.length);
      if (next < 0) break;
      const part = body.subarray(at + boundary.length + 2, next - 2);
      const split = part.indexOf("\r\n\r\n");
      const name = /name="([^"]+)"/.exec(part.subarray(0, split).toString("utf8"))?.[1];
      if (name) parts.set(name, part.subarray(split + 4));
      at = next;
    }
    return parts;
  }
}
