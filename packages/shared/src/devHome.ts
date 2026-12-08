/** Worktrees use isolated .t3 state; ambient PAPILOT_HOME could otherwise select the live userdata database. */

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { getAppBranding } from "./branding.ts";
import * as HostProcess from "./HostProcess.ts";

/**
 * Resolves the deepest existing ancestor via `fs.realPath` and re-attaches any
 * non-existent suffix so symlinked aliases (or macOS `/var` -> `/private/var`)
 * canonicalize identically even before leaf directories are created.
 */
export const resolveCanonicalPath = Effect.fn("devHome.resolveCanonicalPath")(function* (
  targetPath: string,
): Effect.fn.Return<string, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let current = path.resolve(targetPath);
  const tail: Array<string> = [];
  for (;;) {
    const resolved = yield* fs.realPath(current).pipe(Effect.option);
    if (Option.isSome(resolved)) {
      return tail.length === 0 ? resolved.value : path.join(resolved.value, ...tail.reverse());
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return path.resolve(targetPath);
    }
    tail.push(path.basename(current));
    current = parent;
  }
});

/** Resolves the branded shared live home directory (`~/<defaultHomeDirName>`). */
export const resolveDefaultSharedHome = Effect.fn("devHome.resolveDefaultSharedHome")(function* (
  sharedHomeOverride?: string,
): Effect.fn.Return<string, never, Path.Path> {
  const path = yield* Path.Path;
  if (sharedHomeOverride !== undefined) {
    return path.resolve(sharedHomeOverride);
  }
  return path.join(yield* HostProcess.HomeDirectory, getAppBranding().defaultHomeDirName);
});

export const isSameCanonicalPath = Effect.fn("devHome.isSameCanonicalPath")(function* (
  left: string,
  right: string,
): Effect.fn.Return<boolean, never, FileSystem.FileSystem | Path.Path> {
  const platform = yield* HostProcess.Platform;
  const [resolvedLeft, resolvedRight] = yield* Effect.all([
    resolveCanonicalPath(left),
    resolveCanonicalPath(right),
  ]);
  // macOS defaults to case-insensitive APFS; folding conservatively treats case-differing
  // paths as equivalent even on case-sensitive APFS volumes so a guard errs toward refusal.
  return platform === "linux"
    ? resolvedLeft === resolvedRight
    : resolvedLeft.toLowerCase() === resolvedRight.toLowerCase();
});

/** Returns true when `candidateBaseDir` resolves to the branded live shared home. */
export const isLiveSharedHome = Effect.fn("devHome.isLiveSharedHome")(function* (
  candidateBaseDir: string,
  sharedHomeOverride?: string,
): Effect.fn.Return<boolean, never, FileSystem.FileSystem | Path.Path> {
  const sharedHome = yield* resolveDefaultSharedHome(sharedHomeOverride);
  return yield* isSameCanonicalPath(candidateBaseDir, sharedHome);
});

// Match worktrees/<name>; bare repos and GIT_COMMON_DIR need not use a directory named .git.
const pointsAtLinkedWorktree = (gitFileContents: string, path: Path.Path): boolean => {
  const gitdir = gitFileContents
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.startsWith("gitdir:"))
    ?.slice("gitdir:".length)
    .trim();
  if (gitdir === undefined || gitdir.length === 0) {
    return false;
  }
  const segments = path
    .normalize(gitdir.replaceAll("\\", "/"))
    .split(/[/\\]/)
    .filter((segment) => segment.length > 0);
  return segments.length >= 3 && segments.at(-2) === "worktrees";
};

export const resolveGitWorktreePath = Effect.fn("devHome.resolveGitWorktreePath")(function* (
  cwd: string,
): Effect.fn.Return<string | undefined, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  let directory = path.resolve(cwd);
  for (;;) {
    const gitPath = path.join(directory, ".git");
    const info = yield* fileSystem.stat(gitPath).pipe(Effect.option);
    if (Option.isSome(info)) {
      if (info.value.type !== "File") {
        return undefined;
      }
      const contents = yield* fileSystem
        .readFileString(gitPath)
        .pipe(Effect.orElseSucceed(() => ""));
      return pointsAtLinkedWorktree(contents, path) ? directory : undefined;
    }
    const parent = path.dirname(directory);
    if (parent === directory) {
      return undefined;
    }
    directory = parent;
  }
});

/**
 * Deliberately does not require the directory to exist yet: falling back
 * because it is missing would send callers at the shared home.
 */
export const resolveWorktreeT3Home = Effect.fn("devHome.resolveWorktreeT3Home")(function* (
  cwd: string,
): Effect.fn.Return<string | undefined, never, FileSystem.FileSystem | Path.Path> {
  const worktreePath = yield* resolveGitWorktreePath(cwd);
  if (worktreePath === undefined) {
    return undefined;
  }
  const path = yield* Path.Path;
  return path.join(worktreePath, ".t3");
});
