import { createBrowserProvider } from "./browsers.ts";
import { PaperSync, type PaperSyncDeps } from "./engine.ts";
import {
  AccessError,
  OVERLEAF,
  OverleafHttp,
  SignInError,
  parseCookies,
  projectLink,
  serverOrigin,
  type OverleafHttpOptions,
} from "./http.ts";
import {
  systemClock,
  type Cookies,
  type Link,
  type OverleafBrowserProvider,
  type OverleafClock,
  type OverleafComparison,
  type OverleafCursor,
  type OverleafPersistence,
  type OverleafProjectLookup,
  type OverleafProjectSummary,
  type OverleafRepositoryProbe,
  type OverleafState,
  type OverleafTimerHandle,
  type SourceAuthor,
} from "./types.ts";

export interface OverleafCoordinatorDeps extends PaperSyncDeps {
  persistence: OverleafPersistence;
  projects: OverleafProjectLookup;
  repository: OverleafRepositoryProbe;
  browsers?: OverleafBrowserProvider | undefined;
  onFilesChanged?: ((projectId: string) => void) | undefined;
  onStatusChange?: (() => void) | undefined;
  onPresence?: (() => void) | undefined;
}

/** Pure, dependency-injected coordinator for accounts, project links, imports,
 *  and per-paper `PaperSync` lifecycles. Wrapped by an Effect service in `papilot/server`. */
export class OverleafCoordinator {
  readonly store: OverleafPersistence;
  private readonly projectsLookup: OverleafProjectLookup;
  private readonly repository: OverleafRepositoryProbe;
  private readonly browsersProvider: OverleafBrowserProvider;
  private readonly clock: OverleafClock;
  private readonly syncDeps: PaperSyncDeps;
  private readonly onFilesChanged: (projectId: string) => void;
  private readonly onStatusChange: () => void;
  private readonly onPresence: () => void;
  private syncs = new Map<string, PaperSync>();
  private reservations = new Set<string>();
  private finishing = new Map<string, Promise<unknown>>();
  // Pending stops so a replacement sync waits for the previous one to finish.
  private stopping = new Map<string, Promise<void>>();
  private changeTimer: OverleafTimerHandle | undefined;

  constructor(deps: OverleafCoordinatorDeps) {
    this.store = deps.persistence;
    this.projectsLookup = deps.projects;
    this.repository = deps.repository;
    this.browsersProvider = deps.browsers ?? createBrowserProvider();
    this.clock = deps.clock ?? systemClock;
    this.syncDeps = {
      fs: deps.fs,
      clock: this.clock,
      logger: deps.logger,
      httpTransport: deps.httpTransport,
      webSocketFactory: deps.webSocketFactory,
      proxyForUrl: deps.proxyForUrl,
    };
    this.onFilesChanged = deps.onFilesChanged ?? (() => {});
    this.onStatusChange = deps.onStatusChange ?? (() => {});
    this.onPresence = deps.onPresence ?? (() => {});
  }

  private httpOptions(): OverleafHttpOptions {
    return {
      transport: this.syncDeps.httpTransport,
      clock: this.clock,
      proxyForUrl: this.syncDeps.proxyForUrl,
    };
  }

  /** Starts every linked paper's sync and prunes links whose paper or import is gone. */
  start(pendingImports: (linkId: string) => boolean = () => false) {
    void this.browsersProvider.cleanupCopies?.();
    const projectIds = new Set(this.projectsLookup.listIds());
    for (const link of this.store.links()) {
      if (link.projectId && projectIds.has(link.projectId)) this.run(link);
      else if (!link.projectId && pendingImports(link.id)) continue;
      else this.store.removeLink(link.id);
    }
  }

  private changed() {
    this.changeTimer ??= this.clock.setTimeout(() => {
      this.changeTimer = undefined;
      this.onStatusChange();
    }, 200);
  }

  private run(link: Link) {
    const projectId = link.projectId!;
    const root = this.projectsLookup.getPath(projectId);
    const previous = this.syncs.get(projectId);
    const sync = new PaperSync(
      link,
      root,
      this.store,
      {
        changed: () => this.onFilesChanged(projectId),
        busy: () => this.repository.isBusy(root),
        ignored: (files) => this.repository.ignored(root, files),
        status: () => this.changed(),
        presence: () => this.onPresence(),
      },
      this.syncDeps,
    );
    this.syncs.set(projectId, sync);
    void (previous ? previous.stop() : (this.stopping.get(projectId) ?? Promise.resolve())).then(
      () => {
        if (this.syncs.get(projectId) === sync) sync.start();
      },
    );
    this.changed();
    return sync;
  }

