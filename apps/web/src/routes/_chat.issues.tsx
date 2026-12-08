import { createFileRoute, redirect } from "@tanstack/react-router";

import { IssuesPage } from "../components/issue/IssuesPage";
import { issuesSearchFromUrl } from "../components/issue/issuesSearch.logic";
import { isFeatureFlagEnabled, PULL_REQUESTS_AND_ISSUES_FLAG_ID } from "../extensions/featureFlags";

export const Route = createFileRoute("/_chat/issues")({
  beforeLoad: () => {
    if (!isFeatureFlagEnabled(PULL_REQUESTS_AND_ISSUES_FLAG_ID)) {
      throw redirect({ to: "/", replace: true });
    }
  },
  validateSearch: issuesSearchFromUrl,
  component: IssuesPage,
});
