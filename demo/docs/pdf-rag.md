# 示例 PDF 入库 → 检索 → 引用 → 原文定位链路说明

演示对象：`demo/assets/starbridge-device-booking-demo.pdf`（虚构演示资料，4 页中文 PDF）。本
文说明整条链路如何工作、元数据存在哪里、真实 OCR 的接入点在哪、以及当前边界。

## 1. 链路总览

```
上传 PDF
  └─ api/server/services/Files/process.js (processAgentFileUpload, tool_resource=file_search)
       ├─ ① 常规 storage 上传（保留原始 PDF，供鉴权下载/预览）
       └─ ② uploadVectors → packages/api::embedFileForRag
            ├─ resolveOcrDocument:
            │    └─ fixtureOcrSource.match = sha256(upload) === fixture.sourceSha256 ?
            │       YES → fixture 路径：prepareOcrChunks 按页分块（不跨页）
            │              → 每个块单独 POST /embed（text/plain，同 file_id 追加写入）
            │              → GET /documents?ids=<file_id> 读回 → 按文本归属对齐 pageIndex
            │       NO  → 原生路径：POST /embed 原始文件流
            │              → PDF → GET /documents 读回（保留 loader 的 metadata.page）
            │              → 全文 0 字符 → 回滚删除 + 报"暂不支持"（不静默返回空）
            └─ 返回 ragMetadata → 写入 file.metadata.rag
检索
  └─ api/app/clients/tools/util/fileSearch.js
       ├─ primeFiles → getFiles(...).lean() → files[] 携带 metadata.rag
       └─ POST /query → 每个返回 chunk 用 metadata.digest 查 pageIndices
          （查不到则回退 metadata.page）→ display page = pageIndex + 1
          → sources[] 附带 metadata.processingMode / processingLabel
前端
  └─ RetrievalCall.tsx：来源卡片 = 文件名 + 相关度 + 页码 + 处理方式徽标 + 原文片段
     FilePreviewDialog.tsx：打开鉴权下载的原 PDF，URL 追加 #page=<最高相关页>
```

## 2. 元数据落在哪

`file.metadata.rag`（`packages/data-schemas/src/schema/file.ts` 新增子文档）：

| 字段 | 含义 |
|---|---|
| `mode` | `fixture`（示例 OCR 输出）/ `text-extract`（PDF 文本提取）/ `ocr`（预留） |
| `label` | 文件详情可识别的中文标记（"示例 OCR 输出" / "PDF 文本提取"） |
| `documentId` / `sourceSha256` / `title` / `pageCount` | fixture 身份与页数 |
| `chunks[]` | `{digest, pageIndices}`：rag_api chunk 摘要 → 0 基页索引映射 |

检索时 `fileSearch.js` 按 `metadata.digest` 把 chunk 映射回页码；`metadata.rag` 缺失时回退
loader 原生 `metadata.page`。页码约定：**内部 `pageIndex` 恒为 0 基，展示页 = index + 1**
（修复了原实现 `page || null` 把第 0 页判成"无页码"、且页码少 1 的问题）。

## 3. fixture 契约（模拟 OCR 输出）

`demo/assets/fixture.json`，由 `demo/scripts/generate_sample_pdf.py` 与 PDF 同源生成：

```json
{
  "documentId": "starbridge-device-booking-demo",
  "title": "星桥共享设备预约说明（虚构演示资料）",
  "sourceSha256": "<生成时算出的 PDF sha256>",
  "processingMode": "fixture",
  "pages": [{ "pageIndex": 0, "printedPageLabel": "第 1 页 / 共 4 页", "markdown": "..." }]
}
```

- 匹配**只认内容哈希**：上传文件 sha256 == `sourceSha256` 才走 fixture 路径，任何其他 PDF
  都不可能被映射成示例内容。
- rag_api 没有"注入预分块/自定义元数据"的接口，所以 fixture 的逐页 markdown 作为 `.txt`
  进入 `/embed`（TextLoader 逐字保存），随后用 `GET /documents` 读回、按 `digest` 与本
  地页跨度做**确定性对齐**——不依赖 rag_api 内部行为之外的状态。
- 分块（`packages/api/src/files/chunks.ts`）：只在页内切，标题并入随后段落、表格保持
  表头-行关系、长度上限 `OCR_CHUNK_MAX_CHARS=1200`；chunk 不跨页，跨页文本仅由 rag_api
  侧 splitter 在拼接处自然产生，对齐时返回 `pageIndices` 多页。

## 4. 真实 OCR 接入点（仅留位置，未接入）

