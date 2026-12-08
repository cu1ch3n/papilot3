declare module "cross-spawn" {
  import type * as NodeChildProcess from "node:child_process";

  interface CrossSpawn {
    (
      command: string,
      args?: ReadonlyArray<string>,
      options?: NodeChildProcess.SpawnOptions,
    ): NodeChildProcess.ChildProcess;
    spawn: (
      command: string,
      args?: ReadonlyArray<string>,
      options?: NodeChildProcess.SpawnOptions,
    ) => NodeChildProcess.ChildProcess;
    sync: (
      command: string,
      args?: ReadonlyArray<string>,
      options?: NodeChildProcess.SpawnSyncOptions,
    ) => NodeChildProcess.SpawnSyncReturns<string | Buffer>;
  }

  const crossSpawn: CrossSpawn;
  export default crossSpawn;
}
