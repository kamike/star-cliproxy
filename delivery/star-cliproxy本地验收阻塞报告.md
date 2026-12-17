# star-cliproxy 本地验收阻塞报告

2026-12-15，上海时间。**当前不能判定可上线。** 仅运行模拟 Claude CLI。没有提交、推送、连接生产或部署，未更改 Sub2API 源码、镜像、容器、网络、账号、分组或数据库。没有复制 Claude 的认证材料。

## 验收状态

| 范围 | 结果 | 证据或缺口 |
| --- | --- | --- |
| 主机测试与构建 | 通过 | 33 个测试文件，448 项通过，含新增 15 项。TypeScript、shared、server、dashboard 构建通过。Vite 提示单个 JS 包超过 500 kB。 |
| Docker 直测 | 通过，基础镜像有差异 | 同网独立客户端请求，14 条代理记录与 14 次模拟 CLI 的模型参数逐一匹配。没有宿主机端口映射或源码挂载。 |
| 现有 Sub2API 应用联调 | 阻塞 | 已通过本机管理员登录状态检查，普通用户聊天测试页可访问。后台仅有公开的 Anthropic `default` 组，0 个上游账号、0 个管理员 API Key。聊天测试页提示“请先创建 API 密钥”。尚未执行严格同步预览、白名单前后比对、实际调度及请求关联。 |
| 真实 Claude 完整 ID 回复 | 未授权，未运行 | 仅在主机核对过 Claude Code 2.1.337 的版本、帮助及登录状态。用户要求只做模拟。没有在容器中使用该登录，没有任何真实对话结果。 |

## 代码和构建依据

仓库为 `https://github.com/kamike/star-cliproxy.git`，起始工作区干净，`main` 基线为 `8ba5b4d3c0a4ec75e06ade4a8d0a3f71efb5f5c2`，版本 `1.3.0`。实际测试包含未提交源码，基线 SHA 不能用于标记已测发布版。Node.js 22.16.0、npm 10.9.2，根 `package-lock.json` 未变，SHA-256 为 `b065c41a60aa727c95b93b82db86c3a8abebbaf792128f00186744f756954a96`。

- `config.example.yaml`、`docs/claude-cli-passthrough.zh-CN.md` 给出入口、最小配置、优先级和关闭方法。默认 `mapped`，新模式显式设置 `routing_mode: claude-cli`。不接收短别名或任何额外 CLI 参数。代理仅做模型语法和路由约束，仍由 CLI 判定实际可用性。
- `packages/server/src/` 下的 `config/{loader,schema}.ts`、`app.ts`、`db/seed.ts`、`services/router.ts` 和 `routes/v1/models.ts` 处理启动校验、注册、映射隔离、目录与 Responses 适配。
- 同目录下 `providers/{base-provider,claude-provider,claude-cli}.ts`、`routes/v1/{messages,chat-completions}.ts` 处理 argv、进程收尾、取消、协议与日志。共享类型在 `packages/shared/src/types/{config,provider}.ts`。回归在 `tests/claude-cli.test.ts` 与 `tests/fixtures/claude.cjs`。
- 原有 `--model` 已独立传参。旧非流式路径会将 `finishReason=error` 转成正常结束，旧流式路径在结果之前发头，且未检查完整终态与退出码。仅凭历史现象无法确定当时上游原因或两个历史名称是否有效。

```sh
npm ci --no-audit --no-fund --prefer-offline --fetch-retries=1
npm run typecheck
npm run build
TMPDIR=/private/tmp npm test -- --exclude '**/codex-cli-resume.integration.test.ts'
git diff --check
```

排除项会调用真实 Codex 并清理近期会话文件。受限沙箱首次运行遇到临时目录写入和 `listen EPERM`，使用可写临时目录及获准的本机回环监听后上述回归通过。

Docker Desktop 本机 `desktop-linux` 的 Unix socket 指向本机 Docker Desktop。原 `node:22-alpine` 拉取元数据超时，未验证默认基础镜像。仅在 `/private/tmp/star-local-8ba5.Dockerfile` 将首个 FROM 替换为本机库存 `docker.m.daocloud.io/library/node:24.22.3-alpine`，未修改仓库 Dockerfile。server 目标按锁文件安装、编译 shared、以 node 用户和 tsx 运行源码。

- 镜像 `star-cliproxy:qa-1215-5d096ec50994`，运行容器引用的镜像 ID 与构建结果一致，为 `sha256:3b80a29992bca8e3a6b85c01c854b393f732775ccc24ae2115d0d7de1f3bd216`，linux/arm64。容器内复核了 122 项源码、清单和编译配置。
- 本地构建输入列表 `/private/tmp/star-qa-8ba5/inputs.sha256`，列表 SHA-256 为 `5d096ec509946c3a1d421ab6b273cf0584763b858b5d93632cad03947efd52a2`。涵盖仓库 Dockerfile、忽略规则、包清单、锁文件、TS 配置、server 和 shared 源码。该摘要不含临时替换的 Dockerfile、测试夹具或文档。
- 供后续联调的模拟容器 `star-claude-qa-1215`、卷 `star-qa-1215-8ba5-data`、本地镜像及受限临时目录仍保留。不要转交临时目录或容器环境。仅临时客户端运行后自动退出并清理。

