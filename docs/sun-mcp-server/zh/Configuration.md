# 配置说明

## 服务器配置

默认示例配置在 `config.json` 中：

- Spec: `./specs/sunio-open-api.json`
- 目标 URL: `https://open.sun.io`

### 配置文件优先级

1. `--config <path>`
2. `CONFIG_FILE=<path>`
3. 当前工作目录下的 `openapi-mcp.json`
4. 当前工作目录下的 `.openapi-mcp.json`
5. 当前工作目录下的 `config.json`
6. 包内置 `config.json` 兜底配置

OpenAPI 规范和 overlay 的相对路径以最终选中的配置文件所在目录为基准解析。自动发现项目配置时，本地规范、文件引用和 overlay 的实际路径都必须位于该目录内。使用项目配置启动 HTTP 时，请通过 `--config` 或 `CONFIG_FILE` 显式选择受信配置。

自动发现的项目配置必须是常规文件，最大 1 MiB。使用符号链接配置时须显式选择。OpenAPI 文档或自动发现项目声明的上游只能访问公网地址。连接私有 API 时，请在启动器或显式选择的配置中指定上游。启动器指定的目标适用于自动发现项目内的所有规范。

在单个规范的配置中，`"whitelist": []` 禁用该规范的全部操作，省略该字段则继承全局过滤规则。`targetUrl` 为 `null` 时沿用上一级目标地址，未指定时采用 OpenAPI 声明的服务器。

过滤规则重叠时，拒绝规则优先。替换内置规范会同时清除内置目标地址。配置 `SECURITY_SCHEME_NAME` 时，`API_KEY` 仅作用于该鉴权方案；全局凭据仅发往配置绑定的源站。

自动发现的项目配置可进一步限制启动器允许的操作。启动器白名单按 HTTP 方法和完整上游路径匹配，包括目标基址的路径前缀，例如 `GET:/v1/pools`。参数化路径使用 `GET:/v1/pools/*` 等规则，工具注册和参数代入后都会检查。此模式下，操作 ID 或别名不能单独授权 OpenAPI 路由，名称黑名单仍会屏蔽匹配的操作 ID 和最终工具名。屏蔽特定端点时请使用方法及路径，以免规范改名后失效。受路由规则约束的路径必须无歧义，含编码后的路由分隔符、嵌套编码、分号、查询串、片段或重复斜杠的路径会被拒绝。

将 `MCP_AUTH_TOKEN`、`API_KEY`、`SECURITY_CREDENTIALS`、`CUSTOM_HEADERS` 通过密钥管理器注入启动器环境，或通过 `--config` 指定受保护的 JSON 文件，字段分别为 `authToken`、`apiKey`、`securityCredentials`、`headers`。CLI 会拒绝直接传入这些凭据的参数。

### 环境变量

