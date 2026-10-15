# 上下文压缩（summarization）实测说明

demo 复用上游 `@librechat/agents` 的 summarize 节点：`summarization.enabled: true` 且不配 provider/model 时，SDK 用会话自己的 endpoint+model 写 checkpoint 摘要（proxy 实测：摘要请求打到 `qwen2.5:3b-32k`，后续轮注入 `## Conversation Summary`）。

## 已验证行为

- 摘要持久化为 assistant 消息的 `content[]` 内 `type:'summary'` 块（含 `tokenCount`、`boundary.{messageId,contentIndex}`、`model/provider`），重载时按 boundary 位置丢弃其前历史。
- 触发摘要的那一轮用户消息被 checkpoint 取代；摘要质量随小模型能力（3B 会丢代号细节）。
- `maxContextTokens` 是有效预算的唯一入口：effective ≈ `maxContextTokens × (1 − reserveRatio)`。

## 本分支加的保护（f9a8cbb）

- **摘要输出上限**：`maxSummaryTokens` 映射到模型的输出 token 参数（`maxOutputTokens`/`max_tokens`），由 provider 侧真正限长——之前 1500 预算下摘要膨胀到 1241 token 挤爆指令区导致 `empty_messages`。
- **中断保护**：`filterPersistableAbortContent` 丢弃没有正文的 summary part；半成品摘要不会成为下一轮的压缩边界。
- **引用锚点防漂移**：file_search 证据的 `\ue202turn{T}file{I}` 锚点与 sources 数组下标一一对应（新增 `anchorIndex` 字段），附件回传 `turn`，Citations 后处理与 `useSearchResultsByTurn` 都按声明的 turn 键控，重排/重放后锚点仍指向同一来源块。
- **并发上限**：`.env` 的 `CONCURRENT_MESSAGE_MAX=1`，同用户串行，避免同会话 job 互相替换产生交错写。

## 已知边界（如实）

- 触发轮可能显示 checkpoint 风格输出；低合成预算仍可能 `empty_messages`。
- 撤销文件权限后，已被摘要吸收的旧事实不会被回溯抹除。
- 首次压缩的输入未完全限长（依赖 provider 截断）。
