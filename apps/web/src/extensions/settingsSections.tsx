import { useSyncExternalStore, type ComponentType } from "react";

export type SettingsSectionPlacement = "general" | "labs";

interface RegisteredSettingsSection {
  readonly id: string;
  readonly placement: SettingsSectionPlacement;
  readonly Component: ComponentType;
}

let sections: ReadonlyArray<RegisteredSettingsSection> = [];
const listeners = new Set<() => void>();

function emitChange(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Adds a section to the end of a settings page; returns its unregister function. */
export function registerSettingsSection(
  id: string,
  placement: SettingsSectionPlacement,
  Component: ComponentType,
): () => void {
  const entry: RegisteredSettingsSection = { id, placement, Component };
  sections = [...sections.filter((section) => section.id !== id), entry];
  emitChange();
  return () => {
    sections = sections.filter((section) => section !== entry);
    emitChange();
  };
}

export function ExtensionSettingsSections({
  placement,
}: {
  readonly placement: SettingsSectionPlacement;
}) {
  const registered = useSyncExternalStore(subscribe, () => sections);
  return registered
    .filter((section) => section.placement === placement)
    .map(({ id, Component }) => <Component key={id} />);
}
