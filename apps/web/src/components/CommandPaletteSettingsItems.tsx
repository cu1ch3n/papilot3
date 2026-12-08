import { useLocation, useNavigate } from "@tanstack/react-router";
import { mFallback, useGT, useMessages } from "gt-react";
import { SettingsIcon } from "lucide-react";

import { PULL_REQUESTS_AND_ISSUES_FLAG_ID, useFeatureFlag } from "../extensions/featureFlags";
import { ITEM_ICON_CLASS, type CommandPaletteActionItem } from "./CommandPalette.logic";
import {
  settingsForThisPlatform,
  settingsNavLabel,
  settingsSectionLabel,
} from "./settings/settingsSearch";
import { useAvailableSettingsSearchItems } from "./settings/useAvailableSettingsSearchItems";

const NO_SETTINGS_ITEMS: ReadonlyArray<CommandPaletteActionItem> = [];

/**
 * Every setting as a palette row, so settings get the palette's word starts and typo
 * tolerance. Its own hook so the compiler keeps the rows across keystrokes. Only a search
 * lists settings, so opening the palette does not translate them.
 */
export function useCommandPaletteSettingsItems(
  searching: boolean,
): ReadonlyArray<CommandPaletteActionItem> {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const pathname = useLocation({ select: (location) => location.pathname });
  const pullRequestsAndIssuesEnabled = useFeatureFlag(PULL_REQUESTS_AND_ISSUES_FLAG_ID);
  const availableSettingsSearchItems = useAvailableSettingsSearchItems();
  if (!searching) return NO_SETTINGS_ITEMS;
  return settingsForThisPlatform(availableSettingsSearchItems).map((item) => {
    const sectionLabel = settingsSectionLabel(item.to, pullRequestsAndIssuesEnabled);
    const navLabel = settingsNavLabel(item.to, pullRequestsAndIssuesEnabled);
    return {
      kind: "action",
      value: `setting:${item.id}`,
      // Matches the English and the displayed language, like the settings search.
      searchTerms: [item.title, sectionLabel, navLabel, ...(item.searchTerms ?? [])].flatMap(
        (term) => [messages(term), mFallback(term)],
      ),
      title: messages(item.title),
      description: gt`Settings · ${{ section: messages(sectionLabel) }}`,
      ...(item.secondary ? { secondary: true } : {}),
      icon: <SettingsIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        await navigate({
          to: item.to,
          hash: item.targetId ?? item.id,
          replace: pathname === item.to,
          hashScrollIntoView: false,
        });
      },
    };
  });
}
