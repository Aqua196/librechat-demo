import path from 'path';
import fs from 'fs/promises';
import { logger } from '@librechat/data-schemas';
import { computeFileSha256 } from './fixture';
import type { NormalizedOcrDocument, NormalizedOcrPage, OcrDocumentSource } from './fixture';

/**
 * Controlled "PDF + OCR markdown" paired import.
 *
 * An admin drops a normalized OCR document into the pairs directory as
 * `<sha256>.json` (sha256 of the *original* PDF). Uploading that PDF through
 * the normal file path then exercises every post-OCR stage for real —
 * structural chunking, embedding, retrieval, citations — without a live OCR
 * provider. Nothing is keyed by filename, so a pair can never apply to an
 * arbitrary upload.
 *
 * A whole-document markdown string is also accepted (`markdown` instead of
 * `pages`); it degrades honestly to document-level citations — no page
 * indices are invented, and the card labels the pair `文档级` via `pageLevel`.
 *
 * Replace a pair by re-writing the JSON; remove it by deleting the file.
 */

const resolvePairsDir = (): string =>
  path.resolve(process.env.LIBRECHAT_OCR_PAIRS_DIR ?? 'demo/ocr-pairs');

const isValidPage = (page: unknown): page is NormalizedOcrPage => {
  if (typeof page !== 'object' || page == null) {
    return false;
  }
  const candidate = page as NormalizedOcrPage;
  return (
    typeof candidate.pageIndex === 'number' &&
    candidate.pageIndex >= 0 &&
    typeof candidate.markdown === 'string' &&
    candidate.markdown.length > 0
  );
};

interface PairedDocumentInput extends Partial<NormalizedOcrDocument> {
  /** Whole-document markdown fallback when no per-page map exists. */
  markdown?: string;
}

const toNormalizedDocument = (
  input: PairedDocumentInput,
  sha256: string,
  fileName: string,
): NormalizedOcrDocument | null => {
  const documentId =
    typeof input.documentId === 'string' && input.documentId.length > 0
      ? input.documentId
      : `pair:${sha256.slice(0, 16)}`;
  const title =
    typeof input.title === 'string' && input.title.length > 0 ? input.title : fileName;

  if (Array.isArray(input.pages) && input.pages.length > 0 && input.pages.every(isValidPage)) {
    return {
      documentId,
      title,
      sourceSha256: sha256,
      processingMode: 'ocr',
      pages: input.pages.map((page) => ({
        ...page,
        printedPageLabel:
          typeof page.printedPageLabel === 'string' && page.printedPageLabel.length > 0
            ? page.printedPageLabel
            : String(page.pageIndex + 1),
      })),
    };
  }

  if (typeof input.markdown === 'string' && input.markdown.trim().length > 0) {
    return {
      documentId,
      title,
      sourceSha256: sha256,
      processingMode: 'ocr',
      documentLevel: true,
      pages: [
        {
          pageIndex: 0,
          printedPageLabel: 'document',
          markdown: input.markdown,
        },
      ],
    };
  }

  return null;
};

const loadPair = async (sha256: string): Promise<NormalizedOcrDocument | null> => {
  const candidate = path.join(resolvePairsDir(), `${sha256}.json`);
  let raw: string;
  try {
    raw = await fs.readFile(candidate, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    logger.warn(`[pairedOcrSource] invalid JSON at ${candidate} — ignored`);
    return null;
  }
  return toNormalizedDocument(parsed as PairedDocumentInput, sha256, candidate);
};

/**
 * OCR pair source: matches an upload by the sha256 of its content against
 * `<pairsDir>/<sha256>.json`. Pair JSON shape = `NormalizedOcrDocument`
 * (documentId/title optional; `pages` with `pageIndex`+`markdown`, or a
 * whole-document `markdown` string which degrades to document-level
 * citations with a single synthetic page 0).
 */
export const pairedOcrSource: OcrDocumentSource = {
  match: async ({ filePath, fileName }) => {
    const sha256 = await computeFileSha256(filePath);
    const doc = await loadPair(sha256);
    if (doc == null) {
      return null;
    }
    return { ...doc, title: doc.title ?? fileName };
  },
};

export { resolvePairsDir };
