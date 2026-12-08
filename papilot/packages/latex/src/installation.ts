import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type {
  LatexInstallation,
  SystemRequirementCheck,
  SystemRequirements,
} from "@papilot/contracts";

export type CommandProbe = (
  file: string,
  args: string[],
  env: NodeJS.ProcessEnv,
) => Promise<string | null>;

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

const runCommandProbe: CommandProbe = (file, args, env) =>
  new Promise((resolve) => {
    const child = NodeChildProcess.execFile(
      file,
      args,
      {
        env,
        cwd: NodeOS.homedir(),
        windowsHide: true,
        timeout: 5_000,
        killSignal: "SIGKILL",
        maxBuffer: 128 * 1024,
      },
      (error, stdout) => {
        resolve(error ? null : stdout.trim());
      },
    );
    child.stdin?.end();
  });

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

function texDirectories(env: NodeJS.ProcessEnv): string[] {
  const home = env.HOME || NodeOS.homedir();
  const localAppData = env.LOCALAPPDATA || NodePath.join(home, "AppData", "Local");
  const programFiles = env.ProgramFiles || "C:\\Program Files";
  const programFilesX86 = env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
  return [
    NodePath.join(programFiles, "MiKTeX", "bin", "x64"),
    NodePath.join(programFilesX86, "MiKTeX", "bin"),
    NodePath.join(localAppData, "Programs", "MiKTeX", "bin", "x64"),
    NodePath.join(programFiles, "texlive"),
  ];
}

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

export async function detectPhitex(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = defaultPlatform(),
  probe: CommandProbe = runCommandProbe,
): Promise<string | null> {
  const file = findExecutable("phitex", env, platform);
  const banner = file ? await probe(file, ["--version"], env) : null;
  return banner?.match(/^phitex (\S+)/m)?.[1] ?? null;
}

export async function detectLatex(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = defaultPlatform(),
  probe: CommandProbe = runCommandProbe,
): Promise<LatexInstallation | null> {
  const suffix = platform === "win32" ? ".exe" : "";
  const extraDirs = platform === "win32" ? texDirectories(env) : [];
  let found = false;
  for (const engine of ["pdflatex", "xelatex", "lualatex"]) {
    const file = findExecutable(engine, env, platform, extraDirs);
    if (!file) continue;
    found = true;
    const banner = await probe(file, ["--version"], env);
    if (!banner) continue;
    const texlive = banner.match(/\bTeX Live (\d{4})\b/i);
    const miktex = banner.match(/\bMiKTeX[ \t]+([\d.]+)/i);
    let distribution: LatexInstallation["distribution"] = texlive
      ? "TeX Live"
      : /\bMiKTeX\b/i.test(banner)
        ? "MiKTeX"
        : null;
    const resolved = NodeFS.realpathSync(file);
    const root = await probe(
      NodePath.join(NodePath.dirname(file), `kpsewhich${suffix}`),
      ["-var-value=TEXMFROOT"],
      env,
    );
    const location =
      root && NodePath.isAbsolute(root) && !/[\r\n]/.test(root) ? root : NodePath.dirname(resolved);
    if (platform === "darwin" && texlive) {
      const receipt = await probe("/usr/sbin/pkgutil", ["--file-info", resolved], env);
      const ids = [...(receipt || "").matchAll(/^pkgid:\s*(\S+)/gm)].map((match) => match[1] ?? "");
      if (ids.some((id) => /^org\.tug\.mactex\.basictex\d*$/i.test(id))) distribution = "BasicTeX";
      else if (ids.some((id) => /^org\.tug\.mactex\.texlive\d*$/i.test(id))) {
        distribution = "MacTeX";
      }
    }
    return {
      distribution,
      version: texlive?.[1] || miktex?.[1] || null,
      path: location,
    };
  }
  if (found) throw new Error("Could not read the LaTeX installation.");
  return null;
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
