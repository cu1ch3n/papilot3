import { loadExtensionTranslations } from "@t3tools/client-runtime/extension-translations";
import { initializeGT } from "gt-react";

import { DEFAULT_LOCALE, SUPPORTED_LOCALES } from "./locales";

// English is the source text, so it never loads a chunk.
async function loadTranslations(locale: string): Promise<unknown> {
  if (locale === DEFAULT_LOCALE) return {};
  const [module, extensionCatalog] = await Promise.all([
    import(`./translations/${locale}.json`) as Promise<{
      default: Readonly<Record<string, unknown>>;
    }>,
    loadExtensionTranslations(locale),
  ]);
  return { ...module.default, ...extensionCatalog };
}

/** Sets up GT's singletons. `<I18nProvider>` names the locale and GT loads its catalog. */
export function initializeI18n(): void {
  initializeGT({
    defaultLocale: DEFAULT_LOCALE,
    locales: [...SUPPORTED_LOCALES],
    loadTranslations,
  });
}
