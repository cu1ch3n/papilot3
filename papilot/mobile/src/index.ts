import { registerPapilotBranding } from "@papilot/branding";
import {
  PULL_REQUESTS_AND_ISSUES_FLAG_ID,
  registerFeatureFlag,
} from "@t3tools/client-runtime/feature-flags";
import { msg } from "gt-i18n";

export const PAPILOT_MOBILE_PULL_REQUESTS_AND_ISSUES_FLAG = {
  id: PULL_REQUESTS_AND_ISSUES_FLAG_ID,
  defaultEnabled: false,
  label: msg("Show pull requests and issues"),
  description: msg(
    "Show pull request and issue tabs, badges, and related settings on connected environments.",
  ),
  settingsPlacement: "general",
  searchTerms: ["pull requests", "pr", "issues", "github", "gitlab", "linear", "jira"],
} as const;

export function registerPapilotMobile(): () => void {
  const unregisterBranding = registerPapilotBranding();
  const unregisterFlag = registerFeatureFlag(PAPILOT_MOBILE_PULL_REQUESTS_AND_ISSUES_FLAG);
  return () => {
    unregisterBranding();
    unregisterFlag();
  };
}

registerPapilotMobile();
