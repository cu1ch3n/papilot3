#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off - CLI wrapper around mobile export and EAS build license audits.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import {
  auditMobileBuildSourceMap,
  auditMobileNativeModulesOnly,
  auditShippedArtifactDir,
  verifyMobileBundleAuditManifest,
  writeMobileBundleAuditManifest,
} from "../../../scripts/lib/third-party-licenses.ts";
import { buildSourceMapUpload } from "./sourcemap-upload.mts";

interface EasBuildProfile {
  readonly extends?: string;
  readonly developmentClient?: boolean;
  readonly env?: Readonly<Record<string, string>>;
}

interface EasConfigFile {
  readonly build?: Readonly<Record<string, EasBuildProfile>>;
}

export function resolveEasBuildProfileConfig(
  easConfig: EasConfigFile,
  profileName: string | undefined,
): {
  readonly developmentClient: boolean;
  readonly env: Readonly<Record<string, string>>;
} {
  const buildProfiles = easConfig.build ?? {};
  if (!profileName || !(profileName in buildProfiles)) {
    return { developmentClient: false, env: {} };
  }
  const chain: EasBuildProfile[] = [];
  const visited = new Set<string>();
  let currentName: string | undefined = profileName;
  while (currentName && !visited.has(currentName)) {
    visited.add(currentName);
    const profile: EasBuildProfile | undefined = buildProfiles[currentName];
    if (!profile) break;
    chain.unshift(profile);
    currentName = typeof profile.extends === "string" ? profile.extends : undefined;
  }
  let developmentClient = false;
  const env: Record<string, string> = {};
  for (const profile of chain) {
    if (typeof profile.developmentClient === "boolean") {
      developmentClient = profile.developmentClient;
    }
    if (profile.env) {
      Object.assign(env, profile.env);
    }
  }
  return { developmentClient, env };
}

export function shouldAuditEasEmbeddedBundle(
  easConfig: EasConfigFile,
  profileName: string | undefined,
): boolean {
  return !resolveEasBuildProfileConfig(easConfig, profileName).developmentClient;
}

const parseFlagValue = (argv: ReadonlyArray<string>, flag: string): string | undefined => {
  const idx = argv.indexOf(flag);
  return idx !== -1 ? argv[idx + 1] : undefined;
};

const parsePlatformFlag = (argv: ReadonlyArray<string>): "ios" | "android" | undefined => {
  const raw = parseFlagValue(argv, "--platform");
  return raw === "ios" || raw === "android" ? raw : undefined;
};

async function runCli(argv: ReadonlyArray<string>): Promise<void> {
  const mobileDir = NodePath.resolve(import.meta.dirname, "..");
  const repoRoot = NodePath.resolve(mobileDir, "../..");

  if (argv.includes("--eas-build")) {
    const easConfigPath = NodePath.join(mobileDir, "eas.json");
    const easConfig = NodeFS.existsSync(easConfigPath)
      ? (JSON.parse(NodeFS.readFileSync(easConfigPath, "utf8")) as EasConfigFile)
      : {};
    const profileName = process.env.EAS_BUILD_PROFILE?.trim() || undefined;
    const envPlatform = process.env.EAS_BUILD_PLATFORM;
    const platform =
      envPlatform === "ios" || envPlatform === "android" ? envPlatform : parsePlatformFlag(argv);

    if (!shouldAuditEasEmbeddedBundle(easConfig, profileName)) {
      const { auditedPackages } = await auditMobileNativeModulesOnly({
        repoRoot,
        mobileProjectDir: mobileDir,
        ...(platform ? { platform } : {}),
      });
      console.log(
        `[mobile] EAS dev-client native license audit passed for profile "${profileName}" (${auditedPackages} native packages audited)`,
      );
      return;
    }

    const upload = buildSourceMapUpload(process.env, mobileDir);
    const companionBundle = upload.path.endsWith(".map")
      ? upload.path.slice(0, -".map".length)
      : undefined;
    const { auditedPackages, mapSha256, debugId } = await auditMobileBuildSourceMap({
      mapPath: upload.path,
      ...(companionBundle && NodeFS.existsSync(companionBundle)
        ? { bundlePath: companionBundle }
        : {}),
      repoRoot,
      mobileProjectDir: mobileDir,
      ...(platform ? { platform } : {}),
    });
    console.log(
      `[mobile] EAS build license audit passed for ${upload.path} (${auditedPackages} packages, map sha256=${mapSha256.slice(0, 12)}, debugId=${debugId ?? "none"})`,
    );
    return;
  }

  const verifyManifestPath = parseFlagValue(argv, "--verify-manifest");
  const writeManifestPath = parseFlagValue(argv, "--write-manifest");
  const flagsWithValues = new Set(["--platform", "--write-manifest", "--verify-manifest"]);
  const positional = argv.filter(
    (arg, idx) => !flagsWithValues.has(arg) && !flagsWithValues.has(argv[idx - 1] ?? ""),
  );
  const exportDir = NodePath.resolve(process.cwd(), positional[0] ?? "dist");

  if (verifyManifestPath) {
    const manifest = await verifyMobileBundleAuditManifest({
      manifestPath: NodePath.resolve(process.cwd(), verifyManifestPath),
      exportDir,
    });
    console.log(
      `[mobile] Verified ${manifest.bundles.length} audited bundle+map pair(s) against ${verifyManifestPath}`,
    );
    return;
  }

  const platform = parsePlatformFlag(argv);
  const result = await auditShippedArtifactDir({
    artifactDir: exportDir,
    bundle: "mobile",
    repoRoot,
    mobileProjectDir: mobileDir,
    ...(platform ? { platform } : {}),
  });
  if (writeManifestPath && result.bundlePairs) {
    const manifestAbs = NodePath.resolve(process.cwd(), writeManifestPath);
    await writeMobileBundleAuditManifest(manifestAbs, {
      schemaVersion: 1,
      platform: platform ?? "all",
      bundles: result.bundlePairs,
    });
  }
  console.log(`[mobile] License audit passed for ${exportDir}`);
}

const isEntrypoint = (() => {
  if (!process.argv[1]) return false;
  try {
    return (
      NodeFS.realpathSync(NodePath.resolve(process.argv[1])) ===
      NodeFS.realpathSync(NodeURL.fileURLToPath(import.meta.url))
    );
  } catch {
    return NodePath.resolve(process.argv[1]) === NodeURL.fileURLToPath(import.meta.url);
  }
})();

if (isEntrypoint) {
  await runCli(process.argv.slice(2));
}
