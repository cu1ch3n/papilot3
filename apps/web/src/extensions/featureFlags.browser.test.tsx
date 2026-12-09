import "~/index.css";

import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type ServerConfig,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import { PAPILOT_PULL_REQUESTS_AND_ISSUES_FLAG, registerPapilotWeb } from "@papilot/web";
import { isRedirect } from "@tanstack/react-router";
import { AsyncResult, Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

const ENVIRONMENT_ID = EnvironmentId.make("environment-local");

function makeServerConfig(settings: ServerSettings): ServerConfig {
  return {
    settings,
    environment: { platform: { os: "darwin", arch: "arm64", machine: "laptop" } },
  } as unknown as ServerConfig;
}

const serverState = vi.hoisted(() => ({
  configsAtom: null as unknown as Atom.Writable<ReadonlyMap<EnvironmentId, ServerConfig>>,
  serverSettings: null as unknown as ServerSettings,
  updateCalls: [] as Array<{
    readonly environmentId: EnvironmentId;
    readonly patch: ServerSettingsPatch;
  }>,
}));

vi.mock(import("~/state/server"), async (original) => {
  const actual = await original();
  const { Atom: ReactivityAtom } = await import("effect/reactivity");
  const configsAtom = ReactivityAtom.make<ReadonlyMap<EnvironmentId, ServerConfig>>(new Map()).pipe(
    ReactivityAtom.keepAlive,
  );
  serverState.configsAtom = configsAtom;
  return {
    ...actual,
    environmentServerConfigsAtom: configsAtom,
    serverEnvironment: {
      ...actual.serverEnvironment,
      updateSettings: {
        ...actual.serverEnvironment.updateSettings,
        label: "mock-server-update-settings",
      },
    } as typeof actual.serverEnvironment,
  };
});

vi.mock(import("~/state/environments"), async (original) => {
  const actual = await original();
  const { useAtomValue } = await import("@effect/atom-react");
  const buildEnvironments = (configs: ReadonlyMap<EnvironmentId, ServerConfig>) =>
    Array.from(configs.entries(), ([environmentId, serverConfig]) => ({
      environmentId,
      label: "Local server",
      connection: { phase: "connected" as const, error: null, traceId: null },
      serverConfig,
    }));
  return {
    ...actual,
    useEnvironments: () => {
      const configs = useAtomValue(serverState.configsAtom);
      const environments = buildEnvironments(configs);
      return {
        environments,
        primaryEnvironment: environments[0] ?? null,
      } as unknown as ReturnType<typeof actual.useEnvironments>;
    },
    readEnvironment: (environmentId: EnvironmentId) => {
      const serverConfig = appAtomRegistry.get(serverState.configsAtom).get(environmentId) ?? null;
      return serverConfig === null
        ? null
        : ({
            environmentId,
            label: "Local server",
            connection: { phase: "connected" as const, error: null, traceId: null },
            serverConfig,
          } as unknown as ReturnType<typeof actual.readEnvironment>);
    },
  };
});

vi.mock(import("~/state/session"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    readEnvironmentScope: () => true,
    useEnvironmentsWithScope: (
      environments: ReadonlyArray<{ readonly environmentId: EnvironmentId }>,
    ) => new Set(environments.map((environment) => environment.environmentId)),
  };
});

vi.mock(import("~/state/use-atom-command"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useAtomCommand: ((command: { label?: string }) => {
      if (command.label !== "mock-server-update-settings") {
        return vi.fn();
      }
      return async (request: {
        readonly environmentId: EnvironmentId;
        readonly input: { readonly patch: ServerSettingsPatch };
      }) => {
        serverState.updateCalls.push({
          environmentId: request.environmentId,
          patch: request.input.patch,
        });
        const nextSettings = applyServerSettingsPatch(
          serverState.serverSettings,
          request.input.patch,
        );
        pushServerSettings(nextSettings);
        return AsyncResult.success(nextSettings);
      };
    }) as typeof actual.useAtomCommand,
  };
});

