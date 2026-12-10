import { PAPILOT_BRANDING } from "../../../../papilot/branding/src/index.ts";

export const GITHUB_REPOSITORY_URL = "https://github.com/cu1ch3n/papilot3";

export const IOS_APP_STORE_URL = "https://github.com/cu1ch3n/papilot3/releases";

export const ANDROID_PLAY_STORE_URL = "https://github.com/cu1ch3n/papilot3/releases";

export const NPM_PACKAGE_NAME: string | null = PAPILOT_BRANDING.urls.npmPackageName;

/** Runs the published npm launcher; null while the brand names no npm package. */
export function npxCommand(tag?: "latest" | "nightly"): string | null {
  if (NPM_PACKAGE_NAME === null) return null;
  return `npx ${NPM_PACKAGE_NAME}${tag === undefined ? "" : `@${tag}`}`;
}
