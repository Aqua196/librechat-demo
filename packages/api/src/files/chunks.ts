import { createHash } from 'crypto';
import type { NormalizedOcrDocument, NormalizedOcrPage } from './fixture';

export const OCR_CHUNK_MAX_CHARS = 1200;

/**
 * A prepared chunk of normalized OCR content. `text` is exactly what gets
 * embedded; `pageIndex`/`pageIndices` are 0-based and always set for
 * fixture content — chunks are intentionally never split across pages.
 */
export interface PreparedChunk {
  chunkId: string;
  text: string;
  pageIndex: number;
  /** Heading trail (`A > B > C`) for the section this chunk belongs to. */
  sectionPath?: string;
}

/** Page span inside the combined embed text, used for readback alignment. */
export interface PageSpan {
  pageIndex: number;
  start: number;
  end: number;
}

interface MarkdownBlock {
  kind: 'heading' | 'paragraph' | 'table';
  text: string;
  /** ATX heading depth (`#` = 1, `##` = 2, …) for heading blocks. */
  level?: number;
}

const HEADING_RE = /^#{1,6}\s/;
const TABLE_ROW_RE = /^\s*\|.*\|\s*$/;
const SENTENCE_RE = /(?<=[。！？；;])\s*/;

/**
 * Splits one page of markdown into blocks: headings, tables and paragraphs.
 * Table rows stay together so the header row is never detached from its rows.
 */
export const splitMarkdownBlocks = (markdown: string): MarkdownBlock[] => {
  const blocks: MarkdownBlock[] = [];
  const paragraphs: string[] = [];

  const flushParagraph = () => {
    if (paragraphs.length > 0) {
      blocks.push({ kind: 'paragraph', text: paragraphs.join(' ') });
      paragraphs.length = 0;
    }
  };

  const lines = markdown.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === '') {
      flushParagraph();
      continue;
    }
    if (HEADING_RE.test(line)) {
      flushParagraph();
      const level = line.match(/^#+/)?.[0].length ?? 1;
      blocks.push({ kind: 'heading', text: line.trim(), level });
      continue;
    }
    if (TABLE_ROW_RE.test(line)) {
      flushParagraph();
      const rows = [line.trim()];
      while (i + 1 < lines.length && TABLE_ROW_RE.test(lines[i + 1])) {
        rows.push(lines[++i].trim());
      }
      blocks.push({ kind: 'table', text: rows.join('\n') });
      continue;
    }
    paragraphs.push(line.trim());
  }
  flushParagraph();
  return blocks;
};

/**
 * Splits oversized paragraph text on CJK/latin sentence boundaries first,
 * falling back to a hard character slice only when a single sentence still
 * exceeds `maxChars`.
 */
const splitLongText = (text: string, maxChars: number): string[] => {
  if (text.length <= maxChars) {
    return [text];
  }
  const sentences = text.split(SENTENCE_RE).filter((piece) => piece.length > 0);
  const pieces: string[] = [];
  let current = '';
  for (const sentence of sentences) {
    if (sentence.length > maxChars) {
      if (current.length > 0) {
        pieces.push(current);
        current = '';
      }
      for (let i = 0; i < sentence.length; i += maxChars) {
        pieces.push(sentence.slice(i, i + maxChars));
      }
      continue;
    }
    if (current.length > 0 && current.length + sentence.length > maxChars) {
      pieces.push(current);
      current = sentence;
      continue;
    }
    current += sentence;
  }
  if (current.length > 0) {
    pieces.push(current);
  }
  return pieces;
};

const chunkTextOf = (blocks: MarkdownBlock[]): string =>
  blocks.map((block) => block.text).join('\n\n');

const hasContentBlock = (blocks: MarkdownBlock[]): boolean =>
  blocks.some((block) => block.kind !== 'heading');

interface SectionFrame {
  level: number;
  text: string;
}