  cursors(): Record<string, OverleafCursor[]> {
    return Object.fromEntries(
      [...this.syncs]
        .map(([projectId, sync]) => [projectId, sync.cursors()] as const)
        .filter(([, cursors]) => cursors.length),
    );
  }

  authors(projectId: string, file: string, text: string): SourceAuthor[] {
    return this.syncs.get(projectId)?.authors(file, text) ?? [];
  }

  state(): OverleafState {
    return {
      accounts: Object.values(this.store.accounts()).map(({ origin, email }) => ({
        origin,
        email,
      })),
      syncs: [...this.syncs].map(([projectId, sync]) => sync.status(projectId)),
    };
  }

  async stop() {
    this.clock.clearTimeout(this.changeTimer);
    this.changeTimer = undefined;
    await Promise.all([...this.syncs.values()].map((sync) => sync.stop()));
    this.syncs.clear();
  }

  async signIn(origin: unknown, cookies: unknown, fresh?: unknown) {
    const server = serverOrigin(origin);
    const jar: Cookies =
      typeof cookies === "string"
        ? parseCookies(
            cookies.includes("=")
              ? cookies
              : `${server === OVERLEAF ? "overleaf_session2" : "overleaf.sid"}=${cookies}`,
          )
        : {};
    return this.accept(server, jar, fresh !== true);
  }

  /** Browser sessions on this host; remote callers always receive an empty list. */
  async browsers(origin: unknown, caller: { local: boolean }) {
    if (!caller.local) return [];
    return this.browsersProvider.sessions(serverOrigin(origin));
  }

  /** Signs in using a local host browser session; rejects remote callers with 403. */
  async signInWithBrowser(
    origin: unknown,
    browser: unknown,
    options: { local: boolean; signal?: AbortSignal | undefined },
  ) {
    if (!options.local) {
      throw Object.assign(new Error("Sign in from a browser on the computer Papilot runs on."), {
        statusCode: 403,
      });
    }
    const server = serverOrigin(origin);
    if (typeof browser !== "string") throw new Error("Choose a browser.");
    return this.accept(
      server,
      await this.browsersProvider.cookies(server, browser, options.signal),
      true,
    );
  }

  private async accept(server: string, jar: Cookies, shared: boolean) {
    if (!Object.keys(jar).length) throw new Error("Sign in to Overleaf first.");
    const http = new OverleafHttp(server, jar, undefined, undefined, this.httpOptions());
    let account: { userId: string; email: string };
    try {
      account = await http.account();
    } catch (error) {
      throw error instanceof SignInError || error instanceof AccessError
        ? new Error("Overleaf did not accept this sign-in. Sign in again.")
        : error;
    }
    this.store.saveAccount({
      origin: server,
      cookies: jar,
      ...account,
      savedAt: this.clock.now(),
      ...(shared ? { shared } : {}),
    });
    for (const sync of Array.from(this.syncs.values())) {
      if (sync.link.origin === server) this.run(sync.link);
    }
    this.changed();
    return { origin: server, email: account.email };
  }

  async signOut(origin: unknown) {
    const server = serverOrigin(origin);
    const account = this.store.account(server);
    this.store.removeAccount(server);
    for (const sync of Array.from(this.syncs.values())) {
      if (sync.link.origin === server) this.run(sync.link);
    }
    if (account && !account.shared) {
      await new OverleafHttp(server, account.cookies, undefined, undefined, this.httpOptions())
        .json("/logout", { method: "POST" })
        .catch(() => undefined);
    }
    this.changed();
    return this.state();
  }

  private http(origin: string) {
    const account = this.store.account(origin);
    if (!account) {
      throw Object.assign(new SignInError("Sign in to this Overleaf server first."), {
        statusCode: 401,
        signIn: origin,
      });
    }
    return new OverleafHttp(
      origin,
      account.cookies,
      (delta) => this.store.updateCookies(account, delta),
      undefined,
      this.httpOptions(),
    );
  }

