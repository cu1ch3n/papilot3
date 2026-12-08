import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { describe, expect, it } from "vite-plus/test";

import { managedEndpointCleanupConcurrencyConfig } from "./Config.ts";
import {
  DEFAULT_HYPERDRIVE_ORIGIN_CONNECTION_LIMIT,
  DEFAULT_PLANETSCALE_CLUSTER_SIZE,
  DEFAULT_PLANETSCALE_DEDICATED_PGBOUNCER,
  DEFAULT_PLANETSCALE_REGION,
  DEFAULT_PLANETSCALE_REPLICAS,
  DEFAULT_WORKER_PLACEMENT_REGION,
  relayDatabaseConfig,
  relayWorkerPlacementRegionConfig,
} from "./dbConfig.ts";

const runWithEnv = <A, E>(effect: Effect.Effect<A, E>, env: Record<string, string>): Promise<A> =>
  Effect.runPromise(
    effect.pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env)))),
  );

const runConfigWithEnv = <A>(config: Config.Config<A>, env: Record<string, string>): Promise<A> =>
  runWithEnv(config.parse(ConfigProvider.fromUnknown(env)), env);

describe("relayDatabaseConfig", () => {
  it("preserves exact merge-base upstream defaults for prod and staging when env vars are unset", async () => {
    expect(await runWithEnv(relayDatabaseConfig("prod"), {})).toEqual({
      mode: "shared-database",
      clusterSize: DEFAULT_PLANETSCALE_CLUSTER_SIZE,
      replicas: DEFAULT_PLANETSCALE_REPLICAS,
      region: DEFAULT_PLANETSCALE_REGION,
      dedicatedPgbouncer: DEFAULT_PLANETSCALE_DEDICATED_PGBOUNCER,
      originConnectionLimit: DEFAULT_HYPERDRIVE_ORIGIN_CONNECTION_LIMIT,
      createStageBranch: true,
      logicalDatabase: undefined,
      isolateLogicalDatabases: false,
    });

    expect(await runWithEnv(relayDatabaseConfig("staging"), {})).toEqual({
      mode: "stage-branch",
      clusterSize: DEFAULT_PLANETSCALE_CLUSTER_SIZE,
      replicas: DEFAULT_PLANETSCALE_REPLICAS,
      region: DEFAULT_PLANETSCALE_REGION,
      dedicatedPgbouncer: undefined,
      originConnectionLimit: DEFAULT_HYPERDRIVE_ORIGIN_CONNECTION_LIMIT,
      createStageBranch: true,
      logicalDatabase: undefined,
      isolateLogicalDatabases: false,
    });
  });

  it("supports explicit Papilot PS_5 prod and branchless staging settings", async () => {
    expect(
      await runWithEnv(relayDatabaseConfig("prod"), {
        RELAY_PLANETSCALE_CLUSTER_SIZE: "PS_5",
        RELAY_PLANETSCALE_REPLICAS: "0",
        RELAY_PLANETSCALE_REGION: "ap-northeast",
        RELAY_PLANETSCALE_DEDICATED_PGBOUNCER: "none",
        RELAY_HYPERDRIVE_ORIGIN_CONNECTION_LIMIT: "10",
        RELAY_PLANETSCALE_ISOLATE_LOGICAL_DATABASES: "true",
      }),
    ).toEqual({
      mode: "shared-database",
      clusterSize: "PS_5",
      replicas: 0,
      region: "ap-northeast",
      dedicatedPgbouncer: undefined,
      originConnectionLimit: 10,
      createStageBranch: true,
      logicalDatabase: undefined,
      isolateLogicalDatabases: true,
    });

    expect(
      await runWithEnv(relayDatabaseConfig("staging"), {
        RELAY_PLANETSCALE_STAGE_BRANCH: "false",
        RELAY_PLANETSCALE_LOGICAL_DATABASE: "relay_staging",
        RELAY_PLANETSCALE_DEDICATED_PGBOUNCER: "none",
        RELAY_HYPERDRIVE_ORIGIN_CONNECTION_LIMIT: "5",
      }),
    ).toEqual({
      mode: "stage-branch",
      clusterSize: DEFAULT_PLANETSCALE_CLUSTER_SIZE,
      replicas: DEFAULT_PLANETSCALE_REPLICAS,
      region: DEFAULT_PLANETSCALE_REGION,
      dedicatedPgbouncer: undefined,
      originConnectionLimit: 5,
      createStageBranch: false,
      logicalDatabase: "relay_staging",
      isolateLogicalDatabases: true,
    });
  });

  it("rejects targeting postgres or template/invalid DB names on non-prod stages", async () => {
    for (const invalidDb of ["postgres", "POSTGRES", "template0", "template1", "bad-name; drop"]) {
      await expect(
        runWithEnv(relayDatabaseConfig("staging"), {
          RELAY_PLANETSCALE_STAGE_BRANCH: "false",
          RELAY_PLANETSCALE_LOGICAL_DATABASE: invalidDb,
        }),
      ).rejects.toThrow();
    }

    await expect(
      runWithEnv(relayDatabaseConfig("staging"), {
        RELAY_PLANETSCALE_STAGE_BRANCH: "false",
      }),
    ).rejects.toThrow();
  });

  it("treats blank env vars as unset (preserving upstream defaults)", async () => {
    const config = await runWithEnv(relayDatabaseConfig("prod"), {
      RELAY_PLANETSCALE_CLUSTER_SIZE: "   ",
      RELAY_PLANETSCALE_REPLICAS: "",
      RELAY_PLANETSCALE_REGION: "",
      RELAY_PLANETSCALE_DEDICATED_PGBOUNCER: "",
      RELAY_HYPERDRIVE_ORIGIN_CONNECTION_LIMIT: "",
      RELAY_PLANETSCALE_STAGE_BRANCH: "",
      RELAY_PLANETSCALE_ISOLATE_LOGICAL_DATABASES: "",
    });
    expect(config.clusterSize).toBe(DEFAULT_PLANETSCALE_CLUSTER_SIZE);
    expect(config.replicas).toBe(DEFAULT_PLANETSCALE_REPLICAS);
    expect(config.region).toBe(DEFAULT_PLANETSCALE_REGION);
    expect(config.dedicatedPgbouncer).toBe(DEFAULT_PLANETSCALE_DEDICATED_PGBOUNCER);
    expect(config.originConnectionLimit).toBe(DEFAULT_HYPERDRIVE_ORIGIN_CONNECTION_LIMIT);
    expect(config.createStageBranch).toBe(true);
    expect(config.isolateLogicalDatabases).toBe(false);
  });

  it("rejects invalid replica counts and Hyperdrive limits below Cloudflare's minimum of 5", async () => {
    await expect(
      runWithEnv(relayDatabaseConfig("prod"), { RELAY_PLANETSCALE_REPLICAS: "-1" }),
    ).rejects.toThrow();
    await expect(
      runWithEnv(relayDatabaseConfig("staging"), { RELAY_HYPERDRIVE_ORIGIN_CONNECTION_LIMIT: "4" }),
    ).rejects.toThrow();
  });

  it("defaults Worker placement region to aws:us-west-2 and allows overriding", async () => {
    expect(await runConfigWithEnv(relayWorkerPlacementRegionConfig, {})).toBe(
      DEFAULT_WORKER_PLACEMENT_REGION,
    );
    expect(
      await runConfigWithEnv(relayWorkerPlacementRegionConfig, {
        RELAY_WORKER_PLACEMENT_REGION: "aws:ap-northeast-1",
      }),
    ).toBe("aws:ap-northeast-1");
  });

  it("reads optional RELAY_TUNNEL_CLEANUP_CONCURRENCY and rejects non-positive values", async () => {
    expect(await runConfigWithEnv(managedEndpointCleanupConcurrencyConfig, {})).toEqual(
      Option.none(),
    );
    expect(
      await runConfigWithEnv(managedEndpointCleanupConcurrencyConfig, {
        RELAY_TUNNEL_CLEANUP_CONCURRENCY: "",
      }),
    ).toEqual(Option.none());
    expect(
      await runConfigWithEnv(managedEndpointCleanupConcurrencyConfig, {
        RELAY_TUNNEL_CLEANUP_CONCURRENCY: "2",
      }),
    ).toEqual(Option.some(2));
    await expect(
      runConfigWithEnv(managedEndpointCleanupConcurrencyConfig, {
        RELAY_TUNNEL_CLEANUP_CONCURRENCY: "0",
      }),
    ).rejects.toThrow();
  });
});
