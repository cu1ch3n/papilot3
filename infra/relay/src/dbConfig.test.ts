import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { describe, expect, it } from "vitest";

import { managedEndpointCleanupConcurrencyConfig } from "./Config.ts";
import {
  DEFAULT_HYPERDRIVE_ORIGIN_CONNECTION_LIMIT,
  DEFAULT_PLANETSCALE_CLUSTER_SIZE,
  DEFAULT_PLANETSCALE_REGION,
  DEFAULT_PLANETSCALE_REPLICAS,
  DEFAULT_WORKER_PLACEMENT_REGION,
  SMALL_TIER_HYPERDRIVE_ORIGIN_CONNECTION_LIMIT,
  relayDatabaseConfig,
  relayWorkerPlacementRegionConfig,
} from "./dbConfig.ts";

const runWithEnv = <A, E>(
  effect: Effect.Effect<A, E>,
  env: Record<string, string>,
): Promise<A> =>
  Effect.runPromise(
    effect.pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env)))),
  );

const runConfigWithEnv = <A>(
  config: Config.Config<A>,
  env: Record<string, string>,
): Promise<A> =>
  runWithEnv(
    Effect.gen(function* () {
      return yield* config;
    }),
    env,
  );

describe("relayDatabaseConfig", () => {
  it("preserves upstream PlanetScale and Hyperdrive defaults for prod when env vars are unset", async () => {
    const config = await runWithEnv(relayDatabaseConfig("prod"), {});
    expect(config).toEqual({
      mode: "shared-database",
      clusterSize: DEFAULT_PLANETSCALE_CLUSTER_SIZE,
      replicas: DEFAULT_PLANETSCALE_REPLICAS,
      region: DEFAULT_PLANETSCALE_REGION,
      dedicatedPgbouncer: undefined,
      originConnectionLimit: DEFAULT_HYPERDRIVE_ORIGIN_CONNECTION_LIMIT,
      createStageBranch: true,
      logicalDatabase: undefined,
    });
  });

  it("reads small single-node PS_5 config and lowers Hyperdrive originConnectionLimit automatically", async () => {
    const config = await runWithEnv(relayDatabaseConfig("prod"), {
      RELAY_PLANETSCALE_CLUSTER_SIZE: "PS_5",
      RELAY_PLANETSCALE_REPLICAS: "0",
      RELAY_PLANETSCALE_REGION: "ap-northeast",
      RELAY_PLANETSCALE_DEDICATED_PGBOUNCER: "",
    });
    expect(config).toEqual({
      mode: "shared-database",
      clusterSize: "PS_5",
      replicas: 0,
      region: "ap-northeast",
      dedicatedPgbouncer: undefined,
      originConnectionLimit: SMALL_TIER_HYPERDRIVE_ORIGIN_CONNECTION_LIMIT,
      createStageBranch: true,
      logicalDatabase: undefined,
    });
  });

  it("supports an explicit dedicated PgBouncer name and Hyperdrive connection limit", async () => {
    const config = await runWithEnv(relayDatabaseConfig("prod"), {
      RELAY_PLANETSCALE_DEDICATED_PGBOUNCER: "relay",
      RELAY_HYPERDRIVE_ORIGIN_CONNECTION_LIMIT: "15",
    });
    expect(config.dedicatedPgbouncer).toBe("relay");
    expect(config.originConnectionLimit).toBe(15);
  });

  it("uses the safe small-tier Hyperdrive limit for stage-branch stages by default", async () => {
    const config = await runWithEnv(relayDatabaseConfig("staging"), {});
    expect(config.mode).toBe("stage-branch");
    expect(config.createStageBranch).toBe(true);
    expect(config.originConnectionLimit).toBe(SMALL_TIER_HYPERDRIVE_ORIGIN_CONNECTION_LIMIT);
  });

  it("allows disabling the staging branch only when an isolated logical database is named", async () => {
    const config = await runWithEnv(relayDatabaseConfig("staging"), {
      RELAY_PLANETSCALE_STAGE_BRANCH: "false",
      RELAY_PLANETSCALE_LOGICAL_DATABASE: "relay_staging",
    });
    expect(config.createStageBranch).toBe(false);
    expect(config.logicalDatabase).toBe("relay_staging");

    await expect(
      runWithEnv(relayDatabaseConfig("staging"), {
        RELAY_PLANETSCALE_STAGE_BRANCH: "false",
      }),
    ).rejects.toThrow();
  });

  it("treats blank env vars as unset (GitHub Actions vars behavior)", async () => {
    const config = await runWithEnv(relayDatabaseConfig("prod"), {
      RELAY_PLANETSCALE_CLUSTER_SIZE: "   ",
      RELAY_PLANETSCALE_REPLICAS: "",
      RELAY_PLANETSCALE_REGION: "",
      RELAY_HYPERDRIVE_ORIGIN_CONNECTION_LIMIT: "",
      RELAY_PLANETSCALE_STAGE_BRANCH: "",
    });
    expect(config.clusterSize).toBe(DEFAULT_PLANETSCALE_CLUSTER_SIZE);
    expect(config.replicas).toBe(DEFAULT_PLANETSCALE_REPLICAS);
    expect(config.region).toBe(DEFAULT_PLANETSCALE_REGION);
    expect(config.originConnectionLimit).toBe(DEFAULT_HYPERDRIVE_ORIGIN_CONNECTION_LIMIT);
    expect(config.createStageBranch).toBe(true);
  });

  it("rejects invalid replica counts and Hyperdrive limits below Cloudflare's minimum of 5", async () => {
    await expect(
      runWithEnv(relayDatabaseConfig("prod"), { RELAY_PLANETSCALE_REPLICAS: "-1" }),
    ).rejects.toThrow();
    await expect(
      runWithEnv(relayDatabaseConfig("prod"), { RELAY_HYPERDRIVE_ORIGIN_CONNECTION_LIMIT: "4" }),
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
