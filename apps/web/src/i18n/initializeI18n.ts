import { loadExtensionTranslations } from "@t3tools/client-runtime/extension-translations";
import {
  applyBrandToTranslationCatalog,
  isCustomBrandingRegistered,
} from "@t3tools/shared/branding";
import { initializeGT } from "gt-react";

import { DEFAULT_LOCALE, SUPPORTED_LOCALES } from "./locales";

// BCP 47 private-use language code (`qaa`–`qtz`) lets GT load branded English overrides
// when a custom brand is registered, while unmatched keys fall back to the English source text.
const CUSTOM_BRANDING_DEFAULT_LOCALE = "qaa";

async function loadTranslations(locale: string): Promise<unknown> {
  if (locale === DEFAULT_LOCALE) {
    if (!isCustomBrandingRegistered()) return {};
    const [module, extensionCatalog] = await Promise.all([
      import("./translations/en.json") as Promise<{
        default: Readonly<Record<string, unknown>>;
      }>,
      loadExtensionTranslations(locale),
    ]);
    return { ...applyBrandToTranslationCatalog(module.default), ...extensionCatalog };
  }
  const [module, extensionCatalog] = await Promise.all([
    import(`./translations/${locale}.json`) as Promise<{
      default: Readonly<Record<string, unknown>>;
    }>,
    loadExtensionTranslations(locale),
  ]);
  return { ...applyBrandToTranslationCatalog(module.default), ...extensionCatalog };
}

/** Sets up GT's singletons. `<I18nProvider>` names the locale and GT loads its catalog. */
export function initializeI18n(): void {
  initializeGT({
    defaultLocale: isCustomBrandingRegistered() ? CUSTOM_BRANDING_DEFAULT_LOCALE : DEFAULT_LOCALE,
    locales: [...SUPPORTED_LOCALES],
    loadTranslations,
  });
}