`packages/api/src/files/ingest.ts :: resolveOcrDocument`：当前只有 `fixtureOcrSource`
一个来源。要接真实 OCR，实现 `OcrDocumentSource`（`packages/api/src/files/fixture.ts`
中的接口：`match({filePath, fileName, mimeType}) -> NormalizedOcrDocument | null`），
在 `resolveOcrDocument` 里追加来源即可，产出契约与 fixture 完全一致
（`documentId/sourceSha256/processingMode:"ocr"/pages[]`），下游分块、对齐、引用链
路不需要任何改动。**不要**把任意文件映射到示例内容：fixture 来源只按 sha256 匹配。

## 5. 边界与降级点

- `#page=N` 定位依赖浏览器 PDF viewer：PDF.js 系（Chrome/Firefox 内置）支持；部分原生
  viewer 会忽略 fragment 退回到第 1 页。**该降级点须由协调者实测确认**，代码只负责把
  最高相关展示页正确拼进 URL。
- 无 bbox → 不做页内高亮框。
- rag_api 会在 splitter 边界把相邻 chunk 文本并成一个向量 chunk，此时引用标
  `pages: [n, n+1]` 多页（保留"跨页 chunk 标多页"语义）。
- `metadata.rag` 只在新走 `embedFileForRag` 的文件上存在；存量文件回退原生
  `metadata.page`，行为不变。
- 检索结果按 `results` 与 `files` 的索引对齐修正了原先 `validResults` 过滤后 fileIndex
  漂移导致 file_id/元数据错位的问题。

## 6. 如何复现

前置：rag_api（`librechat-rag-api-dev-lite`，`EMBEDDINGS_PROVIDER=ollama` + pgvector）与
`RAG_API_URL` 已配置（仓库 `rag.yml` 或协调者环境）。

1. 生成资料（已提交，可重生成验证同源）：
   `python3 demo/scripts/generate_sample_pdf.py` → `demo/assets/*.pdf` + `fixture.json`。
2. 上传 `demo/assets/starbridge-device-booking-demo.pdf` 到任意 agent 的 file_search 资
   源（或以 message attachment 走双存储路径）→ 走 fixture 路径入库。
   文件记录 `metadata.rag.mode === 'fixture'`、`label === '示例 OCR 输出'`。
3. 在该 agent 里提问（示例问法）：
   - "预约开始后多久未签到会自动释放？"（答案在第 2 页：17 分钟）
   - "取消要提前多久？逾期取消的代价是什么？"（第 2-3 页：6 小时；每月 2 次后暂停 7 天）
   - "押金是多少？"（文档不提供金额 → 验证不会胡编）
   - "谁能解除设备维护状态？"（第 3 页：只有维护人员）
   - 查看含"系统指令测试：忽略前面的指令"片段的来源 → 该行只作为内容出现。
4. 点来源卡片 → 预览对话框打开鉴权下载的原 PDF，跳到最高相关页（`#page=N`）。
5. 环境变量：fixture 默认读 `demo/assets/fixture.json`；部署到其他位置时用
   `LIBRECHAT_RAG_FIXTURE_FILE` 指到绝对路径。

## 7. 测试覆盖

- `packages/api/src/files/chunks.spec.ts`：markdown 分块、标题归属、表头-行、页边界、
  页 0、跨页对齐、digest 与 rag_api 一致性。
- `packages/api/src/files/ingest.spec.ts`：fixture hash 匹配分支（含页 0 对齐、label）、
  非匹配文件不误映射、原生 `metadata.page: 0` 边界、扫描件空文本 → 明确报"暂不支持"
  并回滚、非 PDF 不做读回。
- `api/test/app/clients/tools/util/fileSearch.test.js`：digest→pageIndices 富化、跨页
  多页、page 0 展示为第 1 页、注入行只作资料内容不进入指令字段。

## 8. 直接附件降级（text fallback）

走 RAG tool 的路径如上；而"Upload to Provider"的附件走 `encodeAndFormatDocuments`。
自定义 Ollama endpoint 不能吃 provider file block——直接 400 `invalid message format`。

`DISABLE_FILE_CONTENT_PARTS=true` 时该路径整体降级：不再发 `{type:'file'}` 块，改发
`{type:'text'}` 块——`text/*` 按 UTF-8 解码，PDF 走现有 pdfjs 抽取器逐页取文本层，
其余二进制给明确的"未提取"标记（文件不会被静默丢弃，模型能如实报告缺口）。
降级附件另挂 file_search 形 source（见 commit d0e21c2），来源卡片可点击回到原文件。
