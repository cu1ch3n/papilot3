import {
  PDFContext,
  PDFCrossRefSection,
  PDFDict,
  PDFHeader,
  PDFRawStream,
  PDFRef,
  PDFTrailer,
  PDFTrailerDict,
} from "@cantoo/pdf-lib";
import { PdfDocument } from "../src/render/pdf.ts";

const ENCODER = new TextEncoder();

function toPdfDict(context: PDFContext, record: Record<string, unknown>): PDFDict {
  return context.obj(record as Parameters<PDFContext["obj"]>[0] & Record<string, never>) as PDFDict;
}

export interface FixturePageSpec {
  readonly bounds?: readonly [number, number, number, number];
  readonly content: string;
  readonly resources?:
    | Record<string, unknown>
    | ((builder: PdfFixtureBuilder) => Record<string, unknown>);
}

export class PdfFixtureBuilder {
  readonly context: PDFContext;
  private readonly pagesRef: PDFRef;
  private readonly pageRefs: PDFRef[] = [];
  private readonly fontRefs = new Map<string, PDFRef>();

  constructor() {
    this.context = PDFContext.create();
    this.pagesRef = this.context.nextRef();
  }

  standardFont(baseFont: "Helvetica" | "Courier" | "ZapfDingbats" = "Helvetica"): PDFRef {
    const cached = this.fontRefs.get(baseFont);
    if (cached) return cached;
    const ref = this.context.register(
      this.context.obj({
        Type: "Font",
        Subtype: "Type1",
        BaseFont: baseFont,
      }),
    );
    this.fontRefs.set(baseFont, ref);
    return ref;
  }

  addStream(content: string | Uint8Array, dict: Record<string, unknown> = {}): PDFRef {
    const bytes = typeof content === "string" ? ENCODER.encode(content) : content;
    const stream = PDFRawStream.of(
      toPdfDict(this.context, { ...dict, Length: bytes.byteLength }),
      bytes,
    );
    return this.context.register(stream);
  }

  addRgbImage(width: number, height: number, rgbPixels: Uint8Array): PDFRef {
    return this.addStream(rgbPixels, {
      Type: "XObject",
      Subtype: "Image",
      Width: width,
      Height: height,
      ColorSpace: "DeviceRGB",
      BitsPerComponent: 8,
    });
  }

  addPage(spec: FixturePageSpec): void {
    const bounds = spec.bounds ?? [0, 0, 600, 600];
    const resources =
      typeof spec.resources === "function" ? spec.resources(this) : (spec.resources ?? {});
    const contentRef = this.addStream(spec.content);
    const pageRef = this.context.register(
      toPdfDict(this.context, {
        Type: "Page",
        Parent: this.pagesRef,
        MediaBox: [...bounds],
        Resources: resources,
        Contents: contentRef,
      }),
    );
    this.pageRefs.push(pageRef);
  }

  toBytes(): Uint8Array {
    this.context.assign(
      this.pagesRef,
      this.context.obj({
        Type: "Pages",
        Kids: this.pageRefs,
        Count: this.pageRefs.length,
      }),
    );
    const catalogRef = this.context.register(
      this.context.obj({
        Type: "Catalog",
        Pages: this.pagesRef,
      }),
    );
    this.context.trailerInfo.Root = catalogRef;

    const header = PDFHeader.forVersion(1, 7);
    const xref = PDFCrossRefSection.create();
    const parts: Uint8Array[] = [];
    const headerBytes = new Uint8Array(header.sizeInBytes());
    header.copyBytesInto(headerBytes, 0);
    const nl = ENCODER.encode("\n");
    parts.push(headerBytes, nl);
    let offset = headerBytes.byteLength + nl.byteLength;

    for (const [ref, obj] of this.context.enumerateIndirectObjects()) {
      xref.addEntry(ref, offset);
      const head = ENCODER.encode(`${ref.objectNumber} ${ref.generationNumber} obj\n`);
      const body = new Uint8Array(obj.sizeInBytes());
      obj.copyBytesInto(body, 0);
      const tail = ENCODER.encode("\nendobj\n");
      parts.push(head, body, tail);
      offset += head.byteLength + body.byteLength + tail.byteLength;
    }

    const xrefOffset = offset;
    const xrefBytes = new Uint8Array(xref.sizeInBytes());
    xref.copyBytesInto(xrefBytes, 0);
    parts.push(xrefBytes, nl);

    const trailerDict = PDFTrailerDict.of(
      this.context.obj({
        Size: this.context.largestObjectNumber + 1,
        Root: catalogRef,
      }),
    );
    const trailerDictBytes = new Uint8Array(trailerDict.sizeInBytes());
    trailerDict.copyBytesInto(trailerDictBytes, 0);
    parts.push(trailerDictBytes, nl);

    const trailer = PDFTrailer.forLastCrossRefSectionOffset(xrefOffset);
    const trailerBytes = new Uint8Array(trailer.sizeInBytes());
    trailer.copyBytesInto(trailerBytes, 0);
    parts.push(trailerBytes);

    const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
    const output = new Uint8Array(total);
    let cursor = 0;
    for (const part of parts) {
      output.set(part, cursor);
      cursor += part.byteLength;
    }
    return output;
  }

  open(): PdfDocument {
    return new PdfDocument(this.toBytes());
  }
}

export function buildPdfFixture(configure: (builder: PdfFixtureBuilder) => void): PdfDocument {
  const builder = new PdfFixtureBuilder();
  configure(builder);
  return builder.open();
}
