import { createHash } from 'crypto';
import path from 'path';
import fs from 'fs/promises';

/**
 * Normalized "simulated OCR output" contract.
 *
 * An OCR source (fixture now, a real OCR provider later) describes one
 * uploaded document as an ordered list of pages; every page carries its
 * 0-based `pageIndex`, the human-facing `printedPageLabel`, and the page
 * content as markdown. Downstream ingest turns this into the text that is
 * embedded into rag_api and into the per-chunk source metadata stored on
 * the file record.
 */
export interface NormalizedOcrBlock {
  kind: 'h1' | 'h2' | 'h3' | 'p' | 'table' | 'list';
  text?: string;
  header?: string[];
  rows?: string[][];
}

export interface NormalizedOcrPage {
  pageIndex: number;
  printedPageLabel: string;
  markdown: string;
  blocks?: NormalizedOcrBlock[];
}

export type OcrProcessingMode = 'fixture' | 'ocr';

export interface NormalizedOcrDocument {
  documentId: string;
  title?: string;
  sourceSha256: string;
  processingMode: OcrProcessingMode;
  /**
   * `true` when the source only provides whole-document content (no page
   * map). Citations must then stay document-level — page indices are not
   * invented for chunks and the source card claims no page location.
   */
  documentLevel?: boolean;
  pages: NormalizedOcrPage[];
}

export interface OcrSourceContext {
  filePath: string;
  fileName: string;
  mimeType?: string;
}

export interface OcrDocumentSource {
  /**
   * Return a normalized OCR document for the uploaded file, or `null`
   * when this source does not handle the file.
   */
  match: (context: OcrSourceContext) => Promise<NormalizedOcrDocument | null>;
}

/**
 * Computes the SHA-256 of a file on disk. Used to key an upload to an
 * OCR fixture — the fixture is matched by content hash, never by name,
 * so arbitrary PDFs can never be mapped onto demo content.
 */
export const computeFileSha256 = async (filePath: string): Promise<string> => {
  const buffer = await fs.readFile(filePath);
  return createHash('sha256').update(buffer).digest('hex');
};

/**
 * Resolve the fixture file location: `LIBRECHAT_RAG_FIXTURE_FILE` when set,
 * otherwise `<repo>/demo/assets/fixture.json` (repo root is four levels up
 * from this module's src/files directory, and three from dist).
 */
const resolveFixturePaths = (): string[] => {
  const fromEnv = process.env.LIBRECHAT_RAG_FIXTURE_FILE;
  if (fromEnv) {
    return [path.resolve(fromEnv)];
  }
  return [
    path.resolve(__dirname, '../../../../demo/assets/fixture.json'),
    path.resolve(__dirname, '../../../demo/assets/fixture.json'),
  ];
};

const isValidPage = (page: unknown): page is NormalizedOcrPage => {
  if (typeof page !== 'object' || page == null) {
    return false;
  }
  const candidate = page as NormalizedOcrPage;
  return (
    typeof candidate.pageIndex === 'number' &&
    candidate.pageIndex >= 0 &&
    typeof candidate.printedPageLabel === 'string' &&
    typeof candidate.markdown === 'string' &&
    candidate.markdown.length > 0
  );
};

const isValidFixture = (doc: unknown): doc is NormalizedOcrDocument => {
  if (typeof doc !== 'object' || doc == null) {
    return false;
  }
  const candidate = doc as NormalizedOcrDocument;
  return (
    typeof candidate.documentId === 'string' &&
    typeof candidate.sourceSha256 === 'string' &&
    /^[a-f0-9]{64}$/i.test(candidate.sourceSha256) &&
    candidate.processingMode === 'fixture' &&
    Array.isArray(candidate.pages) &&
    candidate.pages.length > 0 &&
    candidate.pages.every(isValidPage)
  );
};

let cachedFixture: NormalizedOcrDocument | null | undefined;

/**
 * Loads and validates the demo OCR fixture once per process. Returns
 * `null` when no fixture file exists (production installs without the
 * demo directory simply never take the fixture path).
 */
export const loadOcrFixture = async (): Promise<NormalizedOcrDocument | null> => {
  if (cachedFixture !== undefined) {
    return cachedFixture;
  }
  for (const candidatePath of resolveFixturePaths()) {
    try {
      const raw = await fs.readFile(candidatePath, 'utf-8');
      const parsed: unknown = JSON.parse(raw);
      if (!isValidFixture(parsed)) {
        throw new Error(`OCR fixture at ${candidatePath} failed validation`);
      }
      cachedFixture = parsed;
      return cachedFixture;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
    }
  }
  cachedFixture = null;
  return cachedFixture;
};

/** Test-only hook: drop the memoized fixture so the next read reloads it. */
export const resetOcrFixtureCache = (): void => {
  cachedFixture = undefined;
};

/**
 * Content-hash-keyed OCR source. Matches only when the uploaded file's
 * SHA-256 equals the fixture's `sourceSha256`. This is the seam a real
 * OCR provider plugs into (see ingest.ts for the insertion point).
 */
export const fixtureOcrSource: OcrDocumentSource = {
  match: async ({ filePath }) => {
    const fixture = await loadOcrFixture();
    if (fixture == null) {
      return null;
    }
    const sha256 = await computeFileSha256(filePath);
    if (sha256 !== fixture.sourceSha256.toLowerCase()) {
      return null;
    }
    return fixture;
  },
};
