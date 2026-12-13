# stitch-free-api

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D20-brightgreen)](https://nodejs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.x-3178c6)](https://www.typescriptlang.org/)
[![OpenAI Compatible](https://img.shields.io/badge/API-OpenAI--compatible-412991)](https://platform.openai.com/docs/api-reference)
[![Upstream: Stitch MCP](https://img.shields.io/badge/upstream-Stitch%20MCP-blue)](https://stitch.googleapis.com/mcp)

> 把 Google Stitch 的 UI / 图像生成能力，包装成一个 **OpenAI 兼容**的 HTTP API。
> Wrap Google Stitch's MCP generation capabilities behind an **OpenAI-compatible** HTTP API.

---

## 目录

- [这个项目是什么](#这个项目是什么)
- [为什么需要它](#为什么需要它)
- [与主项目的关系（重要）](#与主项目的关系重要)
- [特性](#特性)
- [先决条件](#先决条件)
- [安装](#安装)
- [快速上手](#快速上手)
- [API 参考](#api-参考)
- [环境变量](#环境变量)
- [工作原理](#工作原理)
- [Roadmap](#roadmap)
- [免责声明](#免责声明)
- [License](#license)
- [English](#english)

---

## 这个项目是什么

`stitch-free-api` 是一个**轻量、自托管、零状态**的桥接层。它直连官方的 **Stitch MCP 服务器**（`https://stitch.googleapis.com/mcp`），把 MCP 的 `tools/list` / `tools/call` 协议翻译成任意 agent 都能直接消费的 OpenAI 风格 REST 端点：

```
任何 OpenAI 兼容客户端  ──HTTP──▶  stitch-free-api  ──JSON-RPC/MCP──▶  Stitch MCP 服务器
```

你不必让你的 agent 支持 MCP，也不必为每个工具单独写一遍鉴权和封装——只要它支持 `OPENAI_BASE_URL`，就能调用 Stitch。

## 为什么需要它

| 痛点 | `stitch-free-api` 的做法 |
| --- | --- |
| MCP 需要每个客户端单独配置（Antigravity / Claude Code / Codex / Cursor 各不相同） | 一次配置 API key，所有客户端共用同一个 HTTP 端点 |
| 大量 agent 框架只认 OpenAI 接口 | 提供 `/v1/images/generations` 与 `/v1/chat/completions` |
| 每次调用都要拼接 MCP JSON-RPC、维护 session | 桥接层统一处理握手、`mcp-session-id`、SSE 解析与超时 |
| 团队里多人共用一把 API key | 加一层本地 Bearer Token，key 只落在服务端环境变量 |

## 与主项目的关系（重要）

> **本项目是基于主项目的社区生态补充，不是 Google 官方项目，也不属于 `google-labs-code/stitch-skills` 仓库。**

- 主项目：[**google-labs-code/stitch-skills**](https://github.com/google-labs-code/stitch-skills) —— 面向 agent 的 **Agent Skills / 插件**集合，遵循 [Agent Skills](https://agentskills.io) 开放标准，用于 Antigravity、Gemini CLI、Claude Code、Cursor 等。
- 官方底层服务：[Stitch](https://stitch.withgoogle.com) + [Stitch MCP](https://stitch.withgoogle.com/docs/mcp/setup/)。
- **本仓库只做协议适配**（MCP JSON-RPC ⇄ OpenAI REST）。它不复制、不重写、也不替代主项目中的任何 Skill 逻辑或 prompt；所有生成能力都来自 Stitch MCP 服务器本身。

**如果你的 agent 已经原生支持 MCP，请直接使用主项目 `stitch-skills`** —— 那是更完整、更贴合 agent 工作流的方案。<br>
`stitch-free-api` 只适合这些场景：agent 只支持 OpenAI 接口、需要跨工具复用同一把 key、或者想把生成能力接到自己的后端/CI 里。

## 特性

- ✅ **OpenAI 兼容路由**：`GET /v1/models`、`POST /v1/images/generations`、`POST /v1/chat/completions`
- ✅ **零运行时依赖**：仅使用 Node.js 20+ 内置的 `fetch` / `http`，无第三方 SDK
- ✅ **完整 MCP 握手**：自动 `initialize` → `notifications/initialized` → `tools/list` → `tools/call`，自动维护 `mcp-session-id`
- ✅ **SSE 感知**：同时支持 `application/json` 与 `text/event-stream` 两种 MCP 响应
- ✅ **工具自动发现**：自动在 `tools/list` 中挑选「生成类」工具；也可用 `STITCH_TOOL` 显式指定
- ✅ **参数自适应**：按目标工具的 `inputSchema` 智能映射 `prompt` / `projectId` / `deviceType`
- ✅ **资产提取**：从工具结果中递归提取图片 URL、`data:` URI、base64 图片块
- ✅ **可选 Bearer 鉴权**：`AUTH_TOKEN` 让本地服务只对可信客户端开放
- ✅ **TypeScript + ESM**，`tsx` 直跑，`tsc` 一键构建

## 先决条件

1. **Stitch API Key**：在 [stitch.withgoogle.com](https://stitch.withgoogle.com) → **Settings → API Keys** 创建（OAuth / Google Cloud 认证方式见 [Stitch MCP Setup](https://stitch.withgoogle.com/docs/mcp/setup/)）。
2. **Node.js ≥ 20**（需要全局 `fetch`）。

> ⚠️ API Key 只放在服务端环境变量或本地 `.env`（已加入 `.gitignore`），**永远不要提交到 git**。

## 安装

```bash
git clone https://github.com/<your-name>/stitch-free-api.git
cd stitch-free-api
npm install
cp .env.example .env   # 填入 STITCH_API_KEY
```

## 快速上手

```bash
export STITCH_API_KEY="your-stitch-api-key"
npm run dev
# [stitch-free-api] listening on http://127.0.0.1:8787
```

### 1. 生成一张 UI / 屏幕

```bash
curl -s http://127.0.0.1:8787/v1/images/generations \
  -H "content-type: application/json" \
  -d '{
    "model": "stitch-ui-1",
    "prompt": "A minimal dark-mode analytics dashboard for a coffee subscription app, with a revenue chart and a customer list",
    "n": 1,
    "response_format": "url"
  }'
```

```json
{
  "created": 1735689600,
  "data": [
    { "url": "https://.../generated-screen.png" }
  ]
}
```

### 2. 用 chat/completions 调用（给只认对话接口的 agent）

```bash
curl -s http://127.0.0.1:8787/v1/chat/completions \
  -H "content-type: application/json" \
  -d '{
    "model": "stitch-ui-1",
    "messages": [{ "role": "user", "content": "Design a checkout screen for a plant shop" }]
  }'
```

返回标准的 `chat.completion` 结构，`content` 里是生成结果的文字说明 + Markdown 图片链接。

### 3. 在任意 agent / SDK 里使用

```bash
export OPENAI_BASE_URL="http://127.0.0.1:8787/v1"
export OPENAI_API_KEY="stitch-local"   # 若服务端设置了 AUTH_TOKEN，这里填那个值
```

```ts
import OpenAI from "openai";

const client = new OpenAI({
  baseURL: process.env.OPENAI_BASE_URL,
  apiKey: process.env.OPENAI_API_KEY,
});

const image = await client.images.generate({
  model: "stitch-ui-1",
  prompt: "A pricing page for a developer tool, three tiers, dark theme",
});

console.log(image.data[0]?.url);
```

## API 参考

| Method | Path | 说明 |
| --- | --- | --- |
| `GET` | `/health` | 健康检查，返回上游端点与工具配置 |
| `GET` | `/v1/models` | 列出可用模型别名 |
| `POST` | `/v1/images/generations` | 生成 UI / 图像，返回 `{ created, data: [{ url \| b64_json }] }` |
| `POST` | `/v1/chat/completions` | 以对话形式调用生成能力（非流式） |

`/v1/images/generations` 请求体：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `prompt` | `string` | **必填**，UI 描述 |
| `n` | `number` | 生成次数，1–4，默认 `1` |
| `response_format` | `url` \| `b64_json` | 默认 `url`；若上游只返回另一种格式会自动回退 |
| `model` | `string` | 模型别名，透传给目标 Stitch 工具 |
| `project_id` | `string` | 可选，映射到工具的 `projectId` |
| `device_type` | `string` | 可选，映射到工具的 `deviceType` / `platform` |

错误统一返回 OpenAI 风格结构：

```json
{ "error": { "message": "...", "type": "upstream_error", "code": 502 } }
```

## 环境变量

| 变量 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `STITCH_API_KEY` | ✅ | — | Stitch API Key |
| `STITCH_MCP_URL` | ❌ | `https://stitch.googleapis.com/mcp` | MCP 端点 |
| `STITCH_TOOL` | ❌ | 自动发现 | 显式指定生成的工具名 |
| `AUTH_TOKEN` | ❌ | 空（不鉴权） | 设置后 `POST` 接口需 `Authorization: Bearer <token>` |
| `HOST` | ❌ | `127.0.0.1` | 监听地址（对外暴露请务必设置 `AUTH_TOKEN`） |
| `PORT` | ❌ | `8787` | 监听端口 |

## 工作原理

1. 客户端调用 `POST /v1/images/generations`。
2. 桥接层向 Stitch MCP 发送 `initialize` 完成握手，保存 `mcp-session-id`。
3. 调用 `tools/list` 并缓存工具清单，按名称/描述打分选出「生成类」工具（`STITCH_TOOL` 可覆盖）。
4. 依据该工具的 `inputSchema` 把 OpenAI 字段映射为工具参数，执行 `tools/call`。
5. 递归遍历结果，提取图片 URL / `data:` URI / base64 图片块，转成 OpenAI 响应格式返回。

## Roadmap

- [ ] `POST /v1/images/edits`：基于已有屏幕做迭代修改
- [ ] 流式 `text/event-stream` 版本的 `/v1/chat/completions`
- [ ] 结果磁盘缓存 + LRU（相同 prompt 不重复消耗配额）
- [ ] `Dockerfile` 与 `docker-compose.yml`
- [ ] 可选的 `/v1/responses`（OpenAI Responses API）适配
- [ ] Prometheus 指标端点

## 免责声明

- 本项目为非官方社区项目，与 Google 无隶属关系。
- 使用前请阅读并遵守 [Stitch 服务条款](https://stitch.withgoogle.com) 与配额限制；请勿将其用于绕过官方计费或限流。
- 建议仅在本机或受信网络中运行；对外暴露时务必启用 `AUTH_TOKEN` 并置于反向代理之后。

## License

[MIT](LICENSE) © stitch-free-api contributors

---

## English

**`stitch-free-api` is a tiny, self-hosted, stateless bridge that exposes the official [Stitch MCP server](https://stitch.googleapis.com/mcp) as an OpenAI-compatible HTTP API.**

```
any OpenAI client  ──HTTP──▶  stitch-free-api  ──JSON-RPC/MCP──▶  Stitch MCP server
```

### Relationship to the upstream project

This repo is a **community ecosystem add-on**, not an official Google project. It is based on and complements [**google-labs-code/stitch-skills**](https://github.com/google-labs-code/stitch-skills), the Agent Skills / plugins library that follows the [Agent Skills](https://agentskills.io) open standard for Antigravity, Gemini CLI, Claude Code, Cursor and friends.

- **If your agent natively speaks MCP, use `stitch-skills` directly** — it is the richer, workflow-aware option.
- `stitch-free-api` only performs **protocol adaptation**: MCP JSON-RPC ⇄ OpenAI REST. It re-implements no Stitch logic; every generation call is forwarded to the Stitch MCP server.

### Features

- OpenAI-compatible routes: `GET /v1/models`, `POST /v1/images/generations`, `POST /v1/chat/completions`
- Zero runtime dependencies (Node 20+ built-in `fetch` / `http`)
- Full MCP handshake with `mcp-session-id` handling and SSE (`text/event-stream`) response parsing
- Auto-discovers the generation tool from `tools/list` (override with `STITCH_TOOL`)
- Maps OpenAI fields onto the tool's `inputSchema`, then recursively extracts image URLs / `data:` URIs / base64 assets
- Optional `AUTH_TOKEN` bearer gate for non-local deployments

### Install & run

```bash
npm install
export STITCH_API_KEY="your-stitch-api-key"
npm run dev

curl -s http://127.0.0.1:8787/v1/images/generations \
  -H "content-type: application/json" \
  -d '{"prompt":"A dark-mode coffee subscription dashboard","response_format":"url"}'
```

Point any OpenAI SDK at it:

```bash
export OPENAI_BASE_URL="http://127.0.0.1:8787/v1"
export OPENAI_API_KEY="stitch-local"
```

### Disclaimer

Unofficial community project, not affiliated with Google. Respect the [Stitch terms of service](https://stitch.withgoogle.com) and rate limits. Run it locally or behind a reverse proxy with `AUTH_TOKEN` enabled.

### License

[MIT](LICENSE)
