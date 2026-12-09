import { describe, expect, it } from "vite-plus/test";
import {
  bibliographyReport,
  citations,
  citingSentences,
  documentFiles,
  entryChanges,
  entrySpans,
  parseBib,
  referenceChanges,
  uncitedSentences,
  uncomment,
  type Document,
} from "./bib.ts";
import { buildTestOutline } from "./test-helpers.ts";
import type { Unit } from "./types.ts";
import { checkInputs } from "./verify.ts";

const BIB = String.raw`% A comment line, ignored like any text outside entries.
@string{ acm = "ACM" }

@article{knuth1981,
  author  = {Donald E. Knuth and Michael F. Plass},
  title   = {Breaking paragraphs
             into lines},
  journal = {Software: Practice and Experience},
  year    = 1981,
  month   = nov,
}

@inproceedings{ellis1989,
  author    = "C. A. Ellis and S. J. Gibbs",
  title     = "Concurrency control in {Groupware} systems",
  booktitle = acm # " SIGMOD",
  year      = {1989}
}
`;

const MAIN = String.raw`\documentclass{article}
\begin{document}
\section{Intro}
Text \cite{knuth1981}.
\section{Related}
See \cite{ellis1989}.
\bibliography{refs}
\end{document}
`;

function doc(files: Record<string, string>): Document {
  const read = (file: string) => files[file] ?? null;
  return { read, main: "paper/main.tex", outline: buildTestOutline(read, "paper/main.tex") };
}

const unit = (over: Partial<Unit>): Unit => ({
  id: "c001",
  file: "paper/refs.bib",
  status: "modified",
  kind: "text",
  whole_file: false,
  ops: [],
  old_start: 1,
  old_end: 1,
  new_start: 1,
  new_end: 1,
  old_text: "",
  new_text: "",
  truncated: false,
  ...over,
});

describe("BibTeX entries", () => {
  it("reads entries with their lines, values as written and macros expanded", () => {
    const [knuth, ellis] = parseBib(BIB);
    expect(knuth).toMatchObject({ key: "knuth1981", type: "article", lines: [4, 11] });
    expect(knuth?.fields.map((field) => [field.name, field.value])).toEqual([
      ["author", "Donald E. Knuth and Michael F. Plass"],
      ["title", "Breaking paragraphs into lines"],
      ["journal", "Software: Practice and Experience"],
      ["year", "1981"],
      ["month", "nov"],
    ]);
    expect(knuth?.fields.at(-1)?.resolved).toBe("November");
    expect(ellis).toMatchObject({ key: "ellis1989", type: "inproceedings", lines: [13, 18] });
    expect(ellis?.fields[1]?.value).toBe("Concurrency control in {Groupware} systems");
    expect(ellis?.fields[2]).toMatchObject({ value: 'acm # " SIGMOD"', resolved: "ACM SIGMOD" });
  });

  it("keeps reading after an entry it cannot read, and says why", () => {
    const entries = parseBib(
      "@article{broken,\n  title = {Unclosed,\n  year = 2020\n\n@book{fine, title={Fine}}\n",
    );
    expect(entries.map((entry) => entry.key)).toEqual(["broken", "fine"]);
    expect(entries[0]?.error).toBeTruthy();
    expect(entries[0]?.lines).toEqual([1, 4]);
    expect(entries[1]).toMatchObject({
      lines: [5, 5],
      fields: [{ name: "title", value: "Fine" }],
    });
    expect(parseBib("@misc{a, title = {A} year = 2020}")[0]?.error).toMatch(/comma/);
  });

  it("ignores @comment and @preamble, and parenthesised entries work", () => {
    const entries = parseBib(
      "@comment{ @article{hidden, title={No}} }\n@preamble{ {\\newcommand{\\x}{y}} }\n@misc(paren, title = {P})\n",
    );
    expect(entries.map((entry) => entry.key)).toEqual(["paren"]);
  });

  it("pairs entries by key and lists every field of a changed one", () => {
    const next = BIB.replace("year    = 1981", "year    = 1982")
      .replace("@inproceedings{ellis1989", "@inproceedings{ellis89")
      .concat("\n@misc{new2024,\n  title = {A new one},\n  note = {x}\n}\n");
    const changes = entryChanges(BIB, next);
    expect(changes.map((change) => [change.status, change.key, change.oldKey])).toEqual([
      ["modified", "knuth1981", undefined],
      ["modified", "ellis89", "ellis1989"],
      ["added", "new2024", undefined],
    ]);
    expect(changes[0]?.fields.find((field) => field.name === "year")).toEqual({
      name: "year",
      old: "1981",
      new: "1982",
    });
    expect(changes[0]?.fields.find((field) => field.name === "title")).toEqual({
      name: "title",
      old: "Breaking paragraphs into lines",
      new: "Breaking paragraphs into lines",
    });
    expect(changes[1]?.fields.every((field) => field.old === field.new)).toBe(true);
    expect(changes[2]?.fields.map((field) => field.old)).toEqual([null, null]);
    expect(entryChanges(next, BIB).find((change) => change.key === "new2024")?.status).toBe(
      "removed",
    );
    expect(entryChanges(BIB, BIB.replace("year    = 1981,", "year = 1981,"))).toEqual([]);
  });
});