  async projects(origin: unknown): Promise<OverleafProjectSummary[]> {
    const http = this.http(serverOrigin(origin));
    try {
      const list = await http.json<{
        projects: {
          id: string;
          name: string;
          lastUpdated?: string;
          accessLevel?: string;
          archived?: boolean;
          trashed?: boolean;
          owner?: { firstName?: string; lastName?: string; email?: string };
        }[];
      }>("/api/project", {
        method: "POST",
        body: {
          json: { filters: {}, page: { size: 1000 }, sort: { by: "lastUpdated", order: "desc" } },
        },
      });
      return list.projects
        .filter((item) => !item.archived && !item.trashed)
        .map((item) => ({
          id: item.id,
          name: item.name,
          updatedAt: item.lastUpdated ? Date.parse(item.lastUpdated) : null,
          owner:
            [item.owner?.firstName, item.owner?.lastName].filter(Boolean).join(" ") ||
            item.owner?.email ||
            "",
          access: item.accessLevel || "",
        }));
    } catch (error) {
      if (error instanceof SignInError) {
        throw Object.assign(error, { statusCode: 401, signIn: http.origin });
      }
      // Older ShareLaTeX/Community servers list projects at /user/projects.
      const list = await http.json<{
        projects: { _id: string; name: string; accessLevel?: string }[];
      }>("/user/projects");
      return list.projects.map((item) => ({
        id: item._id,
        name: item.name,
        updatedAt: null,
        owner: "",
        access: item.accessLevel || "",
      }));
    }
  }

  async resolve(value: unknown): Promise<{ origin: string; overleafId: string }> {
    const link = projectLink(value);
    const http = this.http(link.origin);
    try {
      if (link.invite) {
        const result = await http.json<{ valid?: boolean; redirect?: unknown }>(
          `/project/${link.overleafId}/share/validate`,
          { method: "POST", body: { json: { token: link.invite } } },
        );
        if (!result.valid) {
          throw new Error("This Overleaf sharing link no longer works. Ask for a new one.");
        }
        if (result.redirect !== true) {
          await http.json(`/project/${link.overleafId}/share`, {
            method: "POST",
            body: { json: { token: link.invite } },
          });
        }
        return { origin: link.origin, overleafId: link.overleafId! };
      }
      if (link.token) {
        const result = await http.json<{ redirect?: string; requireAccept?: unknown }>(
          `${link.token}/grant`,
          {
            method: "POST",
            body: {
              json: { confirmedByUser: true, ...(link.hash ? { tokenHashPrefix: link.hash } : {}) },
            },
          },
        );
        const id =
          typeof result.redirect === "string"
            ? /^\/project\/([a-f0-9]{24})$/i.exec(result.redirect)?.[1]
            : undefined;
        if (!id) {
          throw new Error("Overleaf did not open this link. Check that link sharing is on.");
        }
        return { origin: link.origin, overleafId: id.toLowerCase() };
      }
      return { origin: link.origin, overleafId: link.overleafId! };
    } catch (error) {
      if (error instanceof SignInError) {
        throw Object.assign(error, { statusCode: 401, signIn: link.origin });
      }
      if (error instanceof AccessError) {
        throw new Error(
          "This Overleaf account cannot open the project. Use its sharing link, or sign in with another account.",
          { cause: error },
        );
      }
      throw error;
    }
  }

  private temporary(origin: string, overleafId: string, root: string) {
    const link: Link = {
      id: "00000000-0000-0000-0000-000000000000",
      projectId: null,
      origin,
      overleafId,
      name: "",
      createdAt: this.clock.now(),
    };
    return new PaperSync(
      link,
      root,
      this.store,
      {
        changed: () => {},
        busy: () => false,
        ignored: (files) => this.repository.ignored(root, files),
        status: () => {},
      },
      this.syncDeps,
    );
  }

  sync(projectId: string) {
    return this.syncs.get(projectId);
  }

  private available(origin: string, overleafId: string, ownLink?: string) {
    if (
      this.reservations.has(`${origin}/${overleafId}`) ||
      this.store
        .links()
        .some(
          (link) =>
            link.id !== ownLink &&
            link.projectId &&
            link.origin === origin &&
            link.overleafId === overleafId,
        )
    ) {
      throw new Error("Another paper is already synced with this Overleaf project.");
    }
  }

  private async target(projectId: string, value: unknown, replace: boolean) {
    const current = this.syncs.get(projectId);
    if (current && !replace) throw new Error("This paper is already synced with Overleaf.");
    const { origin, overleafId } = await this.resolve(value);
    if (current?.link.origin === origin && current.link.overleafId === overleafId) {
      throw new Error("This paper already syncs with this Overleaf project.");
    }
    this.available(origin, overleafId);
    return { origin, overleafId };
  }

