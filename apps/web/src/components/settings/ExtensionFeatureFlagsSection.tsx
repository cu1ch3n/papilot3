import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  AuthSettingsWriteScope,
  EnvironmentAuthorizationError,
  type EnvironmentId,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { msg, useGT, useMessages } from "gt-react";

import {
  resolveFeatureFlagAcrossSettings,
  resolveFeatureFlagEnabled,
  resolveFeatureFlagOverride,
  useRegisteredFeatureFlags,
  type FeatureFlagDefinition,
  type FeatureFlagSettingsPlacement,
} from "../../extensions/featureFlags";
import { PRIMARY_SETTINGS_UNAVAILABLE_MESSAGE } from "../../hooks/useSettings";
import { m } from "../../i18n/messages";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readEnvironment, useEnvironments } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope, useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { useOptionalSettingsScope } from "./SettingsScopeContext";
import {
  applyPendingScopedWrites,
  isConnectedWithConfig,
  pendingScopedWritesAtom,
  settlePendingScopedWrites,
} from "./scopedSettings";
import { SettingResetButton, SettingsRow, SettingsSection } from "./settingsLayout";

export function extensionFeatureFlagSearchId(flagId: string): string {
  return `extension-feature-flag-${flagId}`;
}

const readSettings = (environmentId: EnvironmentId) =>
  readEnvironment(environmentId)?.serverConfig?.settings ?? null;

function ExtensionFeatureFlagRow({ flag }: { readonly flag: FeatureFlagDefinition }) {
  const gt = useGT();
  const messages = useMessages();
  const optionalScope = useOptionalSettingsScope();
  const { environments } = useEnvironments();
  const pendingWrites = useAtomValue(pendingScopedWritesAtom);
  const persistServer = useAtomCommand(serverEnvironment.updateSettings, {
    label: "extension feature flag update",
    reportFailure: false,
  });

  const targetEnvironments =
    optionalScope !== null &&
    !optionalScope.deviceOnly &&
    optionalScope.scope.kind === "environment"
      ? optionalScope.connectedEnvironments
      : environments.filter(isConnectedWithConfig);
  const effectiveTargets = applyPendingScopedWrites(targetEnvironments, pendingWrites);
  const settingsList = effectiveTargets
    .map((environment) => environment.serverConfig?.settings)
    .filter((settings): settings is ServerSettings => settings !== undefined);

  const writableIds = useEnvironmentsWithScope(targetEnvironments, AuthSettingsWriteScope);
  const writable =
    targetEnvironments.length > 0 &&
    targetEnvironments.every((environment) => writableIds.has(environment.environmentId));

  const enabled = resolveFeatureFlagAcrossSettings(flag.id, settingsList);
  const mixed =
    settingsList.length > 1 &&
    new Set(
      settingsList.map((settings) =>
        resolveFeatureFlagEnabled(flag.id, settings.extensionFeatureFlags),
      ),
    ).size > 1;
  const hasNonDefaultOverride = settingsList.some((settings) => {
    const override = resolveFeatureFlagOverride(flag.id, settings.extensionFeatureFlags);
    return override !== null && override !== flag.defaultEnabled;
  });

  const label = messages(flag.label);
  const description = flag.description ? messages(flag.description) : undefined;

  const updateFlag = (value: boolean | null) => {
    if (targetEnvironments.length === 0) {
      toastManager.add({
        type: "warning",
        title: m(msg("Setting not saved")),
        description: m(PRIMARY_SETTINGS_UNAVAILABLE_MESSAGE),
      });
      return;
    }

    const patch: ServerSettingsPatch = {
      extensionFeatureFlags: { [flag.id]: value },
    };
    const save = {};
    const settle = (environmentId: EnvironmentId, saved?: ServerSettings) =>
      appAtomRegistry.update(pendingScopedWritesAtom, (writes) =>
        settlePendingScopedWrites(
          writes,
          { save, environmentId },
          (id) => readSettings(id) ?? undefined,
          saved,
        ),
      );
    appAtomRegistry.update(pendingScopedWritesAtom, (writes) => [
      ...writes,
      ...targetEnvironments.map(({ environmentId }) => ({ save, environmentId, patch })),
    ]);

    void Promise.all(
      targetEnvironments.map(async (target) => {
        const result = !readEnvironmentScope(target.environmentId, AuthSettingsWriteScope)
          ? AsyncResult.failure(
              Cause.fail(
                new EnvironmentAuthorizationError({
                  requiredScope: AuthSettingsWriteScope,
                  message: m(msg("This connection lacks permission to change these settings.")),
                }),
              ),
            )
          : await persistServer({
              environmentId: target.environmentId,
              input: { patch },
            }).catch((error: unknown) => {
              settle(target.environmentId);
              throw error;
            });
        settle(target.environmentId, result._tag === "Success" ? result.value : undefined);
        return { label: target.label, result };
      }),
    ).then((outcomes) => {
      const failed = outcomes.flatMap(({ label: targetLabel, result }) =>
        result._tag === "Failure"
          ? [{ label: targetLabel, message: errorDisplayMessage(result.cause, m) }]
          : [],
      );
      if (failed.length === 0) return;
      const saved = outcomes
        .filter(({ result }) => result._tag === "Success")
        .map(({ label: targetLabel }) => targetLabel);
      toastManager.add({
        type: "error",
        title:
          saved.length > 0
            ? m(msg("Setting saved on some environments"))
            : m(msg("Setting not saved")),
        description: [
          ...failed.map(({ label: targetLabel, message }) =>
            m(msg`Could not save on ${{ label: targetLabel }}: ${{ message }}`),
          ),
          ...(saved.length > 0 ? [m(msg`Saved on ${{ environments: saved.join(", ") }}.`)] : []),
        ].join("\n"),
      });
    });
  };

  return (
    <SettingsRow
      id={extensionFeatureFlagSearchId(flag.id)}
      title={label}
      serverScoped={optionalScope !== null && !optionalScope.deviceOnly}
      settingKeys={["extensionFeatureFlags"]}
      mixed={mixed}
      {...(description !== undefined ? { description } : {})}
      resetAction={
        mixed || hasNonDefaultOverride ? (
          <SettingResetButton
            ariaLabel={gt`Reset ${{ setting: label }} to default`}
            disabled={!writable}
            onClick={() => updateFlag(null)}
          />
        ) : null
      }
      control={
        <Switch
          mixed={mixed}
          checked={mixed ? false : enabled}
          disabled={!writable}
          onCheckedChange={(checked) => updateFlag(Boolean(checked))}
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
