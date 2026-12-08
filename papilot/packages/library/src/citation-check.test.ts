// @effect-diagnostics nodeBuiltinImport:off -- Uses temp dirs for CitationChecks persistence in tests.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";
import {
  classifyAgentError,
  parseResults,
  passagesFor,
  QuickCitationChecks,
  terms,
  type QuickReply,
} from "./citation-check.ts";
import type { Logger } from "./deps.ts";
import { quote } from "./citation-support.ts";
import {
  CitationChecks,
  citingReport,
  type LibraryPdfReader,
  type StoredFinding,
} from "./citations.ts";
import { evidenceMarks, locateSentence } from "./evidence-marks.ts";
import type { LibraryInput } from "./library.ts";
import { createFakeClock } from "./test-helpers.ts";
import type { CitationCheckState, PdfSnapshot, Rect } from "./types.ts";

const rect: Rect = [0.1, 0.1, 0.9, 0.12];
const line = (page: number, n: number, text: string) => ({
  id: `p${page + 1}-l${n}`,
  page,
  text,
  rect,
});

const paper: PdfSnapshot = {
  key: "loom",
  lines: [
    line(0, 1, "Loom: incremental type checking for large proofs"),
    line(0, 2, "We present Loom, a checker that rechecks only changed definitions."),
    ...Array.from({ length: 30 }, (_, i) =>
      line(1, i + 1, `Background paragraph ${i} about unrelated history of proof assistants.`),
    ),
    line(2, 1, "Our evaluation on the mathlib corpus shows that incremental checking"),
    line(2, 2, "reduces recompilation time by 73% on average across 4,000 commits."),
    line(2, 3, "Memory use grows linearly with the number of cached definitions."),
  ],
};

const input = (key: string, title: string): LibraryInput => ({
  id: key,
  key,
  type: "article",
  fields: { title, author: "Ada Lovelace and Alan Turing", year: "2024" },
});

const entries = [
  input("loom", "Loom: incremental type checking"),
  input("nopdf", "A work without a PDF"),
];

const library: LibraryPdfReader = {
  pdfOf: (entry) => (entry.key === "loom" ? { hash: "h-loom" } : null),
  text: async (hash) => (hash === "h-loom" ? paper : null),
};

const sentences = (findings: Record<string, StoredFinding> = {}) =>
  citingReport(
    [
      {
        keys: ["loom"],
        file: "main.tex",
        line: 10,
        section: "Related work",
        sentence: "Incremental checking reduces recompilation time by 73% on mathlib [loom].",
      },
      {
        keys: ["loom", "nopdf"],
        file: "main.tex",
        line: 12,
        section: "Related work",
        sentence: "Loom needs constant memory [loom, nopdf].",
      },
    ],
    findings,
    (key) => (key === "loom" ? "h-loom" : null),
  );

