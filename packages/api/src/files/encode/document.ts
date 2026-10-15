import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs/promises';
import { Providers } from '@librechat/agents';
import {
  isOpenAILikeProvider,
  isBedrockDocumentType,
  bedrockDocumentFormats,
  isDocumentSupportedProvider,
} from 'librechat-data-provider';
import type { IMongoFile } from '@librechat/data-schemas';
import type {
  DocumentBlock,
  AnthropicDocumentBlock,
  StrategyFunctions,
  DocumentResult,
  ServerRequest,
} from '~/types';
import { validatePdf, validateBedrockDocument } from '~/files/validation';
import { getFileStream, getConfiguredFileSizeLimit } from './utils';
import { extractPdfPages } from '~/files/extract';

const ANTHROPIC_CITATION_TYPES = new Set([
  'application/pdf',
  'text/plain',
  'text/html',
  'text/markdown',
]);

/**
 * Formats a base64-encoded document into the appropriate provider-specific block.
 * Returns `null` when the provider has no matching handler.
 */
function formatDocumentBlock(
  provider: Providers,
  mimeType: string,
  content: string,
  filename: string | undefined,
  useResponsesApi: boolean | undefined,
): DocumentBlock | null {
  if (provider === Providers.ANTHROPIC) {
    const document: AnthropicDocumentBlock = {
      type: 'document',
      source: {
        type: 'base64',
        media_type: mimeType,
        data: content,
      },
    };

    if (ANTHROPIC_CITATION_TYPES.has(mimeType)) {
      document.citations = { enabled: true };
    }

    if (filename) {
      document.context = `File: "${filename}"`;
    }

    return document;
  }

  if (provider === Providers.GOOGLE || provider === Providers.VERTEXAI) {
    return {
      type: 'media',
      mimeType,
      data: content,
    };
  }

  const resolvedFilename = filename ?? 'document';

  if (useResponsesApi) {
    return {
      type: 'input_file',
      filename: resolvedFilename,
      file_data: `data:${mimeType};base64,${content}`,
    };
  }

  if (isOpenAILikeProvider(provider) && provider !== Providers.AZURE) {
    return {
      type: 'file',
      file: {
        filename: resolvedFilename,
        file_data: `data:${mimeType};base64,${content}`,
      },
    };
  }

  return null;
}

/**
 * When `DISABLE_FILE_CONTENT_PARTS=true`, provider file blocks are replaced
 * by extracted-text blocks. Some endpoints (custom Ollama) cannot consume
 * `{type:'file'}` parts at all and reject them with
 * `400 'invalid message format'`.
 */
const DISABLE_FILE_CONTENT_PARTS = process.env.DISABLE_FILE_CONTENT_PARTS === 'true';

/**
 * Builds the degraded `{type:'text'}` block for one file. `notice` explains
 * how the content was produced (or why it could not be) so the model can
 * attribute facts and honestly report extraction gaps.
 */
function textFallbackBlock(filename: string, notice: string, text: string): DocumentBlock {
  return {
    type: 'text',
    text: `File: ${filename}\n${notice}\nContent: ${text}`,
  };
}

const NOT_EXTRACTED_MARKER = '[binary content not extracted — no text available for this file]';

/**
 * Extracts text content for the degraded path:
 * - `text/*` and other text types → base64 → UTF-8 decode;
 * - `application/pdf` → real per-page text via the existing pdfjs extractor;
 * - unsupported binary types → explicit "not extracted" marker (the file is
 *   never silently dropped, so the model can state the gap).
 */
async function extractTextForFallback(
  mimeType: string,
  filename: string,
  content: string,
): Promise<DocumentBlock> {
  const buffer = Buffer.from(content, 'base64');

  if (mimeType === 'application/pdf') {
    const tmp = path.join(
      os.tmpdir(),
      `lcfallback-${Date.now()}-${Math.random().toString(36).slice(2)}.pdf`,
    );
    try {
      await fs.writeFile(tmp, buffer);
      const pages = await extractPdfPages(tmp);
      const pageTexts = (pages ?? [])
        .map((page, index) => `--- Page ${index + 1} ---\n${page.markdown}`)
        .join('\n\n')
        .trim();
      if (pageTexts.length > 0) {
        return textFallbackBlock(filename, 'Content extracted from PDF text layer:', pageTexts);
      }
      return textFallbackBlock(
        filename,
        'PDF has no extractable text layer.',
        NOT_EXTRACTED_MARKER,
      );
    } catch (error) {
      console.error('PDF text-fallback extraction failed:', error);
      return textFallbackBlock(filename, 'PDF text extraction failed.', NOT_EXTRACTED_MARKER);
    } finally {
      await fs.unlink(tmp).catch(() => undefined);
    }
  }

  if (
    mimeType.startsWith('text/') ||
    mimeType === 'application/json' ||
    mimeType === 'application/xml'
  ) {
    return textFallbackBlock(filename, 'Content decoded as text:', buffer.toString('utf-8'));
  }

  return textFallbackBlock(
    filename,
    `File type "${mimeType}" is not supported for extraction.`,
    NOT_EXTRACTED_MARKER,
  );
}

