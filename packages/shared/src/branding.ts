import type { Msg } from "gt-i18n";

export interface AppBrandingUrls {
  readonly website: string;
  readonly desktopDownload: string;
  /** Mobile app landing/QR URL, or `null` when no mobile app is published. */
  readonly mobileApp: string | null;
  /** iOS App Store URL, or `null` when no iOS app is published. */
  readonly iosAppStore: string | null;
  /** Android Google Play URL, or `null` when no Android app is published. */
  readonly androidPlayStore: string | null;
  /** Privacy policy URL, or `null` when no privacy policy is published. */
  readonly privacyPolicy: string | null;
  /** Legal hub URL (mobile WebView), or `null` when no legal pages are published. */
  readonly legal: string | null;
  /** Terms of service URL, or `null` when unpublished. */
  readonly termsOfService: string | null;
  /** Security policy URL, or `null` when unpublished. */
  readonly securityPolicy: string | null;
  readonly issueTracker: string;
  readonly repository: string;
  /** GitHub `owner/repo` used for desktop release links and fallback update repository display. */
  readonly desktopReleaseRepository: string;
  /** Remote model-manifest JSON URL refreshed in the background, or `null` to use only the bundled manifest. */
  readonly modelManifest: string | null;
  /** Published npm package name for CLI release lookups, or `null` to disable npm release lookups. */
  readonly npmPackageName: string | null;
  /** Default analytics ingest URL when unset in env. Empty string disables default ingest. */
  readonly analyticsIngest: string;
  /** Default hosted web app URL when `T3CODE_HOSTED_APP_URL` is unset. Empty string disables default T3-hosted endpoint. */
  readonly defaultHostedAppUrl: string;
  /** Default nightly hosted web app URL. Empty string disables default T3-hosted endpoint. */
  readonly nightlyHostedAppUrl: string;
  /** Default hosted app hostname for universal links / associated domains. Empty string omits default host. */
  readonly hostedAppHost: string;
  /** Default relying party hostname for passkeys / associated domains. Empty string omits default host. */
  readonly relyingPartyHost: string;
}

export interface AppBrandingDmgWindow {
  readonly width: number;
  readonly height: number;
  readonly appIconX: number;
  readonly appIconY: number;
  readonly applicationsX: number;
  readonly applicationsY: number;
  readonly iconSize: number;
}

export interface AppBrandingDesktop {
  readonly appId: string;
  readonly devAppId: string;
  readonly productName: string;
  readonly nightlyProductName: string;
  readonly executableName: string;
  readonly artifactNamePrefix: string;
  readonly linuxDesktopEntryName: string;
  readonly linuxDevDesktopEntryName: string;
  readonly linuxStartupWmClass: string;
  readonly linuxMaintainer: string;
  readonly linuxSynopsis: string;
  readonly linuxDescription: string;
  readonly linuxMetainfoRelativePath: string;
  readonly linuxMetainfoId: string;
  readonly userDataDirName: string;
  readonly devUserDataDirName: string;
  readonly legacyUserDataDirName: string | null;
  readonly legacyDevUserDataDirName: string | null;
  readonly dmgWindow: AppBrandingDmgWindow;
  /** Repo-root-relative DMG background image (1x PNG or SVG) overriding upstream's SVG renderer. */
  readonly dmgBackgroundRelativePath?: string;
  /** Repo-root-relative DMG background image (@2x PNG). */
  readonly dmgBackground2xRelativePath?: string;
  /** Repo-root-relative nightly DMG background image. */
  readonly dmgBackgroundNightlyRelativePath?: string;
}

export interface AppBrandingMobile {
  readonly name: string;
  readonly devName: string;
  readonly previewName: string;
  readonly slug: string;
  readonly iosBundleIdentifier: string;
  readonly iosDevBundleIdentifier: string;
  readonly iosPreviewBundleIdentifier: string;
  readonly androidPackage: string;
  readonly androidDevPackage: string;
  readonly androidPreviewPackage: string;
  readonly scheme: string;
  readonly devScheme: string;
  readonly previewScheme: string;
  readonly appleTeamId: string | null;
  readonly expoOwner: string | null;
  readonly easProjectId: string | null;
  readonly updatesUrl: string | null;
  readonly defaultOtlpTracesUrl: string | null;
}

