export { ManuscriptPdfViewer, type ManuscriptPdfHandle } from "./ManuscriptPdfViewer";
export { ManuscriptTopBar, type ManuscriptMode } from "./ManuscriptTopBar";
export { PaperWorkspaceLayout, type PaperWorkspaceLayoutProps } from "./PaperWorkspaceLayout";
export { CompactToolGroup, PdfToolRail, type PdfToolRailHistory } from "./PdfToolRail";
export {
  COLOR_GROUPS,
  EMPTY_ANNOTATION_HISTORY,
  hasOpenModalDialog,
  isEditableTarget,
  popRedoEntry,
  popUndoEntry,
  PRESET_STAMPS,
  pushAnnotationHistory,
  resolveToolShortcut,
  stampSlotKey,
  TOOL_KEYS,
  type AnnotationHistoryEntry,
  type AnnotationHistoryState,
  type PdfTool,
  type QuickNoteStamp,
  type ShortcutKeyEventLike,
  type ToolShortcutAction,
} from "./toolRailLogic";
