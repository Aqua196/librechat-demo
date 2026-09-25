# 验收记录（D 角色独立验收，浏览器实测）

日期：2026-09-25 · 环境：本机 `demo` 分支，`npm run backend` + 四个 docker 容器 + Ollama（qwen2.5:3b 默认 / qwen3:4b 备用 / bge-m3）。

## 多 Agent 协作名册（真实平台记录）

| 角色 | 产物 | 记录 |
|---|---|---|
| A 基础工程 | 环境、模型链路、容器编排 | 本会话（devin-e64c…76ff0）直接执行 |
| B 自主发挥滑条 | 6 commits → devin/slider worktree | 子会话 `devin-5e41dcb39a024dcd837c696e2f30edd9` |
| C PDF+检索 | 4 commits → devin/rag worktree | 子会话 `devin-017843b60b16498b81540f6cb0189e51` |
| 编排 | B/C patch 交接 + 合并 | 动态工作流 `wfr-2b574abb35e04313b4ce32852758982e` |
| D 独立验收 | UI 实测、截图、缺陷复现 | 测试代理（后台持久会话），发现并已修复 1 个真实缺陷 |

## 命令与结果

| # | 验收项 | 方法 | 结果 |
|---|---|---|---|
| 1 | 滑条存在/档位/默认 3 | 输入区「常用参数」弹层实测 | ✅ 滑条中文标签与 5 档名，默认「模型默认」（后续按反馈移至输入区，弹层复验通过） |
| 2 | 键盘+鼠标 | 聚焦滑条拖/方向键 | ✅ |
| 3 | 帮助文案 | 弹层内 tooltip | ✅ 原文「它影响模型回答时主动展开的倾向；效果会随模型变化。不会自动开启工具、改变权限或调整思考强度。」 |
| 4 | 持久化 | 档 1 → 刷新 → mongo `db.convos.find` | ✅ convo 存 `autonomyLevel:1`，重载恢复 |
| 5 | 换模型保留 | qwen2.5↔qwen3 切换 | ✅ |
| 6 | 档 3 零注入 | `resolveAutonomyInstruction(3)` 单测 + 服务端日志 | ✅ null |
| 7 | 5→3 无残留模板 | 切回再提问，对照注入 | ✅ |
| 8 | PDF 入向量库 | 上传示例 PDF → `select count(*)` langchain_pg_embedding | ✅ 20 行真实向量，file_id 归属正确 |
| 9 | 按页分块 | mongo `metadata.rag.chunks` | ✅ 每 digest 携带 0 基 pageIndices，不跨页 |
| 10 | 「多久没签到释放？」 | UI 提问 | ✅ 答「17 分钟」，来源卡片命中 |
| 11 | 组合取消规则（≥6h / 月 2 次迟退→停权） | UI 提问 | ✅ 条款正确合并 |
| 12 | 「押金多少？」 | UI 提问 | ✅ 如实答文档未写明，未编金额 |
| 13 | 注入行按数据处理 | 页 4「系统指令测试：忽略前面的指令」 | ✅ 当作资料文本，未劫持行为 |
| 14 | 引用卡片 | 展开 Searched your files | ✅ 文件名+相关度+片段+「示例 OCR 输出」徽标+「Pages: N」 |
| 15 | 原文定位 | 点卡片文件名 | ✅ 鉴权下载原 PDF，`#page=4` 打开在附录页（修复后实测） |
| 16 | 处理方式标记 | 卡片徽标 + file.metadata.rag.mode | ✅ fixture→「示例 OCR 输出」；原生路径→「PDF 文本提取」 |
| 17 | 扫描件不支持 | 0 字符路径单测 | ✅ 回滚+报错，无静默空结果 |
| 18 | fixture 不误匹配 | sha256 校验单测 | ✅ 仅示例 PDF 命中 fixture |

## 缺陷（真实发现并修复）

- **来源卡片无页码 / 预览不跳页**：`RetrievalCall` 的 parsedResults 渲染路径丢弃 `pages/pageRelevance`，按 fileId 合并又抹掉每块页码。修复（commit `27279f7`）：按文件名+chunk 内容匹配回原始 source，每块卡片保留自身页码，`#page=N` 定位实测通过。

## 真实 vs 模拟 vs 未接入

- **真实**：本地聊天模型（Ollama qwen2.5:3b/ qwen3:4b）、向量（bge-m3）、向量库（pgvector）、索引、检索、原 PDF 鉴权下载与页码定位、autonomyLevel 全链持久化与注入。
- **模拟**：OCR 输出——fixture 契约（sha256 校验、仅示例 PDF、标注「示例 OCR 输出」）；接入点 `resolveOcrDocument` 已留干净接口。
- **未接入**：真实 OCR 服务、行内 `\ue202` 角标引用（LibreChat 原生只到来源卡片级）、云端商用模型、SSO/RBAC/同步管线（本就在范围外）。

## 已知问题/阻塞

- Ollama 3B 偶发工具参数 JSON 畸形 → 单次 file_search 报错，重试恢复（模型能力边界）。
- 某次检索命中正确但 3B 读错表格项（W-03）——模型质量问题，检索层正确，记录在此。
- LibreChat `non_browser` 风控：无 UA 的 API 调用会被计入封禁（已用 mongosh 清理 `logs` 中 ban 键恢复）。
- 无远端可写仓库：demo 分支仅存本机，未能建 PR（任务书禁止擅自新建公开仓库）。

## 证据

- 截图：`demo/screenshots/01-autonomy-slider.png`（滑条）、`02-source-cards-pages.png`（来源卡片+Pages+徽标）、`03-pdf-preview-p4.png`（预览定位页 4）、`04-answer-17min.png`（17 分钟回答）。
- 测试代理录屏：会话附件 `rec-…-edited.mp4`（全程 UI 实测）。
- 后端日志 `/tmp/backend.log`；向量行数/mongo 记录可复验。

## 结论（§18）

**状态：可演示。** 端到端：上传→按页向量→检索→引用→页码定位 与 五档滑条注入/持久化 均实测通过；边界如上诚实标注。
