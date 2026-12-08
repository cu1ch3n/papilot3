// @effect-diagnostics nodeBuiltinImport:off -- Resolves disk-backed mupdf ESM entry across dev, packed CLI, SEA, and Electron ASAR.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import type * as MupdfTypes from "mupdf";

function resolveMupdfEntry(): string {
  const pkgJsonPath = NodeModule.findPackageJSON("mupdf", import.meta.url);
  if (!pkgJsonPath) {
    throw new Error(`Unable to resolve the "mupdf" package from ${import.meta.url}.`);
  }
  const manifest = JSON.parse(NodeFS.readFileSync(pkgJsonPath, "utf8")) as {
    exports?: { "."?: { default?: string } | string };
    main?: string;
  };
  const dotExport = manifest.exports?.["."];
  const relativeEntry =
    typeof dotExport === "string"
      ? dotExport
      : (dotExport?.default ?? manifest.main ?? "./dist/mupdf.js");
  return NodePath.resolve(NodePath.dirname(pkgJsonPath), relativeEntry);
}

const mupdfEntryUrl = NodeURL.pathToFileURL(resolveMupdfEntry()).href;
const loaded = (await import(/* @vite-ignore */ mupdfEntryUrl)) as typeof MupdfTypes;

export type Buffer = MupdfTypes.Buffer;
export const Buffer = loaded.Buffer;
export type Color = MupdfTypes.Color;
export type ColorSpace = MupdfTypes.ColorSpace;
export const ColorSpace = loaded.ColorSpace;
export type Device = MupdfTypes.Device;
export const Device = loaded.Device;
export type DisplayList = MupdfTypes.DisplayList;
export const DisplayList = loaded.DisplayList;
export type DisplayListDevice = MupdfTypes.DisplayListDevice;
export const DisplayListDevice = loaded.DisplayListDevice;
export type Document = MupdfTypes.Document;
export const Document = loaded.Document;
export type DocumentWriter = MupdfTypes.DocumentWriter;
export const DocumentWriter = loaded.DocumentWriter;
export type DrawDevice = MupdfTypes.DrawDevice;
export const DrawDevice = loaded.DrawDevice;
export type Font = MupdfTypes.Font;
export const Font = loaded.Font;
export type Image = MupdfTypes.Image;
export const Image = loaded.Image;
export type Matrix = MupdfTypes.Matrix;
export const Matrix = loaded.Matrix;
export type PDFDocument = MupdfTypes.PDFDocument;
export const PDFDocument = loaded.PDFDocument;
export type PDFObject = MupdfTypes.PDFObject;
export const PDFObject = loaded.PDFObject;
export type Page = MupdfTypes.Page;
export const Page = loaded.Page;
export type Path = MupdfTypes.Path;
export const Path = loaded.Path;
export type Pixmap = MupdfTypes.Pixmap;
export const Pixmap = loaded.Pixmap;
export type Rect = MupdfTypes.Rect;
export const Rect = loaded.Rect;
export type Shade = MupdfTypes.Shade;
export const Shade = loaded.Shade;
export type StrokeState = MupdfTypes.StrokeState;
export const StrokeState = loaded.StrokeState;
export type StructuredText = MupdfTypes.StructuredText;
export const StructuredText = loaded.StructuredText;
export type Text = MupdfTypes.Text;
export const Text = loaded.Text;
