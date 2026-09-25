import fs from 'fs';
import axios from 'axios';
import FormData from 'form-data';
import { logger } from '@librechat/data-schemas';
import { FileSources } from 'librechat-data-provider';
import { logAxiosError } from '~/utils/axios';
import { generateShortLivedToken } from '~/crypto/jwt';
import { prepareOcrChunks, digestChunkText } from './chunks';
import { pdfjsOcrSource } from './extract';
import { fixtureOcrSource, computeFileSha256 } from './fixture';
import { pairedOcrSource } from './pairs';
import type { PreparedChunk } from './chunks';
import type { NormalizedOcrDocument } from './fixture';
import type { ServerRequest } from '~/types/http';

/** Processing modes recorded on `file.metadata.rag`. */
export const RagModes = {
  fixture: 'fixture',
  textExtract: 'text-extract',
  ocr: 'ocr',
} as const;
export type RagMode = (typeof RagModes)[keyof typeof RagModes];

const MODE_LABELS: Record<RagMode, string> = {
  [RagModes.fixture]: '示例 OCR 输出',
  [RagModes.textExtract]: 'PDF 文本提取',
  [RagModes.ocr]: 'OCR 文本提取',
};

const SCANNED_PDF_ERROR =
  '暂不支持：该 PDF 没有可提取的文本层（扫描件需要接入真实 OCR）。' +
  'This PDF has no extractable text; a real OCR provider is not connected.';

/** `rawMarkdown` is capped so metadata stays bounded on huge documents. */
const RAW_MARKDOWN_MAX_CHARS = 200000;

export interface RagChunkRef {
  /** MD5 digest of the chunk's page_content, matching rag_api's `metadata.digest`. */
  digest: string;
  /** 0-based page indices the chunk's text overlaps; empty when unknown. */
  pageIndices: number[];
  /** Deterministic chunk id (`<documentId or fileId>:p<page>:c<index>`) when produced by our splitter. */
  chunkId?: string;
  /** Heading trail (`A > B > C`) of the section the chunk belongs to, when known. */
  sectionPath?: string;
  /** Character length of the embedded chunk text. */
  charCount?: number;
}

export interface RagFileMetadata {
  mode: RagMode;
  label: string;
  documentId?: string;
  title?: string;
  sourceSha256?: string;
  pageCount?: number;
  /** Which parser produced the embedded text: 'fixture' | 'ocr-pair' | 'ocr' | 'pdfjs' | 'rag-api'. */
  parser?: string;
  /** Embedding model configured on rag_api at ingest time, for index-version provenance. */
  embeddingModel?: string;
  /** Index fingerprint (`<embeddingModel>@<chunkSize>/<overlap>`) — reuse across incompatible configs is unsafe. */
  indexVersion?: string;
  /** Raw extracted markdown kept for debugging provenance; omitted past RAW_MARKDOWN_MAX_CHARS. */
  rawMarkdown?: string;
  rawMarkdownOmitted?: string;
  chunks: RagChunkRef[];
}

export interface EmbedFileForRagResult {
  bytes: number;
  filename: string;
  filepath: string;
  embedded: boolean;
  ragMetadata?: RagFileMetadata;
}

interface EmbeddableFile {
  path: string;
  originalname: string;
  size: number;
  mimetype?: string;
}

interface EmbedFileForRagParams {
  req: ServerRequest;
  file: EmbeddableFile;
  file_id: string;
  entity_id?: string;
  storageMetadata?: Record<string, string>;
}

interface RagDocumentRecord {
  page_content: string;
  metadata: {
    digest?: string;
    page?: number;
  };
}

const ragApiUrl = (): string => {
  const url = process.env.RAG_API_URL;
  if (!url) {
    throw new Error('RAG_API_URL not defined');
  }
  return url;
};

const embedMultipart = async ({
  jwtToken,
  fileId,
  entityId,
  storageMetadata,
  payload,
}: {
  jwtToken: string;
  fileId: string;
  entityId?: string;
  storageMetadata?: Record<string, string>;
  payload:
    | { kind: 'stream'; stream: fs.ReadStream }
    | { kind: 'buffer'; buffer: Buffer; filename: string; contentType: string };
}): Promise<{ status?: boolean; known_type?: boolean }> => {
  const formData = new FormData();
  formData.append('file_id', fileId);
  if (payload.kind === 'stream') {
    formData.append('file', payload.stream);
  } else {
    formData.append('file', payload.buffer, {
      filename: payload.filename,
      contentType: payload.contentType,
    });
  }
  if (entityId != null && entityId !== '') {
    formData.append('entity_id', entityId);
  }
  if (storageMetadata != null) {
    formData.append('storage_metadata', JSON.stringify(storageMetadata));
  }

  const response = await axios.post(`${ragApiUrl()}/embed`, formData, {
    headers: {
      Authorization: `Bearer ${jwtToken}`,
      accept: 'application/json',
      ...formData.getHeaders(),
    },
  });
  return response.data as { status?: boolean; known_type?: boolean };
};

