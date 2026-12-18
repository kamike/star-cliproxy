# star-cliproxy 接口与功能速查

本机示例使用 `http://127.0.0.1:8300`。先看 `config.yaml` 的 `routing_mode`。使用 `claude-cli` 时，聊天请求直接交给 Claude Code，模型名使用完整 ID。使用默认的 `mapped` 时，可通过模型别名选择不同后端。

| 想查询什么 | 使用哪个接口 |
|---|---|
| Claude 5 小时、每周额度和重置时间 | [`GET /usage?skip_behaviors=true`](#订阅额度与刷新时间) |
| 本地最近请求、模型、耗时、错误 | [`GET /admin/logs`](#本地使用记录与监控) |
| 本地输入和输出 Token 总量 | [`GET /admin/dashboard?days=7`](#本地使用记录与监控) |
| 可选模型及聊天、附件功能 | [`GET /v1/models`](#模型聊天与附件) |
| 代理每分钟、每天允许的请求数 | [`GET /admin/rate-limits`](#密钥限流与配置) |

## 地址与鉴权

以下命令使用 Bash 或 Zsh，查询示例用 `jq` 提取字段。请先在当前终端设置需要的环境变量。服务进程读取的 `.env` 不会自动导入当前终端。

```bash
BASE=http://127.0.0.1:8300
curl -fsS "$BASE/health"
```

| 接口 | 请求头 | 用途 |
|---|---|---|
| `GET /health` | 无需密钥 | 查看服务状态、时间戳和已注册的后端名称。单个账号能否调用模型仍取决于上游。 |
| `/v1/*` | `x-api-key: $PROXY_API_KEY` 或 `Authorization: Bearer $PROXY_API_KEY` | 客户端使用的代理密钥以 `sk-proxy-` 开头。`claude-cli` 必须启用鉴权。 |
| `/usage` 和 `/admin/*` | `x-admin-token: $ADMIN_TOKEN` 或 `Authorization: Bearer $ADMIN_TOKEN` | 管理员权限。即使关闭普通 API 鉴权也需要管理员令牌，请勿分发给聊天客户端。 |

下表中的 `:id`、`:name` 表示需要替换的路径参数。除特别注明外，两种模式都注册相应接口。

## 订阅额度与刷新时间

| 方法 | 路径 | 功能 |
|---|---|---|
| GET | `/usage` | 从已启用的 Claude Code 读取完整 `/usage` 数据，包括订阅类型、额度、查询会话和本机行为分析。 |
| GET | `/admin/usage` | 与 `/usage` 相同。两者都支持 `skip_behaviors=true`，跳过本机对话历史扫描，默认值为 `false`。 |

```bash
curl -fsS "$BASE/usage?skip_behaviors=true" -H "x-admin-token: $ADMIN_TOKEN" |
  jq '{subscription_type, rate_limits_available, refreshed_at,
       five_hour: .rate_limits.five_hour, seven_day: .rate_limits.seven_day}'
```

- **额度**：`rate_limits.five_hour` 和 `rate_limits.seven_day` 分别表示 5 小时和每周窗口。`utilization` 是已用百分比，`utilization_precise` 是可选的精细显示值。查看完整 `rate_limits` 可获取上游提供的模型专属窗口、额外用量等字段。
- **时间**：各窗口的 `resets_at` 是上游给出的重置时间。顶层 `refreshed_at` 是代理成功读取 CLI 的 UTC 时间。每次请求会重新查询，相同参数的并发请求共享一次查询。代理不预测下一次上游刷新时间。
- **额度为空**：HTTP 200 且 `rate_limits_available=false`、`rate_limits=null` 表示当前 CLI 身份未提供额度。请勿把空值当成 0% 或 100%。在服务运行用户的相同环境下执行 `claude auth status` 核对订阅登录。第三方中转或 API Key 模式可能没有订阅窗口。
- **查询失败**：HTTP 403 先检查管理员令牌，400 检查 `skip_behaviors` 是否为 `true` 或 `false`，502 检查 CLI 版本、登录和超时，503 检查 Claude 后端是否启用。

完整返回中的 `session` 仅属于本次启动的 CLI 查询会话。要统计经过代理的历史请求，请使用下方接口。更多说明见 [Claude Code 订阅额度](./claude-cli-passthrough.zh-CN.md#查询-claude-code-订阅额度)。

## 本地使用记录与监控

| 方法 | 路径 | 功能与参数 |
|---|---|---|
| GET | `/admin/logs` | 按时间倒序返回请求明细。默认 `limit=50&offset=0`，单页最多 200 条。返回 `data` 和 `pagination`，当前未按 `provider`、`status` 筛选。 |
| GET | `/admin/stats` | 全部已保留记录的请求总数、成功率、平均延迟、Token 总量，另有按后端和模型分组的请求统计。 |
| GET | `/admin/dashboard` | 用 `days=7` 查看最近 7 天汇总，省略或传 0 查看全部。包括输入和输出 Token、延迟分位数、热门模型、最近错误和活动请求。 |
| GET | `/admin/trend` | 按小时返回请求数、成功数、错误数、Token 及模型请求量。`hours` 默认 24，最多 168。 |
| GET | `/admin/active-requests` | 返回正在处理的请求数量 `count` 和列表 `requests`。 |
| GET | `/admin/server-info` | 查询 API 服务及管理面板的主机与端口配置。 |
| DELETE | `/admin/logs` | **删除历史记录**。清理早于指定天数的代理请求日志，`days` 默认 30，最小 1。会影响后续统计。 |

```bash
# 最近 20 条请求。下一页使用 offset=20
curl -fsS "$BASE/admin/logs?limit=20&offset=0" -H "x-admin-token: $ADMIN_TOKEN" |
  jq '.data[] | {createdAt, actualModel, status, totalTokens, latencyMs, errorMessage}'

# 最近 7 天的请求数和输入、输出 Token
curl -fsS "$BASE/admin/dashboard?days=7" -H "x-admin-token: $ADMIN_TOKEN" |
  jq '.overview | {totalRequests, totalPromptTokens, totalCompletionTokens, totalTokens}'
```

这些统计来自代理数据库的 `request_logs`，不包括绕过代理的 CLI 调用。请求日志仅提供元数据，无法还原完整对话。部分请求可能没有 Token 数值。

## 模型、聊天与附件

| 方法 | 路径 | 功能与限制 |
|---|---|---|
| GET | `/v1/models` | `claude-cli` 返回 CLI 模型目录，支持 `limit`（默认 20，范围 1–1000）及 `after_id` 或 `before_id`。首次分页可用 `Cache-Control: no-cache` 刷新。`mapped` 返回启用的模型别名。 |
| GET | `/v1/models/:id` | 查询单个模型。Claude 目录中未列出的 ID 可能返回 404，目录本身也不保证账号有调用权限。 |
| POST | `/v1/messages` | Anthropic Messages，支持流式响应。`claude-cli` 支持客户端自定义工具，由客户端执行后回传 `tool_result`。 |
| POST | `/v1/chat/completions` | OpenAI Chat Completions 格式，使用 `messages`，可传 `stream: true` 接收 SSE。 |
| POST | `/v1/responses` | 接受 `input` 字符串或消息数组，内部适配 Chat Completions。流式事件在完整结果返回后生成。 |
| POST | `/v1/files` | 仅 `claude-cli`。用 `multipart/form-data` 上传单个 `file`，返回临时文件 ID。 |
| GET | `/v1/files/:id` | 仅 `claude-cli`。查询文件元数据，无原件下载或文件列表接口。 |
| DELETE | `/v1/files/:id` | 仅 `claude-cli`。删除临时文件，后续请求无法再引用该 ID。 |

```bash
# 查看目录，再选用当前账号可用的完整模型 ID
curl -fsS "$BASE/v1/models" -H "x-api-key: $PROXY_API_KEY" | jq -r '.data[].id'

# 以下请求会实际调用模型，请按目录替换示例 ID
MODEL=claude-sonnet-4-6
curl -fsS "$BASE/v1/messages" -H "x-api-key: $PROXY_API_KEY" \
  -H 'Content-Type: application/json' \
  -d "{\"model\":\"$MODEL\",\"max_tokens\":128,\"messages\":[{\"role\":\"user\",\"content\":\"你好\"}]}"
```

三种聊天接口在 `claude-cli` 下均可使用图片、PDF 和 UTF-8 文本。临时文件只在同一代理进程、同一代理密钥下可用，上传一小时后或服务重启即失效。详见[上传与引用示例](./claude-attachments.zh-CN.md#quick-start)和[模型目录与配置](./claude-cli-passthrough.zh-CN.md)。

### 依赖后端能力的接口

以下路由在两种模式下都注册。单独启用 Claude Code 聊天后端无法提供下列专用能力。在 `mapped` 下需配置支持相应功能的后端和模型。

| 方法 | 路径 | 功能 |
|---|---|---|
| POST | `/v1/images/generations` | 根据提示词生成图片，见[图片生成指南](./codex-image-generation.md)。 |
| POST | `/v1/embeddings` | 将输入文本转换成向量。 |
| POST | `/v1/rerank` | 根据查询对候选文档重新排序。 |
| POST | `/v1/audio/speech` | 将文本合成为语音。 |

## 密钥、限流与配置

| 方法 | 路径 | 功能 |
|---|---|---|
| GET、POST | `/admin/api-keys` | 查询代理密钥列表或创建密钥。创建时必须提供 `name`，可指定 `rate_limit_rpm`、`rate_limit_rpd`、`expires_at`。 |
| PUT、DELETE | `/admin/api-keys/:id` | 修改名称、启停状态、限额或到期时间，或删除密钥。删除后保留历史请求记录。 |
| POST | `/admin/api-keys/:id/regenerate` | 重新生成密钥，旧值失效。只有创建或重新生成时返回完整密钥。 |
| GET、PUT | `/admin/rate-limits` | 读取或更新代理全局每分钟、每天的请求数限制，以及各后端每分钟的限制。Claude 订阅窗口由上游管理。 |
| GET、PUT | `/admin/settings/validation` | 查询或修改消息数、消息长度、提示长度和响应长度限制。请求体大小需通过服务配置修改并重启。 |
| GET、POST | `/admin/model-mappings` | 查询或创建模型映射。仅 `mapped` 路由使用这些记录，`claude-cli` 始终透传完整 ID。 |
| PUT、DELETE | `/admin/model-mappings/:id` | 修改或删除已有映射。 |

## 仅 mapped 模式的管理接口

`claude-cli` 模式不注册以下路由。后端测试、试聊和自动检测可能向上游发送请求。

| 方法 | 路径 | 功能 |
|---|---|---|
| GET | `/admin/providers` | 查看后端列表和状态。 |
| GET | `/admin/providers/:name/config` | 读取指定后端的配置。 |
| GET | `/admin/providers/codex/cli-defaults` | 查看 Codex CLI 默认设置。 |
| PUT | `/admin/providers/:name` | 更新后端配置。 |
| POST | `/admin/providers/:name/test` | 测试指定后端。 |
| POST | `/admin/providers/:name/health-check` | 主动检查指定后端健康状态。 |
| POST | `/admin/test-model` | 使用指定模型试聊。 |
| GET | `/admin/providers/claude/channel-bridge/status` | 查看 Claude 通道桥状态。 |
| POST | `/admin/providers/claude/channel-bridge/start` | 启动通道桥。 |
| POST | `/admin/providers/claude/channel-bridge/stop` | 停止通道桥。 |
| POST | `/admin/providers/claude/channel-bridge/restart` | 重启通道桥。 |
| GET、POST | `/admin/generic-providers` | 列出或创建自定义 CLI 后端。 |
| GET、PUT、DELETE | `/admin/generic-providers/:name` | 查询、更新或删除指定 CLI 后端。 |
| POST | `/admin/generic-providers/test` | 测试自定义 CLI 配置。 |
| GET、POST | `/admin/http-providers` | 列出或创建 HTTP 后端。 |
| GET、PUT、DELETE | `/admin/http-providers/:name` | 查询、更新或删除指定 HTTP 后端。 |
| POST | `/admin/http-providers/test` | 测试 HTTP 配置。 |
| POST | `/admin/http-providers/detect` | 检测 HTTP 后端支持的接口类型。 |
| GET、PUT | `/admin/debug` | 查询或调整调试捕获设置。调试数据可能包含请求和响应正文。 |
| GET | `/admin/debug-logs` | 分页查询调试日志，可按 `model`、`search`、`searchScope` 搜索。 |
| DELETE | `/admin/debug-logs/:id` | 删除一条调试记录。 |
| POST | `/admin/debug-logs/batch-delete` | 按请求体中的 `ids` 数组批量删除调试记录。 |
| DELETE | `/admin/debug-logs` | **清空全部调试记录**。 |
| GET | `/admin/export` | 导出配置和密钥元数据，导出内容不含完整代理密钥。 |
| POST | `/admin/import` | 导入配置，可能修改现有映射和运行设置。 |