export interface AppBrandingWebAssets {
  readonly faviconIco: string;
  readonly favicon16Png: string;
  readonly favicon32Png: string;
  readonly appleTouchIconPng: string;
  readonly icon192Png: string;
  readonly icon512Png: string;
}

export interface AppBrandingDesktopAssets {
  readonly macIconPng: string;
  readonly linuxIconPng: string;
  readonly windowsIconIco: string;
  readonly macIconIcns?: string;
  readonly devMacIconPng?: string;
  readonly devLinuxIconPng?: string;
  readonly devWindowsIconIco?: string;
  readonly nightlyMacIconPng?: string;
  readonly nightlyLinuxIconPng?: string;
  readonly nightlyWindowsIconIco?: string;
}

export interface AppBrandingMobileAssets {
  readonly appIcon: string;
  readonly iosIcon: string;
  readonly devAppIcon?: string;
  readonly devIosIcon?: string;
  readonly previewAppIcon?: string;
  readonly previewIosIcon?: string;
  readonly androidAdaptiveForeground: string;
  readonly androidAdaptiveBackgroundColor: string;
  readonly androidAdaptiveBackgroundImage?: string;
  readonly androidMonochromeIcon: string;
  readonly androidNotificationIcon: string;
  readonly androidNotificationColor: string;
  readonly widgetMarkSvg: string;
}

export interface AppBrandingAssets {
  readonly web?: AppBrandingWebAssets;
  readonly desktop?: AppBrandingDesktopAssets;
  readonly mobile?: AppBrandingMobileAssets;
}

export interface AppBrandingAttribution {
  readonly label: string | Msg;
  readonly text: string | Msg;
}

export interface AppBrandingVectorRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly rx?: number;
  readonly fill: string;
  readonly darkFill?: string;
}

export interface AppBrandingVectorMark {
  readonly viewBox: string;
  readonly transform?: string;
  readonly rects: ReadonlyArray<AppBrandingVectorRect>;
  readonly wordmark?: {
    readonly viewBox: string;
    readonly transform?: string;
    readonly path: string;
  };
  readonly appIconUrl?: string;
}

export interface AppBranding {
  readonly baseName: string;
  readonly shortName: string;
  readonly connectName: string;
  readonly accountName: string;
  readonly urlScheme: string;
  readonly devUrlScheme: string;
  readonly defaultHomeDirName: string;
  readonly attribution?: AppBrandingAttribution;
  readonly vectorMark?: AppBrandingVectorMark;
  readonly urls: AppBrandingUrls;
  readonly desktop: AppBrandingDesktop;
  readonly mobile: AppBrandingMobile;
  readonly assets?: AppBrandingAssets;
}

export interface AppBrandingPatch {
  readonly baseName?: string;
  readonly shortName?: string;
  readonly connectName?: string;
  readonly accountName?: string;
  readonly urlScheme?: string;
  readonly devUrlScheme?: string;
  readonly defaultHomeDirName?: string;
  readonly attribution?: AppBrandingAttribution;
  readonly vectorMark?: AppBrandingVectorMark;
  readonly urls?: Partial<AppBrandingUrls>;
  readonly desktop?: Partial<AppBrandingDesktop>;
  readonly mobile?: Partial<AppBrandingMobile>;
  readonly assets?: AppBrandingAssets;
}

