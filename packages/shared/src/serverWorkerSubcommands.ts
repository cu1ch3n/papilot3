export type ServerWorkerSubcommandHandler = (args: ReadonlyArray<string>) => Promise<void>;

export type ServerWorkerSubcommandLoader = () => Promise<ServerWorkerSubcommandHandler>;

export interface ServerRuntimeAsset {
  readonly fileName: string;
  readonly sourcePath: string;
}

const registeredSubcommands = new Map<string, ServerWorkerSubcommandLoader>();
const registeredRuntimeAssets = new Map<string, ServerRuntimeAsset>();

export function registerServerWorkerSubcommand(
  command: string,
  loader: ServerWorkerSubcommandLoader,
): () => void {
  registeredSubcommands.set(command, loader);
  return () => {
    if (registeredSubcommands.get(command) === loader) {
      registeredSubcommands.delete(command);
    }
  };
}

export async function runRegisteredServerWorkerSubcommand(
  command: string | undefined,
  args: ReadonlyArray<string>,
): Promise<boolean> {
  if (command === undefined) return false;
  const loader = registeredSubcommands.get(command);
  if (loader === undefined) return false;
  const handler = await loader();
  await handler(args);
  return true;
}

export function registerServerRuntimeAsset(asset: ServerRuntimeAsset): () => void {
  registeredRuntimeAssets.set(asset.fileName, asset);
  return () => {
    if (registeredRuntimeAssets.get(asset.fileName) === asset) {
      registeredRuntimeAssets.delete(asset.fileName);
    }
  };
}

export function getServerRuntimeAssets(): ReadonlyArray<ServerRuntimeAsset> {
  return [...registeredRuntimeAssets.values()];
}

export function resetServerWorkerSubcommandsForTests(): void {
  registeredSubcommands.clear();
  registeredRuntimeAssets.clear();
}
