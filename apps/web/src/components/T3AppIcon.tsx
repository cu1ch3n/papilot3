import { getAppBranding } from "@t3tools/shared/branding";
// The production icon, as GitHub shows the app, whatever this build's channel.
import defaultAppIconUrl from "../../../../assets/prod/t3-black-web-apple-touch-180.png";

export function T3AppIcon(props: { readonly className?: string }) {
  const iconUrl = getAppBranding().vectorMark?.appIconUrl ?? defaultAppIconUrl;
  return <img src={iconUrl} alt="" className={props.className} />;
}
