#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off - CLI wrapper around mobile export license audit.
import * as NodePath from "node:path";
import { auditShippedArtifactDir } from "../../../scripts/lib/third-party-licenses.ts";

const mobileDir = NodePath.resolve(import.meta.dirname, "..");
const repoRoot = NodePath.resolve(mobileDir, "../..");
const exportDir = NodePath.resolve(process.cwd(), process.argv[2] ?? "dist");

await auditShippedArtifactDir({
  artifactDir: exportDir,
  bundle: "mobile",
  repoRoot,
  mobileProjectDir: mobileDir,
});
console.log(`[mobile] License audit passed for ${exportDir}`);
