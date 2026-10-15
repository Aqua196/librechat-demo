# LibreChat AI Chat + PDF RAG 小样例（demo 分支）

基于 **LibreChat v0.8.7**（commit `9e74cc0`）构建的可运行小样例，演示两项能力：

1. **五档「自主发挥」滑条** —— 输入框下方「常用参数」弹层中的 `autonomyLevel`（1 严格 / 2 克制 / 3 模型默认 / 4 主动 / 5 充分探索），按会话持久化，服务端模板映射注入 `additional_instructions`；档 3 不注入任何内容。思考强度与上下文长度同在该弹层，左侧参数面板只留高级项。
2. **真实 PDF RAG 引用链** —— 复用原生 rag-api + File Search：虚构示例 PDF（4 页中文）按页分块入向量库，检索回引用卡片显示页码，点击文件名打开鉴权下载的原 PDF 并定位到被引页。

另含：本地 Ollama 真实模型链路（qwen2.5:3b 聊天 + bge-m3 向量），模拟 OCR 适配器（仅对 sha256 匹配的示例 PDF 生效）。

## 架构

```
浏览器 ──► LibreChat (api/ + client/, :3080)
            ├─ 自主发挥 ──► packages/api::autonomy.ts → agent.additional_instructions
            ├─ File Search ──► rag_api (:8000, docker)
            │                   └─ pgvector (:5433, docker)  ← bge-m3 向量
            ├─ chat-mongodb (:27017, docker)
            ├─ chat-meilisearch (:7700, docker)
            └─ 聊天/向量模型 ──► Ollama (:11434, 宿主机, qwen2.5:3b / qwen3:4b / bge-m3)
```

## 环境要求

- Node.js v24.16.0，npm 11.x
- Docker（mongo / pgvector / rag_api / meilisearch 四个容器）
- Ollama ≥ 0.6（宿主机），模型：`ollama pull qwen2.5:3b && ollama pull bge-m3`
  - **必须**让 Ollama 监听 `0.0.0.0`，否则 rag_api 容器够不到向量服务：
    `systemctl edit ollama` → `[Service]\nEnvironment="OLLAMA_HOST=0.0.0.0"` → `systemctl restart ollama`
  - **上下文窗口**：Ollama 默认 num_ctx ≈2048，超长 prompt 会被静默左截断（连 system/RAG 证据一起丢）。演示模型用 `qwen2.5:3b-32k` 变体扩大窗口：
    `printf 'FROM qwen2.5:3b\nPARAMETER num_ctx 32768\n' > /tmp/Modelfile && ollama create qwen2.5:3b-32k -f /tmp/Modelfile`
    实测有效输入窗口约为 num_ctx 一半（32768 时 ≥9.8k tokens 全进入）。
  - **对话摘要**：yaml `summarization.enabled: true`（不配 provider/model 时自动复用当前会话模型与端点）。窗口满时 SDK 先让同一模型写 checkpoint 摘要，再以 `## Conversation Summary` system 消息续聊——已实测触发；摘要质量随模型能力（qwen2.5:3b 会丢细节代号），且触发摘要的那一轮用户消息会被 checkpoint 取代。
  - **摘要产出保护**：摘要输出有 token 上限（`maxSummaryTokens`），中断残留的半成品摘要不入库；引用锚点按真实 turn 对齐，详见 `docs/context-summarization.md`。

## 启动

```bash
# 1. 配置（仓库根目录；demo/config/ 下有可提交的副本）
cp demo/config/librechat.demo.yaml librechat.yaml
cp demo/config/docker-compose.override.demo.yaml docker-compose.override.yaml
cp .env .env            # 或使用 demo/.env.example 里的关键变量

# 2. 依赖服务
docker compose up -d chat-mongodb vectordb rag_api chat-meilisearch

# 3. 构建 + 后端
npm install
npm run build
npm run backend         # http://localhost:3080
```

`.env` 中与演示相关的关键项见 `demo/.env.example`：`RAG_API_URL=http://localhost:8000`、`EMBEDDINGS_PROVIDER=ollama`、`EMBEDDINGS_MODEL=bge-m3`、`SEARCH=true`、`MEILI_HOST`。

## 演示复现

1. 注册/登录（演示账号 `demo@example.com`，密码见 `demo/.env.example` 注释；首次需自行注册后把 `users` 集合里 `emailVerified` 置 true）。
2. 模型切到 `Ollama (Local)` → `qwen2.5:3b-32k`（默认列表首项；32k 上下文窗口变体）。
3. 输入框下方点「常用参数」弹层，把「自主发挥」拖至「主动」——刷新会话仍在（按会话持久化）。
4. 回「模型默认」，点输入框附件按钮上传 `demo/assets/starbridge-device-booking-demo.pdf`。
5. 提问 **「预约开始后多久没签到会被释放？」** → 回答 **17 分钟**，工具调用展开可见来源卡片（文件名/相关度/处理方式徽标/Pages 行）。
6. 点击卡片文件名 → 预览对话框打开原 PDF 并定位到被引页（URL `#page=N`）。
7. 追问 **「需要交多少押金？」** → 模型应如实回答文档未写明（不编押金金额）。

详见 `docs/demo-script.md`（约 3 分钟演示脚本）。

## 目录

| 路径 | 内容 |
|---|---|
| `assets/starbridge-device-booking-demo.pdf` | 4 页虚构中文 PDF |
| `assets/fixture.json` | 同源生成的逐页 markdown + 页码映射（fixture 契约） |
| `scripts/generate_sample_pdf.py` | PDF/fixture 生成脚本（同源可重跑） |
| `config/` | librechat.yaml / docker-compose.override 演示副本 |
| `docs/` | 一页方案、实现说明、验收记录、演示脚本、RAG 链路说明 |
| `screenshots/` | 真实演示截图 |
| `testing-librechat-ui/` | UI 测试技能文件 |

## 停止

`docker compose stop chat-mongodb vectordb rag_api chat-meilisearch`，前端按 Ctrl+C 停 `npm run backend`。

## 已知边界（诚实清单）

- OCR 为**模拟**（fixture）：仅 sha256 匹配的示例 PDF 走「示例 OCR 输出」路径；普通文字型 PDF 走原生「PDF 文本提取」；扫描件回滚并报「暂不支持」。
- 引用展示为**来源卡片**（LibreChat 原生 UI），非行内 `\ue202` 角标；原文定位到「卡片命中的最高相关页」，非行内逐句页码。
- 小参数本地模型（3B）偶发工具参数生成不规范导致单次检索失败，重试即可——属模型能力边界，非链路缺陷。
- 无远端可写仓库，演示改动留在本机 `demo` 分支；多 Agent 协作见 `docs/acceptance-record.md`。
