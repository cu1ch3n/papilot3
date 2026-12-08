// @effect-diagnostics nodeBuiltinImport:off -- Reads static GNOME extension template files in sync unit test.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";
import {
  DEFAULT_APP_BRANDING,
  getAppBranding,
  readAloudLockScreenMetadata,
  registerAppBranding,
  renderGnomeCaptureFeedback,
  renderGnomeCaptureService,
  renderGnomeExtensionMetadata,
  resolveGnomeCaptureClientNames,
  resolveMobileAppScheme,
  resourceMonitorExecutableName,
  type AppBrandingPatch,
} from "@t3tools/shared/branding";
import {
  macosManagedPreferencesPath,
  managedPolicyPath,
  windowsPolicyKey,
} from "@t3tools/shared/managedPolicyFile";
import { buildRemoteLaunchScript, buildRemoteT3RunnerScript } from "@t3tools/ssh/tunnel";

import { resolveLinuxProcessName } from "../bin.ts";
import {
  renderBootServicePlist,
  renderBootServiceTask,
  renderBootServiceUnit,
} from "../cloud/bootService.ts";
import { remoteDeviceScript } from "../device/sshDeviceScript.ts";
import { getDesktopRendererOrigins } from "../httpCors.ts";
import { macosProfile, windowsAdml, windowsAdmx } from "../policy/policyTemplates.ts";
import { deletionNotice } from "../../../../infra/relay/src/accounts/AccountEmails.ts";
import { stackRebaseCommitterEnv } from "../../../../packages/source-control-github/src/server/githubStackRebase.ts";
import { scanContentForIdentityTokens } from "../../../../papilot/scripts/check-identity.ts";
import {
  renderInstallPs1,
  renderInstallSh,
} from "../../../../papilot/scripts/generate-install-scripts.ts";

const SYNTHETIC_BRAND_PATCH: AppBrandingPatch = {
  baseName: "Quasar",
  shortName: "Quasar",
  organizationName: "Quasar Collective",
  connectName: "Quasar Connect",
  cliCommand: "quasar",
  envPrefix: "QUASAR_",
  serviceName: "quasar",
  urlScheme: "quasar",
  devUrlScheme: "quasar-dev",
  defaultHomeDirName: ".quasar",
  urls: {
    website: "https://quasar.example",
    desktopDownload: "https://quasar.example/download",
    privacyPolicy: null,
    termsOfService: null,
    securityReportUrl: "https://quasar.example/security/advisories/new",
    privacyContactUrl: "https://quasar.example/security/advisories/new",
    noreplyEmail: "noreply@quasar.example",
    relayUrl: "https://relay.quasar.example",
    stagingRelayUrl: "https://relay-staging.quasar.example",
    clerkPublishableKey: "pk_test_quasar_synthetic",
    clerkRelayJwtTemplate: "quasar-relay",
    defaultHostedAppUrl: "https://app.quasar.example",
    hostedAppHost: "app.quasar.example",
    relyingPartyHost: "quasar.example",
    repository: "https://github.com/acme/quasar",
    desktopReleaseRepository: "acme/quasar",
  },
  desktop: {
    appId: "io.acme.quasar",
    devAppId: "io.acme.quasar.dev",
    productName: "Quasar",
    nightlyProductName: "Quasar (Nightly)",
    executableName: "quasar",
    linuxDesktopEntryName: "io.acme.Quasar.desktop",
    linuxDevDesktopEntryName: "io.acme.Quasar.Development.desktop",
    linuxStartupWmClass: "io.acme.quasar",
    gnomeExtensionUuid: "snap-shot@quasar.example",
  },
  mobile: {
    name: "Quasar",
    devName: "Quasar (Dev)",
    previewName: "Quasar (Nightly)",
    scheme: "quasar",
    devScheme: "quasar-dev",
    previewScheme: "quasar-preview",
    iosBundleIdentifier: "io.acme.quasar.mobile",
    iosDevBundleIdentifier: "io.acme.quasar.mobile.dev",
    iosPreviewBundleIdentifier: "io.acme.quasar.mobile.preview",
    androidPackage: "io.acme.quasar.mobile",
    androidDevPackage: "io.acme.quasar.mobile.dev",
    androidPreviewPackage: "io.acme.quasar.mobile.preview",
  },
  managedPolicy: {
    macosAppSupportDirName: "Quasar",
    windowsProgramFilesDirName: "Quasar",
    linuxEtcDirName: "quasar",
    macosManagedPreferencesDomain: "io.acme.quasar",
    windowsRegistrySubkey: "SOFTWARE\\Policies\\Acme\\Quasar",
  },
};