describe("Citations", () => {
  it("ignores parameterized keys and literal examples while preserving real citations and lines", () => {
    const text = String.raw`\newcommand{\mycite}[1]{\cite{#1}}
\verb|\cite{not-a-real-cite}| \mycite{real}
\verb*+100% \cite{fake}+ \cite{after-percent}
\begin{verbatim}
\cite{verbatim} \input{fake} \bibliography{fake}
\end{verbatim}
\begin{lstlisting}[language=TeX]
\cite{listing}
\end{lstlisting}
\begin{minted}{tex}
\cite{minted}
\end{minted}
\Verb|\cite{fancy}| \lstinline[language=TeX]|\cite{inline}|
\mintinline{tex}{\cite{mint-inline}} \cite{last}
\cite{\dynamic,known} \\cite{escaped} % \cite{comment}
\bibliography{refs}`;
    expect(citations(text, "x.tex").map((cite) => `${cite.key}:${cite.line}`)).toEqual([
      "real:2",
      "after-percent:3",
      "last:14",
      "known:15",
    ]);
    expect(documentFiles((file) => (file === "x.tex" ? text : ""), "x.tex")).toEqual({
      files: ["x.tex"],
      bibs: ["refs.bib"],
    });
  });

  it("finds the keys of LaTeX, natbib and biblatex citations, without comments", () => {
    const text = String.raw`As \cite{a} and \citep[p.~3]{b, c} show.
% \cite{commented}
\textcite[see][12]{d}\nocite{*} 100\% \citet*{e}
\cites[1]{f}[2]{g} \Citep{h} \citestyle{plain} \footcite{i}`;
    expect(citations(text, "x.tex").map((cite) => `${cite.key}:${cite.line}`)).toEqual([
      "a:1",
      "b:1",
      "c:1",
      "d:3",
      "*:3",
      "e:3",
      "f:4",
      "g:4",
      "h:4",
      "i:4",
    ]);
    expect(uncomment("a % b\nc \\% d % e")).toBe("a    \nc \\% d    ");
  });

  it("finds the sentence each citation belongs to, as it reads", () => {
    const main = String.raw`\documentclass{article}
\begin{document}
\section{Introduction}
Type inference is decidable for System F with bounded quantification only in restricted forms~\cite{pierce1994}.
As Smith et al.\ showed in Fig.~\ref{fig:a}, \emph{greedy} inference works \citep[p.~3]{cui2023, xie2018}.
Bidirectional typing scales to rich systems. \cite{dunfield2022}
MLsub \cite{dolan2017} and SuperF \cite{parreaux2024} infer types with subtyping.
% \cite{commented} is not a citation.
\nocite{*}

\begin{itemize}
\item Linear types can change the world \cite{wadler1990}
\end{itemize}
\bibliography{refs}
\end{document}`;
    const sentences = citingSentences(doc({ "paper/main.tex": main, "paper/refs.bib": BIB }));
    expect(sentences.map(({ keys, line, sentence }) => ({ keys, line, sentence }))).toEqual([
      {
        keys: ["pierce1994"],
        line: 4,
        sentence:
          "Type inference is decidable for System F with bounded quantification only in restricted forms [pierce1994].",
      },
      {
        keys: ["cui2023", "xie2018"],
        line: 5,
        sentence:
          "As Smith et al. showed in Fig. [ref], greedy inference works [cui2023, xie2018, p. 3].",
      },
      {
        keys: ["dunfield2022"],
        line: 6,
        sentence: "Bidirectional typing scales to rich systems. [dunfield2022]",
      },
      {
        keys: ["dolan2017", "parreaux2024"],
        line: 7,
        sentence: "MLsub [dolan2017] and SuperF [parreaux2024] infer types with subtyping.",
      },
      {
        keys: ["wadler1990"],
        line: 12,
        sentence: "Linear types can change the world [wadler1990]",
      },
    ]);
    expect(sentences[0]).toMatchObject({ file: "paper/main.tex", section: "1 Introduction" });
  });

  it("keeps a citation that opens a sentence with it, and does not end sentences inside math, footnotes or initials", () => {
    const main = String.raw`\documentclass{article}
\begin{document}
Predicative inference is well understood. \citet{eisenberg2016} proposed visible type application.
Local inference is decidable. \citeauthor{zhao2019}'s calculus extends it.
The identity has type $\forall a. a \to a$ in System F \cite{girard1972}.
Type inference is old\footnote{It goes back to the 1960s \cite{hindley1969}.} and still studied \cite{dunfield2022}.
It is solved in polynomial time.\footnote{See the appendix.} The bound is tight \cite{tarjan1975}.
This was shown by Bruno C. d. S. Oliveira and colleagues \cite{cui2023}.
\FbLe{} extends \citeauthor{zhao2019}'s system \citep[see][Sec.~3]{zhao2019}.
\begin{tabular}{ll}
MLsub & Algebraic subtyping \cite{dolan2017} \\
SuperF & Subtyping constraints \cite{parreaux2024}
\end{tabular}
\end{document}`;
    expect(
      citingSentences(doc({ "paper/main.tex": main, "paper/refs.bib": BIB })).map(
        ({ keys, sentence }) => [keys.join(","), sentence],
      ),
    ).toEqual([
      ["eisenberg2016", "[eisenberg2016] proposed visible type application."],
      ["zhao2019", "[zhao2019]'s calculus extends it."],
      ["girard1972", "The identity has type ∀ a. a → a in System F [girard1972]."],
      ["hindley1969", "It goes back to the 1960s [hindley1969]."],
      ["dunfield2022", "Type inference is old and still studied [dunfield2022]."],
      ["tarjan1975", "The bound is tight [tarjan1975]."],
      ["cui2023", "This was shown by Bruno C. d. S. Oliveira and colleagues [cui2023]."],
      ["zhao2019", "FbLe extends [zhao2019]'s system [see zhao2019, Sec. 3]."],
      ["dolan2017", "Algebraic subtyping [dolan2017]"],
      ["parreaux2024", "Subtyping constraints [parreaux2024]"],
    ]);
  });

  it("follows inputs from the main file and finds its bibliography", () => {
    const files: Record<string, string> = {
      "paper/main.tex": String.raw`\input{sections/a}\include{b}\import{parts/}{c}
% \input{ignored}
\bibliography{refs,more.bib}\addbibresource[label=x]{extra.bib}`,
      "paper/sections/a.tex": String.raw`\subimport{deep/}{d}`,
      "paper/sections/deep/d.tex": "",
      "paper/b.tex": "",
      "paper/parts/c.tex": "",
    };
    expect(documentFiles((file) => files[file] ?? null, "paper/main.tex")).toEqual({
      files: [
        "paper/main.tex",
        "paper/sections/a.tex",
        "paper/sections/deep/d.tex",
        "paper/b.tex",
        "paper/parts/c.tex",
      ],
      bibs: ["paper/refs.bib", "paper/more.bib", "paper/extra.bib"],
    });
  });
});

