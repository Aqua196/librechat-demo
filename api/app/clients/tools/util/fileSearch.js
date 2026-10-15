const axios = require('axios');
const { logger } = require('@librechat/data-schemas');
const { tool } = require('@librechat/agents/langchain/tools');
const { generateShortLivedToken } = require('@librechat/api');
const { Tools, EToolResources } = require('librechat-data-provider');
const { filterFilesByAgentAccess } = require('~/server/services/Files/permissions');
const { getFiles } = require('~/models');

const fileSearchJsonSchema = {
  type: 'object',
  properties: {
    query: {
      type: 'string',
      description:
        "A natural language query to search for relevant information in the files. Be specific and use keywords related to the information you're looking for. The query will be used for semantic similarity matching against the file contents.",
    },
  },
  required: ['query'],
};

/** Adjacent chunks below this size may ride inside a hit's evidence block. */
const NEIGHBOR_MAX_CHARS = 600;
/** Cap on the combined evidence text returned to the model. */
const EVIDENCE_BUDGET_CHARS = 12000;

/**
 *
 * @param {Object} options
 * @param {ServerRequest} options.req
 * @param {Agent['tool_resources']} options.tool_resources
 * @param {string} [options.agentId] - The agent ID for file access control
 * @returns {Promise<{
 *   files: Array<{ file_id: string; filename: string; fromAgent: boolean }>,
 *   toolContext: string
 * }>}
 */
const primeFiles = async (options) => {
  const { tool_resources, req, agentId } = options;
  const file_ids = tool_resources?.[EToolResources.file_search]?.file_ids ?? [];
  const agentResourceIds = new Set(file_ids);
  const resourceFiles = tool_resources?.[EToolResources.file_search]?.files ?? [];

  // Get all files first
  const allFiles = (await getFiles({ file_id: { $in: file_ids } }, null, { text: 0 })) ?? [];

  // Filter by access if user and agent are provided
  let dbFiles;
  if (req?.user?.id && agentId) {
    dbFiles = await filterFilesByAgentAccess({
      files: allFiles,
      userId: req.user.id,
      role: req.user.role,
      agentId,
    });
  } else {
    dbFiles = allFiles;
  }

  dbFiles = dbFiles.concat(resourceFiles);

  let toolContext = `- Note: Semantic search is available through the ${Tools.file_search} tool but no files are currently loaded. Request the user to upload documents to search through.`;

  const files = [];
  for (let i = 0; i < dbFiles.length; i++) {
    const file = dbFiles[i];
    if (!file) {
      continue;
    }
    if (i === 0) {
      toolContext = `- Note: Use the ${Tools.file_search} tool to find relevant information within:`;
    }
    toolContext += `\n\t- ${file.filename}${
      agentResourceIds.has(file.file_id) ? '' : ' (just attached by user)'
    }`;
    files.push({
      file_id: file.file_id,
      filename: file.filename,
      fromAgent: agentResourceIds.has(file.file_id),
      metadata: file.metadata,
    });
  }

  return { files, toolContext };
};

/**
 *
 * @param {Object} options
 * @param {string} options.userId
 * @param {Array<{ file_id: string; filename: string; fromAgent?: boolean }>} options.files
 * @param {string} [options.entity_id]
 * @param {boolean} [options.fileCitations=false] - Whether to include citation instructions
 * @returns
 */
/**
 * Embedding/index fingerprint a file's chunks were produced under
 * (`<model>@<chunkSize>/<overlap>` or `RAG_INDEX_VERSION`). A file ingested
 * under a different config holds vectors from another space — mixing them
 * into retrieval would silently corrupt results, so mismatched files are
 * excluded from querying. Files without the field (pre-provenance uploads)
 * are allowed: their compatibility cannot be determined.
 */
