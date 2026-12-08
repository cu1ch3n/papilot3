export type Span = [number, number];
export type Rect = [number, number, number, number];
export type Ranges = Record<string, Span[]>;
export type Op = ["equal" | "replace" | "insert" | "delete", number, number, number, number];

export interface Heading {
  id: string;
  title: string;
  number: string;
  kind: string;
  level: number;
  file: string;
  line: number;
  parent: string | null;
  labels: string[];
  ranges: Ranges;
  files: string[];
}

export interface Unit {
  id: string;
  file: string;
  status: "added" | "deleted" | "modified";
  kind: "text" | "figure" | "binary";
  whole_file: boolean;
  ops: Op[];
  old_start: number;
  old_end: number;
  new_start: number;
  new_end: number;
  old_text?: string;
  new_text?: string;
  truncated?: boolean;
}

export interface ReferenceField {
  name: string;
  old: string | null;
  new: string | null;
  resolved?: string;
  oldResolved?: string;
}

export interface ReferenceCitation {
  file: string;
  line: number;
  section: string | null;
}

export type ReferenceProblem =
  | "still-cited"
  | "duplicate-key"
  | "unreadable"
  | "not-in-bibliography";

export interface ReferenceEntry {
  id: string;
  unit: string;
  units?: string[];
  file: string;
  key: string;
  old_key?: string;
  type: string;
  old_type?: string;
  status: "added" | "removed" | "modified";
  fields: ReferenceField[];
  lines: Span;
  cited: ReferenceCitation[];
  old_cited?: ReferenceCitation[];
  problems: ReferenceProblem[];
  error?: string;
}

export interface MissingCitation {
  key: string;
  file: string;
  line: number;
  unit: string | null;
  section: string | null;
}

export interface References {
  entries: ReferenceEntry[];
  missing: MissingCitation[];
}

export interface CheckRecord {
  source: "doi" | "crossref" | "arxiv" | "dblp";
  title: string;
  authors: string[];
  year: number | null;
  venue: string | null;
  doi: string | null;
  url: string;
}

export type ReferenceRecord = CheckRecord;

export interface CheckDifference {
  field: "title" | "author" | "year" | "doi" | "arxiv";
  bib: string;
  record: string;
  minor?: boolean;
}

export interface ReferenceCheck {
  status: "verified" | "mismatch" | "unverified" | "failed" | "skipped";
  record?: CheckRecord;
  differences: CheckDifference[];
  via: "doi" | "arxiv" | "title" | null;
  reason?: "doi-not-found" | "arxiv-not-found" | "no-match" | "nothing-to-check";
  unavailable: string[];
  checked: number;
}

export interface ReferenceChecks {
  checks: Record<string, ReferenceCheck>;
  pending: number;
  confirmed?: Record<string, number>;
}

export interface BibliographyEntry {
  id: string;
  file: string;
  key: string;
  type: string;
  fields: { name: string; value: string; resolved?: string }[];
  lines: Span;
  cited: ReferenceCitation[];
  error?: string;
}

export interface Bibliography {
  bibs: string[];
  absent: string[];
  entries: BibliographyEntry[];
  missing: (ReferenceCitation & { key: string })[];
  duplicates: string[][];
  similar: { ids: string[]; by: "doi" | "title" }[];
  all_cited: boolean;
}

export interface BibliographyReport extends Bibliography {
  checks: Record<string, ReferenceCheck>;
  pending: number;
  confirmed: Record<string, number>;
}

export interface PdfLine {
  id: string;
  page: number;
  text: string;
  rect: Rect;
}

export interface PdfSnapshot {
  key: string;
  lines: PdfLine[];
  pdf?: string;
  errors?: string[];
}

export type LibrarySource = "zotero" | "arxiv" | "open-access" | "author" | "agent";

export interface LibraryPdf {
  hash: string;
  source: LibrarySource;
  pages: number | null;
  text: "pending" | "ready" | "none";
  url?: string;
}

export interface LibraryEntry {
  pdf: LibraryPdf | null;
  find:
    | "waiting"
    | "searching"
    | "paywalled"
    | "unidentified"
    | "unreachable"
    | "removed"
    | "off"
    | null;
  landing: string | null;
}

export type CitationVerdict = "supported" | "partial" | "unsupported" | "unclear";

export interface CitationEvidence {
  quote: string;
  page: number;
  marks: { page: number; rect: Rect }[];
}

export interface CitationFinding {
  verdict: CitationVerdict;
  note: string;
  evidence: CitationEvidence[];
  pdf: string;
  checkedAt: number;
  by?: string;
  task?: string;
  stale?: boolean;
}

export interface CitationSuggestion {
  id: string;
  file: string;
  line: number;
  section: string | null;
  sentence: string;
  key: string;
  verdict: "supported" | "partial";
  note: string;
  evidence: CitationEvidence[];
  pdf: string;
  checkedAt: number;
  by?: string;
  task?: string;
}

export interface EvidenceMark {
  id: string;
  page: number;
  rects: Rect[];
  sentence: string;
  file: string;
  line: number;
  findings: (CitationFinding & { key: string; entry: string; title: string; hash: string })[];
  suggestion?: CitationSuggestion & { entry: string; title: string };
}

export interface CitationCheckState {
  phase?: "citations" | "sources";
  output?: string;
  running: boolean;
  stopping?: boolean;
  done: number;
  total: number;
  failed: number;
  model: string | null;
  error: string | null;
  finishedAt: number | null;
}

export interface CitingSentence {
  id: string;
  keys: string[];
  file: string;
  line: number;
  section: string | null;
  sentence: string;
  findings: Record<string, CitationFinding>;
}

export interface ProseSentence {
  file: string;
  line: number;
  section: string | null;
  sentence: string;
}

export interface LibraryReport extends BibliographyReport {
  library: { entries: Record<string, LibraryEntry>; pending: number };
  citations: CitingSentence[];
  suggestions: CitationSuggestion[];
  uncited: number;
}

export interface RemoteFile {
  url: string;
  name: string;
  md5: string;
}

export interface ZoteroItem {
  key: string;
  citationKeys: string[];
  doi: string | null;
  arxiv: string | null;
  title: string;
  year: number | null;
  pdfs: string[];
  remote?: RemoteFile[];
}

export interface ZoteroLocation {
  dataDir: string;
  base: string | null;
}

export type ZoteroLocal = (
  | { state: "missing" }
  | { state: "busy"; dataDir: string }
  | { state: "unreadable"; dataDir: string }
  | { state: "ready"; dataDir: string; items: number; withPdf: number; citationKeys: number }
) & { chosen: string | null };

export interface ZoteroAccountStatus {
  username: string;
  libraries: { name: string | null; items: number; withPdf: number; citationKeys: number }[];
  syncing: boolean;
  synced: number | null;
  problem: "revoked" | "unreachable" | null;
}

export interface ZoteroStatus {
  local: ZoteroLocal;
  account: ZoteroAccountStatus | null;
  use: boolean;
}

export interface LibraryError extends Error {
  statusCode: number;
}

export function httpError(message: string, statusCode: number): LibraryError {
  return Object.assign(new Error(message), { statusCode });
}
