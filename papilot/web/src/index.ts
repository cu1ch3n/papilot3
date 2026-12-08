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

export function registerPapilotWeb(): () => void {
  return registerFeatureFlag(PAPILOT_PULL_REQUESTS_AND_ISSUES_FLAG);
}

registerPapilotWeb();