export const DEFAULT_APP_BRANDING: AppBranding = {
  baseName: "T3 Code",
  shortName: "T3 Code",
  connectName: "T3 Connect",
  accountName: "T3 Account",
  urlScheme: "t3code",
  devUrlScheme: "t3code-dev",
  defaultHomeDirName: ".t3",
  urls: {
    website: "https://t3.codes",
    desktopDownload: "https://t3.codes/download",
    mobileApp: "https://t3.codes/mobile",
    iosAppStore: "https://apps.apple.com/us/app/t3-code-remote-claude-more/id6787819824",
    androidPlayStore: "https://play.google.com/store/apps/details?id=com.t3tools.t3code",
    privacyPolicy: "https://t3.codes/privacy-policy",
    legal: "https://t3.codes/legal",
    termsOfService: "https://t3.codes/terms-of-service",
    securityPolicy: "https://t3.codes/security-policy",
    issueTracker: "https://github.com/pingdotgg/t3code/issues/new",
    repository: "https://github.com/pingdotgg/t3code",
    desktopReleaseRepository: "pingdotgg/t3code",
    modelManifest:
      "https://raw.githubusercontent.com/pingdotgg/t3code/main/apps/server/src/provider/model-manifest.json",
    npmPackageName: "t3",
    analyticsIngest: "https://ingest.t3.codes",
    defaultHostedAppUrl: "https://app.t3.codes",
    nightlyHostedAppUrl: "https://nightly.app.t3.codes",
    hostedAppHost: "app.t3.codes",
    relyingPartyHost: "clerk.t3.codes",
  },
  desktop: {
    appId: "com.t3tools.t3code",
    devAppId: "com.t3tools.t3code.dev",
    productName: "T3 Code (Beta)",
    nightlyProductName: "T3 Code (Nightly)",
    executableName: "t3code",
    artifactNamePrefix: "T3-Code",
    linuxDesktopEntryName: "com.t3tools.T3Code.desktop",
    linuxDevDesktopEntryName: "com.t3tools.T3Code.Development.desktop",
    linuxStartupWmClass: "com.t3tools.T3Code",
    linuxMaintainer: "T3 Tools <hello@t3.codes>",
    linuxSynopsis: "Desktop GUI for coding agents",
    linuxDescription:
      "T3 Code is an open-source desktop app for coding agents. Work with your existing agent subscriptions, review code changes, and run commands in your projects. Connect from desktop, web, or mobile to continue working remotely.",
    linuxMetainfoRelativePath: "apps/desktop/resources/linux/com.t3tools.t3code.metainfo.xml",
    linuxMetainfoId: "com.t3tools.t3code",
    userDataDirName: "t3code-v2",
    devUserDataDirName: "t3code-dev",
    legacyUserDataDirName: "T3 Code (Alpha)",
    legacyDevUserDataDirName: "T3 Code (Dev)",
    dmgWindow: {
      width: 640,
      height: 432,
      appIconX: 166,
      appIconY: 214,
      applicationsX: 474,
      applicationsY: 214,
      iconSize: 120,
    },
  },
  mobile: {
    name: "T3 Code",
    devName: "T3 Code Dev",
    previewName: "T3 Code Preview",
    slug: "t3-code",
    iosBundleIdentifier: "com.t3tools.t3code",
    iosDevBundleIdentifier: "com.t3tools.t3code.dev",
    iosPreviewBundleIdentifier: "com.t3tools.t3code.preview",
    androidPackage: "com.t3tools.t3code",
    androidDevPackage: "com.t3tools.t3code.dev",
    androidPreviewPackage: "com.t3tools.t3code.preview",
    scheme: "t3code",
    devScheme: "t3code-dev",
    previewScheme: "t3code-preview",
    appleTeamId: "ARK85ZXQ4Z",
    expoOwner: "pingdotgg",
    easProjectId: "d763fcb8-d37c-41ea-a773-b54a0ab4a454",
    updatesUrl: "https://u.expo.dev/d763fcb8-d37c-41ea-a773-b54a0ab4a454",
    defaultOtlpTracesUrl: "https://api.axiom.co/v1/traces",
  },
};