describe("branding-as-source-of-truth under a synthetic brand", () => {
  it("emits zero upstream identity tokens across rendered units, SSH/device scripts, CORS, managed policy, mobile schemes, GNOME metadata, and installers", () => {
    const unregister = registerAppBranding(SYNTHETIC_BRAND_PATCH);
    try {
      const branding = getAppBranding();
      const plan = {
        baseDir: "/home/dev/.quasar",
        logPath: "/home/dev/.quasar/logs/boot-service.log",
        unitPath: "/home/dev/.config/systemd/user/quasar.service",
        installBinDir: "/home/dev/.local/bin",
        program: ["/home/dev/.quasar/bin/quasar", "service", "run"],
      };

      const systemdUnit = renderBootServiceUnit(plan);
      const launchdPlist = renderBootServicePlist(plan, {
        homeDir: "/Users/dev",
        environmentPath: "/usr/bin:/bin",
      });
      const windowsTask = renderBootServiceTask(plan, {
        userId: "S-1-5-21-1000",
        homeDir: "C:\\Users\\dev",
        conhostPath: "C:\\Windows\\System32\\conhost.exe",
      });

      const sshRunner = buildRemoteT3RunnerScript({
        archiveVersion: "1.2.3",
      });
      const sshLaunch = buildRemoteLaunchScript({
        archiveVersion: "1.2.3",
      });
      const deviceScript = remoteDeviceScript("host-1", "start");

      const corsOrigins = getDesktopRendererOrigins().join("\n");

      const policyPaths = [
        managedPolicyPath("darwin"),
        managedPolicyPath("win32"),
        managedPolicyPath("linux"),
        macosManagedPreferencesPath(),
        windowsPolicyKey(),
      ].join("\n");
      const admx = windowsAdmx();
      const adml = windowsAdml();
      const profileResult = macosProfile(
        {
          schemaVersion: 1,
          organization: "Acme Corp",
          limits: { connect: false },
        },
        {
          profile: "11111111-1111-1111-1111-111111111111",
          payload: "22222222-2222-2222-2222-222222222222",
        },
      );
      expect(profileResult._tag).toBe("Valid");
      const profileXml = profileResult._tag === "Valid" ? profileResult.profile : "";

      const mobileSchemes = [
        resolveMobileAppScheme("development"),
        resolveMobileAppScheme("preview"),
        resolveMobileAppScheme("production"),
      ];
      expect(mobileSchemes).toEqual(["quasar-dev", "quasar-preview", "quasar"]);

      const gnomeExtensionRoot = NodePath.resolve(
        import.meta.dirname,
        "../../../../apps/desktop/gnome-extension",
      );
      const gnomeMetadata = renderGnomeExtensionMetadata(
        JSON.stringify({
          uuid: DEFAULT_APP_BRANDING.desktop.gnomeExtensionUuid,
          name: "Old",
          description: "Old",
          "shell-version": ["50"],
          version: 3,
          url: DEFAULT_APP_BRANDING.urls.repository,
        }),
      );
      const gnomeClientNames = resolveGnomeCaptureClientNames();
      const gnomeCaptureService = renderGnomeCaptureService(
        NodeFS.readFileSync(NodePath.join(gnomeExtensionRoot, "captureService.js"), "utf8"),
      );
      const gnomeCaptureFeedback = renderGnomeCaptureFeedback(
        NodeFS.readFileSync(NodePath.join(gnomeExtensionRoot, "captureFeedback.js"), "utf8"),
      );

      const processName = resolveLinuxProcessName();
      const monitorLinux = resourceMonitorExecutableName("linux");
      const monitorWin = resourceMonitorExecutableName("win32");
      const rebaseCommitter = stackRebaseCommitterEnv();
      const lockScreen = readAloudLockScreenMetadata();
      const accountDeletionEmail = deletionNotice({
        from: "noreply@mail.quasar.example",
        to: "user@example.com",
      });

      const installSh = renderInstallSh(branding);
      const installPs1 = renderInstallPs1(branding);

      const artifacts: ReadonlyArray<readonly [string, string]> = [
        ["systemd.service", systemdUnit],
        ["launchd.plist", launchdPlist],
        ["windows-task.xml", windowsTask],
        ["ssh-runner.sh", sshRunner],
        ["ssh-launch.sh", sshLaunch],
        ["ssh-device.sh", deviceScript],
        ["cors-origins.txt", corsOrigins],
        ["managed-policy-paths.txt", policyPaths],
        ["windows.admx", admx],
        ["windows.adml", adml],
        ["macos.mobileconfig", profileXml],
        ["mobile-schemes.txt", mobileSchemes.map((scheme) => `${scheme}://app`).join("\n")],
        ["gnome-metadata.json", gnomeMetadata],
        ["gnome-captureService.js", gnomeCaptureService],
        ["gnome-captureFeedback.js", gnomeCaptureFeedback],
        ["process-and-monitor.txt", [processName, monitorLinux, monitorWin].join("\n")],
        [
          "stack-rebase-and-read-aloud.json",
          JSON.stringify({ rebaseCommitter, lockScreen }, null, 2),
        ],
        ["account-deletion-email.txt", accountDeletionEmail.text],
        ["account-deletion-email.html", accountDeletionEmail.html],
        ["install.sh", installSh],
        ["install.ps1", installPs1],
      ];

      for (const [name, content] of artifacts) {
        const hits = scanContentForIdentityTokens(name, content);
        expect(hits, `Upstream identity token leaked into ${name}`).toEqual([]);
      }

      expect(gnomeClientNames).toEqual([
        "io.acme.Quasar.SnapShot",
        "io.acme.Quasar.Development.SnapShot",
      ]);
      expect(gnomeCaptureService).toContain('"io.acme.Quasar.SnapShot"');
      expect(gnomeCaptureService).toContain("Only Quasar may request a snapshot.");
      expect(gnomeCaptureFeedback).toContain("Quasar's window is not available for activation.");
      expect(processName).toBe("quasar");
      expect(monitorLinux).toBe("quasar-resource-monitor");
      expect(monitorWin).toBe("quasar-resource-monitor.exe");
      expect(rebaseCommitter.GIT_CONFIG_VALUE_1).toBe("Quasar");
      expect(rebaseCommitter.GIT_CONFIG_VALUE_2).toBe("noreply@quasar.example");
      expect(lockScreen).toEqual({ title: "Quasar", artist: "Read aloud" });
      expect(accountDeletionEmail.from.name).toBe("Quasar");
      expect(accountDeletionEmail.replyTo).toBeUndefined();
      expect(accountDeletionEmail.text).toContain(".quasar");
      expect(accountDeletionEmail.html).toContain(".quasar");
      expect(accountDeletionEmail.text).toContain("Quasar Collective");
      expect(accountDeletionEmail.html).toContain("Quasar Collective");

      expect(systemdUnit).toContain("Description=Quasar server");
      expect(systemdUnit).toContain("quasar.service");
      expect(launchdPlist).toContain("io.acme.quasar.service");
      expect(windowsTask).toContain("Quasar server");
      expect(sshRunner).toContain("quasar");
      expect(sshLaunch).toContain("run-quasar.sh");
      expect(sshLaunch).toContain(".quasar");
      expect(deviceScript).toContain(".quasar");
      expect(corsOrigins).toBe("quasar://app\nquasar-dev://app");
      expect(policyPaths).toContain("/Library/Application Support/Quasar/policy.json");
      expect(policyPaths).toContain("C:\\Program Files\\Quasar\\policy.json");
      expect(policyPaths).toContain("/etc/quasar/policy.json");
      expect(policyPaths).toContain("/Library/Managed Preferences/io.acme.quasar.plist");
      expect(policyPaths).toContain("HKLM\\SOFTWARE\\Policies\\Acme\\Quasar");
      expect(admx).toContain('namespace="Acme.Policies.Quasar"');
      expect(adml).toContain("Quasar with managed policy support");
      expect(profileXml).toContain("<string>io.acme.quasar</string>");
      expect(gnomeMetadata).toContain('"uuid": "snap-shot@quasar.example"');
      expect(gnomeMetadata).toContain('"url": "https://github.com/acme/quasar"');
      expect(installSh).toContain("acme/quasar");
      expect(installSh).toContain(".quasar");
      expect(installPs1).toContain("acme/quasar");
      expect(installPs1).toContain(".quasar");
    } finally {
      unregister();
    }
  });
});
