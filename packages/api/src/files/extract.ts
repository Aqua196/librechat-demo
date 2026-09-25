import path from 'path';
import fs from 'fs/promises';
import { logger } from '@librechat/data-schemas';
import { computeFileSha256 } from './fixture';
import type { DocumentInitParameters, TextItem } from 'pdfjs-dist/types/src/display/api';
import type { NormalizedOcrDocument, OcrDocumentSource, OcrSourceContext } from './fixture';

/**
 * Native-PDF text extraction via pdfjs-dist. Sits at the `OcrDocumentSource`
 * seam: a PDF with a real text layer becomes a `NormalizedOcrDocument` with
 * true page indices (no rag_api round-trip needed to discover them); a
 * scanned PDF yields no text items and returns `null`, falling through to
 * the native `/embed` path and its existing empty-embedding guard.
 */

export interface ExtractedPdfPage {
  pageIndex: number;
  markdown: string;
}

interface PdfTextLine {
  text: string;
  /** Dominant font scale of the line, from the item transform matrix. */
  scale: number;
  /** Vertical position in PDF text space, for paragraph-gap detection. */
  y: number;
}

const HEADING_SCALE_RATIO = 1.15;
const HEADING_MAX_CHARS = 48;
const HEADING_MAX_LEVEL = 3;
const LINE_Y_TOLERANCE = 1.5;
const PARAGRAPH_GAP_RATIO = 1.5;

const isTextItem = (item: TextItem | { type: string }): item is TextItem => !('type' in item);

/** Effective font scale of a text item: the transform's font-size component. */
const itemScale = (item: TextItem): number => {
  const transform = item.transform;
  const horizontal = Math.hypot(Number(transform[0]) || 0, Number(transform[1]) || 0);
  const vertical = Math.hypot(Number(transform[2]) || 0, Number(transform[3]) || 0);
  return item.dir === 'ttb' ? vertical : horizontal;
};

/** Buckets float scales so 13.49 and 13.51 land on the same heading level. */
const scaleBucket = (scale: number): number => Math.round(scale * 2) / 2;

const median = (values: number[]): number => {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
};

/**
 * Groups a page's text items into visual lines: consecutive items at the same
 * baseline (within `LINE_Y_TOLERANCE`) form one line; `hasEOL` forces a break.
 * Scale is the max item scale on the line, so a heading run mixed with body
 * text still reads as heading-sized.
 */
const itemsToLines = (items: TextItem[]): PdfTextLine[] => {
  const lines: PdfTextLine[] = [];
  let current: { texts: string[]; scale: number; y: number } | null = null;
  let breakAfter = false;

  const flush = () => {
    if (current == null) {
      return;
    }
    const text = current.texts.join(' ').replace(/\s+/g, ' ').trim();
    if (text.length > 0) {
      lines.push({ text, scale: current.scale, y: current.y });
    }
    current = null;
  };

  for (const item of items) {
    const y = Number(item.transform[5]) || 0;
    if (current == null || breakAfter || Math.abs(y - current.y) > LINE_Y_TOLERANCE) {
      flush();
      current = { texts: [], scale: 0, y };
      breakAfter = false;
    }
    current.texts.push(item.str);
    current.scale = Math.max(current.scale, itemScale(item));
    breakAfter = item.hasEOL === true;
  }
  flush();
  return lines;
};

/**
 * Median vertical step between consecutive lines on a page — used to reopen a
 * paragraph gap (headings, spacing) instead of fusing every line into one run.
 */
const medianLineStep = (lines: PdfTextLine[]): number =>
  median(
    lines
      .slice(1)
      .map((line, index) => Math.abs(lines[index].y - line.y))
      .filter((gap) => gap > LINE_Y_TOLERANCE),
  );

/**
 * Ranks the distinct "short + larger-than-body" scales into heading levels:
 * biggest becomes `#`, next `##`, everything below `###`. Lines that are long
 * or body-sized never qualify, so only genuinely prominent text gets marked.
 */
const headingScaleLevels = (lines: PdfTextLine[], bodyScale: number): Map<number, number> => {
  const scales = [
    ...new Set(
      lines
        .filter(
          (line) =>
            line.scale >= bodyScale * HEADING_SCALE_RATIO && line.text.length <= HEADING_MAX_CHARS,
        )
        .map((line) => scaleBucket(line.scale)),
    ),
  ]
    .sort((a, b) => b - a)
    .slice(0, HEADING_MAX_LEVEL);
  return new Map(scales.map((scale, index) => [scale, index + 1]));
};

