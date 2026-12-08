import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Tracer from "effect/Tracer";
import { describe, expect, it } from "vite-plus/test";

import {
  axiomStageDatasetSource,
  relayAxiomDatasetSharingConfig,
  relayRecentSpansQuery,
  scopeAplQueryToStage,
  withDeploymentEnvironmentSpanAttribute,
} from "./observabilityConfig.ts";

const runShareConfig = (stage: string, env: Record<string, string> = {}) =>
  Effect.runPromise(
    relayAxiomDatasetSharingConfig(stage).pipe(
      Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
    ),
  );

describe("relayAxiomDatasetSharingConfig", () => {
  it("defaults to disabled on prod and staging so upstream behavior is completely unchanged", async () => {
    expect(await runShareConfig("prod")).toEqual({
      useProdDatasetRefs: false,
      sharedDatasetStage: undefined,
    });
    expect(await runShareConfig("staging")).toEqual({
      useProdDatasetRefs: false,
      sharedDatasetStage: undefined,
    });
  });

  it("treats blank env vars from GitHub Actions as unset", async () => {
    expect(await runShareConfig("staging", { RELAY_AXIOM_SHARE_PROD_DATASETS: "   " })).toEqual({
      useProdDatasetRefs: false,
      sharedDatasetStage: undefined,
    });
  });

  it("enables prod owner-stage filtering without self-referencing datasets, and refs prod on non-prod stages", async () => {
    expect(await runShareConfig("prod", { RELAY_AXIOM_SHARE_PROD_DATASETS: "true" })).toEqual({
      useProdDatasetRefs: false,
      sharedDatasetStage: "prod",
    });
    expect(await runShareConfig("staging", { RELAY_AXIOM_SHARE_PROD_DATASETS: "true" })).toEqual({
      useProdDatasetRefs: true,
      sharedDatasetStage: "staging",
    });
    expect(await runShareConfig("pr-42", { RELAY_AXIOM_SHARE_PROD_DATASETS: " TRUE " })).toEqual({
      useProdDatasetRefs: true,
      sharedDatasetStage: "pr-42",
    });
    expect(await runShareConfig("staging", { RELAY_AXIOM_SHARE_PROD_DATASETS: "false" })).toEqual({
      useProdDatasetRefs: false,
      sharedDatasetStage: undefined,
    });
  });

  it("rejects non-boolean values", async () => {
    const exit = await Effect.runPromiseExit(
      relayAxiomDatasetSharingConfig("staging").pipe(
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
  it("preserves exact merge-base upstream queries when stageFilter is omitted", () => {
    expect(axiomStageDatasetSource("t3-code-relay-traces-prod")).toBe(
      "['t3-code-relay-traces-prod']",
    );
    const query = `['t3-code-relay-traces-prod']\n| where kind == "server"`;
    expect(scopeAplQueryToStage(query, "t3-code-relay-traces-prod")).toBe(query);

    const upstreamSpans = relayRecentSpansQuery("t3-code-relay-traces-prod");
    expect(upstreamSpans).toBe(
      [
        `['t3-code-relay-traces-prod']`,
        `| where isnotnull(span_id) or isnotnull(trace_id)`,
        `| extend requestMethod = column_ifexists('attributes.http.request.method', ''), path = column_ifexists('attributes.url.path', ''), endpoint = column_ifexists('attributes.http.route', ''), statusCode = column_ifexists('attributes.http.response.status_code', 0), customAttributes = column_ifexists('attributes.custom', dynamic({}))`,
        `| extend userId = customAttributes['user']['id']`,
        `| project _time, name, trace_id, span_id, duration, requestMethod, path, statusCode, endpoint, userId`,
        `| order by _time desc`,
        `| limit 200`,
      ].join("\n"),
    );
  });

  it("filters prod owner queries to prod/production or untagged records (excluding staging) and staging strictly to staging", () => {
    const query = `['t3-code-relay-traces-prod']\n| where kind == "server"`;
    const prodScoped = scopeAplQueryToStage(query, "t3-code-relay-traces-prod", "prod");
    expect(prodScoped).toContain("resource.deployment.environment.name");
    expect(prodScoped).toContain("_resCustom['deployment.environment.name']");
    expect(prodScoped).toContain(
      "| where deploymentEnvironment in ('prod', 'production') or isempty(deploymentEnvironment)",
    );
    expect(prodScoped).toContain(`| where kind == "server"`);

    const stagingScoped = scopeAplQueryToStage(query, "t3-code-relay-traces-prod", "staging");
    expect(stagingScoped).toContain("| where deploymentEnvironment == 'staging'");
    expect(stagingScoped).not.toContain("isempty(deploymentEnvironment)");

    const prodView = relayRecentSpansQuery("t3-code-relay-traces-prod", "prod");
    expect(prodView).toContain("| project _time, deploymentEnvironment, name,");
    expect(prodView).toContain(
      "| where deploymentEnvironment in ('prod', 'production') or isempty(deploymentEnvironment)",
    );

    const stagingView = relayRecentSpansQuery("t3-code-relay-traces-prod", "staging");
    expect(stagingView).toContain("| project _time, deploymentEnvironment, name,");
    expect(stagingView).toContain("| where deploymentEnvironment == 'staging'");
  });
});

describe("withDeploymentEnvironmentSpanAttribute", () => {
  it("stamps deployment.environment and deployment.environment.name onto spans when set and skips when unset", async () => {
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
    expect(recorded[0]?.attributes.get("deployment.environment.name")).toBe("staging");
    expect(recorded[1]?.name).toBe("prod.span");
    expect(recorded[1]?.attributes.has("deployment.environment")).toBe(false);
    expect(recorded[1]?.attributes.has("deployment.environment.name")).toBe(false);
  });
});