import { PullRequestContextDetails } from "~/components/PullRequestContextDetails";
import { RightPanelTabs, type RightPanelTabsProps } from "~/components/RightPanelTabs";
import { pendingScopedWritesAtom } from "~/components/settings/scopedSettings";
import { DiffsSettingsPanel } from "~/components/settings/SettingsPanels";
import { SettingsScopeProvider } from "~/components/settings/SettingsScopeContext";
import { SourceControlWritingSettingsSection } from "~/components/settings/SourceControlWritingSettings";
import { filterAvailableSettingsSearchItems } from "~/components/settings/settingsSearch";
import { ExtensionSettingsSections } from "~/extensions/settingsSections";
import {
  isFeatureFlagEnabled,
  PULL_REQUESTS_AND_ISSUES_FLAG_ID,
  resetFeatureFlagsForTests,
} from "~/extensions/featureFlags";
import type { RightPanelSurface } from "~/rightPanelStore";
import { Route as IssuesRoute } from "~/routes/_chat.issues";
import { Route as PullRequestsRoute } from "~/routes/_chat.pull-requests";
import { AppAtomRegistryProvider, appAtomRegistry } from "~/rpc/atomRegistry";
import { act, render } from "../../test/render";

function pushServerSettings(settings: ServerSettings): void {
  serverState.serverSettings = settings;
  appAtomRegistry.set(
    serverState.configsAtom,
    new Map([[ENVIRONMENT_ID, makeServerConfig(settings)]]),
  );
}

function setupPapilotServerFlag(
  initialOverrides: Readonly<Record<string, boolean>> = {},
): Disposable {
  window.localStorage.removeItem("t3code.extensionFeatureFlags");
  serverState.updateCalls = [];
  appAtomRegistry.set(pendingScopedWritesAtom, []);
  pushServerSettings({
    ...DEFAULT_SERVER_SETTINGS,
    extensionFeatureFlags: { ...initialOverrides },
  });
  resetFeatureFlagsForTests();
  const unregister = registerPapilotWeb();
  return {
    [Symbol.dispose]() {
      unregister();
      resetFeatureFlagsForTests();
      appAtomRegistry.set(pendingScopedWritesAtom, []);
      appAtomRegistry.set(serverState.configsAtom, new Map());
    },
  };
}

function makeRightPanelProps(
  surfaces: readonly RightPanelSurface[],
  activeSurfaceId: string | null,
): RightPanelTabsProps {
  const noop = () => {};
  return {
    mode: "inline",
    keybindings: [],
    getShortcutContext: () => ({
      terminalFocus: false,
      terminalOpen: false,
      previewFocus: false,
      previewOpen: true,
      isWeb: true,
      isDesktop: false,
    }),
    surfaces,
    environmentId: ENVIRONMENT_ID,
    activeSurfaceId,
    pendingSurfaceIds: new Set(),
    previewSessions: {},
    desktopByTabId: {},
    terminalLabelsById: new Map(),
    onActivate: noop,
    onCloseSurface: noop,
    onCloseSelectedSurfaces: noop,
    onCloseOtherSurfaces: noop,
    onCloseSurfacesToRight: noop,
    onCloseAllSurfaces: noop,
    onCopyFilePath: noop,
    onAddBrowser: noop,
    onAddBrowserInProfile: noop,
    onAddTerminal: noop,
    onAddDiff: noop,
    onAddFiles: noop,
    onAddPullRequest: noop,
    onAddPullRequests: noop,
    onAddDevice: noop,
    browserAvailable: true,
    terminalAvailable: true,
    diffAvailable: true,
    filesAvailable: true,
    pullRequestAvailable: true,
    pullRequestsAvailable: true,
    deviceAvailable: true,
    children: <div data-testid="surface-content" />,
  };
}

function runRouteBeforeLoad(route: { options: { beforeLoad?: (...args: never[]) => unknown } }) {
  const beforeLoad = route.options.beforeLoad as (() => unknown) | undefined;
  expect(beforeLoad).toBeDefined();
  return beforeLoad?.();
}

