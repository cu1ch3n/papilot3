import "~/index.css";

import { EnvironmentId } from "@t3tools/contracts";
import { registerPapilotWeb } from "@papilot/web";
import { isRedirect } from "@tanstack/react-router";
import { describe, expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { PullRequestContextDetails } from "~/components/PullRequestContextDetails";
import { RightPanelTabs, type RightPanelTabsProps } from "~/components/RightPanelTabs";
import { ExtensionFeatureFlagsSection } from "~/components/settings/ExtensionFeatureFlagsSection";
import {
  clearStoredFeatureFlagsForTests,
  EXTENSION_FEATURE_FLAGS_STORAGE_KEY,
  isFeatureFlagEnabled,
  PULL_REQUESTS_AND_ISSUES_FLAG_ID,
  setFeatureFlagEnabled,
} from "~/extensions/featureFlags";
import type { RightPanelSurface } from "~/rightPanelStore";
import { Route as IssuesRoute } from "~/routes/_chat.issues";
import { Route as PullRequestsRoute } from "~/routes/_chat.pull-requests";
import { act, render } from "../../test/render";

function setupPapilotFlag(): Disposable {
  clearStoredFeatureFlagsForTests();
  const unregister = registerPapilotWeb();
  return {
    [Symbol.dispose]() {
      unregister();
      clearStoredFeatureFlagsForTests();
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
    environmentId: EnvironmentId.make("environment-local"),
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
  it("renders registered flag toggle in Settings, persists changes to localStorage, and resets", async () => {
    using _flag = setupPapilotFlag();
    await using screen = await render(<ExtensionFeatureFlagsSection placement="general" />);

    const toggle = screen.getByRole("switch", { name: "Show pull requests and issues" });
    await expect.element(toggle).toHaveAttribute("aria-checked", "false");
    expect(isFeatureFlagEnabled(PULL_REQUESTS_AND_ISSUES_FLAG_ID)).toBe(false);

    await userEvent.click(toggle);
    await expect.element(toggle).toHaveAttribute("aria-checked", "true");
    expect(isFeatureFlagEnabled(PULL_REQUESTS_AND_ISSUES_FLAG_ID)).toBe(true);
    expect(window.localStorage.getItem(EXTENSION_FEATURE_FLAGS_STORAGE_KEY)).toBe(
      JSON.stringify({ [PULL_REQUESTS_AND_ISSUES_FLAG_ID]: true }),
    );

    const resetButton = screen.getByRole("button", {
      name: "Reset Show pull requests and issues to default",
    });
    await userEvent.click(resetButton);
    await expect.element(toggle).toHaveAttribute("aria-checked", "false");
    expect(isFeatureFlagEnabled(PULL_REQUESTS_AND_ISSUES_FLAG_ID)).toBe(false);
  });

  it("hides PR and issue right-panel tabs and launcher actions while off and reveals them when toggled on", async () => {
    using _flag = setupPapilotFlag();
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

    await using screen = await render(<RightPanelTabs {...makeRightPanelProps(surfaces, null)} />);

    await expect.element(screen.getByText("Diff").first()).toBeVisible();
    await expect.element(screen.getByText("Terminal")).toBeVisible();
    expect(screen.container.textContent).not.toContain("#42");
    expect(screen.container.textContent).not.toContain("#7");
    expect(screen.container.textContent).not.toContain("Pull request");
    expect(screen.container.textContent).not.toContain("Linked items");

    await act(() => {
      setFeatureFlagEnabled(PULL_REQUESTS_AND_ISSUES_FLAG_ID, true);
    });

    await expect.element(screen.getByText("#42")).toBeVisible();
    await expect.element(screen.getByText("#7")).toBeVisible();
    await expect.element(screen.getByText("Pull request")).toBeVisible();
    await expect.element(screen.getByText("Linked items")).toBeVisible();
  });

  it("hides PullRequestContextDetails when off and renders it when toggled on", async () => {
    using _flag = setupPapilotFlag();
    const metadata = {
      number: 99,
      title: "Add experiment plot",
      url: "https://github.com/example/repo/pull/99",
      headBranch: "feat/plot",
      baseBranch: "main",
      state: "open" as const,
      isDraft: false,
    };

    await using screen = await render(<PullRequestContextDetails metadata={metadata} />);
    expect(screen.container.textContent).toBe("");

    await act(() => {
      setFeatureFlagEnabled(PULL_REQUESTS_AND_ISSUES_FLAG_ID, true);
    });
    await expect.element(screen.getByText("Add experiment plot")).toBeVisible();
  });

  it("redirects direct /pull-requests and /issues route loads to / when off and allows them when on", () => {
    using _flag = setupPapilotFlag();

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

    setFeatureFlagEnabled(PULL_REQUESTS_AND_ISSUES_FLAG_ID, true);
    expect(() => runRouteBeforeLoad(PullRequestsRoute)).not.toThrow();
    expect(() => runRouteBeforeLoad(IssuesRoute)).not.toThrow();
  });
});
