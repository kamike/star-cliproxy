# LibreChat 的 Docker 原文件工作区

直接向代理发送图片或 PDF 的客户端请参阅 [Claude 聊天附件](./claude-attachments.zh-CN.md)。本文说明带纯文本标记的 LibreChat 集成。

LibreChat 在纯文本 Sonnet 会话中使用 `POST /v1/messages`，并发送 `X-LibreChat-Mode: text`。Star 仅对带此标记的请求追加以下系统提示词，保留已有系统消息。若消息夹带图片、文档等非文本内容块，Star 返回 400，避免丢弃附件后继续回答。该标记不授予任何权限。

## 配置

可在现有 config.yaml 顶层覆盖默认提示词。更新服务代码并重启后生效。省略配置时使用下方默认值，设为空字符串可关闭提示词追加。内容最多 4096 个字符。

```yaml
librechat_text_prompt: >-
  本轮仅收到聊天文本。若用户要求分析尚未提供的原文件，请提示通过 LibreChat 附件上传。不得猜测文件内容或尝试访问本机路径。
```

LibreChat 绑定指定 Docker 实例并启用 Star 时，第一次添加聊天附件或项目原件会切换到该实例的隔离工作区。后续追问继续使用同一 CLI 会话。原件在 LibreChat 端按 8 MiB 分块上传，单个文件最大 100 MiB。Claude Code 通过工作区工具识别格式并读取原件。解析能力取决于容器中已安装的工具。

在这个 Docker 工作区流程中，Star 不接收原件，无需提高 validation.body_limit_bytes、max_message_length 或 max_prompt_length。保留已有映射、密钥和数据卷，无需给代理挂载 uploads 目录。先更新 LibreChat 的 API 和 docker-cli 服务并在管理页检查文件隔离，再更新 Star 服务。更新前已被内嵌的旧附件如需再次分析，请重新上传原件。

## 验收

1. 在 LibreChat 的 Sonnet 新会话发纯文本，确认 Star 收到一次请求。
2. 在该会话添加未知扩展名的二进制文件，让模型报告文件头和字节数。此轮应启动 Docker 工作区，Star 不接收文件。继续追问应复用该工作区。
3. 用 100 MiB 和多 1 字节的文件测试边界。前者可上传，后者由 LibreChat 拦截。
4. 在本仓库运行 `npm test -- tests/claude-cli.test.ts`，检查普通客户端、提示词合并及误发附件的处理。