| 变量 | 说明 | 默认值 |
|------|------|--------|
| `OPENAPI_SPEC_PATH` | OpenAPI 规范文件路径 | `./specs/sunio-open-api.json` |
| `TARGET_API_BASE_URL` | SUN.IO API 基础地址 | `https://open.sun.io` |
| `MCP_TRANSPORT` | 传输方式: `stdio` 或 `streamable-http` | `stdio` |
| `MCP_SERVER_HOST` | HTTP 服务器地址 | `127.0.0.1` |
| `MCP_SERVER_PORT` | HTTP 服务器端口 | `8080` |
| `MCP_SERVER_PATH` | HTTP MCP 主路径；`/` 与 `/mcp` 互为兼容别名 | `/` |
| `MCP_CORS_ORIGINS` | 浏览器允许来源，逗号分隔；留空表示拒绝浏览器跨域访问 | （禁用） |
| `MCP_AUTH_TOKEN` | `streamable-http` 模式必填的 Bearer Token（支持逗号分隔多 Token 轮换） | （HTTP 默认必填） |
| `MCP_ALLOW_UNAUTHENTICATED_HTTP` | 仅在无钱包、无 API 凭证、纯只读场景下显式允许无认证 HTTP 启动 | `false` |
| `MCP_READ_ONLY` | 强制只读模式：跳过钱包初始化并从工具列表中移除所有写工具与钱包工具 | `false` |
| `MCP_SHUTDOWN_TIMEOUT_MS` | 强制退出前的优雅关闭期限（毫秒） | `5000` |
| `MCP_WHITELIST_OPERATIONS` | 允许暴露的 OpenAPI 与 `sunswap_*` 工具（逗号分隔，支持通配符） | （全部） |
| `MCP_BLACKLIST_OPERATIONS` | 屏蔽的 OpenAPI 与 `sunswap_*` 工具（逗号分隔，支持通配符） | （无） |
| `CUSTOM_HEADERS` | 自定义请求头（JSON 格式） | |
| `TARGET_API_TIMEOUT_MS` | API 请求超时（毫秒） | |
| `FETCH_MAX_BYTES` | 单个远程文档响应体的解码后字节上限 | `2097152` |
| `FETCH_TIMEOUT_MS` | 单个远程文档的读取时限，含重定向及响应体读取（毫秒） | `10000` |

自动发现的项目最多配置 16 份规范、发布 1,024 个映射工具。所有规范的根文档、外部引用和 overlay 共用启动额度，本地和远程读取均计入。本地文档必须是项目目录内的普通文件。安全读取支持 macOS 及挂载了 procfs 的 Linux，其他平台可通过 `--config` 显式选择可信配置。

启动额度为 32 次文档读取，并发上限为 4，总大小为 8 MiB，从首次读取起限时 30 秒。启动方配置的单文档字节上限或超时若更大，对应总额度也会提高。显式指定配置时，每份规范单独计算远程读取额度。

工具输入 schema 最多嵌套 64 层。工具说明、参数说明和请求体说明均计入单个操作及整个工具目录的展开额度。注册时会拒绝循环引用、展开超限的模型，以及线性时间正则引擎不支持的语法，例如前后查找和反向引用。对自动发现的项目和加载远程文档的规范，每份规范的 overlay 求值共用 5 秒，每个 overlay 最多执行 128 个动作，每个动作最多匹配 2,048 处。

`streamable-http` 默认强制要求 `MCP_AUTH_TOKEN`并进行常量时间摘要比对；监听本机回环地址（`127.0.0.1` / `localhost` / `::1`）时同时校验 `Host` 头以阻断 DNS Rebinding。仅当显式设置 `MCP_ALLOW_UNAUTHENTICATED_HTTP=true` 且不存在钱包、下游 API 鉴权凭证及任何写工具时才允许无认证启动。未配置钱包或开启 `MCP_READ_ONLY=true` 时，链上写工具会自动从 `tools/list` 中裁剪隐藏。

匿名 HTTP 要求显式指定公开上游，基址只能使用根路径，例如 `https://api.example.com`。配置自定义 TRON RPC 时必须启用 HTTP 认证。MCP 请求体限时 10 秒接收，最多同时接收 32 个，每个直连来源 IP 最多 8 个。同一反向代理后的客户端共用该 IP 的额度。完整请求共用独立的执行额度，最多并发 64 个。并发满额返回 HTTP 503，请求体接收超时返回 HTTP 408。

这些请求合计最多同时执行 64 个工具调用。即使客户端断开连接，已启动的调用也会占用名额，直到处理完成。仅允许访问公网的出站请求会在建立连接时校验解析出的 IP 并直连目标。使用出站代理的部署需要为这类请求开放直连出口。