function mergeBranding(base: AppBranding, patch: AppBrandingPatch): AppBranding {
  const mergedAssets: AppBrandingAssets | undefined =
    base.assets !== undefined || patch.assets !== undefined
      ? {
          ...base.assets,
          ...patch.assets,
        }
      : undefined;

  return {
    baseName: patch.baseName ?? base.baseName,
    shortName: patch.shortName ?? base.shortName,
    connectName: patch.connectName ?? base.connectName,
    accountName: patch.accountName ?? base.accountName,
    urlScheme: patch.urlScheme ?? base.urlScheme,
    devUrlScheme: patch.devUrlScheme ?? base.devUrlScheme,
    defaultHomeDirName: patch.defaultHomeDirName ?? base.defaultHomeDirName,
    ...(patch.attribution !== undefined
      ? { attribution: patch.attribution }
      : base.attribution !== undefined
        ? { attribution: base.attribution }
        : {}),
    ...(patch.vectorMark !== undefined
      ? { vectorMark: patch.vectorMark }
      : base.vectorMark !== undefined
        ? { vectorMark: base.vectorMark }
        : {}),
    urls: {
      ...base.urls,
      ...patch.urls,
    },
    desktop: {
      ...base.desktop,
      ...patch.desktop,
    },
    mobile: {
      ...base.mobile,
      ...patch.mobile,
    },
    ...(mergedAssets !== undefined ? { assets: mergedAssets } : {}),
  };
}

let activePatch: AppBrandingPatch | null = null;
let currentBranding: AppBranding = DEFAULT_APP_BRANDING;
const listeners = new Set<() => void>();

function emitChange(): void {
  for (const listener of listeners) {
    listener();
  }
}

export function registerAppBranding(patch: AppBrandingPatch): () => void {
  activePatch = patch;
  currentBranding = mergeBranding(DEFAULT_APP_BRANDING, patch);
  emitChange();
  return () => {
    if (activePatch === patch) {
      activePatch = null;
      currentBranding = DEFAULT_APP_BRANDING;
      emitChange();
    }
  };
}

export function getAppBranding(): AppBranding {
  return currentBranding;
}

export function isCustomBrandingRegistered(): boolean {
  return activePatch !== null;
}

export function subscribeAppBranding(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function resetAppBrandingForTests(): void {
  activePatch = null;
  currentBranding = DEFAULT_APP_BRANDING;
  emitChange();
}

/**
 * Rewrites upstream product names (`T3 Connect`, `T3 Account`, `T3 Code`) in user-facing copy
 * when custom branding is registered. Returns the input unchanged under upstream defaults.
 * Preserves attribution text that intentionally mentions T3 Code or T3 Tools, Inc.
 */
export function applyBrandProductNames(
  text: string,
  branding: AppBranding = currentBranding,
): string {
  if (
    branding.baseName === DEFAULT_APP_BRANDING.baseName &&
    branding.connectName === DEFAULT_APP_BRANDING.connectName &&
    branding.accountName === DEFAULT_APP_BRANDING.accountName
  ) {
    return text;
  }
  if (!text.includes("T3 ")) return text;
  if (text.includes("T3 Tools, Inc.") || text.includes("unofficial fork")) {
    return text;
  }
  return text
    .replaceAll("T3 Connect", branding.connectName)
    .replaceAll("T3 Account", branding.accountName)
    .replaceAll("T3 Code", branding.baseName);
}

function rewriteTranslationValue(value: unknown, branding: AppBranding): unknown {
  if (typeof value === "string") {
    return applyBrandProductNames(value, branding);
  }
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const updated = rewriteTranslationValue(item, branding);
      if (updated !== item) changed = true;
      return updated;
    });
    return changed ? next : value;
  }
  if (value !== null && typeof value === "object") {
    let changed = false;
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      const updated = rewriteTranslationValue(entry, branding);
      if (updated !== entry) changed = true;
      result[key] = updated;
    }
    return changed ? result : value;
  }
  return value;
}

export function applyBrandToTranslationCatalog(
  catalog: Readonly<Record<string, unknown>>,
  branding: AppBranding = currentBranding,
): Readonly<Record<string, unknown>> {
  if (
    branding.baseName === DEFAULT_APP_BRANDING.baseName &&
    branding.connectName === DEFAULT_APP_BRANDING.connectName &&
    branding.accountName === DEFAULT_APP_BRANDING.accountName
  ) {
    return catalog;
  }
  return rewriteTranslationValue(catalog, branding) as Readonly<Record<string, unknown>>;
}
