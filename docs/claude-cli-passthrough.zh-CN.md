# 单 Claude Code CLI 模型透传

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

## 请求与候选目录

`POST /v1/messages` 和 `/v1/chat/completions` 在查映射之前选择唯一 Claude provider，`/v1/responses` 经内部 Chat Completions 适配，仍先取完整结果再生成 Responses 事件。模型必须是长度不超过 128 的完整 `claude-` 名称，含版本数字，使用小写 ASCII 字母、数字、分隔连字符，可带末尾 `[1m]`。不接受短别名、空值、空白、NUL、选项或跨厂商名称。通过语法检查只代表可以交给 CLI。代理按单独的 `--model` 和原始值传参，不拼 shell，不加回退参数，不查目录做路由。Windows 需要可直接执行的 CLI 文件。Messages 仍沿用文本转换，不能据此推断任意输入工具、图片、采样参数或 `max_tokens` 已被 CLI 原生支持。

本机 Claude Code 2.1.337 帮助提供 `--model`，未见可独立获取账号全部完整 ID 的命令。锁定的 `@anthropic-ai/claude-agent-sdk@0.2.85` 在 `sdk.d.ts` 的 `Options.model` 文档中列出 `claude-sonnet-4-6` 和 `claude-opus-4-6`。本实现采用这两个官方示例作为有限候选。SDK 的 `Query.supportedModels()` 依附会话，无法由该类型契约确认返回的是当前订阅账号所有获准的完整 ID。目录读取不创建 SDK 对话、不调用付费探测、不读取 OAuth 文件、不请求 API Key 专用目录。

- `GET /v1/models` 保留 `object: list` 与 `data[].id`，支持 `limit`（1–1000）、`after_id` 或 `before_id`，返回 `first_id`、`last_id`、`has_more`。`created: 0` 表示没有可靠创建时间。`X-Model-Catalog`、`discovery_source: official_candidates` 和 `entitlement: unknown` 表明目录范围。空的末页只表示已遍历候选，不能推断账号没有权益。
- `GET /v1/models/:id` 未收录返回 `404 not_in_catalog`。未确认 CLI 健康时列表和详情返回 `503 catalog_unavailable`。健康检查只运行 `--version`，不能证明已登录或具备模型权益。不要把候选、空页或 503 应用为严格同步结果。Sub2API 应使用已有厂商目录并保留原白名单，严格同步只做预览。当地版本若拒绝非 `upstream` 来源，应保留拒绝并取消窗口。
- 代理优先识别 CLI 结构化错误码。模型不支持、认证失败、明确无权、限流、临时错误和超时分别可返回 400、401、403、429、503/529、504。错误终态、无效输出、异常空结果、非零退出及缺少流式 `result` 默认 502。已发头后只发协议错误，不补正常结束。取消在代理日志记为 `cancelled`。工具、结构化值及 `max_tokens` 等合法终态无需非零 token。没有原始结构化错误的历史失败无法据此确定原因。

## 本地复验

从仓库根目录运行，Node.js 要求 `>=20`。以下测试只使用临时状态和模拟 CLI，完整回归排除会使用本机真实 Codex 的集成文件。

```sh
npm ci --no-audit --no-fund
npm run typecheck
npm run build
npm test -- --exclude '**/codex-cli-resume.integration.test.ts'
npm test -- tests/claude-cli.test.ts
```

Dockerfile 的 `server` 目标使用 `tsx` 启动 `packages/server/src/index.ts`，共享包先编译。镜像本身不提供已登录的 Claude Code。`tests/fixtures/claude.cjs` 仅供无真实凭据的隔离测试，工作目录需可写，仅记录模型 argv。