const currentIndexVersion = () =>
  process.env.RAG_INDEX_VERSION ??
  `${process.env.EMBEDDINGS_MODEL ?? 'bge-m3'}@${process.env.CHUNK_SIZE ?? '1500'}/${process.env.CHUNK_OVERLAP ?? '190'}`;

const compatibleFiles = (files) => {
  const expected = currentIndexVersion();
  const incompatible = files.filter(
    (file) =>
      typeof file?.metadata?.rag?.indexVersion === 'string' &&
      file.metadata.rag.indexVersion !== expected,
  );
  if (incompatible.length > 0) {
    logger.warn(
      `[${Tools.file_search}] excluding ${incompatible.length} file(s) embedded under a different index version (${expected})`,
      incompatible.map((f) => f.file_id),
    );
  }
  return files.filter((file) => !incompatible.includes(file));
};

const createFileSearchTool = async ({ userId, files, entity_id, fileCitations = false }) => {
  return tool(
    async ({ query }) => {
      const searchable = compatibleFiles(files);
      if (searchable.length === 0) {
        return [
          files.length > 0
            ? 'Attached files were embedded under a different index version and cannot be searched. Re-upload the file to index it with the current embedding configuration.'
            : 'No files to search. Instruct the user to add files for the search.',
          undefined,
        ];
      }
      const jwtToken = generateShortLivedToken(userId);
      if (!jwtToken) {
        return ['There was an error authenticating the file search request.', undefined];
      }

      /**
       * @param {import('librechat-data-provider').TFile & { fromAgent?: boolean }} file
       * @returns {{ file_id: string, query: string, k: number, entity_id?: string }}
       */
      const createQueryBody = (file) => {
        const body = {
          file_id: file.file_id,
          query,
          k: 5,
        };
        // User-attached files are embedded under the user id (no entity);
        // only agent knowledge-base files carry the agent's entity_id.
        // Sending entity_id for user attachments makes the RAG API's entity
        // filter return no results for them. When files are provided by
        // primeFiles, fromAgent is always set; for callers that pass files
        // directly without the flag, the safe default is unscoped (no
        // entity_id).
        if (!entity_id || file.fromAgent !== true) {
          return body;
        }
        body.entity_id = entity_id;
        logger.debug(`[${Tools.file_search}] RAG API /query body`, body);
        return body;
      };

      const queryPromises = searchable.map((file) =>
        axios
          .post(`${process.env.RAG_API_URL}/query`, createQueryBody(file), {
            headers: {
              Authorization: `Bearer ${jwtToken}`,
              'Content-Type': 'application/json',
            },
          })
          .catch((error) => {
            logger.error('Error encountered in `file_search` while querying file:', error);
            return null;
          }),
      );

      const results = await Promise.all(queryPromises);
      const validResults = results.filter((result) => result !== null);

      if (validResults.length === 0) {
        return ['No results found or errors occurred while searching the files.', undefined];
      }

      // digest -> 0-based page indices, built from each file's ingest-time
      // metadata.rag chunk map (fixture uploads carry real page indices;
      // native PDFs carry the loader's own page field).
      const pageIndexMaps = searchable.map((file) => {
        const chunks = file?.metadata?.rag?.chunks;
        if (!Array.isArray(chunks) || chunks.length === 0) {
          return null;
        }
        const map = new Map();
        for (const chunk of chunks) {
          if (typeof chunk?.digest === 'string') {
            map.set(chunk.digest, chunk.pageIndices ?? []);
          }
        }
        return map;
      });

      // digest -> position + section of the chunk within its file's
      // ingest-time chunk list. The list follows document order, so
      // index ± 1 locates a hit's adjacent context.
      const chunkInfoMaps = searchable.map((file) => {
        const chunks = file?.metadata?.rag?.chunks;
        if (!Array.isArray(chunks) || chunks.length === 0) {
          return null;
        }
        const map = new Map();
        chunks.forEach((chunk, index) => {
          if (typeof chunk?.digest === 'string' && !map.has(chunk.digest)) {
            map.set(chunk.digest, { index, sectionPath: chunk.sectionPath });
          }
        });
        return map;
      });

      // Results stay index-aligned with `files` (failed queries are null and
      // skipped here), so metadata lookup is always against the right file.
      const rankedResults = results
        .flatMap((result, fileIndex) => {
          if (result === null) {
            return [];
          }
          const file = searchable[fileIndex];
          const pageIndexMap = pageIndexMaps[fileIndex];
          const chunkInfoMap = chunkInfoMaps[fileIndex];
          return result.data.map(([docInfo, distance]) => {
            const digest = docInfo?.metadata?.digest;
            const chunkInfo = typeof digest === 'string' ? chunkInfoMap?.get(digest) : undefined;
            let pageIndices = typeof digest === 'string' ? pageIndexMap?.get(digest) : undefined;
            if (pageIndices == null) {
              const nativePage = docInfo?.metadata?.page;
              pageIndices = typeof nativePage === 'number' ? [nativePage] : [];
            }
            return {
              filename: file?.filename ?? docInfo?.metadata?.source?.split('/').pop() ?? 'unknown',
              content: docInfo.page_content,
              distance,
              file_id: file?.file_id,
              fileIndex,
              // Internal pageIndex is 0-based; display pages shift +1.
              pageIndices,
              digest: typeof digest === 'string' ? digest : undefined,
              sectionPath: chunkInfo?.sectionPath,
              processingMode: file?.metadata?.rag?.mode,
              processingLabel: file?.metadata?.rag?.label,
            };
          });
        })
        .sort((a, b) => a.distance - b.distance);

      // The same chunk text can surface through multiple files (e.g.
      // re-uploads) or repeated hits; keep only its highest-scoring
      // occurrence so the evidence isn't repeated.
      const seenContents = new Set();
      const dedupedResults = rankedResults.filter((result) => {
        if (seenContents.has(result.content)) {
          return false;
        }
        seenContents.add(result.content);
        return true;
      });

      // When a hit's chunk sits next to another retrieved chunk from the
      // same file (index ± 1 in the ordered chunk list) and that neighbor
      // is short, the neighbor rides inside the hit's evidence block as
      // adjacent context instead of occupying its own top-N slot.
      const hitsByDigest = new Map();
      for (const result of dedupedResults) {
        if (typeof result.digest === 'string') {
          hitsByDigest.set(`${result.fileIndex}:${result.digest}`, result);
        }
      }
      const foldedInto = new Map();
      for (const result of dedupedResults) {
        if (foldedInto.has(result)) {
          continue;
        }
        const chunkInfo =
          typeof result.digest === 'string'
            ? chunkInfoMaps[result.fileIndex]?.get(result.digest)
            : undefined;
        const chunks = searchable[result.fileIndex]?.metadata?.rag?.chunks;
        if (chunkInfo == null || !Array.isArray(chunks)) {
          continue;
        }
        for (const neighborIndex of [chunkInfo.index - 1, chunkInfo.index + 1]) {
          const neighborDigest = chunks[neighborIndex]?.digest;
          const neighbor =
            typeof neighborDigest === 'string'
              ? hitsByDigest.get(`${result.fileIndex}:${neighborDigest}`)
              : undefined;
          if (
            neighbor == null ||
            foldedInto.has(neighbor) ||
            neighbor.distance <= result.distance ||
            (neighbor.content?.length ?? 0) >= NEIGHBOR_MAX_CHARS
          ) {
            continue;
          }
          foldedInto.set(neighbor, result);
          (result.adjacent ??= []).push(neighbor.content);
        }
      }

      const keptResults = dedupedResults.filter((result) => !foldedInto.has(result)).slice(0, 10);

      // Combined evidence text stays within budget: whole lowest-score
      // chunks are dropped (never mid-sentence). Citation anchors are
      // emitted per surviving block, so they always line up with the
      // evidence the model actually receives.
      const formattedResults = [];
      let evidenceChars = 0;
      for (const result of keptResults) {
        const resultChars =
          (result.content?.length ?? 0) +
          (result.adjacent ?? []).reduce((sum, text) => sum + text.length, 0);
        if (formattedResults.length > 0 && evidenceChars + resultChars > EVIDENCE_BUDGET_CHARS) {
          break;
        }
        formattedResults.push(result);
        evidenceChars += resultChars;
      }

      if (formattedResults.length === 0) {
        return [
          'No content found in the files. The files may not have been processed correctly or you may need to refine your query.',
          undefined,
        ];
      }

      const formattedString = formattedResults
        .map(
          (result, index) =>
            `File: ${result.filename}${
              fileCitations ? `\nAnchor: \\ue202turn0file${index} (${result.filename})` : ''
            }\nRelevance: ${(1.0 - result.distance).toFixed(4)}\n${
              typeof result.sectionPath === 'string' && result.sectionPath.length > 0
                ? `Section: ${result.sectionPath}\n`
                : ''
            }Content: ${result.content}${(result.adjacent ?? [])
              .map((text) => `\nAdjacent context (surrounding passage, same file): ${text}`)
              .join('')}\n`,
        )
        .join('\n---\n');

      const sources = formattedResults.map((result, index) => {
        const displayPages = result.pageIndices.map((pageIndex) => pageIndex + 1);
        return {
          type: 'file',
          fileId: result.file_id,
          content: result.content,
          fileName: result.filename,
          relevance: 1.0 - result.distance,
          // `turn0file{anchorIndex}` emitted in the evidence text above maps
          // 1:1 onto this array position — keep it stable through any later
          // re-sort/limit so citation anchors never drift onto another source.
          anchorIndex: index,
          pages: displayPages,
          pageRelevance: displayPages.reduce(
            (acc, page) => ({ ...acc, [page]: 1.0 - result.distance }),
            {},
          ),
          ...(typeof result.sectionPath === 'string' && result.sectionPath.length > 0
            ? { sectionPath: result.sectionPath }
            : {}),
          metadata: result.processingMode
            ? {
                processingMode: result.processingMode,
                processingLabel: result.processingLabel,
              }
            : undefined,
        };
      });

      return [formattedString, { [Tools.file_search]: { sources, fileCitations, turn: 0 } }];
    },
    {
      name: Tools.file_search,
      responseFormat: 'content_and_artifact',
      description: `Performs semantic search across attached "${Tools.file_search}" documents using natural language queries. This tool analyzes the content of uploaded files to find relevant information, quotes, and passages that best match your query. Use this to extract specific information or find relevant sections within the available documents.${
        fileCitations
          ? `

**CITE FILE SEARCH RESULTS:**
Use the EXACT anchor markers shown below (copy them verbatim) immediately after statements derived from file content. Reference the filename in your text:
- File citation: "The document.pdf states that... \\ue202turn0file0"  
- Page reference: "According to report.docx... \\ue202turn0file1"
- Multi-file: "Multiple sources confirm... \\ue200\\ue202turn0file0\\ue202turn0file1\\ue201"

**EVIDENCE-BOUND ANSWERS:** Answer strictly from the excerpts this tool returns — they are the complete evidence available for the files. If the excerpts do not contain the answer, say so explicitly and state what is missing; never invent clauses, amounts, dates, page numbers, or other details that are not present in the returned content.

**CRITICAL:** Output these escape sequences EXACTLY as shown (e.g., \\ue202turn0file0). Do NOT substitute with other characters like † or similar symbols.
**ALWAYS mention the filename in your text before the citation marker. NEVER use markdown links or footnotes.**`
          : ''
      }`,
      schema: fileSearchJsonSchema,
    },
  );
};

module.exports = { createFileSearchTool, primeFiles, fileSearchJsonSchema };
