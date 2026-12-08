import { useGT, useMessages } from "gt-react";

import {
  readFeatureFlagOverride,
  resetFeatureFlag,
  setFeatureFlagEnabled,
  useFeatureFlag,
  useRegisteredFeatureFlags,
  type FeatureFlagDefinition,
  type FeatureFlagSettingsPlacement,
} from "../../extensions/featureFlags";
import { Switch } from "../ui/switch";
import { SettingResetButton, SettingsRow, SettingsSection } from "./settingsLayout";

export function extensionFeatureFlagSearchId(flagId: string): string {
  return `extension-feature-flag-${flagId}`;
}

function ExtensionFeatureFlagRow({ flag }: { readonly flag: FeatureFlagDefinition }) {
  const gt = useGT();
  const m = useMessages();
  const enabled = useFeatureFlag(flag.id);
  const override = readFeatureFlagOverride(flag.id);
  const label = m(flag.label);
  const description = flag.description ? m(flag.description) : undefined;

  return (
    <SettingsRow
      id={extensionFeatureFlagSearchId(flag.id)}
      title={label}
      devicePreference
      {...(description !== undefined ? { description } : {})}
      resetAction={
        override !== null && enabled !== flag.defaultEnabled ? (
          <SettingResetButton
            ariaLabel={gt`Reset ${{ setting: label }} to default`}
            onClick={() => resetFeatureFlag(flag.id)}
          />
        ) : null
      }
      control={
        <Switch
          checked={enabled}
          onCheckedChange={(checked) => setFeatureFlagEnabled(flag.id, Boolean(checked))}
          aria-label={label}
        />
      }
    />
  );
}

export function ExtensionFeatureFlagsSection({
  placement,
}: {
  readonly placement: FeatureFlagSettingsPlacement;
}) {
  const gt = useGT();
  const flags = useRegisteredFeatureFlags(placement);
  if (flags.length === 0) return null;

  return (
    <SettingsSection id={`extension-features-${placement}`} title={gt`Features`}>
      {flags.map((flag) => (
        <ExtensionFeatureFlagRow key={flag.id} flag={flag} />
      ))}
    </SettingsSection>
  );
}
