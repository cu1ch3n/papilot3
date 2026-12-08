import { registerPapilotBranding } from "@papilot/branding";
import {
  PULL_REQUESTS_AND_ISSUES_FLAG_ID,
  registerServerFeatureFlag,
} from "@t3tools/shared/serverFeatureFlags";

export const PAPILOT_SERVER_PULL_REQUESTS_AND_ISSUES_FLAG = {
  id: PULL_REQUESTS_AND_ISSUES_FLAG_ID,
  defaultEnabled: false,
} as const;

export function registerPapilotServer(): () => void {
  const unregisterBranding = registerPapilotBranding();
  const unregisterFlag = registerServerFeatureFlag(PAPILOT_SERVER_PULL_REQUESTS_AND_ISSUES_FLAG);
  return () => {
    unregisterBranding();
    unregisterFlag();
  };
}

registerPapilotServer();