describe("Bibliography changes of a round", () => {
  it("does not flag valid citation wrappers or literal code as missing entries", () => {
    const before = String.raw`\bibliography{refs}`;
    const next = String.raw`\newcommand{\mycite}[1]{\cite{#1}}
\verb|\cite{not-a-real-cite}| \mycite{real}
\bibliography{refs}`;
    const bib = "@misc{real, title={Real work}}";
    const old = doc({ "paper/main.tex": before, "paper/refs.bib": bib });
    const revised = doc({ "paper/main.tex": next, "paper/refs.bib": bib });
    expect(
      referenceChanges([unit({ file: "paper/main.tex", new_end: 3 })], old, revised),
    ).toBeUndefined();
    expect(bibliographyReport(revised).missing).toEqual([]);
    expect(bibliographyReport(revised).entries[0]?.cited).toMatchObject([
      { file: "paper/main.tex", line: 2 },
    ]);
  });

  it("checks explicit missing citations even when nocite includes every entry", () => {
    const before = MAIN.replace("\\bibliography", "\\nocite{*}\n\\bibliography");
    const next = before.replace("Text \\cite{knuth1981}", "Text \\cite{knuth1981,ghost}");
    const result = referenceChanges(
      [unit({ file: "paper/main.tex", old_start: 4, old_end: 4, new_start: 4, new_end: 4 })],
      doc({ "paper/main.tex": before, "paper/refs.bib": BIB }),
      doc({ "paper/main.tex": next, "paper/refs.bib": BIB }),
    );
    expect(result?.missing).toEqual([
      { key: "ghost", file: "paper/main.tex", line: 4, unit: "c001", section: "1 Intro" },
    ]);
    expect(result?.entries).toEqual([]);
  });

  it("shows each entry under its edit, where it is cited, and what is wrong with it", () => {
    const next = BIB.replace("@inproceedings{ellis1989", "@inproceedings{ellis89").concat(
      "\n@misc{knuth1981,\n  title = {Twice}\n}\n",
    );
    const result = referenceChanges(
      [
        unit({ id: "c001", old_start: 13, old_end: 13, new_start: 13, new_end: 13 }),
        unit({ id: "c002", old_start: 19, old_end: 19, new_start: 19, new_end: 22 }),
      ],
      doc({ "paper/main.tex": MAIN, "paper/refs.bib": BIB }),
      doc({
        "paper/main.tex": MAIN.replace("Text \\cite{knuth1981}", "Text \\cite{knuth1981,missing}"),
        "paper/refs.bib": next,
      }),
    );
    expect(
      result?.entries.map((entry) => [entry.unit, entry.key, entry.status, entry.problems]),
    ).toEqual([
      ["c001", "ellis89", "modified", ["still-cited"]],
      ["c002", "knuth1981", "added", ["duplicate-key"]],
    ]);
    expect(result?.entries[0]).toMatchObject({
      id: "paper/refs.bib#ellis89",
      old_key: "ellis1989",
      cited: [],
      old_cited: [{ file: "paper/main.tex", line: 6, section: "2 Related" }],
    });
    expect(result?.entries[1]?.cited).toEqual([
      { file: "paper/main.tex", line: 4, section: "1 Intro" },
    ]);
    expect(result?.missing).toEqual([
      { key: "missing", file: "paper/main.tex", line: 4, unit: null, section: "1 Intro" },
    ]);
  });

  it("flags a .bib file the document does not read, and reports nothing without changes", () => {
    const result = referenceChanges(
      [unit({ file: "paper/other.bib", status: "added", whole_file: true })],
      doc({ "paper/main.tex": MAIN, "paper/refs.bib": BIB }),
      doc({
        "paper/main.tex": MAIN,
        "paper/refs.bib": BIB,
        "paper/other.bib": "@misc{x, title={X}}",
      }),
    );
    expect(result?.entries.map((entry) => [entry.key, entry.status, entry.problems])).toEqual([
      ["x", "added", ["not-in-bibliography"]],
    ]);
    expect(
      referenceChanges([], doc({ "paper/main.tex": MAIN }), doc({ "paper/main.tex": MAIN })),
    ).toBeUndefined();
  });

  it("tracks cross-file @string macro dependencies and entry spans across edits and deletions", () => {
    const main = String.raw`\cite{one,two}\bibliography{strings,nested,refs}`;
    const strings = '@string{work = "Real title"}\n';
    const nested = '@string{extended = work # " subtitle"}\n';
    const bib = `@article{one, title=extended, author={John Smith}, year=2020}
@article{two, title=work, author={Jane Doe}, year=2021}
`;
    const files = {
      "paper/main.tex": main,
      "paper/strings.bib": strings,
      "paper/nested.bib": nested,
      "paper/refs.bib": bib,
    };
    const revised = {
      ...files,
      "paper/strings.bib": strings.replace("Real title", "Invented title"),
    };
    const macroUnit = unit({
      id: "u1",
      file: "paper/strings.bib",
      old_start: 1,
      old_end: 1,
      new_start: 1,
      new_end: 1,
    });
    const result = referenceChanges([macroUnit], doc(files), doc(revised));
    expect(result?.entries.map((entry) => [entry.file, entry.key, entry.unit])).toEqual([
      ["paper/refs.bib", "one", "u1"],
      ["paper/refs.bib", "two", "u1"],
    ]);
    expect(result?.entries[0]?.fields.find((field) => field.name === "title")).toEqual({
      name: "title",
      old: "extended",
      new: "extended",
      oldResolved: "Real title subtitle",
      resolved: "Invented title subtitle",
    });
    expect(checkInputs(result).map((entry) => entry.fields.title)).toEqual([
      "Invented title subtitle",
      "Invented title",
    ]);
    expect(
      bibliographyReport(doc(revised)).entries[0]?.fields.find((field) => field.name === "title")
        ?.resolved,
    ).toBe("Invented title subtitle");

    const bothRevised = { ...revised, "paper/refs.bib": bib.replace("year=2020", "year=2022") };
    const refsUnit = unit({
      id: "u2",
      file: "paper/refs.bib",
      old_start: 1,
      old_end: 1,
      new_start: 1,
      new_end: 1,
    });
    const both = referenceChanges([macroUnit, refsUnit], doc(files), doc(bothRevised));
    expect(both?.entries.find((entry) => entry.key === "one")?.units?.sort()).toEqual(["u1", "u2"]);

    const removed = referenceChanges(
      [unit({ id: "u3", file: "paper/strings.bib", status: "deleted", whole_file: true })],
      doc(files),
      doc({ ...files, "paper/strings.bib": "" }),
    );
    expect(removed?.entries.map((entry) => entry.key)).toEqual(["one", "two"]);

    const spans = entrySpans(
      `@string{work = "Original title"}\n\n@article{one,\n  title = work\n}\n`,
    );
    expect(spans).toEqual([
      { key: "one", span: [2, 5] },
      { key: "one", span: [0, 1] },
    ]);
  });
});