const assertEmbedded = (data: { status?: boolean; known_type?: boolean }, mimetype?: string) => {
  if (data.known_type === false) {
    throw new Error(`File embedding failed. The filetype ${mimetype} is not supported`);
  }
  if (!data.status) {
    throw new Error('File embedding failed.');
  }
};

/**
 * Reads back the stored chunks for a `file_id` from rag_api
 * (`GET /documents?ids=...`). Used both to attach page indices to each
 * embedded chunk (by digest) and to detect "embedded but empty" scanned
 * PDFs, which rag_api happily stores as zero-content chunks.
 */
const readbackDocuments = async ({
  jwtToken,
  fileId,
}: {
  jwtToken: string;
  fileId: string;
}): Promise<RagDocumentRecord[]> => {
  const response = await axios.get(`${ragApiUrl()}/documents`, {
    params: { ids: fileId },
    headers: {
      Authorization: `Bearer ${jwtToken}`,
      accept: 'application/json',
    },
  });
  const data: unknown = response.data;
  if (!Array.isArray(data)) {
    return [];
  }
  return data as RagDocumentRecord[];
};

const deleteEmbeddedFile = async (jwtToken: string, fileId: string): Promise<void> => {
  try {
    await axios.delete(`${ragApiUrl()}/documents`, {
      headers: {
        Authorization: `Bearer ${jwtToken}`,
        'Content-Type': 'application/json',
        accept: 'application/json',
      },
      data: [fileId],
    });
  } catch (error) {
    logAxiosError({ error, message: 'Error rolling back empty embedding' });
  }
};

const isPdfFile = (file: EmbeddableFile): boolean =>
  file.mimetype === 'application/pdf' || /\.pdf$/i.test(file.originalname);

const isOcrCandidate = (file: EmbeddableFile): boolean =>
  isPdfFile(file) || /^image\//i.test(file.mimetype ?? '');

/** Embedding model recorded for provenance; env-overridable, bge-m3 default. */
const embeddingModel = (): string => process.env.EMBEDDINGS_MODEL ?? 'bge-m3';

/**
 * Index fingerprint (`<model>@<chunkSize>/<overlap>`): chunks produced under
 * one config are unsafe to reuse under another. `RAG_INDEX_VERSION` overrides
 * the whole fingerprint when an operator wants to pin or bump it manually.
 */
const indexVersion = (): string =>
  process.env.RAG_INDEX_VERSION ??
  `${embeddingModel()}@${process.env.CHUNK_SIZE ?? '1500'}/${process.env.CHUNK_OVERLAP ?? '190'}`;

const rawMarkdownFields = (
  doc: NormalizedOcrDocument,
): Pick<RagFileMetadata, 'rawMarkdown' | 'rawMarkdownOmitted'> => {
  const rawMarkdown = doc.pages.map((page) => page.markdown).join('\n\n');
  if (rawMarkdown.length > RAW_MARKDOWN_MAX_CHARS) {
    return { rawMarkdownOmitted: 'size-limit' };
  }
  return { rawMarkdown };
};

const resolveOcrDocument = async (
  file: EmbeddableFile,
): Promise<{ doc: NormalizedOcrDocument; parser: string } | null> => {
  if (!isOcrCandidate(file)) {
    return null;
  }
  const context = {
    filePath: file.path,
    fileName: file.originalname,
    mimeType: file.mimetype,
  };
  const sources: Array<{ source: (typeof fixtureOcrSource)['match']; parser: string }> = [
    { source: fixtureOcrSource.match, parser: 'fixture' },
    { source: pairedOcrSource.match, parser: 'ocr-pair' },
    { source: pdfjsOcrSource.match, parser: 'pdfjs' },
  ];
  for (const { source, parser } of sources) {
    const doc = await source(context);
    if (doc != null) {
      return { doc, parser };
    }
  }
  /**
   * Real OCR insertion point: when a customer OCR provider is wired in, add
   * an `OcrDocumentSource` here (e.g. keyed by file type/storage location)
   * that returns the same `NormalizedOcrDocument` contract. Do not map
   * arbitrary files onto the demo fixture — `fixtureOcrSource` only matches
   * by SHA-256 of the exact demo PDF. `pdfjsOcrSource` covers PDFs with a
   * text layer; anything else falls through to the raw rag_api `/embed` path.
   */
  return null;
};

