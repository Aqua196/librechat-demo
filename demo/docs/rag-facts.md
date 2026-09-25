# PDF RAG 事实清单（专项检查核实版，2026-09-25）

## 已真实实现（核实=代码+实机）

| 环节 | 核实方式 | 结论 |
|---|---|---|
| 上传→双写 | mongo `embedded:true` + rag_api 文档回读 | 真。文件记录含 `metadata.rag` 全量溯源字段 |
| 文本 PDF 真实提取 | pdfjs-dist 服务端逐页提取（`extract.ts`），CID 字体走 cMap | 真。demo+eval 全部文本 PDF 走 `parser=pdfjs` |
| 结构分块 | `prepareOcrChunks`：页内标题/段落/表格分块，跨页继承章节 | 真。chunk 带 `chunkId`/`sectionPath` |
| 向量索引 | rag_api + pgvector，`EMBEDDINGS_MODEL=bge-m3`，文档/查询同模型，`indexVersion` 指纹+检索侧兼容过滤 | 真。容器在跑 |
| 检索→模型 | **抓包证实**：服务端发往 Ollama 的 system 消息含 2 个 `<contextItem>`（跨页条款的两块）→ 答案 1,200元 正确 | 真。证据确实进模型，非只显示在卡片 |
| 引用/页定位 | RetrievalCall 卡片（相似度%、`Pages:N`、处理徽标、sectionPath）→ FilePreviewDialog `#page=N` 实测页1/页2 均命中 | 真（仅 file_search 工具路径） |
| 权限隔离 | C 黑盒 20 探针全过：user2 列表空/预览403/agent路由空/by-id404/convo下载404/DELETE403/未登录401/跨用户附加静默剥离 | 真。JWT 服务端派生，不可绕过 |
| 扫描件 | doc_f（0 文本层）：无配对 → HTTP 500 显式报错+零记录；装配对后 → 正常 ocr 导入 | 真。两种结果都实测 |
| 配对导入 | `demo/ocr-pairs/<sha256>.json`：页级（doc_f 全链通）+ 整篇降级（doc_a 文档级，pageIndices=[] 不编页码） | 真。实机上传验证 |
| 证据约束 | 无答案问题"家属同行报销" → 如实答"文档未涉及" | 真（UI 实测） |
| 重复内容 | B 去重：相同 digest 只留最高分；C 实测重复上传产第二条记录（设计如此，检索层消化） | 真 |
| 失败状态 | embed 失败=上传整体失败，无"处理中"假态；向量删除失败阻断文件删除 | 真 |

## 部分实现/限制（如实）

- **注入路径无引用**：消息附件走 `<context>` 注入（无卡片/页码）；卡片需 file_search 工具路径（UI 里 File Search 徽标开启时绑定）。
- **模型正文编造**：qwen3:4b 曾答"第 12 页"（文档仅 2 页）。卡片元数据正确；证据约束指令已加（never invent page numbers）但不能根除——标注为残余风险。
- **工具调用率**：qwen3:4b 不主动发 file_search 调用，qwen2.5:3b 可。小模型能力问题，非链路缺陷。
- **自动折叠**：回答流出后卡片块自动收起，需手动展开点卡片。
- **注入路径页信息**：`createContextHandlers` 只用 `page_content`，不透传页码（LibreChat 原生，未改）。

## 模拟（明确标注）

- **OCR 本身**：未接真实 OCR。fixture（sha256 限示例PDF）与 pairedOcrSource（管理员键控导入）模拟"OCR之后的全部环节"；接入点=`resolveOcrDocument` 加第三个 `OcrDocumentSource`（`demo/docs/ocr-seam.md`）。

## 发现并修复的问题（本次）

1. chunks.find 重复文本对齐错乱 → ownerForRecord digest-then-claim（A）。
2. 无配对导入入口 → pairedOcrSource + documentLevel 文档级降级（主）。
3. 原生 PDF 无结构分块 → pdfjs 真实提取接入同一 per-chunk 管线（A）。
4. 无章节路径 → splitMarkdownBlocks 保留标题级 + 跨页继承（A）。
5. data-schemas 会剥离新字段 → file.rag schema 扩 parser/embeddingModel/indexVersion/rawMarkdown/chunkId/sectionPath/charCount（主）。
6. 检索重复片段 → digest 去重留最高分（B）。
7. 证据无预算/无邻接 → ~12k 整chunk预算 + 邻近chunk<600字并入（B）。
8. 证据约束弱 → fileCitations 工具描述加"只按片段作答、缺证据明说、禁编条款/金额/页码"（B）。
9. "相关度"文案易误读为置信度 → 改"片段相似度"（B）。
10. embedding 配置变更混向量风险 → indexVersion 指纹+compatibleFiles 过滤（主）。
11. **Ollama 上下文窗口截断**：默认 num_ctx≈2048，超出部分被静默左截断——实测放在 system 消息里的 secret 整个丢失（prompt_tokens 计 2050）。LibreChat 侧 ~30k 的裁剪预算因此形同虚设：真正瓶颈在 Ollama。修复：`ollama create qwen2.5:3b-32k`（num_ctx 32768，实测 ≥9.8k 输入全进入，有效窗口≈num_ctx 一半），yaml 默认模型切换为该变体。

## 评测（独立 Agent C，黑盒）

- 6 合成PDF + 3 配对JSON + 35 题，`demo/eval/`（run_eval.js/run_checks.js/questions.json/results-*.json/REPORT*.md）。
- 基线：召回命中 28/28（跨页+近似文档区分全对）；权限 20 探针全绿；扫描件显式失败；p50 延迟 30.5s。
- 复测（独立 Agent C-verify，合并后代码，`REPORT-final.md`）：
  - 上传 6/6（扫描件 doc_f 经配对导入全链通，f1/f2 两题全对）；
  - 事实题最终正确 30/30（窗口内 16/30——p50 延迟 30.5s→91.7s、16 题超 120s 评测限时，事后取回均完整正确）；
  - 拒答 3/3；权限/生命周期探针全绿与基线一致；
  - 实机确认 `parser:'pdfjs'`、`indexVersion:'bge-m3@1500/190'`、chunks 带 chunkId/sectionPath/charCount；doc_a 文档级 pair `pageIndices:[]`；
  - 已知项：u1/u2 两条 user2 探针 `msgs=0`（未产出回答，API 上无消息可取，未复现基线的编造引用——记录为待查异常）；延迟 ×3 与大证据上下文+CPU 推理相关，为记录在案的代价。

## 多 Agent 协作实况（如实记录）

- 计划：A=解析分块索引 / B=检索引用 / C=独立评测 / 主=契约+合并+验收。
- 平台实情：shared-VM 子 Agent 被会话模式拒绝（free SWE-2）；改用 separate-VM 子会话 + git bundle 交接（repo 无 remote）。A、B 独立 VM 开发并回传 format-patch（已应用合并）；C 黑盒打公网隧道出独立评测；主 Agent 负责契约、schema、合并、联调、验收。