describe("The whole bibliography", () => {
  it("resolves macros in declaration order, including resources declared around inputs", () => {
    const files = {
      "paper/main.tex": String.raw`\addbibresource{strings.bib}\input{section}\addbibresource{late.bib}`,
      "paper/section.tex": String.raw`\addbibresource{refs.bib}`,
      "paper/strings.bib": '@string{work="Earlier title"}',
      "paper/refs.bib": "@misc{early,title=work}",
      "paper/late.bib": '@string{work="Later title"}\n@misc{late,title=work}',
    };
    expect(
      bibliographyReport(doc(files)).entries.map((entry) => entry.fields[0]?.resolved),
    ).toEqual(["Earlier title", "Later title"]);
  });

  it("lists every entry with its citations, and what is wrong without looking anything up", () => {
    const bib =
      BIB +
      String.raw`
@misc{knuth1981,
  title = {Again}
}
@article{plass81,
  title = {Breaking paragraphs into lines},
  doi = {10.1002/spe.4380111102}
}
@book{other,
  title = {Something else},
  doi = {https://doi.org/10.1002/SPE.4380111102}
}
`;
    const report = bibliographyReport(
      doc({
        "paper/main.tex": MAIN.replace("See \\cite{ellis1989}.", "See \\cite{ellis1989,ghost}."),
        "paper/refs.bib": bib,
      }),
    );
    expect(report.bibs).toEqual(["paper/refs.bib"]);
    expect(report.entries.map((entry) => [entry.id, entry.cited.length])).toEqual([
      ["paper/refs.bib#knuth1981", 1],
      ["paper/refs.bib#ellis1989", 1],
      ["paper/refs.bib#knuth1981#2", 1],
      ["paper/refs.bib#plass81", 0],
      ["paper/refs.bib#other", 0],
    ]);
    expect(report.entries[1]?.cited).toEqual([
      { file: "paper/main.tex", line: 6, section: "2 Related" },
    ]);
    expect(report.missing).toEqual([
      { key: "ghost", file: "paper/main.tex", line: 6, section: "2 Related" },
    ]);
    expect(report.duplicates).toEqual([["paper/refs.bib#knuth1981", "paper/refs.bib#knuth1981#2"]]);
    expect(report.similar).toEqual([
      { ids: ["paper/refs.bib#plass81", "paper/refs.bib#other"], by: "doi" },
      { ids: ["paper/refs.bib#knuth1981", "paper/refs.bib#plass81"], by: "title" },
    ]);
    expect(report.all_cited).toBe(false);
  });

  it("names .bib files that do not exist", () => {
    const report = bibliographyReport(doc({ "paper/main.tex": MAIN }));
    expect(report).toMatchObject({
      bibs: ["paper/refs.bib"],
      absent: ["paper/refs.bib"],
      entries: [],
    });
  });
});