const ragLabelFor = (parser: string, doc: NormalizedOcrDocument): string => {
  if (parser === 'fixture') {
    return MODE_LABELS[RagModes.fixture];
  }
  if (parser === 'pdfjs') {
    return MODE_LABELS[RagModes.textExtract];
  }
  return doc.documentLevel === true ? '配对 OCR 导入（文档级引用）' : '配对 OCR 导入';
};

/**
 * Shared normalized-document embed path: one `/embed` call per prepared chunk
 * under the same `file_id`, then a `GET /documents` readback whose digests are
 * aligned back to our chunk list. Used by fixture, paired-OCR and pdfjs
 * sources alike — they differ only in how the document was produced.
 */
const embedNormalizedDocument = async ({
  jwtToken,
  doc,
  fileId,
  entityId,
  parser,
}: {
  jwtToken: string;
  doc: NormalizedOcrDocument;
  fileId: string;
  entityId?: string;
  parser: string;
}): Promise<RagFileMetadata> => {
  const chunks = prepareOcrChunks(doc);

  /**
   * One `/embed` call per prepared chunk: rag_api re-chunks by size, and a
   * combined multi-page text would merge pages into shared chunks. Separate
   * uploads under the same `file_id` append, so each stored chunk stays
   * within a single page.
   */
  for (const [index, chunk] of chunks.entries()) {
    const data = await embedMultipart({
      jwtToken,
      fileId,
      entityId,
      payload: {
        kind: 'buffer',
        buffer: Buffer.from(chunk.text, 'utf8'),
        filename: `${fileId}-${index}.txt`,
        contentType: 'text/plain; charset=utf-8',
      },
    });
    assertEmbedded(data);
  }

  const records = await readbackDocuments({ jwtToken, fileId });
  const chunkRefs: RagChunkRef[] = [];
  const claimed = new Set<number>();
  let unaligned = 0;
  for (const record of records) {
    const digest = record.metadata?.digest;
    if (typeof digest !== 'string' || digest.length === 0) {
      continue;
    }
    const owner = ownerForRecord(chunks, claimed, record);
    const pageIndices = owner != null && doc.documentLevel !== true ? [owner.pageIndex] : [];
    if (pageIndices.length === 0 && doc.documentLevel !== true) {
      unaligned++;
    }
    chunkRefs.push({
      digest,
      pageIndices,
      chunkId: owner?.chunkId,
      sectionPath: owner?.sectionPath,
      charCount: record.page_content?.length,
    });
  }
  if (unaligned > 0) {
    logger.warn(
      `[embedFileForRag] ${unaligned}/${records.length} embedded chunks did not align to fixture pages`,
    );
  }

  return {
    mode: doc.processingMode === 'fixture' ? RagModes.fixture : RagModes.ocr,
    label: ragLabelFor(parser, doc),
    documentId: doc.documentId,
    title: doc.title,
    sourceSha256: doc.sourceSha256,
    pageCount: doc.documentLevel === true ? undefined : doc.pages.length,
    parser,
    embeddingModel: embeddingModel(),
    indexVersion: indexVersion(),
    ...rawMarkdownFields(doc),
    chunks: chunkRefs,
  };
};

/**
 * Maps a readback record to its prepared chunk. rag_api chunks are stored in
 * append order, so identical chunk texts (a repeated page header, say) must
 * be claimed positionally — `find(text.includes)` alone always lands on the
 * first copy and misaligns later pages. Digest match is tried first (exact
 * when rag_api stored our chunk verbatim), then a contains-match over
 * unclaimed chunks, then a stale contains-match for re-split tails.
 */