const toPageMarkdown = (
  lines: PdfTextLine[],
  levels: Map<number, number>,
  medianStep: number,
): string => {
  const out: string[] = [];
  let previousY: number | null = null;
  for (const line of lines) {
    if (
      previousY != null &&
      medianStep > 0 &&
      Math.abs(previousY - line.y) > medianStep * PARAGRAPH_GAP_RATIO
    ) {
      out.push('');
    }
    const level = levels.get(scaleBucket(line.scale));
    out.push(level != null ? `${'#'.repeat(level)} ${line.text}` : line.text);
    previousY = line.y;
  }
  return out.join('\n');
};

/**
 * Turns per-page `TextItem` arrays into markdown pages. Returns `null` when
 * the document produced no text at all (scanned/image-only PDFs).
 */
export const markdownPagesFromItems = (pageItems: TextItem[][]): ExtractedPdfPage[] | null => {
  const pageLines = pageItems.map(itemsToLines);
  const allLines = pageLines.flat();
  if (!allLines.some((line) => line.text.length > 0)) {
    return null;
  }
  const bodyScale = median(allLines.map((line) => line.scale));
  const levels = headingScaleLevels(allLines, bodyScale);
  return pageLines.map((lines, pageIndex) => ({
    pageIndex,
    markdown: toPageMarkdown(lines, levels, medianLineStep(lines)),
  }));
};

const resolvePdfjsDir = (): string | undefined => {
  try {
    return path.dirname(require.resolve('pdfjs-dist/package.json'));
  } catch {
    return undefined;
  }
};

const pdfjsInitParams = (data: Uint8Array): DocumentInitParameters => {
  const params: DocumentInitParameters = { data };
  const pdfjsDir = resolvePdfjsDir();
  if (pdfjsDir == null) {
    return params;
  }
  // CID/standard fonts need on-disk asset dirs; in Node, pdfjs reads these via fs.
  params.cMapUrl = `${pdfjsDir}/cmaps/`;
  params.cMapPacked = true;
  params.standardFontDataUrl = `${pdfjsDir}/standard_fonts/`;
  params.wasmUrl = `${pdfjsDir}/wasm/`;
  return params;
};

/**
 * Extracts per-page markdown from a PDF's text layer. Returns `null` when the
 * PDF has no extractable text (scanned documents — the caller falls back to
 * the native path and its empty-embedding guard).
 */
export const extractPdfPages = async (filePath: string): Promise<ExtractedPdfPage[] | null> => {
  const data = new Uint8Array(await fs.readFile(filePath));
  // Dynamic import: pdfjs-dist v5 is ESM-only and cannot be statically loaded
  // from this CJS/Jest context (same constraint as `documents/crud.ts`).
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const pdf = await getDocument(pdfjsInitParams(data)).promise;
  try {
    const pageItems: TextItem[][] = [];
    for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
      const page = await pdf.getPage(pageNumber);
      const textContent = await page.getTextContent();
      pageItems.push(textContent.items.filter(isTextItem));
    }
    return markdownPagesFromItems(pageItems);
  } finally {
    await pdf.destroy();
  }
};

const isPdfContext = (context: OcrSourceContext): boolean =>
  context.mimeType === 'application/pdf' || /\.pdf$/i.test(context.fileName);

/**
 * pdfjs-backed OCR source: real text-layer extraction for any PDF that has
 * one. Parse failures and textless PDFs return `null` so the upload falls
 * through to the raw `/embed` path unchanged.
 */
export const pdfjsOcrSource: OcrDocumentSource = {
  match: async (context): Promise<NormalizedOcrDocument | null> => {
    if (!isPdfContext(context)) {
      return null;
    }
    let pages: ExtractedPdfPage[];
    try {
      const extracted = await extractPdfPages(context.filePath);
      if (extracted == null) {
        return null;
      }
      pages = extracted;
    } catch (error) {
      logger.warn(
        `[pdfjsOcrSource] extraction failed for ${context.fileName}, falling back to rag_api`,
        error,
      );
      return null;
    }
    const sourceSha256 = await computeFileSha256(context.filePath);
    return {
      documentId: `pdf:${sourceSha256.slice(0, 16)}`,
      title: context.fileName,
      sourceSha256,
      processingMode: 'ocr',
      documentLevel: false,
      pages: pages.map((page) => ({
        pageIndex: page.pageIndex,
        printedPageLabel: String(page.pageIndex + 1),
        markdown: page.markdown,
      })),
    };
  },
};