function getBase64DecodedByteCount(content: string): number {
  let paddingChars = 0;

  if (content.endsWith('==')) {
    paddingChars = 2;
  } else if (content.endsWith('=')) {
    paddingChars = 1;
  }

  return Math.floor((content.length * 3) / 4) - paddingChars;
}

/**
 * Encodes and formats document files for various providers.
 *
 * Callers are responsible for pre-filtering `files` to types the endpoint accepts
 * (e.g., via `supportedMimeTypes` in `processAttachments`). This function processes
 * every file it receives and dispatches to the appropriate provider format:
 * - **Bedrock**: Only encodes types in `bedrockDocumentFormats`; all others are skipped.
 * - **PDF**: Validated via `validatePdf` before encoding.
 * - **Generic types**: Encoded with a provider-specific size check.
 */
export async function encodeAndFormatDocuments(
  req: ServerRequest,
  files: IMongoFile[],
  params: { provider: Providers; endpoint?: string; useResponsesApi?: boolean; model?: string },
  getStrategyFunctions: (source: string) => StrategyFunctions,
): Promise<DocumentResult> {
  const { provider, endpoint, useResponsesApi, model } = params;
  if (!files?.length) {
    return { documents: [], files: [] };
  }

  const encodingMethods: Record<string, StrategyFunctions> = {};
  const result: DocumentResult = { documents: [], files: [] };

  const isBedrock = provider === Providers.BEDROCK;
  const isDocSupported = isDocumentSupportedProvider(provider);

  if (!isDocSupported && !isBedrock) {
    return result;
  }

  const processableFiles = isBedrock
    ? files.filter((file) => isBedrockDocumentType(file.type))
    : files;

  if (!processableFiles.length) {
    return result;
  }

  const configuredFileSizeLimit = getConfiguredFileSizeLimit(req, { provider, endpoint });

  const results = await Promise.allSettled(
    processableFiles.map((file) => {
      return getFileStream(req, file, encodingMethods, getStrategyFunctions);
    }),
  );

  for (const settledResult of results) {
    if (settledResult.status === 'rejected') {
      console.error('Document processing failed:', settledResult.reason);
      continue;
    }

    const processed = settledResult.value;
    if (!processed) continue;

    const { file, content, metadata } = processed;

    if (!content || !file) {
      if (metadata) result.files.push(metadata);
      continue;
    }

    const mimeType = file.type ?? '';

    if (isBedrock && isBedrockDocumentType(mimeType)) {
      const fileBuffer = Buffer.from(content, 'base64');
      const format = bedrockDocumentFormats[mimeType];

      const validation = await validateBedrockDocument(
        fileBuffer.length,
        mimeType,
        fileBuffer,
        configuredFileSizeLimit,
        model,
      );

      if (!validation.isValid) {
        throw new Error(`Document validation failed: ${validation.error}`);
      }

      const sanitizedName = (file.filename || 'document')
        .replace(/[^a-zA-Z0-9\s\-()[\]]/g, '_')
        .slice(0, 200);
      result.documents.push({
        type: 'document',
        document: {
          name: sanitizedName,
          format,
          source: {
            bytes: fileBuffer,
          },
        },
      });
      result.files.push(metadata);
    } else if (file.type === 'application/pdf' && isDocSupported) {
      const pdfBuffer = Buffer.from(content, 'base64');

      if (DISABLE_FILE_CONTENT_PARTS) {
        const block = await extractTextForFallback(mimeType, file.filename, content);
        result.documents.push(block);
        result.files.push(metadata);
        continue;
      }

      const validation = await validatePdf(
        pdfBuffer,
        pdfBuffer.length,
        provider,
        configuredFileSizeLimit,
        model,
      );

      if (!validation.isValid) {
        throw new Error(`PDF validation failed: ${validation.error}`);
      }

      const block = formatDocumentBlock(
        provider,
        mimeType,
        content,
        file.filename,
        useResponsesApi,
      );
      if (block) {
        result.documents.push(block);
        result.files.push(metadata);
      }
    } else if (isDocSupported && !isBedrock) {
      const decodedByteCount = getBase64DecodedByteCount(content);
      if (configuredFileSizeLimit && decodedByteCount > configuredFileSizeLimit) {
        throw new Error(
          `File size (~${(decodedByteCount / 1024 / 1024).toFixed(1)}MB) exceeds the configured limit for ${provider}`,
        );
      }

      if (DISABLE_FILE_CONTENT_PARTS) {
        /**
         * Degraded path: the endpoint cannot consume provider file blocks
         * (Ollama rejects `{type:'file'}` with 400 'invalid message format'),
         * so the content is sent as extracted text instead.
         */
        const block = await extractTextForFallback(mimeType, file.filename, content);
        result.documents.push(block);
        result.files.push(metadata);
        continue;
      }

      const block = formatDocumentBlock(
        provider,
        mimeType,
        content,
        file.filename,
        useResponsesApi,
      );
      if (block) {
        result.documents.push(block);
        result.files.push(metadata);
      }
    }
  }

  return result;
}