const ownerForRecord = (
  chunks: PreparedChunk[],
  claimed: Set<number>,
  record: RagDocumentRecord,
): PreparedChunk | undefined => {
  const digest = record.metadata?.digest;
  const byDigest = chunks.findIndex(
    (chunk, index) =>
      !claimed.has(index) && typeof digest === 'string' && digestChunkText(chunk.text) === digest,
  );
  const byContent =
    byDigest === -1
      ? chunks.findIndex(
          (chunk, index) => !claimed.has(index) && chunk.text.includes(record.page_content),
        )
      : byDigest;
  const index =
    byContent === -1
      ? chunks.findIndex((chunk) => chunk.text.includes(record.page_content))
      : byContent;
  if (index === -1) {
    return undefined;
  }
  claimed.add(index);
  return chunks[index];
};

const embedNativeDocument = async ({
  jwtToken,
  file,
  fileId,
  entityId,
  storageMetadata,
}: {
  jwtToken: string;
  file: EmbeddableFile;
  fileId: string;
  entityId?: string;
  storageMetadata?: Record<string, string>;
}): Promise<RagFileMetadata | undefined> => {
  const data = await embedMultipart({
    jwtToken,
    fileId,
    entityId,
    storageMetadata,
    payload: { kind: 'stream', stream: fs.createReadStream(file.path) },
  });
  assertEmbedded(data, file.mimetype);

  if (!isPdfFile(file)) {
    return undefined;
  }

  const records = await readbackDocuments({ jwtToken, fileId });
  const totalChars = records.reduce(
    (sum, record) => sum + (record.page_content ?? '').trim().length,
    0,
  );
  if (records.length === 0 || totalChars === 0) {
    await deleteEmbeddedFile(jwtToken, fileId);
    throw new Error(SCANNED_PDF_ERROR);
  }

  const chunkRefs: RagChunkRef[] = [];
  let maxPage = -1;
  for (const record of records) {
    const digest = record.metadata?.digest;
    if (typeof digest !== 'string' || digest.length === 0) {
      continue;
    }
    const page = record.metadata?.page;
    const pageIndices = typeof page === 'number' ? [page] : [];
    maxPage = Math.max(maxPage, ...pageIndices);
    chunkRefs.push({ digest, pageIndices });
  }

  return {
    mode: RagModes.textExtract,
    label: MODE_LABELS[RagModes.textExtract],
    sourceSha256: await computeFileSha256(file.path),
    pageCount: maxPage + 1 > 0 ? maxPage + 1 : undefined,
    parser: 'rag-api',
    embeddingModel: embeddingModel(),
    indexVersion: indexVersion(),
    chunks: chunkRefs,
  };
};

/**
 * Embeds an uploaded file into rag_api and returns the upload result plus
 * the `metadata.rag` payload to persist on the file record.
 *
 * Two entry paths:
 *  - fixture path: when the upload's SHA-256 matches the demo fixture, the
 *    fixture's per-page markdown is embedded instead of the raw PDF so
 *    every chunk carries a real 0-based page index (verified via
 *    `GET /documents` readback aligned to the embedded text).
 *  - native path: the raw file goes to `/embed`; for PDFs the stored chunks
 *    are read back so native `metadata.page` is preserved per chunk, and a
 *    PDF with no text layer fails loudly instead of silently embedding
 *    nothing.
 *
 * Ownership inside rag_api is always server-derived (JWT subject, or
 * `entity_id` when shared with an agent); no owner is taken from the client.
 */
export const embedFileForRag = async ({
  req,
  file,
  file_id,
  entity_id,
  storageMetadata,
}: EmbedFileForRagParams): Promise<EmbedFileForRagResult> => {
  if (!req.user?.id) {
    throw new Error('User ID required for file embedding');
  }
  const jwtToken = generateShortLivedToken(req.user.id);

  try {
    const ocrDocument = await resolveOcrDocument(file);
    let ragMetadata: RagFileMetadata | undefined;
    if (ocrDocument != null) {
      ragMetadata = await embedNormalizedDocument({
        jwtToken,
        doc: ocrDocument.doc,
        fileId: file_id,
        entityId: entity_id,
        parser: ocrDocument.parser,
      });
    } else {
      ragMetadata = await embedNativeDocument({
        jwtToken,
        file,
        fileId: file_id,
        entityId: entity_id,
        storageMetadata,
      });
    }

    return {
      bytes: file.size,
      filename: file.originalname,
      filepath: FileSources.vectordb,
      embedded: true,
      ragMetadata,
    };
  } catch (error) {
    logAxiosError({ error, message: 'Error uploading vectors' });
    throw error instanceof Error ? error : new Error('An error occurred during file upload.');
  }
};

/**
 * Exposed for the demo runbook: sha256 helper for `demo/assets` files.
 */
export { computeFileSha256 };
