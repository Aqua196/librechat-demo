# 实现说明（开发者向）

改动分两块：自主发挥（B）、PDF RAG（C）。基线 `9e74cc0`，工作分支已合入 `demo`。

## 自主发挥（autonomyLevel）

| 层 | 位置 | 行为 |
|---|---|---|
| 前端控件 | 输入区 `Chat/Input/QuickSettings.tsx`（BadgeRow 中的「常用参数」弹层，复用 Dynamic* 控件 + `useSetIndexOptions`；`autonomyLevel`/`reasoning_effort`/`maxContextTokens` 从 SidePanel/Parameters 渲染层过滤，面板只留高级项） | 原生 Slider，1–5 步进，当前档名实时显示；en locale 键 `com_ui_autonomy*` 中文文案 |
| 契约 | `packages/data-schemas/src/schemas/compact.ts` 等 presetSchema/convoSchema | `autonomyLevel: int, 1..5, default 3`；非法值 `normalizeAutonomyLevel`→3 |
| 持久化 | convo mongoose schema `schema/defaults.ts` + saveConvo `$set` 透传 | 随会话存取；换模型/刷新保留；不新增表/事件源 |
| 服务端注入 | `packages/api/src/agents/autonomy.ts` + `initialize.ts`（extractLibreChatParams → `appendAdditionalInstructions`） | 档 1/2/4/5 → `AUTONOMY_INSTRUCTIONS[level]` + `AUTONOMY_SHARED_CONSTRAINT` 追加进 `agent.additional_instructions`；档 3 → `null` 不追加；不碰 system prompt/tools/temperature |

红线验证：5→3 后新请求注入为空（`resolveAutonomyInstruction(3)===null`）；模板只在服务端 map，字段不转发 provider API，不伪装 user 消息，不改共享 agent 对象。

## PDF RAG（fixture + 原生 File Search）

```
上传 ─ process.js(dual storage: 原 PDF 存 storage + uploadVectors 向量化)
      └─ ingest.ts::embedFileForRag
          ├─ resolveOcrDocument → fixtureOcrSource.match: sha256 匹配？
          │   YES → prepareOcrChunks（按页、不跨页、表格原子、标题附属下文）
          │         → 每块单独 POST /embed（同 file_id，rag_api 追加行）
          │         → readbackDocuments → 每条记录按文本归属回写 pageIndices
          │   NO  → 原生 loader /embed；0 字符 → delete(file_id) 回滚 + SCANNED_PDF_ERROR
          └─ file.metadata.rag = {mode,label,documentId,sourceSha256,title,pageCount,chunks[{digest,pageIndices}]}
检索 ─ fileSearch.js: /query → metadata.digest 查 file.metadata.rag.chunks → pageIndices
      → sources[] 附 pages(1基)/pageRelevance/metadata.processingMode+Label
前端 ─ RetrievalCall: extractFileSources 按 fileId 合并 + extractRawFileSources 保原始块
      mergeRetrievalResults：parsedResults 卡片按 filename+chunk 内容匹配回原始块取页码
      FilePreviewDialog: pdfAnchorPage=最高相关页 → blob url#page=N
```

关键坑：
- **rag_api `/embed` 同 file_id 追加**不覆盖——fixture 用「每块一次 /embed」实现按页分块（合并文本会被 rag_api 重分块跨页）。
- **`page || null` 会把第 0 页判无页码**——用 `typeof page === 'number'`。
- **parsedResults 渲染路径**才是真实展示路径——sources 合并后按 chunk 内容匹配，页码才落到每块卡片。
- **OCR 适配点**：`resolveOcrDocument` 内部 `fixtureOcrSource.match` 校验真实 sha256，且只放行示例 documentId；真实 OCR 接在同一点（`OCRSource` 接口返回 `pages[]` 契约即可），对外模式键 `ocr` 已预留。
- **扫描件**：全文提取为 0 字符 → 回滚向量 + `SCANNED_PDF_ERROR`，绝不静默返回空结果。

## 演示数据
`demo/scripts/generate_sample_pdf.py`（reportlab STSong-Light）同源产出 `assets/*.pdf` + `assets/fixture.json`（pages[] 即页码映射：pageIndex/printedPageLabel/markdown）。可重跑；sha256 变化会随 fixture 一起重算。

## 测试
- `packages/api/src/files/ingest.spec.ts` + `chunks.spec.ts` + `fixture.spec.ts`：分块边界、digest 归属、fixture 校验、/embed 每块一次、`readback` 合并。`cd packages/api && npx jest files`。
- UI 验收路径见 `acceptance-record.md`。
