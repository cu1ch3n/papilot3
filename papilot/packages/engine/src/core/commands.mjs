import * as NodeChildProcess from "node:child_process";
import crossSpawn from "cross-spawn";
import { commandSpec } from "./platform.mjs";

export function spawn(command, args = [], options = {}) {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Plain Node process wrapper runs outside the Effect runtime.
  if (process.platform !== "win32") return NodeChildProcess.spawn(command, args, options);
  const spec = commandSpec(command, args, options.env);
  return crossSpawn(spec.command, spec.args, { windowsHide: true, ...options });
}

export function spawnSync(command, args = [], options = {}) {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Plain Node process wrapper runs outside the Effect runtime.
  if (process.platform !== "win32") return NodeChildProcess.spawnSync(command, args, options);
  const spec = commandSpec(command, args, options.env);
  return crossSpawn.sync(spec.command, spec.args, { windowsHide: true, ...options });
}
