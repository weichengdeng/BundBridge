# BaudBridge

BaudBridge 是一个可发布到 npm 的 MCP Server（TypeScript/Node.js），提供串口桥接工具，并附带本地 Admin Web UI。

- npm 包名：`baudbridge-mcp`
- CLI：`baudbridge-mcp`
- Node.js：`>=20`
- MCP SDK：`@modelcontextprotocol/sdk` v1.x（生产推荐）

## 设计选择

- MCP SDK 使用 v1.x：官方仍推荐生产使用 v1.x，稳定性更高。
- Admin Web 使用 Express：
1. 与 SDK 的 `createMcpExpressApp` 兼容良好。
2. 社区成熟，最小依赖即可实现 API + 静态页面。

## 安装与运行

### 直接运行（stdio MCP）

```bash
npx -y baudbridge-mcp --transport stdio
```

### streamable-http

```bash
npx -y baudbridge-mcp --transport streamable-http --host 127.0.0.1 --port 3000
```

MCP 端点：`/mcp`（同一端点支持 `POST` 和 `GET`，`GET` 可用于 SSE stream）。

### Admin UI

```bash
npx -y baudbridge-mcp \
  --transport stdio \
  --admin-http \
  --admin-host 127.0.0.1 \
  --admin-port 8787
```

打开：`http://127.0.0.1:8787/ui`

## 安全说明（重要）

- Admin HTTP 默认仅监听 `127.0.0.1`。
- 可设置 `BAUDBRIDGE_ADMIN_TOKEN`，启用 `/api/*` Bearer Token 校验。
- 不要将 Admin UI 暴露到公网。

## 配置

默认配置文件：`./baudbridge.config.yaml`

可通过 `BAUDBRIDGE_CONFIG` 或 `--config` 指定路径。

### YAML 示例

```yaml
devices:
  sensor1:
    port: /dev/ttyUSB0
    baudrate: 115200
    bytesize: 8
    parity: none
    stopbits: 1
    rtscts: false
    dsrdtr: false
    xonxoff: false
    encoding: utf8
    newline: "\n"
    read_mode: line
    read_timeout_ms: 3000
    max_buffer_bytes: 1048576

allowlist_ports:
  - /dev/ttyUSB0

default_device: sensor1

reconnect:
  enabled: true
  max_attempts: 10

backoff:
  initial_ms: 300
  max_ms: 10000
  factor: 2
```

## 环境变量

- `BAUDBRIDGE_CONFIG`：配置路径
- `BAUDBRIDGE_LOG_LEVEL`：`debug|info|warn|error`
- `BAUDBRIDGE_ADMIN_TOKEN`：Admin API Bearer Token

## CLI 参数

- `--transport stdio|streamable-http`
- `--host` / `--port`（streamable-http）
- `--config`
- `--admin-http`
- `--admin-host`
- `--admin-port`

## MCP Tools

- `serial.list_ports()`
- `serial.list_devices()`
- `serial.open(alias, overrides..., force?)`
- `serial.close(alias)`
- `serial.write(alias, data, encoding?, append_newline?, as_hex?)`
- `serial.read(alias, mode?, timeout_ms?, max_bytes?, delimiter?)`
- `serial.request(alias, request, expect{type:delimiter|regex,...}, timeout_ms?, append_newline?)`
- `serial.status(alias)`
- `serial.flush(alias, direction=in|out|both)`

统一返回结构：

```json
{
  "ok": true,
  "data": {},
  "error": { "code": "...", "message": "...", "hints": [] },
  "text": "..."
}
```

## MCP Resource（推荐）

- `serial://{alias}/tail?bytes=4096`

返回最近 N bytes（`base64` 和 `utf-8 text`）。

## Admin API

- `GET  /api/ports`
- `GET  /api/config`
- `PUT  /api/config`
- `GET  /api/devices`
- `POST /api/devices/:alias/open`
- `POST /api/devices/:alias/close`
- `GET  /api/devices/:alias/status`
- `POST /api/devices/:alias/write`
- `POST /api/devices/:alias/request`

## 本地开发

```bash
npm install
npm run lint
npm run build
npm test
npm run dev -- --transport stdio --admin-http
```

## MCP Inspector 示例

```bash
npx @modelcontextprotocol/inspector \
  npx -y baudbridge-mcp --transport stdio --config ./baudbridge.config.yaml
```

## Claude Desktop 配置示例

```json
{
  "mcpServers": {
    "BaudBridge": {
      "command": "npx",
      "args": [
        "-y",
        "baudbridge-mcp",
        "--transport",
        "stdio",
        "--config",
        "/absolute/path/to/baudbridge.config.yaml"
      ]
    }
  }
}
```

## 行为说明

- stdio 模式下，日志仅写入 `stderr`，不会污染 `stdout` MCP 消息流。
- 每个 alias 使用独立 async mutex，避免并发 read/write 冲突。
- 后台 reader 将数据写入 ring buffer，超过上限丢旧数据并统计 `dropped_bytes`。
- `read/request` 都有 timeout，避免 Agent 卡死。

## 集成测试

- Linux 下使用 `socat` 创建虚拟串口对进行 open/write/read/request 验证。
- 非 Linux 或缺少 `socat` 时自动跳过该测试。