  async compare(
    projectId: string,
    value: unknown,
    replace = false,
  ): Promise<OverleafComparison & { origin: string; overleafId: string }> {
    const { origin, overleafId } = await this.target(projectId, value, replace);
    const root = this.projectsLookup.getPath(projectId);
    return { ...(await this.temporary(origin, overleafId, root).compare()), origin, overleafId };
  }

  async link(projectId: string, value: unknown, choice: unknown, replace = false) {
    if (choice !== "overleaf" && choice !== "local") {
      throw new Error("Choose whose version to keep.");
    }
    const { origin, overleafId } = await this.target(projectId, value, replace);
    if (this.syncs.has(projectId) && !replace) {
      throw new Error("This paper is already synced with Overleaf.");
    }
    this.available(origin, overleafId);
    if (this.syncs.has(projectId)) this.unlink(projectId);
    const link = this.store.createLink({ projectId, origin, overleafId, name: "", choice });
    this.run(link);
    return this.state();
  }

  unlink(projectId: string) {
    const sync = this.syncs.get(projectId);
    if (!sync) return this.state();
    this.syncs.delete(projectId);
    const stopped = sync.stop().finally(() => {
      this.store.removeLink(sync.link.id);
      if (this.stopping.get(projectId) === stopped) this.stopping.delete(projectId);
    });
    this.stopping.set(projectId, stopped);
    this.changed();
    return this.state();
  }

  moved(projectId: string) {
    const sync = this.syncs.get(projectId);
    if (sync) this.run(sync.link);
  }

  removed(projectId: string) {
    this.unlink(projectId);
  }

  retry(projectId: string) {
    this.syncs.get(projectId)?.retry();
    return this.state();
  }

  async useMine(projectId: string, conflict: string) {
    await this.need(projectId).useMine(conflict);
    return this.state();
  }

  dismiss(projectId: string, conflict: string) {
    this.need(projectId).dismiss(conflict);
    return this.state();
  }

  private need(projectId: string) {
    const sync = this.syncs.get(projectId);
    if (!sync) throw new Error("This paper is not synced with Overleaf.");
    return sync;
  }

  async download(value: unknown, root: string) {
    const { origin, overleafId } = await this.resolve(value);
    this.available(origin, overleafId);
    const link = this.store.createLink({ projectId: null, origin, overleafId, name: "" });
    const reservation = `${origin}/${overleafId}`;
    this.reservations.add(reservation);
    try {
      const sync = new PaperSync(
        link,
        root,
        this.store,
        {
          changed: () => {},
          busy: () => false,
          ignored: async () => new Set(),
          status: () => {},
        },
        this.syncDeps,
      );
      const settings = await sync.fetchAll();
      return { linkId: link.id, name: sync.name, ...settings };
    } catch (error) {
      this.store.removeLink(link.id);
      throw error;
    } finally {
      this.reservations.delete(reservation);
    }
  }

  /** Reserves the remote project before registering an imported paper. */
  async finishImport<TProject extends { id: string }>(
    linkId: string,
    register: () => Promise<TProject>,
  ): Promise<TProject> {
    const pending = this.finishing.get(linkId);
    if (pending) return pending as Promise<TProject>;
    const link = this.store.link(linkId);
    if (!link) return register();
    this.available(link.origin, link.overleafId, link.id);
    const reservation = `${link.origin}/${link.overleafId}`;
    this.reservations.add(reservation);
    const work = (async () => {
      try {
        const project = await register();
        // Release reservation and attach synchronously so no competing import slips in.
        this.reservations.delete(reservation);
        this.attach(linkId, project.id);
        return project;
      } finally {
        this.reservations.delete(reservation);
      }
    })();
    this.finishing.set(linkId, work);
    try {
      return await work;
    } finally {
      this.finishing.delete(linkId);
    }
  }

  attach(linkId: string, projectId: string) {
    const link = this.store.link(linkId);
    if (!link) return;
    this.available(link.origin, link.overleafId, link.id);
    const current = this.syncs.get(projectId);
    if (current?.link.id === link.id) return;
    if (current || (link.projectId && link.projectId !== projectId)) {
      throw new Error("This paper is already synced with Overleaf.");
    }
    link.projectId = projectId;
    this.store.saveLink(link);
    this.run(link);
  }

  discard(linkId: string) {
    if (!this.store.link(linkId)?.projectId) this.store.removeLink(linkId);
  }
}
