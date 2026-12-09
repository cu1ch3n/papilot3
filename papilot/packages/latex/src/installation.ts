import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { SystemRequirementCheck, SystemRequirements } from "@papilot/contracts";

export type ToolProbe = (
  file: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeout: number,
) => Promise<boolean | "timeout">;

const defaultPlatform = (): NodeJS.Platform => {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Pure non-Effect package; platform is injectable via parameter.
  return process.platform;
};

export const probeRequiredTool: ToolProbe = (file, args, env, timeout) =>
  new Promise((resolve) => {
    const child = NodeChildProcess.execFile(
      file,
      args,
      {
        env,
        cwd: NodeOS.homedir(),
        windowsHide: true,
        timeout,
        killSignal: "SIGKILL",
        maxBuffer: 128 * 1024,
      },
      (error) => {
        resolve(
          error?.killed && error.signal === "SIGKILL" && error.code == null ? "timeout" : !error,
        );
      },
    );
    child.stdin?.end();
  });

function findExecutable(
  name: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  extraDirs: readonly string[] = [],
): string | undefined {
  const pathKey =
    platform === "win32"
      ? Object.keys(env)
          .sort()
          .find((key) => key.toLowerCase() === "path") || "PATH"
      : "PATH";
  const extensions =
    platform === "win32" ? ["", ...(env.PATHEXT || ".EXE;.CMD;.BAT;.COM").split(";")] : [""];
  const directories = [
    ...(env[pathKey] || "")
      .split(platform === "win32" ? ";" : NodePath.delimiter)
      .filter(Boolean)
      .map((dir) => (platform === "win32" ? dir.replace(/^"|"$/g, "") : dir)),
    ...extraDirs,
  ];
  return directories
    .flatMap((directory) =>
      extensions.map((extension) => NodePath.resolve(directory, name + extension)),
    )
    .find((candidate) => {
      try {
        NodeFS.accessSync(
          candidate,
          platform === "win32" ? NodeFS.constants.F_OK : NodeFS.constants.X_OK,
        );
        return NodeFS.statSync(candidate).isFile();
      } catch {
        return false;
      }
    });
}

export function whichExecutable(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = defaultPlatform(),
): string | null {
  return findExecutable(name, env, platform) ?? null;
}

type CheckResult = Omit<SystemRequirementCheck, "id">;

export async function checkSystemRequirements(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = defaultPlatform(),
  probe: ToolProbe = probeRequiredTool,
): Promise<SystemRequirements> {
  async function run(file: string, args: string[]): Promise<CheckResult> {
    let result = await probe(file, args, env, 5_000);
    if (result === "timeout") result = await probe(file, args, env, 10_000);
    return result === true
      ? { ok: true }
      : { ok: false, failureReason: result === "timeout" ? "timeout" : "failed" };
  }
  async function available(name: string, args = ["--version"]): Promise<CheckResult> {
    const file = findExecutable(name, env, platform);
    if (!file) return { ok: false };
    if (platform === "darwin" && file === "/usr/bin/git") {
      const developerTools = await run("/usr/bin/xcode-select", ["-p"]);
      if (!developerTools.ok) {
        return developerTools.failureReason === "timeout" ? developerTools : { ok: false };
      }
    }
    return run(file, args);
  }
  const [git, latexmk, synctex, ...engines] = await Promise.all([
    available("git"),
    available("latexmk", ["-v"]),
    available("synctex"),
    ...["pdflatex", "xelatex", "lualatex"].map((name) => available(name)),
  ]);
  const engine = engines.find((result) => result.ok) ||
    engines.find((result) => result.failureReason === "timeout") ||
    engines.find((result) => result.failureReason) || { ok: false };
  return {
    platform,
    checks: [
      { id: "git", ...git },
      { id: "latexmk", ...latexmk },
      { id: "synctex", ...synctex },
      { id: "tex-engine", ...engine },
    ],
  };
}
