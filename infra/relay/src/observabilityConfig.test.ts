import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Tracer from "effect/Tracer";
import { describe, expect, it } from "vite-plus/test";

import {
  axiomStageDatasetSource,
  relayAxiomShareProdDatasetsConfig,
  relayRecentSpansQuery,
  scopeAplQueryToStage,
  withDeploymentEnvironmentSpanAttribute,
} from "./observabilityConfig.ts";

const runShareConfig = (stage: string, env: Record<string, string> = {}) =>
  Effect.runPromise(
    relayAxiomShareProdDatasetsConfig(stage).pipe(
      Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
    ),
  );

describe("relayAxiomShareProdDatasetsConfig", () => {
  it("defaults to false so upstream behavior is unchanged", async () => {
    expect(await runShareConfig("prod")).toBe(false);
    expect(await runShareConfig("staging")).toBe(false);
  });

  it("treats blank env vars from GitHub Actions as unset", async () => {
    expect(await runShareConfig("staging", { RELAY_AXIOM_SHARE_PROD_DATASETS: "   " })).toBe(false);
  });

  it("enables shared prod datasets on non-prod stages when true", async () => {
    expect(await runShareConfig("staging", { RELAY_AXIOM_SHARE_PROD_DATASETS: "true" })).toBe(true);
    expect(await runShareConfig("pr-42", { RELAY_AXIOM_SHARE_PROD_DATASETS: " TRUE " })).toBe(true);
    expect(await runShareConfig("staging", { RELAY_AXIOM_SHARE_PROD_DATASETS: "false" })).toBe(
      false,
    );
  });

  it("never shares prod datasets on prod itself", async () => {
    expect(await runShareConfig("prod", { RELAY_AXIOM_SHARE_PROD_DATASETS: "true" })).toBe(false);
  });

  it("rejects non-boolean values", async () => {
    const exit = await Effect.runPromiseExit(
      relayAxiomShareProdDatasetsConfig("staging").pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({ env: { RELAY_AXIOM_SHARE_PROD_DATASETS: "yes" } }),
          ),
        ),
      ),
    );
    expect(Exit.isFailure(exit)).toBe(true);
  });
});

describe("Axiom stage-aware APL queries", () => {
  it("leaves dataset source and monitor queries unchanged when stageFilter is omitted", () => {
    expect(axiomStageDatasetSource("t3-code-relay-traces-prod")).toBe(
      "['t3-code-relay-traces-prod']",
    );
    const query = "['t3-code-relay-traces-prod']\n| where kind == \"server\"";
    expect(scopeAplQueryToStage(query, "t3-code-relay-traces-prod")).toBe(query);
  });

  it("filters shared-dataset queries to the requested stage", () => {
    const query = "['t3-code-relay-traces-prod']\n| where kind == \"server\"";
    const scoped = scopeAplQueryToStage(query, "t3-code-relay-traces-prod", "staging");
    expect(scoped).toContain("['t3-code-relay-traces-prod']");
    expect(scoped).toContain("| where deploymentEnvironment == 'staging'");
    expect(scoped).toContain("resource.deployment.environment");
    expect(scoped).toContain("_resCustom['alchemy.stage']");
    expect(scoped).toContain('| where kind == "server"');
  });

  it("projects deploymentEnvironment in RelayRecentSpansView and filters when shared", () => {
    const prodView = relayRecentSpansQuery("t3-code-relay-traces-prod");
    expect(prodView).toContain("| project _time, deploymentEnvironment, name,");
    expect(prodView).not.toContain("| where deploymentEnvironment ==");

    const stagingView = relayRecentSpansQuery("t3-code-relay-traces-prod", "staging");
    expect(stagingView).toContain("| project _time, deploymentEnvironment, name,");
    expect(stagingView).toContain("| where deploymentEnvironment == 'staging'");
  });
});

describe("withDeploymentEnvironmentSpanAttribute", () => {
  it("stamps deployment.environment onto spans when set and skips when unset", async () => {
    const recorded: Array<{ name: string; attributes: Map<string, unknown> }> = [];
    const makeCaptureTracer = () =>
      Tracer.make({
        span: (options) => {
          const attributes = new Map<string, unknown>();
          recorded.push({ name: options.name, attributes });
          return {
            _tag: "Span",
            name: options.name,
            spanId: "span-1",
            traceId: "trace-1",
            parent: options.parent,
            annotations: options.annotations,
            status: { _tag: "Started", startTime: options.startTime },
            attributes,
            links: [...options.links],
            sampled: true,
            kind: options.kind,
            end: () => {},
            attribute: (key, value) => {
              attributes.set(key, value);
            },
            event: () => {},
            addLinks: () => {},
          };
        },
      });

    await Effect.runPromise(
      Effect.void.pipe(
        Effect.withSpan("staging.span"),
        withDeploymentEnvironmentSpanAttribute("staging"),
        Effect.withTracer(makeCaptureTracer()),
      ),
    );
    await Effect.runPromise(
      Effect.void.pipe(
        Effect.withSpan("prod.span"),
        withDeploymentEnvironmentSpanAttribute(undefined),
        Effect.withTracer(makeCaptureTracer()),
      ),
    );

    expect(recorded[0]?.name).toBe("staging.span");
    expect(recorded[0]?.attributes.get("deployment.environment")).toBe("staging");
    expect(recorded[1]?.name).toBe("prod.span");
    expect(recorded[1]?.attributes.has("deployment.environment")).toBe(false);
  });
});