describe("uncited sentences", () => {
  it("lists the body's sentences that cite nothing, without headings, the preamble or short fragments", () => {
    const main = String.raw`\documentclass{article}
\title{A preamble sentence that is not part of the body at all.}
\begin{document}
\section{Introduction}
Residual networks with a depth of up to 152 layers won the ILSVRC 2015 classification task.
Deep networks are hard to train \cite{he2016}. Short one.
Attention alone suffices for translation, as the Transformer showed\footnote{The Transformer has no recurrent layers at all.}.

\bibliography{refs}
\end{document}`;
    expect(
      uncitedSentences(doc({ "paper/main.tex": main, "paper/refs.bib": BIB })).map(
        ({ line, section, sentence }) => ({ line, section, sentence }),
      ),
    ).toEqual([
      {
        line: 5,
        section: "1 Introduction",
        sentence:
          "Residual networks with a depth of up to 152 layers won the ILSVRC 2015 classification task.",
      },
      {
        line: 7,
        section: "1 Introduction",
        sentence: "Attention alone suffices for translation, as the Transformer showed",
      },
      {
        line: 7,
        section: "1 Introduction",
        sentence: "The Transformer has no recurrent layers at all.",
      },
    ]);
  });

  it("leaves out tables, displayed mathematics, settings and claims whose footnote cites, and splits long footnotes", () => {
    const main = String.raw`\documentclass{article}
\begin{document}
\hypersetup{pageanchor=false}\ifdefined\foo\input{frontmatter/abstract}\cleardoublepage\fi\relax\par
\begin{tabular}{ll} Alpha beta gamma delta epsilon zeta & eta theta iota kappa lambda mu \end{tabular}
\begin{mathpar} \inferrule{premise one two three four five}{conclusion six seven eight nine ten} \end{mathpar}
Linear values can be updated destructively in many compilers\footnote{See \cite{wadler1990}.}.
Effects are tracked in the types of many modern research languages\footnote{Koka is one such language among others. Eff is another one that tracks them.}.
\end{document}`;
    expect(
      uncitedSentences(doc({ "paper/main.tex": main, "paper/refs.bib": BIB })).map(
        ({ sentence }) => sentence,
      ),
    ).toEqual([
      "Effects are tracked in the types of many modern research languages",
      "Koka is one such language among others.",
      "Eff is another one that tracks them.",
    ]);
  });
});