const headingTextOf = (block: MarkdownBlock): string => block.text.replace(/^#+\s*/, '');

/** Applies a heading to the running trail: deeper-or-equal frames pop, then push. */
const applyHeading = (sections: SectionFrame[], block: MarkdownBlock): void => {
  const level = block.level ?? 1;
  while (sections.length > 0 && sections[sections.length - 1].level >= level) {
    sections.pop();
  }
  sections.push({ level, text: headingTextOf(block) });
};

const sectionPathOf = (sections: SectionFrame[]): string | undefined =>
  sections.length > 0 ? sections.map((frame) => frame.text).join(' > ') : undefined;

/**
 * Turns a normalized OCR document into embedding chunks. Chunking happens
 * inside each page only — a chunk never spans pages, so every chunk carries
 * exactly one `pageIndex`. Headings attach to the paragraph(s) that follow
 * them on the same page; a heading left dangling at the end of a page is
 * emitted on its own. Tables stay whole.
 */
export const prepareOcrChunks = (
  doc: NormalizedOcrDocument,
  maxChars: number = OCR_CHUNK_MAX_CHARS,
): PreparedChunk[] => {
  const chunks: PreparedChunk[] = [];
  const sortedPages = [...doc.pages].sort((a, b) => a.pageIndex - b.pageIndex);
  const sections: SectionFrame[] = [];

  for (const page of sortedPages) {
    const blocks = splitMarkdownBlocks(page.markdown);
    let pending: MarkdownBlock[] = [];
    const pageChunks: MarkdownBlock[][] = [];

    const flush = () => {
      if (pending.length > 0) {
        pageChunks.push(pending);
        pending = [];
      }
    };

    for (const block of blocks) {
      if (block.kind === 'table') {
        flush();
        pageChunks.push([block]);
        continue;
      }
      if (block.kind === 'heading' && hasContentBlock(pending)) {
        flush();
      }
      const candidate = [...pending, block];
      if (hasContentBlock(candidate) && chunkTextOf(candidate).length > maxChars) {
        flush();
      }
      for (const piece of splitLongText(block.text, maxChars)) {
        if (piece.length < block.text.length) {
          pending.push({ kind: block.kind, text: piece });
          flush();
          continue;
        }
        pending.push(block);
      }
    }
    flush();

    pageChunks.forEach((chunkBlocks, index) => {
      for (const block of chunkBlocks) {
        if (block.kind === 'heading') {
          applyHeading(sections, block);
        }
      }
      chunks.push({
        chunkId: `${doc.documentId}:p${page.pageIndex}:c${index}`,
        text: chunkTextOf(chunkBlocks),
        pageIndex: page.pageIndex,
        sectionPath: sectionPathOf(sections),
      });
    });
  }
  return chunks;
};

/**
 * Joins prepared chunks into the exact text uploaded to rag_api for
 * embedding, and records each page's character span. The splitter inside
 * rag_api (RecursiveCharacterTextSplitter, separator "\n\n") emits chunks
 * that are verbatim substrings of this text, which is what makes the
 * readback alignment in `alignTextToPageIndices` exact.
 */
export const buildEmbedText = (chunks: PreparedChunk[]): { text: string; spans: PageSpan[] } => {
  const spans: PageSpan[] = [];
  const parts: string[] = [];
  let cursor = 0;
  for (const chunk of chunks) {
    const last = spans[spans.length - 1];
    if (last != null && last.pageIndex === chunk.pageIndex) {
      last.end = cursor + chunk.text.length;
    } else {
      spans.push({
        pageIndex: chunk.pageIndex,
        start: cursor,
        end: cursor + chunk.text.length,
      });
    }
    parts.push(chunk.text);
    cursor += chunk.text.length + 2;
  }
  return { text: parts.join('\n\n'), spans };
};

/**
 * Locates an embedded chunk's text inside the embed text and returns the
 * 0-based page indices whose spans it overlaps. Returns `[]` when the chunk
 * is not found verbatim (defensive — rag_api's TextLoader path preserves
 * input exactly).
 */
export const alignTextToPageIndices = (
  chunkText: string,
  embedText: string,
  spans: PageSpan[],
): number[] => {
  const start = embedText.indexOf(chunkText);
  if (start === -1) {
    return [];
  }
  const end = start + chunkText.length;
  return spans
    .filter((span) => span.start < end && span.end > start)
    .map((span) => span.pageIndex)
    .sort((a, b) => a - b);
};

/**
 * Mirrors rag_api's `generate_digest` (MD5 of `page_content`,
 * utf-8/ignore) so returned chunks can be joined to our page map at query
 * time without storing any extra server state.
 */
export const digestChunkText = (text: string): string =>
  createHash('md5').update(text, 'utf8').digest('hex');

/** Re-export for callers that only need the page shape. */
export type { NormalizedOcrPage };
