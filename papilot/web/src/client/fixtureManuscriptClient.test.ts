import { describe, expect, it, vi } from "vite-plus/test";
import { createFixtureManuscriptClient } from "./fixtureManuscriptClient";

describe("createFixtureManuscriptClient", () => {
  it("streams build state updates on compile and manages annotations CRUD", async () => {
    const client = createFixtureManuscriptClient({
      compileDelayMs: 0,
      pdfBytes: async () => new Uint8Array([37, 80, 68, 70]).buffer,
    });

    const buildStates: string[] = [];
    const progressEvents: Array<{
      readonly phase: string;
      readonly phaseCode?: string | undefined;
      readonly engine?: string | undefined;
      readonly pass?: number | undefined;
      readonly totalPasses?: number | undefined;
    }> = [];
    const unsubBuild = client.subscribeBuildState("paper-1", (state) => {
      buildStates.push(`${state.status}:${state.buildKey ?? ""}`);
      if (state.progress) {
        progressEvents.push({
          phase: state.progress.phase,
          phaseCode: state.progress.phaseCode,
          engine: state.progress.engine,
          pass: state.progress.pass,
          totalPasses: state.progress.totalPasses,
        });
      }
    });
    const compiled = await client.compile("paper-1");
    unsubBuild();

    expect(buildStates).toEqual(["building:fixture-v1", "ready:fixture-v2"]);
    expect(progressEvents).toEqual([
      {
        phase: "running-latex",
        phaseCode: "running-latex",
        engine: "pdflatex",
        pass: 1,
        totalPasses: 2,
      },
    ]);
    expect(compiled.status).toBe("ready");
    expect(compiled.buildKey).toBe("fixture-v2");

    const bytes = await client.loadPdfBytes("paper-1");
    expect(bytes.byteLength).toBe(4);

    const listener = vi.fn();
    const unsubAnnotations = client.subscribeAnnotations("paper-1", listener);
    const created = await client.createAnnotation("paper-1", {
      page: 1,
      rect: [0.1, 0.2, 0.4, 0.3],
      rects: [[0.1, 0.2, 0.4, 0.3]],
      quote: "Normalized coordinates",
      comment: "Clarify equation (1)",
      kind: "text",
      group: "green",
    });
    expect(client.listAnnotations("paper-1").some((item) => item.id === created.id)).toBe(true);

    const updated = await client.updateAnnotation("paper-1", created.id, {
      comment: "Clarify equation (1) with units",
    });
    expect(updated?.comment).toBe("Clarify equation (1) with units");

    const deleted = await client.deleteAnnotation("paper-1", created.id);
    expect(deleted).toBe(true);
    expect(client.listAnnotations("paper-1").some((item) => item.id === created.id)).toBe(false);

    await client.restoreAnnotation("paper-1", created);
    expect(client.listAnnotations("paper-1").some((item) => item.id === created.id)).toBe(true);
    unsubAnnotations();
    expect(listener).toHaveBeenCalledTimes(4);

    const outline = await client.getOutline("paper-1");
    expect(outline.length).toBeGreaterThan(0);
  });
});
