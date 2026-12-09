export type ServerWorkerSubcommandHandler = (args: ReadonlyArray<string>) => Promise<void>;

export type ServerWorkerSubcommandLoader = () => Promise<ServerWorkerSubcommandHandler>;

const registeredSubcommands = new Map<string, ServerWorkerSubcommandLoader>();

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

export function resetServerWorkerSubcommandsForTests(): void {
  registeredSubcommands.clear();
}
