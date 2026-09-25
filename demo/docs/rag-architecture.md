# RAG 实际架构与代码路径（本次核实版）

## 两条真实存在的检索路径

| | 路径 A：上下文注入 | 路径 B：file_search 工具 |
|---|---|---|
| 触发 | 消息附件（paperclip 普通附加 / API `message_file=true`，`context=message_attachment`） | 文件以 file_search 资源身份接入会话（UI「Upload for File Search」/ agent 资源），agent 绑定 file_search 工具 |
| 代码 | `api/app/clients/prompts/createContextHandlers.js` | `api/app/clients/tools/util/fileSearch.js`（经 `handleTools.js` 绑定） |
| 检索 | 每文件 `POST rag_api /query` `k=4`，用户 JWT（req.user.id 派生） | 每文件 `POST /query` `k=5`，用户 JWT；结果汇总取 top-10 |
| 进模型方式 | 片段文本注入 **system 消息** `<context><contextItem>` | 工具消息正文 `File/Anchor/Relevance/Section/Content` + sources artifact |
| 引用/卡片 | 无（prompt 要求"不要提及 context 来源"） | RetrievalCall 卡片：文件名、相似度%、`Pages: N`、processing 徽标、章节路径；点击 → FilePreviewDialog `#page=N` |
| 权限 | JWT 服务端派生，rag_api 按 subject 过滤（不可绕过） | 同左 + `filterFilesByAgentAccess` 预过滤 |
| 本次改动 | 未动（记录差异） | 去重、邻近上下文并入、~12k 证据预算、sectionPath 透传、证据约束指令、相似度文案修正 |

已抓包证实（`demo/tools/logging-proxy.js` 捕获服务端发往 Ollama 的请求体）：问题"总监级一线城市住宿上限" → 注入 2 个 contextItem（恰好是跨页条款第七条在页1尾/页2头的两块）→ 答案"1,200元"正确。证据确实进模型，不是只显示在卡片。

## 处理链路（上传）

`api/server/services/Files/process.js` → `packages/api/src/files/ingest.ts#embedFileForRag`：

1. `resolveOcrDocument` 顺序匹配 `OcrDocumentSource[]`：`fixtureOcrSource`（sha256 只认示例PDF）→ `pairedOcrSource`（`demo/ocr-pairs/<sha256>.json` 管理员配对导入）→ `pdfjsOcrSource`（pdfjs-dist 真实文本层提取，`extract.ts`）。
2. 命中任一 → `prepareOcrChunks`（`chunks.ts`）：页内按标题/段落/表格结构分块，跨页继承章节上下文，产 `chunkId`/`sectionPath` → 每 chunk 单独 `/embed`（绕过 rag_api 二次切分）→ 回读按 digest 对齐出 `pageIndices`。
3. 未命中：PDF 走 rag_api 原生 `/embed`（`parser='rag-api'`，回读 `metadata.page`）；提取为空（扫描件）→ 删除已写向量并抛「需要 OCR」错误，**不留空索引**；非 PDF 直接原生 embed。
4. `file.metadata.rag` 持久化（data-schemas file.ts 已扩字段）：mode/label/parser/embeddingModel/indexVersion/sourceSha256/rawMarkdown/chunks[digest,pageIndices,chunkId,sectionPath,charCount]。embed 失败 = 整个上传失败，无孤儿记录。
5. embedding 侧：rag_api `EMBEDDINGS_PROVIDER=ollama` `EMBEDDINGS_MODEL=bge-m3`（容器实测在跑），文档与查询同模型。`indexVersion=bge-m3@1500/190` 指纹记录，检索时 `compatibleFiles` 剔除不一致文件（防配置变更后新旧向量混用）。

## 真实 vs 模拟

- **真实**：上传→分块→bge-m3 向量→检索→证据进模型（抓包证实）→卡片/页定位；权限按 JWT 隔离（C 实测 403/404/401 全绿）；扫描件显式报错；重复内容由检索去重消化。
- **模拟/边界**：OCR 本身未接——fixture（sha256 限定）与配对导入（管理员 sha256 键控）模拟"OCR 之后的所有环节"；真实 OCR 只需实现第三个 `OcrDocumentSource`（见 `demo/docs/ocr-seam.md`）。
- **明确限制**：注入路径无卡片/引用（LibreChat 原生行为）；qwen3:4b 不主动发工具调用（小模型限制，qwen2.5:3b 可）；模型正文可能编造页码（已有证据约束指令缓解，卡片元数据始终正确）。
