import { getAppBranding } from "@t3tools/shared/branding";
import { msg, T, useGT, useMessages, Var } from "gt-react";

import { AndroidIcon, AppleIcon } from "../Icons";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { QRCodeSvg } from "../ui/qr-code";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

function getMobileStoreLinks() {
  const { urls } = getAppBranding();
  return [
    {
      label: msg("iPhone and iPad"),
      store: "App Store",
      url: urls.iosAppStore,
      Icon: AppleIcon,
    },
    {
      label: "Android",
      store: "Google Play",
      url: urls.androidPlayStore,
      Icon: AndroidIcon,
    },
  ].filter(
    (
      entry,
    ): entry is {
      readonly label: typeof entry.label;
      readonly store: string;
      readonly url: string;
      readonly Icon: typeof entry.Icon;
    } => entry.url !== null,
  );
}

export function MobileAppSettingsRow() {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const m = useMessages();
  const stores = getMobileStoreLinks();
  if (stores.length === 0) {
    return null;
  }
  return (
    <SettingsRow
      {...searchableSetting("mobile-app")}
      description={gt`Connect to your server from your phone or tablet.`}
      control={
        <div className="flex items-center gap-2">
          {stores.map(({ label, store, url, Icon }) => (
            <Popover key={store}>
              <PopoverTrigger render={<Button size="sm" variant="outline" />}>
                <Icon />
                {m(label)}
              </PopoverTrigger>
              <PopoverPopup align="end">
                <div className="flex flex-col items-center gap-3">
                  <PopoverTitle>{store}</PopoverTitle>
                  <p className="text-xs text-muted-foreground">
                    <T>Scan with your phone camera.</T>
                  </p>
                  <div className="rounded-lg bg-white p-1.5">
                    <QRCodeSvg
                      value={url}
                      size={128}
                      level="M"
                      marginSize={1}
                      title={gt`${{ store }} link`}
                    />
                  </div>
                  <Button
                    size="sm"
                    variant="outline"
                    render={<a href={url} target="_blank" rel="noreferrer noopener" />}
                  >
                    <T>
                      Open <Var>{store}</Var>
                    </T>
                  </Button>
                </div>
              </PopoverPopup>
            </Popover>
          ))}
        </div>
      }
    />
  );
}