describe("extension feature flags and pull-requests/issues gating", () => {
  it("toggles registered flag through server.updateSettings, ignores localStorage, and resets via null patch", async () => {
    using _flag = setupPapilotServerFlag();
    await using screen = await render(
      <AppAtomRegistryProvider>
        <ExtensionSettingsSections placement="general" />
      </AppAtomRegistryProvider>,
    );

    const toggle = screen.getByRole("switch", { name: "Show pull requests and issues" });
    await expect.element(toggle).toHaveAttribute("aria-checked", "false");
    expect(isFeatureFlagEnabled(PULL_REQUESTS_AND_ISSUES_FLAG_ID)).toBe(false);

    await userEvent.click(toggle);
    await expect.element(toggle).toHaveAttribute("aria-checked", "true");
    expect(isFeatureFlagEnabled(PULL_REQUESTS_AND_ISSUES_FLAG_ID)).toBe(true);
    expect(serverState.updateCalls).toEqual([
      {
        environmentId: ENVIRONMENT_ID,
        patch: { extensionFeatureFlags: { [PULL_REQUESTS_AND_ISSUES_FLAG_ID]: true } },
      },
    ]);
    expect(serverState.serverSettings.extensionFeatureFlags).toEqual({
      [PULL_REQUESTS_AND_ISSUES_FLAG_ID]: true,
    });
    expect(window.localStorage.getItem("t3code.extensionFeatureFlags")).toBeNull();

    const resetButton = screen.getByRole("button", {
      name: "Reset Show pull requests and issues to default",
    });
    await userEvent.click(resetButton);
    await expect.element(toggle).toHaveAttribute("aria-checked", "false");
    expect(isFeatureFlagEnabled(PULL_REQUESTS_AND_ISSUES_FLAG_ID)).toBe(false);
    expect(serverState.updateCalls).toEqual([
      {
        environmentId: ENVIRONMENT_ID,
        patch: { extensionFeatureFlags: { [PULL_REQUESTS_AND_ISSUES_FLAG_ID]: true } },
      },
      {
        environmentId: ENVIRONMENT_ID,
        patch: { extensionFeatureFlags: { [PULL_REQUESTS_AND_ISSUES_FLAG_ID]: null } },
      },
    ]);
    expect(serverState.serverSettings.extensionFeatureFlags).toEqual({});
  });

  it("hides PR and issue right-panel tabs and launcher actions while off and reveals them when the server enables the flag", async () => {
    using _flag = setupPapilotServerFlag();
    const surfaces: RightPanelSurface[] = [
      { id: "diff", kind: "diff" },
      {
        id: "pull-request:proj:repo:42",
        kind: "pull-request",
        projectId: "proj",
        repository: "owner/repo",
        number: 42,
      },
      {
        id: "issue:proj:github:owner/repo:7",
        kind: "issue",
        projectId: "proj",
        tracker: "github",
        scope: "owner/repo",
        key: "7",
      },
    ];

    await using screen = await render(
      <AppAtomRegistryProvider>
        <RightPanelTabs {...makeRightPanelProps(surfaces, null)} />
      </AppAtomRegistryProvider>,
    );

    await expect.element(screen.getByText("Diff").first()).toBeVisible();
    await expect.element(screen.getByText("Terminal")).toBeVisible();
    expect(screen.container.textContent).not.toContain("#42");
    expect(screen.container.textContent).not.toContain("#7");
    expect(screen.container.textContent).not.toContain("Pull request");
    expect(screen.container.textContent).not.toContain("Linked items");

    await act(() => {
      pushServerSettings({
        ...DEFAULT_SERVER_SETTINGS,
        extensionFeatureFlags: { [PULL_REQUESTS_AND_ISSUES_FLAG_ID]: true },
      });
    });

    await expect.element(screen.getByText("#42")).toBeVisible();
    await expect.element(screen.getByText("#7")).toBeVisible();
    await expect.element(screen.getByText("Pull request")).toBeVisible();
    await expect.element(screen.getByText("Linked items")).toBeVisible();
  });

  it("keeps the proactive panels switch in Diffs settings and search while off, hiding only PR rows", async () => {
    using _flag = setupPapilotServerFlag();
    await using screen = await render(
      <AppAtomRegistryProvider>
        <SettingsScopeProvider search={{}} onChange={() => {}}>
          <DiffsSettingsPanel />
        </SettingsScopeProvider>
      </AppAtomRegistryProvider>,
    );

    await expect
      .element(
        screen.getByRole("switch", {
          name: "Open subagents, pull requests, and changes panels proactively",
        }),
      )
      .toBeVisible();
    expect(screen.container.querySelector("#pull-requests")).toBeNull();

    const searchIds = filterAvailableSettingsSearchItems({
      hasCloudPublicConfig: false,
      hasEnvironment: true,
      hasProviderSettingsEnvironment: true,
      canManageLocalBackend: false,
      isWslSettingsRowVisible: false,
      hasThreadAutoSettlement: false,
      hiddenSettingIds: new Set(PAPILOT_PULL_REQUESTS_AND_ISSUES_FLAG.settingIds),
    }).map((item) => item.id);
    expect(searchIds).toContain("proactive-panels");
    expect(searchIds).not.toContain("pull-request-links-open-in-app");

    await act(() => {
      pushServerSettings({
        ...DEFAULT_SERVER_SETTINGS,
        extensionFeatureFlags: { [PULL_REQUESTS_AND_ISSUES_FLAG_ID]: true },
      });
    });
    await expect.element(screen.getByRole("heading", { name: "Pull requests" })).toBeVisible();
  });

  it("hides settings rows the flag owns until the server enables it", async () => {
    using _flag = setupPapilotServerFlag();
    await using screen = await render(
      <AppAtomRegistryProvider>
        <SettingsScopeProvider search={{}} onChange={() => {}}>
          <SourceControlWritingSettingsSection />
        </SettingsScopeProvider>
      </AppAtomRegistryProvider>,
    );

    await expect
      .element(screen.getByRole("heading", { name: "Commits & pull requests" }))
      .toBeVisible();
    expect(screen.container.querySelector("#review-guides")).toBeNull();

    await act(() => {
      pushServerSettings({
        ...DEFAULT_SERVER_SETTINGS,
        extensionFeatureFlags: { [PULL_REQUESTS_AND_ISSUES_FLAG_ID]: true },
      });
    });
    await expect.element(screen.getByRole("switch", { name: "Review guides" })).toBeVisible();
  });

  it("hides PullRequestContextDetails when off and renders it when the server enables the flag", async () => {
    using _flag = setupPapilotServerFlag();
    const metadata = {
      number: 99,
      title: "Add experiment plot",
      url: "https://github.com/example/repo/pull/99",
      headBranch: "feat/plot",
      baseBranch: "main",
      state: "open" as const,
      isDraft: false,
    };

    await using screen = await render(
      <AppAtomRegistryProvider>
        <PullRequestContextDetails metadata={metadata} />
      </AppAtomRegistryProvider>,
    );
    expect(screen.container.textContent).toBe("");

    await act(() => {
      pushServerSettings({
        ...DEFAULT_SERVER_SETTINGS,
        extensionFeatureFlags: { [PULL_REQUESTS_AND_ISSUES_FLAG_ID]: true },
      });
    });
    await expect.element(screen.getByText("Add experiment plot")).toBeVisible();
  });

  it("redirects direct /pull-requests and /issues route loads to / when off and allows them when the server enables the flag", () => {
    using _flag = setupPapilotServerFlag();

    for (const route of [PullRequestsRoute, IssuesRoute]) {
      let caught: unknown;
      try {
        runRouteBeforeLoad(route);
      } catch (error) {
        caught = error;
      }
      expect(isRedirect(caught)).toBe(true);
      if (isRedirect(caught)) {
        expect(caught.options.to).toBe("/");
        expect(caught.options.replace).toBe(true);
      }
    }

    pushServerSettings({
      ...DEFAULT_SERVER_SETTINGS,
      extensionFeatureFlags: { [PULL_REQUESTS_AND_ISSUES_FLAG_ID]: true },
    });
    expect(() => runRouteBeforeLoad(PullRequestsRoute)).not.toThrow();
    expect(() => runRouteBeforeLoad(IssuesRoute)).not.toThrow();
  });
});
