import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { RelayAgentActivityAggregateState } from "@t3tools/contracts/relay";
import {
  DEFAULT_APP_BRANDING,
  registerAppBranding,
  resetAppBrandingForTests,
} from "@t3tools/shared/branding";

import { getAppUrlScheme } from "../lib/appLinking";
import {
  AGENT_ACTIVITY_WIDGET_STALE_AFTER_MS,
  agentActivityWidgetTimeline,
} from "./agentActivityWidgetTimeline";

const widgetUrlCalls: Array<string> = [];

vi.mock("@expo/ui/swift-ui", () => {
  const stub = (name: string) => (props: Record<string, unknown>) => ({ name, props });
  return {
    HStack: stub("HStack"),
    Image: stub("Image"),
    Spacer: stub("Spacer"),
    Text: stub("Text"),
    VStack: stub("VStack"),
    ZStack: stub("ZStack"),
  };
});

vi.mock("@expo/ui/swift-ui/modifiers", () => {
  const mod =
    (name: string) =>
    (...args: ReadonlyArray<unknown>) => ({ name, args });
  return {
    accessibilityElement: mod("accessibilityElement"),
    accessibilityLabel: mod("accessibilityLabel"),
    activityBackgroundTint: mod("activityBackgroundTint"),
    containerBackground: mod("containerBackground"),
    font: mod("font"),
    foregroundStyle: mod("foregroundStyle"),
    frame: mod("frame"),
    layoutPriority: mod("layoutPriority"),
    lineLimit: mod("lineLimit"),
    minimumScaleFactor: mod("minimumScaleFactor"),
    padding: mod("padding"),
    resizable: mod("resizable"),
    widgetURL: (url: string) => {
      widgetUrlCalls.push(url);
      return { name: "widgetURL", url };
    },
  };
});

vi.mock("expo-widgets", () => ({
  createLiveActivity: (_name: string, component: unknown) => component,
  createWidget: (_name: string, component: unknown) => component,
}));

afterEach(() => {
  widgetUrlCalls.length = 0;
  resetAppBrandingForTests();
});

const now = Date.parse("2026-10-18T10:00:00.000Z");

type Row = RelayAgentActivityAggregateState["activities"][number];

function row(phase: Row["phase"], status: string): Row {
  return {
    environmentId: "env-1" as EnvironmentId,
    threadId: `thread-${phase}` as ThreadId,
    projectTitle: "papilot",
    threadTitle: `Thread ${phase}`,
    modelTitle: "GPT-5.5",
    phase,
    status,
    updatedAt: "2026-10-18T09:59:00.000Z",
    deepLink: `/threads/env-1/thread-${phase}`,
  };
}

function aggregate(activities: ReadonlyArray<Row>): RelayAgentActivityAggregateState {
  return {
    title: "Papilot",
    subtitle: "Agent work in progress",
    activeCount: activities.length,
    updatedAt: "2026-10-18T09:59:00.000Z",
    activities,
  };
}

describe("agentActivityWidgetTimeline", () => {
  it("marks unfinished rows out of date once the widget can no longer vouch for them", () => {
    const timeline = agentActivityWidgetTimeline(
      {
        kind: "snapshot",
        aggregate: aggregate([row("running", "Working"), row("completed", "Done")]),
      },
      now,
    );

    expect(timeline.map((entry) => entry.date.getTime())).toEqual([
      now,
      now + AGENT_ACTIVITY_WIDGET_STALE_AFTER_MS,
    ]);
    expect(timeline[0]?.props.activities.map((entry) => entry.phase)).toEqual([
      "running",
      "completed",
    ]);
    expect(timeline[1]?.props.activities.map((entry) => [entry.phase, entry.status])).toEqual([
      ["stale", "Out of date"],
      ["completed", "Done"],
    ]);
  });

  it("builds branded papilot:// and papilot-dev:// deep links in iOS Live Activity and widget", async () => {
    const unregister = registerAppBranding({
      ...DEFAULT_APP_BRANDING,
      baseName: "Papilot",
      urlScheme: "papilot",
      devUrlScheme: "papilot-dev",
      mobile: {
        ...DEFAULT_APP_BRANDING.mobile,
        scheme: "papilot",
        devScheme: "papilot-dev",
      },
    });
    try {
      expect(getAppUrlScheme(false)).toBe("papilot");
      expect(getAppUrlScheme(true)).toBe("papilot-dev");

      const timeline = agentActivityWidgetTimeline(
        {
          kind: "snapshot",
          aggregate: aggregate([row("running", "Working")]),
        },
        now,
      );
      expect(["papilot", "papilot-dev"]).toContain(timeline[0]?.props.urlScheme);

      const { AgentActivity } = await import("./AgentActivity");
      const { AgentActivityWidget } = await import("./AgentActivityWidget");
      const baseProps = timeline[0]!.props;

      widgetUrlCalls.length = 0;
      AgentActivity({ ...baseProps, urlScheme: "papilot-dev" }, {
        colorScheme: "dark",
        isLuminanceReduced: false,
        isStale: false,
        widgetRenderingMode: "fullColor",
      } as never);
      expect(widgetUrlCalls).toContain("papilot-dev://threads/env-1/thread-running");
      expect(widgetUrlCalls.some((url) => url.startsWith("papilot://"))).toBe(false);

      widgetUrlCalls.length = 0;
      AgentActivity({ ...baseProps, urlScheme: undefined }, {
        colorScheme: "dark",
        isLuminanceReduced: false,
        isStale: false,
        widgetRenderingMode: "fullColor",
      } as never);
      expect(widgetUrlCalls).toContain("papilot://threads/env-1/thread-running");
      expect(widgetUrlCalls.some((url) => url.startsWith("papilot://"))).toBe(false);

      widgetUrlCalls.length = 0;
      AgentActivityWidget({ ...baseProps, urlScheme: "papilot" }, {
        colorScheme: "dark",
        widgetFamily: "systemMedium",
        widgetRenderingMode: "fullColor",
      } as never);
      expect(widgetUrlCalls).toContain("papilot://threads/env-1/thread-running");
      expect(widgetUrlCalls.some((url) => url.startsWith("papilot://"))).toBe(false);
    } finally {
      unregister();
    }
  });
});