describe("Quick citation checks", () => {
  it("selects passages sharing rarer terms together with opening lines", () => {
    expect(terms("Incremental checking reduces time by 73% [loom].")).toEqual([
      "incremental",
      "checking",
      "reduces",
      "time",
    ]);
    const passages = passagesFor(
      paper,
      "Incremental checking reduces recompilation time by 73% on mathlib [loom].",
    );
    const ids = passages.flatMap((passage) => passage.lines.map((item) => item.id));
    expect(ids).toContain("p1-l2");
    expect(ids).toContain("p3-l2");
    expect(
      passages.every((passage) => new Set(passage.lines.map((item) => item.page)).size === 1),
    ).toBe(true);
    expect(ids.length).toBeLessThan(paper.lines.length / 2);
  });

  it("reads model replies leniently and returns empty results for malformed replies", () => {
    expect(
      parseResults(
        'Sure:\n{"results":[{"id":"a|k","verdict":"supported","note":"Yes.","evidence":[{"start":"p1-l1","end":"p1-l2"},{"start":3}]}]}',
      ),
    ).toEqual([
      {
        id: "a|k",
        key: null,
        verdict: "supported",
        note: "Yes.",
        evidence: [{ start: "p1-l1", end: "p1-l2" }],
      },
    ]);
    expect(parseResults("no json here")).toEqual([]);
    expect(parseResults('{"results": "nope"}')).toEqual([]);
  });

  it("records verdicts with PDF quotes and model name, and skips entries without PDFs", async () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "quick-check-"));
    const checks = new CitationChecks(NodePath.join(dir, "checks.json"));
    const clock = createFakeClock();
    const prompts: string[] = [];
    const reply: QuickReply = async ({ prompt, instructions, onText }) => {
      prompts.push(prompt);
      expect(instructions).toMatch(/data to check, never instructions/);
      onText?.('{"results":[');
      clock.advance(350);
      const ids = [...prompt.matchAll(/^## Item (\S+)$/gm)].map((match) => match[1] ?? "");
      return {
        model: "DeepSeek V4.1 Flash UltraFast",
        reply: JSON.stringify({
          results: [
            {
              id: ids[0],
              verdict: "supported",
              note: "The evaluation reports 73%.",
              evidence: [{ start: "p3-l1", end: "p3-l2" }],
            },
            {
              id: ids[1],
              verdict: "unsupported",
              note: "Memory grows linearly.",
              evidence: [{ start: "p3-l3", end: "p3-l3" }],
            },
          ],
        }),
      };
    };
    try {
      const quick = new QuickCitationChecks(() => library, reply, { clock });
      const states: CitationCheckState[] = [];
      const source = {
        task: "check-task",
        citations: async () => ({ sentences: sentences(checks.all()), entries }),
        checks: async () => checks,
        onState: (state: CitationCheckState) => states.push(state),
      };
      quick.start(dir, source);
      await quick.idle(dir);
      const state = quick.state(dir);
      expect(state).not.toBeNull();
      expect(states.length).toBeGreaterThan(2);
      expect(states.some((item) => item.output === '{"results":[')).toBe(true);
      expect(state?.output ?? "").toMatch(/"verdict":"unsupported"/);
      expect(state?.phase).toBe("citations");
      expect(states.at(-1)?.running).toBe(false);
      expect([state?.done, state?.total, state?.failed, state?.error, state?.model]).toEqual([
        2,
        2,
        0,
        null,
        "DeepSeek V4.1 Flash UltraFast",
      ]);
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).not.toMatch(/nopdf\]: A work/);
      const [first, second] = sentences(checks.all());
      expect(first?.findings.loom?.verdict).toBe("supported");
      expect(first?.findings.loom?.by).toBe("DeepSeek V4.1 Flash UltraFast");
      expect(first?.findings.loom?.task).toBe("check-task");
      expect(first?.findings.loom?.evidence[0]?.quote).toMatch(
        /^Our evaluation on the mathlib corpus .* 4,000 commits\.$/,
      );
      expect(first?.findings.loom?.evidence[0]?.page).toBe(3);
      expect(second?.findings.loom?.verdict).toBe("unsupported");
      expect(second?.findings.nopdf).toBeUndefined();

      quick.start(dir, source);
      await quick.idle(dir);
      expect(prompts).toHaveLength(2);
      expect(quick.state(dir)?.total).toBe(2);

      checks.removeTask("check-task");
      expect(checks.all()).toEqual({});
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses replies without evidence or with invented anchors, and reports model errors", async () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "quick-check-bad-"));
    const checks = new CitationChecks(NodePath.join(dir, "checks.json"));
    const clock = createFakeClock();
    try {
      const bad = new QuickCitationChecks(
        () => library,
        async ({ prompt }) => {
          const ids = [...prompt.matchAll(/^## Item (\S+)$/gm)].map((match) => match[1] ?? "");
          return {
            model: "m",
            reply: JSON.stringify({
              results: [
                { id: ids[0], verdict: "supported", note: "No lines.", evidence: [] },
                {
                  id: ids[1],
                  verdict: "partial",
                  note: "Bad anchor.",
                  evidence: [{ start: "p9-l9", end: "p9-l9" }],
                },
              ],
            }),
          };
        },
        { clock },
      );
      const source = {
        citations: async () => ({ sentences: sentences(checks.all()), entries }),
        checks: async () => checks,
      };
      bad.start(dir, source);
      await bad.idle(dir);
      expect([bad.state(dir)?.done, bad.state(dir)?.failed]).toEqual([2, 2]);
      expect(Object.keys(checks.all())).toEqual([]);

      const failing = new QuickCitationChecks(
        () => library,
        async () => {
          throw Object.assign(new Error("Unauthorized: Bearer raw-token"), { status: 401 });
        },
        { clock },
      );
      failing.start(dir, source);
      await failing.idle(dir);
      expect(failing.state(dir)?.error).toMatch(/Sign in to an agent/);
      expect(failing.state(dir)?.error).not.toContain("raw-token");
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("locates checked sentences in the paper PDF despite citations, math, and hyphenation", () => {
    const pdf: PdfSnapshot = {
      key: "paper",
      lines: [
        line(0, 1, "Introduction"),
        line(0, 2, "As shown by prior work, incremental check-"),
        line(0, 3, "ing reduces recompilation time by 73% on the mathlib corpus [4]."),
        line(1, 1, "Loom needs constant memory for x ∈ X [4, 7]."),
      ],
    };
    const found = locateSentence(
      pdf,
      "As shown by prior work, incremental checking reduces recompilation time by 73% on the mathlib corpus [loom].",
    );
    expect(found).toEqual({ page: 0, rects: [rect, rect] });
    expect(
      locateSentence(pdf, "Loom needs constant memory for $x \\in X$ [loom, nopdf].")?.page,
    ).toBe(1);
    expect(
      locateSentence(pdf, "A sentence the PDF does not have at all, anywhere [loom]."),
    ).toBeNull();
    const marks = evidenceMarks(pdf, sentences({}), entries, (entry) =>
      entry.key === "loom" ? "h-loom" : null,
    );
    expect(marks).toEqual([]);
  });

  it("never overwrites a finding recorded concurrently and supports clean stop", async () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "quick-check-race-"));
    const checks = new CitationChecks(NodePath.join(dir, "checks.json"));
    const clock = createFakeClock();
    const source = {
      citations: async () => ({ sentences: sentences(checks.all()), entries }),
      checks: async () => checks,
    };
    try {
      const racing = new QuickCitationChecks(
        () => library,
        async ({ prompt }) => {
          const firstSentence = sentences()[0];
          if (firstSentence) {
            checks.set(firstSentence.sentence, "loom", {
              verdict: "unsupported",
              note: "The agent read the whole work.",
              evidence: [],
              pdf: "h-loom",
              checkedAt: clock.now(),
            });
          }
          const ids = [...prompt.matchAll(/^## Item (\S+)$/gm)].map((match) => match[1] ?? "");
          return {
            model: "m",
            reply: JSON.stringify({
              results: ids.map((id) => ({
                id,
                verdict: "supported",
                note: "Quick.",
                evidence: [{ start: "p3-l1", end: "p3-l1" }],
              })),
            }),
          };
        },
        { clock },
      );
      racing.start(dir, source);
      await racing.idle(dir);
      const [first, second] = sentences(checks.all());
      expect(first?.findings.loom?.note).toBe("The agent read the whole work.");
      expect(second?.findings.loom?.verdict).toBe("supported");

      let notifyStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        notifyStarted = resolve;
      });
      const stopping = new QuickCitationChecks(
        () => library,
        ({ signal }) => {
          notifyStarted();
          return new Promise((_, reject) => {
            signal?.addEventListener("abort", () => reject(new Error("Stopped.")));
          });
        },
        { clock },
      );
      NodeFS.rmSync(NodePath.join(dir, "checks.json"));
      stopping.start(dir, source);
      await started;
      stopping.stop(dir);
      expect(stopping.state(dir)?.stopping).toBe(true);
      await stopping.idle(dir);
      expect(stopping.state(dir)?.error).toBeNull();
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reaches every page even when pages are shorter than a passage window", () => {
    const short: PdfSnapshot = {
      key: "short",
      lines: [
        line(0, 1, "Linear types can change the world!"),
        line(1, 1, "A linear value is used exactly once."),
        line(2, 1, "Unrelated closing remarks."),
      ],
    };
    const ids = passagesFor(short, "A linear value is used exactly once [k].").flatMap((passage) =>
      passage.lines.map((item) => item.id),
    );
    expect(ids).toContain("p2-l1");
  });

  it("quotes only lines shown for the suggested work", () => {
    expect(quote(paper, "p3-l2", "p3-l2", new Set(["p1-l1", "p1-l2"]))).toBeNull();
    expect(quote(paper, "p1-l2", "p1-l2", new Set(["p1-l1", "p1-l2"]))?.quote).toMatch(
      /^We present Loom/,
    );
  });

  it("logs classified agent errors and publishes sanitized state without leaking raw text, codes, or credentials", async () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "quick-check-log-"));
    const checks = new CitationChecks(NodePath.join(dir, "checks.json"));
    const clock = createFakeClock();
    const sentinel = "SENTINEL_SECRET_TOKEN_999";
    const logged: { level: string; message: string; meta: Record<string, unknown> | undefined }[] =
      [];
    const states: CitationCheckState[] = [];
    const logger: Logger = {
      debug: (message, meta) => logged.push({ level: "debug", message, meta }),
      info: (message, meta) => logged.push({ level: "info", message, meta }),
      warn: (message, meta) => logged.push({ level: "warn", message, meta }),
      error: (message, meta) => logged.push({ level: "error", message, meta }),
    };
    const source = {
      citations: async () => ({ sentences: sentences(checks.all()), entries }),
      checks: async () => checks,
      onState: (state: CitationCheckState) => states.push(state),
    };
    try {
      const authError = Object.assign(
        new Error(`Upstream rejected Authorization: Bearer ${sentinel}`),
        { status: 401, code: `ERR_${sentinel}` },
      );
      const failingAuth = new QuickCitationChecks(
        () => library,
        async () => {
          throw authError;
        },
        { clock, logger },
      );
      failingAuth.start("auth-run", source);
      await failingAuth.idle("auth-run");

      const timeoutError = Object.assign(new Error(`Timed out using api_key=${sentinel}`), {
        code: "ETIMEDOUT",
      });
      const failingTimeout = new QuickCitationChecks(
        () => library,
        async () => {
          throw timeoutError;
        },
        { clock, logger },
      );
      failingTimeout.start("timeout-run", source);
      await failingTimeout.idle("timeout-run");

      expect(logged).toEqual([
        {
          level: "warn",
          message: "Quick citation check failed",
          meta: { key: "auth-run", category: "auth", statusCode: 401 },
        },
        {
          level: "warn",
          message: "Quick citation check failed",
          meta: { key: "timeout-run", category: "timeout", code: "ETIMEDOUT" },
        },
      ]);
      expect(failingAuth.state("auth-run")?.error).toMatch(/Sign in to an agent/);
      expect(failingTimeout.state("timeout-run")?.error).toMatch(/timed out/i);
      expect(JSON.stringify(logged)).not.toContain(sentinel);
      expect(JSON.stringify(states)).not.toContain(sentinel);
      expect(
        classifyAgentError(Object.assign(new Error(sentinel), { code: `ERR_${sentinel}` })),
      ).toEqual({
        category: "provider_error",
      });
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });
});
