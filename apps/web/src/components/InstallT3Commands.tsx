import { getAppBranding } from "@t3tools/shared/branding";
import { T } from "gt-react";
import { cn } from "~/lib/utils";

import { CommandBlock } from "./CommandBlock";

/**
 * Setup steps for another computer: install the CLI, then run `command`. Both installers are shown
 * because the browser showing this is often not the computer being set up.
 */
export function InstallT3Commands({
  command,
  className,
}: {
  readonly command: string;
  readonly className?: string;
}) {
  const branding = getAppBranding();
  const isDefaultT3 = branding.urls.website === "https://t3.codes";
  const shUrl = isDefaultT3
    ? "https://t3.codes/install.sh"
    : `https://raw.githubusercontent.com/${branding.urls.desktopReleaseRepository}/main/scripts/install.sh`;
  const ps1Url = isDefaultT3
    ? "https://t3.codes/install.ps1"
    : `https://raw.githubusercontent.com/${branding.urls.desktopReleaseRepository}/main/scripts/install.ps1`;
  return (
    <div className={cn("space-y-2", className)}>
      <p className="text-xs text-muted-foreground">macOS, Linux</p>
      <CommandBlock command={`curl -fsSL ${shUrl} | sh`} />
      <p className="text-xs text-muted-foreground">Windows (PowerShell)</p>
      <CommandBlock command={`irm ${ps1Url} | iex`} />
      <p className="text-xs text-muted-foreground">
        <T>Then</T>
      </p>
      <CommandBlock command={command} />
      <p className="text-xs text-muted-foreground">
        <T>
          Skip the install if you already have <code className="font-mono">t3</code>. If{" "}
          <code className="font-mono">t3</code> is not found after installing, add the folder the
          installer names to your PATH.
        </T>
      </p>
    </div>
  );
}
