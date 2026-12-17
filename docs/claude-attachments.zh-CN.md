# Claude 聊天附件

本仓库从 [starhunt/star-cliproxy](https://github.com/starhunt/star-cliproxy) 分叉。此分支为 Claude CLI 模式新增结构化消息和临时文件接口。需要发截图时，直接在聊天消息里放图片即可。需要多轮引用同一份材料时，可以上传一次，在每轮请求中传入同一个 `file_id`。

## Quick start

Use Node.js 20+ and a configured Claude Code CLI. Follow the [minimal YAML example](./claude-cli-passthrough.zh-CN.md) with `routing_mode: claude-cli` and `providers.claude.mode: cli`. Set `ADMIN_TOKEN` and `PROXY_API_KEY` privately, then run `npm ci`, `npm run build` and `npm run start --workspace=packages/server`. Use a full model ID available to your account.

The commands below need curl, jq, a local `report.pdf` and the proxy key in your shell. They upload a PDF, reference it in a message, inspect its metadata and delete it. File IDs belong to one proxy process and API key. They expire after one hour or a restart. Each request accepts up to 20 attachments and 10 MiB total, with 5 MiB per image and 1 MiB per UTF-8 file. Remote downloads are off by default.

```sh
BASE=http://127.0.0.1:8300
MODEL=claude-sonnet-4-6
FILE_ID=$(curl -fsS "$BASE/v1/files" -H "x-api-key: $PROXY_API_KEY" \
  -F 'file=@report.pdf;type=application/pdf' | jq -er '.id')

jq -n --arg id "$FILE_ID" --arg model "$MODEL" '{
  model: $model, max_tokens: 1024,
  messages: [{role: "user", content: [
    {type: "document", source: {type: "file", file_id: $id}},
    {type: "text", text: "Summarize this report in three bullets."}
  ]}]
}' | curl -fsS "$BASE/v1/messages" -H "x-api-key: $PROXY_API_KEY" \
  -H 'Content-Type: application/json' --data-binary @-

curl -fsS "$BASE/v1/files/$FILE_ID" -H "x-api-key: $PROXY_API_KEY"
curl -fsS -X DELETE "$BASE/v1/files/$FILE_ID" -H "x-api-key: $PROXY_API_KEY"
```

## 在聊天里直接发截图

使用 [单 Claude CLI 的最小配置](./claude-cli-passthrough.zh-CN.md)，确认本机 CLI 已登录且指定模型可用。设置上面的 `BASE`、`MODEL` 和代理密钥，准备一张 `screen.png`。这个例子通过管道传入 Base64，大图也不会占用命令行参数空间。

```sh
base64 < screen.png | tr -d '\r\n' | jq -Rs --arg model "$MODEL" '{
  model: $model, max_tokens: 1024, stream: true,
  messages: [{role: "user", content: [
    {type: "image", source: {type: "base64", media_type: "image/png", data: .}},
    {type: "text", text: "请读出这张截图里的错误信息。"}
  ]}]
}' | curl -fsSN "$BASE/v1/messages" -H "x-api-key: $PROXY_API_KEY" \
  -H 'Content-Type: application/json' --data-binary @-
```

同一条消息的 `content` 数组可以交替放文字与多张图片。以下片段演示不同接口下用户消息的内容块，省略号代表实际 Base64 数据。

| 接口 | 图片块 | 文件块 |
| --- | --- | --- |
| `/v1/messages` | `{"type":"image","source":{"type":"file","file_id":"file_…"}}` | `{"type":"document","source":{"type":"text","media_type":"text/plain","data":"# 标题"}}` |
| `/v1/chat/completions` | `{"type":"image_url","image_url":{"url":"data:image/png;base64,…"}}` | `{"type":"file","file":{"file_id":"file_…"}}` |
| `/v1/responses` | `{"type":"input_image","image_url":"data:image/png;base64,…"}` | `{"type":"input_file","filename":"main.py","file_data":"…"}` |

Messages 可用 `document.source` 携带 `type: "base64"`、`media_type: "application/pdf"` 和 `data`。OpenAI 格式的文件也可使用 `file_data` 提供 Base64 data URL。Responses 的消息放在 `input` 数组中，原有适配器先收齐结果再生成流式事件。

## 部署和兼容范围

- 本机直连用 `http://127.0.0.1:8300`。Docker 内的 Sub2API 可继续使用能访问宿主机的 `http://host.docker.internal:8300`。先检查网关会保留内容块并转发所需路径。只转发聊天接口时请用内嵌附件。多实例必须让上传和引用命中同一进程及代理 Key。
- 文件接口是本分支实现的子集。支持 `POST /v1/files` 的单个 multipart `file` 字段、`GET /v1/files/:id` 元数据及 `DELETE /v1/files/:id`。没有列表和原件下载。代理在引用时把内容交给 CLI，无法直接使用其他服务签发的 ID。每次引用都会重新发送内容，仍会消耗上下文和模型额度。
- 上传只保存在代理进程内存。每个 Key 最多 32 个文件、32 MiB，进程最多 256 个、128 MiB。上传一小时后引用失效，每分钟回收一次，进程退出即清空。同一代理 Key 下没有进一步的用户隔离。不同用户不要共享密钥，避免把文件 ID 公开到聊天日志。
- 图片支持 PNG、JPEG、WebP 和 GIF，每张最多 5 MiB。PDF 最多 10 MiB。TXT、Markdown、代码和 JSON 等按 UTF-8 文本处理，每份最多 1 MiB，展开后仍受消息和提示总长度限制。每请求最多 20 个附件，解码后合计最多 10 MiB。HTTP 请求体还受 `validation.body_limit_bytes` 限制，默认 16 MiB。图片和 PDF 检查文件头，完整解码能力取决于 CLI 和上游模型。暂不解析 Office 和压缩包。
- 远程附件默认关闭。在服务环境中设 `CLAUDE_ATTACHMENT_HOSTS=cdn.example.org,images.example.org` 并重启，可传 `{"type":"image","source":{"type":"url","url":"https://cdn.example.org/a.png"}}`。只放行精确域名、公网 HTTPS 和默认端口。拒绝 IP 字面量、内网解析和跳转。下载共享 15 秒时限，源站需返回对应 MIME。代理将访问该地址，请仅添加可信域名。
- 附件请求使用 `--input-format stream-json --output-format stream-json --verbose`，通过标准输入发送一条用户事件。历史轮次用角色标签合并，系统提示沿用原逻辑。代理关闭此次 CLI 会话持久化和内置工具，使用严格 MCP 配置。代理不会把附件写成工作区临时文件。CLI、本机扩展和上游服务有各自的数据处理策略。
- 纯文本、其他 provider 和 `mapped` 路由保留原有行为。`X-LibreChat-Mode: text` 标记的 Messages 请求仍会拒绝附件，详见 [LibreChat 工作区](./librechat-files.zh-CN.md)。格式错误、超限或引用失效通常返回 400，元数据查询或删除时找不到文件返回 404，文件配额耗尽返回 429。

## 分阶段复验

```sh
npm test -- tests/claude-attachments.test.ts -t 'phase 1'
npm test -- tests/claude-attachments.test.ts -t 'phase 2'
npm test -- tests/attachment-url.test.ts
npm test -- tests/claude-attachments.test.ts -t 'phase 3'
npm run typecheck
npm run build
npm test -- --exclude '**/codex-cli-resume.integration.test.ts'
```

第一阶段检查多图、历史和流式响应。第二阶段检查文档、文本和远程地址限制。第三阶段检查上传、重复引用、跨密钥隔离、删除和过期。自动化用模拟 CLI 比对附件摘要。另用 Claude Code 2.1.351 对本地模拟上游实测过内嵌 PNG 和按 ID 引用的 PDF，验证了字节和两种返回模式。线上模型的识别效果和各网关的转发行为需要在对应部署中确认。
