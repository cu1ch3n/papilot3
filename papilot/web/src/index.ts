import { registerPapilotBranding } from "@papilot/branding";
import { registerExtensionTranslationLoader } from "@t3tools/client-runtime/extension-translations";
import {
  PULL_REQUESTS_AND_ISSUES_FLAG_ID,
  registerFeatureFlag,
} from "@t3tools/client-runtime/feature-flags";
import { msg } from "gt-i18n";

export const PAPILOT_PULL_REQUESTS_AND_ISSUES_FLAG = {
  id: PULL_REQUESTS_AND_ISSUES_FLAG_ID,
  defaultEnabled: false,
  label: msg("Show pull requests and issues"),
  description: msg(
    "Show pull request and issue navigation, right-panel views, composer lookups, and related settings.",
  ),
  settingsPlacement: "general",
  searchTerms: ["pull requests", "pr", "issues", "github", "gitlab", "linear", "jira"],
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

export function registerPapilotWeb(): () => void {
  const unregisterBranding = registerPapilotBranding();
  const unregisterFlag = registerFeatureFlag(PAPILOT_PULL_REQUESTS_AND_ISSUES_FLAG);
  const unregisterTranslations = registerExtensionTranslationLoader(loadPapilotTranslations);
  return () => {
    unregisterBranding();
    unregisterFlag();
    unregisterTranslations();
  };
}

registerPapilotWeb();
