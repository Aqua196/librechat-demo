# 高级参数开关 — 实现与验收记录

## 目标
默认沿用当前模型的默认配置；只有用户主动启用「高级参数」并修改具体项目时，才应用相应覆盖。

## 链路
UI 参数面板 → conversation 字段（`advancedParamsEnabled` / `advancedParamsModel` + 生成参数）→ `POST /api/agents/chat` → `initializeClient` → `initializeAgent`（`extractLibreChatParams` 提取 → `modelOptions`）→ `getOpenAILLMConfig` → 供应商请求。

## 语义
- 会话字段 `advancedParamsEnabled`（布尔，默认缺省=关闭）+ `advancedParamsModel`（覆盖归属模型）。
- 覆盖判定：仅"参数值 !== undefined"才算覆盖——`0`/`false` 是合法覆盖；`undefined` 一律不发（`removeNullishValues` 天然语义）。
- 受控参数清单（`packages/data-provider/src/advancedParams.ts`）：temperature、top_p/topP、topK、frequency_penalty/frequencyPenalty、presence_penalty/presencePenalty、max_tokens/maxTokens/maxOutputTokens、stop。
- 服务端强制门控（`packages/api/src/agents/initialize.ts`）：`advancedOverridesApply({enabled, currentModel, owningModel})` 为假时，从 `endpointOption.model_parameters`（及非 agent 路径的 `agent.model_parameters`）剔除受控键。思考强度/自主发挥/自定义指令/联网搜索/文件/RAG/平台限制不在清单内，不受影响——不是清空整个配置。

## 切换模型策略
前端 `previousModelRef` 在模型变化时清空受控键并重绑 `advancedParamsModel`；服务端在 `advancedParamsModel !== 当前模型` 时同样剔除（纵深防御）。即"换模型即重置覆盖"，不跨模型继承。

## 联网搜索
入口保留；`startupConfig.webSearch` 缺失时行内显示「未配置搜索服务」并置灰，且客户端删除已保存的 `web_search=true`，杜绝"显示已开启实则没搜"。

## 验证方法（§九）
日志代理 `demo/tools/logging-proxy.js`（:11435→:11434）夹在 LibreChat 后端与 Ollama 之间，记录每个 `chat/completions` 请求的全部字段名与受控字段值——验证的是**服务端→供应商**的真实出站请求，非浏览器→后端。验证均为真实请求通过测试捕获代理；未使用供应商密钥（Ollama 本地端点）。

## 三态脱敏请求字段对比
| 状态 | 发往供应商的受控字段 | 完整字段集 |
|---|---|---|
| 关闭（新会话默认） | `picked:{}` | messages, model, stream, tools, user |
| 开启但未修改 | `picked:{}` | 同上 |
| 开启+仅改 temperature=0.5 | `picked:{temperature:0.5}` | 同上 |

## 测试记录（全部实测通过）
| 场景 | 结果 |
|---|---|
| 新会话默认关、不发送覆盖 | ✓ picked:{} |
| 开启未修改仍不发送 | ✓ picked:{} |
| 仅改 temperature=0.5，只发该参数 | ✓ picked:{temperature:0.5} |
| temperature 显式设 0 保留 | ✓ picked:{temperature:0}（0 不丢） |
| 再次关闭，下次请求不含覆盖 | ✓ picked:{} |
| 全部恢复默认清除覆盖 | ✓ |
| 旧会话（无开关字段）保存的 temperature:0.123 不泄漏 | ✓ 服务端剔除 picked:{} |
| 同会话开启开关后 | ✓ picked:{temperature:0.123}（证明是服务端门控而非客户端没发） |
| 切换模型不泄漏旧覆盖 | ✓ 新模型请求 picked:{} |
| 重新生成路径同规则 | ✓ picked:{} |
| tools（file_search/RAG）字段保留 | ✓ allFields 含 tools |
| Web Search 未配置：入口保留+标注+置灰 | ✓ |
| 刷新后开关/覆盖恢复 | ✓ 字段持久化于会话文档 |

## 未配置/未验证
- OpenAI/Google/Anthropic 真实密钥未配置——参数转发到这些端点未实测（机制相同：服务端门控在端点无关层）。
- 联网搜索供应商未配置（入口保留并如实标注）。
- Ollama 不支持 reasoning_effort——该字段属非受控独立项，未测转发。
