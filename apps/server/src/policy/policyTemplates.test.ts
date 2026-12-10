import { assert, it } from "@effect/vitest";
import { registerPapilotServer } from "@papilot/server";
import { resetAppBrandingForTests } from "@t3tools/shared/branding";
import {
  WINDOWS_POLICY_GROUPS,
  WINDOWS_POLICY_LISTS,
  WINDOWS_POLICY_VALUES,
} from "@t3tools/shared/managedPolicyFile";

import { macosProfile, windowsAdml, windowsAdmx } from "./policyTemplates.ts";

it("gives every registry value the Windows reader accepts a Group Policy control", () => {
  resetAppBrandingForTests();
  const admx = windowsAdmx();
  for (const name of Object.keys(WINDOWS_POLICY_VALUES)) {
    assert.include(admx, `valueName="${name}"`);
  }
  for (const key of Object.keys(WINDOWS_POLICY_LISTS)) {
    assert.include(admx, `key="SOFTWARE\\Policies\\T3Tools\\T3Code\\${key}"`);
  }
  for (const name of Object.keys(WINDOWS_POLICY_GROUPS)) {
    assert.include(admx, `valueName="${name}"`);
  }
});

it("brands Windows ADMX/ADML and macOS profile templates from active branding", () => {
  const unregister = registerPapilotServer();
  try {
    const admx = windowsAdmx();
    assert.include(admx, 'key="SOFTWARE\\Policies\\Papilot\\Papilot"');
    assert.include(admx, 'namespace="Papilot.Policies.Papilot"');
    assert.notInclude(admx, "T3Tools");
    assert.notInclude(admx, "T3Code");

    const adml = windowsAdml();
    assert.include(adml, "Papilot with managed policy support");
    assert.notInclude(adml, "T3 Code");

    const result = macosProfile(
      { schemaVersion: 1, organization: "Acme", limits: { connect: false } },
      { profile: "p-1", payload: "p-2" },
    );
    assert.equal(result._tag, "Valid");
    if (result._tag === "Valid") {
      assert.include(result.profile, "<string>ai.papilot.desktop</string>");
      assert.notInclude(result.profile, "com.t3tools.t3code");
      assert.notInclude(result.profile, "T3 Code");
    }
  } finally {
    unregister();
    resetAppBrandingForTests();
  }
});
