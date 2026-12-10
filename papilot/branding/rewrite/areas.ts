/**
 * Upstream areas whose source is main's bytes: this plugin brands their build output, so the
 * codemod skips them and the identity check reads their release outputs instead of their source.
 * Globs are repo-relative; `{a,b}` alternates.
 */
export const BUILD_BRANDED_AREAS: ReadonlyArray<string> = [
  "apps/web/**",
  "apps/server/**",
  "apps/desktop/**",
  "packages/**",
  "scripts/**",
  "evals/**",
  ".agents/**",
  ".cursor/**",
  ".macroscope/**",
  "oxlint-plugin-t3code/**",
  "AGENTS.md",
  "CONTRIBUTING.md",
  "package.json",
  "t3.json",
  "vite.config.ts",
  ".task-cache.json",
  // Mobile modules that compare a `packages/` literal; Metro and Nitro brand both sides alike.
  "apps/mobile/src/features/threads/{ThreadFeed,ThreadQueueControl}.tsx",
  "apps/mobile-nitro/src/features/thread/{QueueSheet,Timeline}.tsx",
];

/** Papilot-generated install scripts and the mobile tooling, which moves with the mobile apps. */
export const BUILD_BRANDED_AREAS_EXCEPT =
  "scripts/{install.ps1,install.sh,install.test.ts,mobile-**}";
