export type ExtensionTranslationCatalog = Readonly<Record<string, unknown>>;
export type ExtensionTranslationLoader = (locale: string) => Promise<ExtensionTranslationCatalog>;

const loaders = new Set<ExtensionTranslationLoader>();

export function registerExtensionTranslationLoader(loader: ExtensionTranslationLoader): () => void {
  loaders.add(loader);
  return () => {
    loaders.delete(loader);
  };
}

export async function loadExtensionTranslations(
  locale: string,
): Promise<ExtensionTranslationCatalog> {
  if (loaders.size === 0) return {};
  const catalogs = await Promise.all(
    Array.from(loaders, (loader) => loader(locale).catch(() => ({}))),
  );
  return Object.assign({}, ...catalogs) as ExtensionTranslationCatalog;
}

export function resetExtensionTranslationLoadersForTests(): void {
  loaders.clear();
}
