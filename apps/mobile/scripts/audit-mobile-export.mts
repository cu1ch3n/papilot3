#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off - CLI wrapper around mobile export and EAS build license audits.
import * as NodePath from "node:path";
import {
  auditMobileBuildSourceMap,
  auditShippedArtifactDir,
} from "../../../scripts/lib/third-party-licenses.ts";
import { buildSourceMapUpload } from "./sourcemap-upload.mts";

const mobileDir = NodePath.resolve(import.meta.dirname, "..");
const repoRoot = NodePath.resolve(mobileDir, "../..");
const args = process.argv.slice(2);

const parsePlatformFlag = (argv: ReadonlyArray<string>): "ios" | "android" | undefined => {
  const idx = argv.indexOf("--platform");
  const raw = idx !== -1 ? argv[idx + 1] : undefined;
  return raw === "ios" || raw === "android" ? raw : undefined;
};

if (args.includes("--eas-build")) {
  const upload = buildSourceMapUpload(process.env, mobileDir);
  const envPlatform = process.env.EAS_BUILD_PLATFORM;
  const platform =
    envPlatform === "ios" || envPlatform === "android" ? envPlatform : parsePlatformFlag(args);
  const { auditedPackages } = await auditMobileBuildSourceMap({
    mapPath: upload.path,
    repoRoot,
    mobileProjectDir: mobileDir,
    ...(platform ? { platform } : {}),
  });
  console.log(
    `[mobile] EAS build license audit passed for ${upload.path} (${auditedPackages} packages audited)`,
  );
} else {
  const positional = args.filter(
    (arg, idx) => arg !== "--platform" && args[idx - 1] !== "--platform",
  );
  const exportDir = NodePath.resolve(process.cwd(), positional[0] ?? "dist");
  const platform = parsePlatformFlag(args);
  await auditShippedArtifactDir({
    artifactDir: exportDir,
    bundle: "mobile",
    repoRoot,
    mobileProjectDir: mobileDir,
    ...(platform ? { platform } : {}),
  });
  console.log(`[mobile] License audit passed for ${exportDir}`);
}
