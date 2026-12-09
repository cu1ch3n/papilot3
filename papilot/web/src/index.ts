import "./styles.css";

import { registerPapilotBranding } from "@papilot/branding";
import { registerExtensionTranslationLoader } from "@t3tools/client-runtime/extension-translations";
import {
  PULL_REQUESTS_AND_ISSUES_FLAG_ID,
  registerFeatureFlag,
} from "@t3tools/client-runtime/feature-flags";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { msg } from "gt-i18n";
import { createElement, lazy, Suspense, type ComponentType } from "react";
import { sourceControlHostSettingsSearchId } from "~/components/settings/settingsSearch";
import { registerSettingsSection } from "~/extensions/settingsSections";
import {
  notifyThreadLayoutsChanged,
  registerThreadLayout,
  type ThreadLayoutProps,
  type ThreadLayoutRenderer,
} from "~/extensions/threadLayout";
import {
  isPaperThread,
  PAPER_WORKSPACE_FLAG_ID,
  setPaperWorkspaceFeatureFlagReader,
} from "./client/paperThreadMode";

export const PAPILOT_PULL_REQUESTS_AND_ISSUES_FLAG = {
  id: PULL_REQUESTS_AND_ISSUES_FLAG_ID,
  defaultEnabled: false,
  label: msg("Show pull requests and issues"),
  description: msg(
    "Show pull request and issue navigation, right-panel views, composer lookups, and related settings.",
  ),
  settingsPlacement: "general",
  searchTerms: ["pull requests", "pr", "issues", "github", "gitlab", "linear", "jira"],
  settingIds: [
    "keep-threads-with-pull-requests",
    "pull-request-links-open-in-app",
    "pull-request-merge-method",
    "issue-trackers",
    "follow-change-request-templates",
    "review-guides",
    "review-guide-model",
    "review-guide-instructions",
    "pull-request-routing",
    ...sourceControlClients.definitions.map((definition) =>
      sourceControlHostSettingsSearchId(definition.kind),
    ),
  ],
} as const;

export const PAPILOT_PAPER_WORKSPACE_FLAG = {
  id: PAPER_WORKSPACE_FLAG_ID,
  defaultEnabled: false,
  label: msg("Paper workspace (preview)"),
  description: msg(
    "Open threads in the PDF-first paper workspace, compiled from the project's LaTeX source.",
  ),
  settingsPlacement: "labs",
  searchTerms: ["papilot", "paper", "pdf", "manuscript", "latex", "workspace"],
} as const;

const PAPILOT_TRANSLATION_LOADERS: Readonly<
  Record<string, () => Promise<{ readonly default: Readonly<Record<string, unknown>> }>>
> = {
  de: () => import("./i18n/translations/de.json"),
  es: () => import("./i18n/translations/es.json"),
  fr: () => import("./i18n/translations/fr.json"),
  ja: () => import("./i18n/translations/ja.json"),
  ko: () => import("./i18n/translations/ko.json"),
  pl: () => import("./i18n/translations/pl.json"),
  "pt-BR": () => import("./i18n/translations/pt-BR.json"),
  ru: () => import("./i18n/translations/ru.json"),
  sv: () => import("./i18n/translations/sv.json"),
  zh: () => import("./i18n/translations/zh.json"),
};

async function loadPapilotTranslations(locale: string): Promise<Readonly<Record<string, unknown>>> {
  const loader = PAPILOT_TRANSLATION_LOADERS[locale];
  if (loader === undefined) return {};
  const module = await loader();
  return module.default;
}

export function createPaperThreadLayoutRenderer(
  loader: () => Promise<{ readonly default: ComponentType<ThreadLayoutProps> }>,
): ThreadLayoutRenderer {
  const LazyLayout = lazy(loader);
  return function renderPaperThreadLayout(props: ThreadLayoutProps) {
    return createElement(
      Suspense,
      {
        fallback: createElement("div", {
          "data-papilot-workspace-loading": "true",
          role: "status",
          "aria-busy": "true",
          className: "flex h-full min-h-0 w-full flex-1 bg-background",
        }),
      },
      createElement(LazyLayout, props),
    );
  };
}

const renderPaperThreadLayout = createPaperThreadLayoutRenderer(() =>
  import("./surfaces/manuscript/PaperWorkspaceLayout").then((module) => ({
    default: module.PaperWorkspaceLayout,
  })),
);

const LazyExtensionFeatureFlagsSection = lazy(() =>
  import("./settings/ExtensionFeatureFlagsSection").then((module) => ({
    default: module.ExtensionFeatureFlagsSection,
  })),
);

function featureFlagsSettingsSection(placement: "general" | "labs"): ComponentType {
  return function FeatureFlagsSettingsSection() {
    return createElement(
      Suspense,
      { fallback: null },
      createElement(LazyExtensionFeatureFlagsSection, { placement }),
    );
  };
}

export function registerPapilotWeb(): () => void {
  const unregisterBranding = registerPapilotBranding();
  const unregisterPrFlag = registerFeatureFlag(PAPILOT_PULL_REQUESTS_AND_ISSUES_FLAG);
  const unregisterPaperFlag = registerFeatureFlag(PAPILOT_PAPER_WORKSPACE_FLAG);
  const unregisterTranslations = registerExtensionTranslationLoader(loadPapilotTranslations);
  const unregisterGeneralSettings = registerSettingsSection(
    "papilot-feature-flags-general",
    "general",
    featureFlagsSettingsSection("general"),
  );
  const unregisterLabsSettings = registerSettingsSection(
    "papilot-feature-flags-labs",
    "labs",
    featureFlagsSettingsSection("labs"),
  );
  const unregisterThreadLayout = registerThreadLayout("papilot-manuscript", (context) =>
    isPaperThread(context) ? renderPaperThreadLayout : null,
  );

  let disposed = false;
  let unsubscribeWebFeatureFlags: (() => void) | null = null;
  if (typeof window !== "undefined") {
    void import("~/extensions/featureFlags")
      .then(({ isFeatureFlagEnabled, subscribeFeatureFlags }) => {
        if (disposed) return;
        setPaperWorkspaceFeatureFlagReader(isFeatureFlagEnabled);
        unsubscribeWebFeatureFlags = subscribeFeatureFlags(() => {
          notifyThreadLayoutsChanged();
        });
        notifyThreadLayoutsChanged();
      })
      .catch(() => undefined);
  }

  return () => {
    disposed = true;
    unsubscribeWebFeatureFlags?.();
    unregisterThreadLayout();
    unregisterBranding();
    unregisterPaperFlag();
    unregisterPrFlag();
    unregisterTranslations();
    unregisterLabsSettings();
    unregisterGeneralSettings();
  };
}

registerPapilotWeb();
