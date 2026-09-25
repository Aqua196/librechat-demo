# RAG 现状事实清单（专项检查起点，2026-09-25）

检查方式：读代码 + docker/env 配置 + 此前代理抓包，未做新假设。

## 真实已实现
- 上传双写：storage（原文件）+ rag_api `/embed`（pgvector）。`api/server/services/Files/process.js` `tool_resource=file_search` 分支。
- 文本层 PDF 真提取：rag_api 原生 loader 提取，`GET /documents` 回读得 chunk + `metadata.page`；无文本层（扫描件）回滚删除并抛 `SCANNED_PDF_ERROR`，不静默建空索引。
- fixture OCR 适配：`fixtureOcrSource` 仅按上传文件 SHA-256 匹配 `demo/assets/fixture.json`；契约 `NormalizedOcrDocument`（docId/sha256/逐页 markdown/页索引/印刷页标）。任意文件不会被映射到样例内容。
- 结构化分块：`prepareOcrChunks` 页内按标题/段落/表格分块（表头随行不拆、标题挂后续段落、1200 字符兜底、句界切长段），chunk 不跨页。
- 检索真进模型：`file_search` 工具 → rag_api `/query`（k=5/文件）→ 片段按距离排序取前 10 → `File:/Relevance:/Content:` 文本进模型上下文。
- 引用溯源：sources artifact（fileId/content/pages/pageRelevance/processingLabel）→ 来源卡片显示文件名/相关度/片段/页码/处理徽标 → 预览原文件 `#page=N`（无坐标，不伪高亮）。
- 页码真实性：chunk digest→页索引映射存 `file.metadata.rag.chunks`（ingest 时以 embedded text 对齐计算），查询时按 digest 反查；`pageIndex=0` 显示为 1 页，无真假值丢失。
- bge-m3 真跑：rag_api `EMBEDDINGS_PROVIDER=ollama EMBEDDINGS_MODEL=bge-m3`，文档与 query 同模型同端点（rag_api 内部统一）。
- 权限基础：向量按 JWT subject 归属；query 带用户 JWT，rag_api 按归属过滤；删除仅 owner（`files.js` ownedFiles）；向量删失败则文件不删（crud.js）。
- 扫描件：无文本层 → 删除已嵌向量并报错，不会静默成功。

## 部分实现
- 状态区分：embedding 同步阻塞上传；失败=整个上传报错（无"处理中/失败"持久状态，重试=重新上传；失败不建孤儿记录）。诚实但无显式状态机。
- 引用 ID 校验：`\ue202turn0fileN` 锚点仅当 `fileCitations=true`（权限门控）时发给模型；服务端对锚点存在性的后端校验未核实。
- 相邻上下文：单 chunk 直接进模型，无邻近片段补充。

## 模拟
- OCR：fixture 契约级模拟（sha256 限匹配、标「示例 OCR 输出」、仅示例 PDF）。真实 OCR 接 `resolveOcrDocument` 单点。

## 缺失
- §四.B 配对导入：无「原 PDF + 逐页 Markdown」受控导入入口。
- chunk 元数据：无 chunkId/章节路径/embedding 索引版本/源文件哈希（native 路径）入 `metadata.rag`；未存未清洗原文。
- 重复上传/重嵌去重、索引版本隔离：未验证，估计无。
- 原生 PDF 路径跨页条款：rag_api 按 CHUNK_SIZE=1500/OVERLAP=190 机械切分，无页内结构分块（仅 fixture 路径有结构分块）。
- 无答案拒答约束、证据预算管理：靠模型自觉，无显式机制。
- 评测集：仅演示样例 + 3 问；无权限/生命周期/失败注入的系统测试。

## 待验疑点（列入 Agent C 测试）
- 跨用户：向量归属过滤是否阻止 B 用户检索/打开 A 用户文件（file_id 猜测、citation URL、共享缓存）。
- 重复上传同 PDF：是否产生重复 chunk/重复召回。
- `#page=N` 首/中/末页浏览器实际定位。
- 全文注入伪 RAG：file_search 未触发时是否仍注入全文（代码上不会——内容只在工具结果里）。
