# 单 Claude Code CLI 模型透传

[接口与功能速查](./api-reference.zh-CN.md) · [订阅额度与刷新时间](#查询-claude-code-订阅额度) · [本地请求历史与统计](./api-reference.zh-CN.md#本地使用记录与监控)

## 启用与关闭

在独立的配置文件中使用以下最小示例。先在服务进程的环境中提供强随机 `ADMIN_TOKEN` 和以 `sk-proxy-` 开头的 `PROXY_API_KEY`。后者仅用于此代理的客户端鉴权。运行用户应已能在相同工作目录和环境下使用预期的 Claude Code CLI。不要向代理分发 OAuth 凭据。

```yaml
routing_mode: claude-cli
server: {host: 127.0.0.1, port: 8300}
auth:
  enabled: true
  initial_keys:
    - name: local-client
      key: "${PROXY_API_KEY}"
providers:
  claude:
    enabled: true
    mode: cli
    cli_path: claude
    max_concurrent: 1
    timeout_ms: 120000
```

`packages/server/src/index.ts` 和编译入口均先加载项目根的 `.env`，现有环境变量优先。`CONFIG_PATH` 指定 YAML 路径，省略时读取项目根 `config.yaml`。建议使用绝对路径并确认文件存在，文件缺失时原加载器会使用默认配置。YAML 解析前替换 `${变量名}`，缺失变量替换为空串。`auth.admin_token` 未写时读取 `ADMIN_TOKEN`。初始 Key 仅在启动时增补，轮换环境变量不会撤销旧 Key。默认状态库位于配置文件所在目录下的 `data/cliproxy.db`。同一容器网络内运行时可在隔离容器内将监听地址设为 `0.0.0.0`，无需发布宿主机端口。

- `routing_mode` 默认 `mapped`。显式 `claude-cli` 时，未配置的其他内置 provider 不启用。启动会拒绝未知模式、停用鉴权、关闭 Claude、启用其他 provider、Claude 非 CLI 模式、非空 `extra_args`、插件和启用的工具桥或托管桥。避免从示例配置直接继承其他 provider 与权限参数。
- 仍加载状态库的请求速率、校验、Claude 并发和超时等运行时配置。已存 `provider_config:claude` 禁用 Claude、选择其他模式或启用托管桥会阻止启动。旧 HTTP 和通用 CLI 记录不注册，映射不补种、不迁移、不参与请求。此模式不提供运行时切换 provider、导入导出、调试捕获及后台试聊等入口。关闭时恢复原配置或改为 `routing_mode: mapped`，重启。恢复多厂商时也请恢复原有的 provider 启停设置。
- 仍使用 `x-api-key` 或 `Authorization: Bearer`。现有代理 Key 表含启用、过期与 RPM/RPD 限制，没有逐 Key 模型白名单列。分组、账号和模型授权仍需由 Sub2API 管理。代理维持队列、请求体、消息和响应长度限制，透传模式不使用聊天缓存。CLI 继承现有运行用户的环境，代理认证变量在启动和子进程创建时清除。需独立核对运行用户、CLI 设置和上游来源，代理无法保证 CLI 服务端内部的模型选择。

## 查询 Claude Code 订阅额度

`GET /usage` 和 `GET /admin/usage` 调用当前 Claude provider 的 CLI，通过 `get_usage` 控制请求获取结构化的 `/usage` 数据。无需发送模型消息。结果包含整个账号的额度和运行用户的本机使用分析，因此两个地址都要求 `x-admin-token` 或 `Authorization: Bearer <ADMIN_TOKEN>`，普通代理 Key 无权访问。

```bash
# 完整数据
curl -fsS -H "x-admin-token: $ADMIN_TOKEN" http://127.0.0.1:8300/usage

# 只检查额度时可跳过本机对话历史扫描
curl -fsS -H "x-admin-token: $ADMIN_TOKEN" \
  'http://127.0.0.1:8300/usage?skip_behaviors=true' |
  jq '{subscription_type, rate_limits_available, refreshed_at,
       five_hour: .rate_limits.five_hour, seven_day: .rate_limits.seven_day}'
```

| 字段 | 含义 |
|---|---|
| `rate_limits.five_hour`、`rate_limits.seven_day` | 5 小时和每周窗口。各窗口的 `utilization` 是已用百分比，`utilization_precise` 是可选的精细显示值，`resets_at` 是上游返回的 ISO 8601 重置时间。 |
| `rate_limits` 的其他字段 | 完整保留上游提供的模型专属窗口、额外用量等信息。未知数值和时间保持为空。 |
| `refreshed_at` | 代理本次成功读取 CLI 的 UTC 时间。每次重新请求都会查询 CLI，参数相同的并发请求共享一次查询。上游没有提供下一次刷新时间时，代理不会推算。 |
| `session`、`behaviors` | 前者只统计本次查询启动的 CLI 会话。后者由 CLI 汇总本机使用情况，指定 `skip_behaviors=true` 时为空。代理自身请求历史见 `/admin/logs`。 |

若 HTTP 200 且 `rate_limits_available=false`、`rate_limits=null`，表示当前 CLI 身份未提供订阅额度，不代表已用 0% 或额度耗尽。用运行服务的系统用户在相同环境执行 `claude auth status`，核对登录方式和订阅信息。API Key、第三方服务或缺少账号资料读取权限的登录方式可能无法查询。需要订阅额度时，使用有相应权限的 Claude 订阅账号在 CLI 中登录。HTTP 502 表示 CLI 执行失败、超时或未返回支持的结构，HTTP 503 表示 Claude provider 不可用。

## 请求与实时模型目录

`POST /v1/messages` 和 `/v1/chat/completions` 在查映射之前选择唯一 Claude provider，`/v1/responses` 经内部 Chat Completions 适配，仍先取完整结果再生成 Responses 事件。模型必须是长度不超过 128 的完整 `claude-` 名称，含版本数字，使用小写 ASCII 字母、数字、分隔连字符，可带末尾 `[1m]`。不接受短别名、空值、空白、NUL、选项或跨厂商名称。通过语法检查只代表可以交给 CLI。代理按单独的 `--model` 和原始值传参，不拼 shell，不加回退参数，不查目录做路由。Windows 需要可直接执行的 CLI 文件。纯文本沿用原转换。带图片或文档的请求使用 [Claude CLI 结构化输入](./claude-attachments.zh-CN.md)。工具、采样参数与 `max_tokens` 仍受 CLI 限制。

代理通过 Agent SDK 的 `initializationResult()` 获取本机 Claude Code 选择器和账号信息。初始化不发送聊天消息。代理取每行的 `resolvedModel` 或已经是完整 ID 的 `value`，去重并排序。任一项无法解析、空目录、CLI 不健康或初始化超时（15 秒）时返回 `503 catalog_unavailable`。

### 历史模型验证与缓存

可在 YAML 顶层配置候选模型。省略 `legacy_models` 或设为空数组时关闭验证。以下示例中的每个候选模型都可能消耗调用额度。

```yaml
claude_catalog:
  ttl_seconds: 600
  probe_interval_seconds: 86400
  probe_timeout_ms: 120000
  legacy_models:
    - claude-sonnet-4-6
    - claude-opus-4-6
    - claude-haiku-4-5-20251001
    - claude-opus-4-7
    - claude-opus-4-8
    - claude-sonnet-4-5-20250929
    - claude-opus-4-5-20251101
    - claude-sonnet-5
    - claude-opus-5
```

- `ttl_seconds` 控制选择器的内存缓存，默认 600 秒，可设 1–86400 秒。首页或详情带 `Cache-Control: no-cache` 或 `no-store` 可刷新选择器。并发刷新共享一次初始化。游标页复用目录。
- `probe_interval_seconds` 为每个旧模型两次验证的间隔，默认 86400 秒，可设 60–2592000 秒。成功和失败都从本次完成时开始计时，强制刷新也遵守间隔。到期后在下次查询目录时触发，无访问时不执行。能识别账号或本机配置文件时，SQLite 的 `settings` 表按配置指纹和模型保存状态与时间，不保存请求正文、响应文本或账号明文。账号、工作目录、认证环境或 CLI 设置文件变化可能触发重新验证。无法识别配置时只使用进程内缓存。
- 最多 32 个候选 ID。代理跳过重复项和已在选择器中的模型，在 Claude 队列中逐个发出单轮短请求，禁用内置工具、外部 MCP 和会话保存。`probe_timeout_ms` 默认 20000 毫秒，可设 100–120000 毫秒。只有带文本的响应、匹配的 assistant 模型 ID、成功终态和正常退出同时满足才加入目录。验证只反映当前 CLI 报告的结果。
- `GET /v1/models` 支持 `limit`（1–1000）、`after_id` 或 `before_id`，返回 `data[].id`、`first_id`、`last_id`、`has_more` 和 `total`。`verified_legacy_models` 列出整个目录中验证通过的旧模型。`entitlement: unknown` 表示选择器内的模型未经逐个试聊。未列出的完整 ID 仍可透传，详情查询返回 `404 not_in_catalog`。
- 后台验证期间返回当前已收录的模型及 `complete: false`。已验证过的旧模型复验遇到超时等临时错误时也标记为不完整，直到后续获得明确结果。只在 `complete: true` 时执行 Sub2API 严格同步，且仍需检查替换明细。它代表当前选择器与配置的候选项已处理完毕，未配置的其他旧模型可能被移除。普通同步只追加。
- 代理优先识别 CLI 结构化错误码。模型不支持、认证失败、明确无权、限流、临时错误和超时分别可返回 400、401、403、429、503/529、504。错误终态、无效输出、异常空结果、非零退出及缺少流式 `result` 默认 502。已发头后只发协议错误，不补正常结束。取消在代理日志记为 `cancelled`。工具、结构化值及 `max_tokens` 等合法终态无需非零 token。没有原始结构化错误的历史失败无法据此确定原因。

## 本地复验

从仓库根目录运行，Node.js 要求 `>=20`。以下测试只使用临时状态和模拟 CLI，完整回归排除会使用本机真实 Codex 的集成文件。

```sh
npm ci --no-audit --no-fund
npm run typecheck
npm run build
npm test -- --exclude '**/codex-cli-resume.integration.test.ts'
npm test -- tests/claude-cli.test.ts tests/claude-catalog.test.ts tests/claude-usage.test.ts
```

Dockerfile 的 `server` 目标使用 `tsx` 启动 `packages/server/src/index.ts`，共享包先编译。镜像本身不提供已登录的 Claude Code。`tests/fixtures/claude.cjs` 仅供无真实凭据的隔离测试，工作目录需可写。模型和额度测试会在临时目录记录模型参数或额度查询选项。