HTTP MCP 请求体上限为 1 MiB，包括 chunked 请求。每批最多 100 条协议消息，其中工具读取最多 4 次，`tools/list` 最多 1 次。每个写调用单独发送一个 POST，以获取完整回执。同一 POST 的读取结果共享 8 MiB 的 JSON 响应额度。超限的读取会按原请求 ID 返回错误，可缩小查询范围或单独发送该读取。HTTP 和 stdio 的工具参数在 schema 校验前限制为总计 10,000 个数组元素和对象键，超限请求需拆分为较小的调用。OpenAPI overlay 合并会拒绝基础文档或 overlay 中的 `__proto__` 键。

浏览器预检允许 MCP 协议请求头及 `Authorization`，未知请求头会被拒绝。服务不支持
Cookie credential，也不会返回 `Access-Control-Allow-Credentials`；浏览器认证部署应使用
精确 Origin 白名单。

## TRON 钱包配置

写操作（兑换、流动性管理）需要 TRON 钱包。

钱包配置统一通过 [`agent-wallet`](https://github.com/BofAI/agent-wallet?tab=readme-ov-file#quick-start) 管理。请先安装并配置 `agent-wallet`，再按其文档使用 SDK 支持的 `AGENT_WALLET_*` 配置项。

本项目不再在自身文档中逐项说明钱包配置细节。钱包文件格式、本地初始化方式、支持的命令行参数与环境变量，请直接以 `agent-wallet` 文档为准。

未配置钱包时，服务省略依赖钱包的内置工具。stdio 和带鉴权的 HTTP 仍可注册自定义 OpenAPI 写操作。开启 `MCP_READ_ONLY=true` 后，服务跳过钱包初始化，仅注册自定义规范中的 GET、HEAD 和 OPTIONS 操作。旧版 `local_secure` 钱包的迁移步骤见 [README](../../../README.md#troubleshooting)。

本服务仍支持以下运行时配置：

| 变量 | 说明 |
|------|------|
| `TRON_GRID_API_KEY` | 仅向 TronGrid 官方 HTTPS 端点发送的 API 密钥 |
| `TRON_RPC_URL` | 覆盖 TRON RPC 节点地址（绑定至部署网络） |
| `TRON_NETWORK` | SunKit 默认网络（默认: `mainnet`） |

配置自定义 RPC 或 TronGrid 密钥时，带网络参数的工具绑定部署网络（`TRON_NETWORK`）。其他网络的请求在访问节点前即被拒绝。

## SUNSWAP 合约地址

运行时网络配置和默认地址由 `@sun-protocol/sun-kit` 维护，并通过
`src/tools/sunswap.ts` 中的 `SunKit` 调用。实际安装的 SDK 版本是唯一事实源；下表仅作部署核对，
不是第二套运行时配置。

### V2

| 网络 | 合约 | 地址 |
|------|------|------|
| 主网 | Factory | `TKWJdrQkqHisa1X8HUdHEfREvTzw4pMAaY` |
| 主网 | Router | `TKzxdSv2FZKQrEqkKVgp5DcwEXBEKMg2Ax` |
| Nile | Factory | `THomLGMLhAjMecQf9FQjbZ8a1RtwsZLrGE` |
| Nile | Router | `TMn1qrmYUMSTXo9babrJLzepKZoPC7M6Sy` |

### V3

| 网络 | 合约 | 地址 |
|------|------|------|
| 主网 | Factory | `TThJt8zaJzJMhCEScH7zWKnp5buVZqys9x` |
| 主网 | Position Manager | `TLSWrv7eC1AZCXkRjpqMZUmvgd99cj7pPF` |
| Nile | Factory | `TLJWAScHZ4Qmk1axyKMzrnoYuu2pSLer1F` |
| Nile | Position Manager | `TPQzqHbCzQfoVdAV6bLwGDos8Lk2UjXz2R` |

### 原生 TRX / WTRX

| 网络 | 地址 |
|------|------|
| TRX（所有网络） | `T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb` |
| WTRX（主网） | `TNUC9Qb1rRpS5CbWLmNMxXBjyFoydXjWFR` |
| WTRX（Nile） | `TYsbWxNnyTgsZaTFaue9hqpxkU3Fkco94a` |
