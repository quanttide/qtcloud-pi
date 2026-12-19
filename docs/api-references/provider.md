# qtcloud-pi 适配服务 API

本文档描述 `qtcloud-pi` 适配服务对外提供的 HTTP 接口。服务负责创建 Agent、转发消息与流式事件、读写工作区文件以及释放 Agent 资源。

接口路径均为相对路径，调用方使用内部提供的访问地址拼接，本文档不列出服务地址。

## 约定

- 请求与响应中的 JSON 使用 UTF-8 编码；
- 除流式接口外，响应类型为 `application/json`；
- 错误响应统一为 `{"error": "..."}`；
- 路径中的 `{id}` 为创建接口返回的 Agent 标识，属于不透明字符串，调用方不得解析其内容；
- 一个 Agent 对应一个运行环境与一个持续会话，多条消息复用同一会话；服务只缓存 Agent 映射，缓存未命中时按 `{id}` 重连已有运行环境，运行环境不存在或已过期返回 `404`。

## 健康检查

`GET /health`

检查服务是否存活。成功时返回 `200`：

```json
{
  "status": "ok"
}
```

## 创建 Agent

`POST /agents`

创建一个 Agent 并准备其运行环境与会话，请求体可为空。

成功时返回 `201`：

```json
{
  "id": "agent-identifier"
}
```

创建失败时返回 `500`，响应体包含 `error` 字段。

## 发送消息

`POST /agents/{id}/messages`

向指定 Agent 发送一条消息，以 SSE 流式返回执行事件。

请求头：

- `Content-Type`: `application/json`

请求体：

```json
{
  "message": "你好"
}
```

字段说明：

- `message`: 必填，非空字符串，表示发送给 Agent 的消息内容。

成功时返回 `200`，响应头为 `Content-Type: text/event-stream`，响应体会持续输出 SSE 事件。常用事件包括：

- `token`: 文本增量，数据格式为 `{"text":"..."}`；
- `thinking`: 思考过程增量，数据格式为 `{"thinking":"..."}`；
- `tool_start`、`tool_output`、`tool_end`: 工具调用事件；
- `agent_start`、`turn_start`、`message_start`、`message_end`、`turn_end`、`agent_end`: 执行生命周期事件；
- `done`: 本次消息处理结束；
- `error`: 处理失败，数据中包含 `error`。

错误响应：

- 缺少 `message` 或 `message` 为空字符串时返回 `400`；
- Agent 不存在时返回 `404`；
- 上游服务异常时返回 `502`。


## 工作区文件

每个 Agent 的沙箱内有一个工作区 `/tmp/qtcloud-workspace`，Pi 进程以该目录为工作目录启动。文件接口中的 `path` 必须是工作区内的相对路径，不允许以 `/` 开头，也不允许出现 `.`、`..`、空段或反斜杠。文件内容按 UTF-8 文本读写。

### 写入文件

`PUT /agents/{id}/files`

请求体：

```json
{
  "path": "docs/notes.md",
  "content": "# 标题\n正文"
}
```

成功返回 `204`，无响应体。`path` 或 `content` 缺失返回 `400`，Agent 不存在返回 `404`。

### 读取文件

`GET /agents/{id}/files?path=docs/notes.md`

成功返回 `200`：

```json
{
  "path": "docs/notes.md",
  "content": "# 标题\n正文"
}
```

缺少 `path` 或路径非法返回 `400`，Agent 或文件不存在返回 `404`。

### 列出文件

`GET /agents/{id}/files/list?prefix=docs/`

`prefix` 可选，为工作区内的目录前缀；省略时列出整个工作区的文件。返回工作区相对路径列表，按路径升序排列：

```json
{
  "files": ["docs/notes.md", "docs/api.md"]
}
```

`prefix` 非法返回 `400`，Agent 不存在返回 `404`。

### 删除文件

`DELETE /agents/{id}/files?path=docs/notes.md`

成功返回 `204`；文件不存在也返回 `204`。缺少 `path` 或路径非法返回 `400`，Agent 不存在返回 `404`。

## 删除 Agent

`DELETE /agents/{id}`

释放指定 Agent 的运行环境并移除服务内记录。

成功时返回 `204`，无响应体；Agent 不存在时返回 `404`。

## 错误响应

错误响应体为 JSON 对象，例如：

```json
{
  "error": "message is required"
}
```

常见状态码：

- `400`: 请求参数错误；
- `404`: Agent 不存在；
- `500`: 创建或删除 Agent 失败；
- `502`: 调用上游服务失败。