## 模拟证据

`GET /v1/models` 与详情经过代理 Key 鉴权。候选来自锁定的 Anthropic `@anthropic-ai/claude-agent-sdk@0.2.85` 的 `sdk.d.ts` 第 1078 行 `Options.model` 示例。未取得账号级目录，`claude-sonnet-4-6` 和 `claude-opus-4-6` 均仅为候选。`discovery_source=official_candidates` 标明来源。查阅本地 Sub2API `strict_models.go` 可见严格同步需认可的上游来源，预计会拒绝候选，实测待补。未收录详情 404，CLI 健康未确认 503，合法空末页 200。无 OAuth 提取、逐模型调用或另配 Anthropic API Key。

本地直测按串行顺序对比 `request_id` 对应的代理记录与假 CLI 记录。下表截取实际结果，更多脱敏记录在 `/private/tmp/star-qa-8ba5/direct.log`。

| 代理请求 ID | 请求模型 | CLI 实收 | 观察 |
| --- | --- | --- | --- |
| `chatcmpl-proxy-Qoiss8fePULDoAGHA-FSnrW2` | `claude-sonnet-4-6` | `claude-sonnet-4-6` | 200，`mock-ok`、`message_stop`、success |
| `chatcmpl-proxy-bgZgrSuFcQHC29gjoOkqYLvK` | `claude-sonnet-91-2-20990101` | `claude-sonnet-91-2-20990101` | 合成未收录 ID，原样透传，无权益含义 |
| `chatcmpl-proxy-gUzISO51HaL6ieNNWrat2rOD` | `claude-sonnet-4-6` | 同请求 | 空成功终态，退出 0，HTTP 502，error |
| `chatcmpl-proxy-09A4s7zVLDCsRV0Krb7e1M8v` | `claude-sonnet-4-6` | 同请求 | 退出 7，HTTP 502，error |
| `chatcmpl-proxy-Adm5W--HS9cCoG9ERAqaTks4` | `claude-sonnet-4-6` | 同请求 | 已发头后 EOF，SSE error，无正常结束，日志 error 502 |
| `chatcmpl-proxy-MKi62ZbmYKanDOnDX4QqDpuJ` | `claude-sonnet-4-6` | 同请求 | HTTP 504，timeout |
| `chatcmpl-proxy-KumHR7sfQqWZ8Y7MMrhYGqNZ` | `claude-sonnet-4-6` | 同请求 | 客户端断开，日志 cancelled 499 |

模拟还覆盖权限拒绝、限流、结构化结果、工具响应、混合旧映射与重名、短别名拒绝、Key 禁用和过期、Key RPM、未知模式与持久化冲突、切回旧模式。`grok-4.5` 和 `--model` 均在启动前收到 400。容器日志未检出测试用敏感标记。

## 本机 Sub2API 补验条件

本机 `http://127.0.0.1:8080` 的 `sub2api-dev` 与 `star-claude-qa-1215` 均在 `sub2api-mac-dev_sub2api-network` 内，复核时均为 healthy。管理员可使用自己的余额和普通用户功能，无需新建普通用户。严格同步预览需已有上游账号 ID，管理端使用 `POST /api/v1/admin/accounts/:id/models/strict-preview`。登录或余额无法替代上游账号和请求 Key。

按用户要求由用户在本地后台准备缺少的资源。当前仅预填分组名称和专属选项，未保存。以下操作仅适用于本地模拟验收。

1. 在分组管理创建 `star-claude-qa`，选 Anthropic、标准（余额）、专属、不兜底、不启用模型路由。确认管理员可绑定该专属组。若不可选，请由用户确认分组授权，不要改用公开的 `default` 组。
2. 在账号管理新建 `star-claude-qa-1215`，选 Anthropic 的 API Key 类型，只加入上述分组。Base URL 填 `http://star-claude-qa-1215:8300`，不带 `/v1`。上游 Key 使用本机 `/private/tmp/star-qa-8ba5/proxy-key` 文件内的模拟代理专用值。仅从厂商目录选择 `claude-sonnet-4-6`，不设改名规则，不做严格同步应用。内网 URL 若被安全策略拒绝，保留校验并报告。
3. 在管理员自己的 API 密钥页创建只绑定该组的测试 Key，建议名称 `star-claude-qa`。优先在本机聊天测试页直接选择。若需独立请求客户端，请将专用请求 Key 存入本机权限 600 的 `/private/tmp/star-qa-8ba5/sub2api-key`。两种 Key 用途不同，均不写入聊天、仓库或日志。
4. 后续由联调人员确认只有模拟账号可调度，执行严格同步预览并取消，核对白名单不变。通过本机 Sub2API 请求 `/v1/messages`，关联应用记录、上游账号、代理日志及模拟 CLI argv，核对正文、正常收尾及异常事件。应用联调通过前，Docker 直测只计入模拟证据。
5. 真实 Claude 对话仍未授权。将来如单独授权，须先确认能安全使用原登录上下文的独立真实 CLI 链路，再做一次完整 ID 对话，不向模拟容器挂载凭据，不重试或切换别名。全部门槛通过前不生成服务器执行提示词。
