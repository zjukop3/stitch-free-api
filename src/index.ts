#!/usr/bin/env node
/**
 * stitch-free-api — OpenAI-compatible HTTP facade over the Stitch MCP server.
 *
 * Routes:
 *   GET  /health
 *   GET  /v1/models
 *   POST /v1/images/generations
 *   POST /v1/chat/completions
 *
 * Zero runtime dependencies: Node 20+ `http` + global `fetch` only.
 */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { StitchMcpClient, StitchMcpError, type GeneratedAsset } from "./stitch-mcp.js";

const PORT = Number.parseInt(process.env.PORT ?? "8787", 10);
const HOST = process.env.HOST?.trim() || "127.0.0.1";
const AUTH_TOKEN = process.env.AUTH_TOKEN?.trim() || undefined;
const MCP_ENDPOINT = process.env.STITCH_MCP_URL?.trim() || "https://stitch.googleapis.com/mcp";
const TOOL_NAME = process.env.STITCH_TOOL?.trim() || undefined;
const STITCH_API_KEY = process.env.STITCH_API_KEY?.trim();
const MAX_BODY_BYTES = 1_000_000;
const MAX_ASSETS_PER_REQUEST = 4;

if (!STITCH_API_KEY) {
  console.error(
    [
      "[stitch-free-api] Missing STITCH_API_KEY.",
      "",
      "  1. Create a Stitch API key at https://stitch.withgoogle.com (Settings -> API Keys)",
      "  2. export STITCH_API_KEY=\"your-stitch-api-key\"",
      "  3. npm run dev",
    ].join("\n"),
  );
  process.exit(1);
}

const MODELS = [
  { id: "stitch-ui-1", object: "model", created: 1735689600, owned_by: "stitch-free-api" },
  { id: "stitch-screen-1", object: "model", created: 1735689600, owned_by: "stitch-free-api" },
];

const CORS_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "authorization, content-type, x-api-key",
  "access-control-max-age": "86400",
};

const stitch = new StitchMcpClient({
  apiKey: STITCH_API_KEY,
  endpoint: MCP_ENDPOINT,
  toolName: TOOL_NAME,
});

/* ------------------------------------------------------------------ errors */

class HttpError extends Error {
  readonly status: number;
  readonly type: string;

  constructor(status: number, message: string, type = "invalid_request_error") {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.type = type;
  }
}

/* ---------------------------------------------------------------- helpers */

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function truncate(text: string, max = 800): string {
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body, null, 2);
  res.writeHead(status, {
    ...CORS_HEADERS,
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function sendEmpty(res: ServerResponse, status: number): void {
  res.writeHead(status, CORS_HEADERS);
  res.end();
}

async function readJsonBody(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  let total = 0;

  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    total += buffer.length;
    if (total > MAX_BODY_BYTES) throw new HttpError(413, "Request body too large.");
    chunks.push(buffer);
  }

  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};

  try {
    return JSON.parse(raw);
  } catch {
    throw new HttpError(400, "Request body must be valid JSON.");
  }
}

function requireAuth(req: IncomingMessage): void {
  if (!AUTH_TOKEN) return;

  const authorization = req.headers.authorization ?? "";
  const bearer = authorization.toLowerCase().startsWith("bearer ") ? authorization.slice(7).trim() : "";
  const provided = bearer || (typeof req.headers["x-api-key"] === "string" ? req.headers["x-api-key"] : "");

  if (provided !== AUTH_TOKEN) {
    throw new HttpError(401, "Invalid or missing API token.", "authentication_error");
  }
}

function contentToText(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === "string" ? part : typeof part?.text === "string" ? part.text : ""))
      .filter(Boolean)
      .join("\n")
      .trim();
  }
  return "";
}

function toImageObject(asset: GeneratedAsset, format: "url" | "b64_json"): Record<string, string> {
  if (format === "b64_json" && asset.b64) return { b64_json: asset.b64 };
  if (asset.url) return { url: asset.url };
  if (asset.b64) return { b64_json: asset.b64 };
  return {};
}

/* ---------------------------------------------------------------- handlers */

function handleHealth(_req: IncomingMessage, res: ServerResponse): void {
  sendJson(res, 200, {
    status: "ok",
    upstream: MCP_ENDPOINT,
    tool: TOOL_NAME ?? "auto",
    auth: AUTH_TOKEN ? "bearer" : "none",
  });
}

function handleModels(_req: IncomingMessage, res: ServerResponse): void {
  sendJson(res, 200, { object: "list", data: MODELS });
}

async function handleImageGeneration(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = await readJsonBody(req);
  const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
  if (!prompt) throw new HttpError(400, "`prompt` is required and must be a non-empty string.");

  const requested = Number.isInteger(body.n) ? Number(body.n) : 1;
  const count = Math.min(Math.max(requested, 1), 4);
  const format: "url" | "b64_json" = body.response_format === "b64_json" ? "b64_json" : "url";

  const data: Array<Record<string, string>> = [];

  for (let index = 0; index < count; index += 1) {
    const result = await stitch.generate({
      prompt,
      projectId: body.project_id ?? body.projectId,
      deviceType: body.device_type ?? body.deviceType,
      modelId: body.model,
    });

    if (result.assets.length === 0) {
      throw new HttpError(
        502,
        `Stitch tool "${result.tool}" returned no image assets. ${truncate(result.texts.join("\n"))}`,
        "upstream_error",
      );
    }

    for (const asset of result.assets.slice(0, MAX_ASSETS_PER_REQUEST)) {
      const object = toImageObject(asset, format);
      if (Object.keys(object).length > 0) data.push(object);
    }
  }

  if (data.length === 0) {
    throw new HttpError(502, "Stitch returned no usable assets.", "upstream_error");
  }

  sendJson(res, 200, { created: nowSeconds(), data });
}

async function handleChatCompletion(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = await readJsonBody(req);
  const messages: any[] = Array.isArray(body.messages) ? body.messages : [];

  const prompt = messages
    .filter((message) => message && message.role === "user")
    .map((message) => contentToText(message.content))
    .filter(Boolean)
    .join("\n\n")
    .trim();

  if (!prompt) {
    throw new HttpError(400, "At least one `user` message with text content is required.");
  }

  const result = await stitch.generate({
    prompt,
    projectId: body.project_id ?? body.projectId,
    deviceType: body.device_type ?? body.deviceType,
    modelId: body.model,
  });

  const lines: string[] = [...result.texts];
  for (const asset of result.assets.slice(0, MAX_ASSETS_PER_REQUEST)) {
    if (asset.url) lines.push(`![generated](${asset.url})`);
    else if (asset.b64) lines.push(`![generated](data:${asset.mimeType ?? "image/png"};base64,${asset.b64})`);
  }

  const content = lines.join("\n\n").trim();
  if (!content) {
    throw new HttpError(502, `Stitch tool "${result.tool}" returned no usable content.`, "upstream_error");
  }

  const promptTokens = estimateTokens(prompt);
  const completionTokens = estimateTokens(content);

  sendJson(res, 200, {
    id: `chatcmpl-${randomUUID()}`,
    object: "chat.completion",
    created: nowSeconds(),
    model: typeof body.model === "string" ? body.model : "stitch-ui-1",
    choices: [
      {
        index: 0,
        message: { role: "assistant", content },
        finish_reason: "stop",
      },
    ],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
    },
  });
}

/* ----------------------------------------------------------------- routing */

async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const method = req.method ?? "GET";
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
  const path = url.pathname.replace(/\/+$/, "") || "/";

  if (method === "OPTIONS") return sendEmpty(res, 204);

  try {
    if (path === "/health" || path === "/healthz") {
      if (method !== "GET") throw new HttpError(405, "Method not allowed.");
      return handleHealth(req, res);
    }

    if (path === "/v1/models" || path === "/models") {
      if (method !== "GET") throw new HttpError(405, "Method not allowed.");
      return handleModels(req, res);
    }

    if (path === "/v1/images/generations") {
      if (method !== "POST") throw new HttpError(405, "Method not allowed.");
      requireAuth(req);
      return await handleImageGeneration(req, res);
    }

    if (path === "/v1/chat/completions") {
      if (method !== "POST") throw new HttpError(405, "Method not allowed.");
      requireAuth(req);
      return await handleChatCompletion(req, res);
    }

    if (path === "/") {
      if (method !== "GET") throw new HttpError(405, "Method not allowed.");
      return sendJson(res, 200, {
        name: "stitch-free-api",
        description: "OpenAI-compatible bridge for the Stitch MCP server.",
        endpoints: ["GET /health", "GET /v1/models", "POST /v1/images/generations", "POST /v1/chat/completions"],
        upstream: MCP_ENDPOINT,
      });
    }

    throw new HttpError(404, `Unknown route: ${method} ${path}`);
  } catch (error) {
    if (error instanceof HttpError) {
      return sendJson(res, error.status, {
        error: { message: error.message, type: error.type, code: error.status },
      });
    }
    if (error instanceof StitchMcpError) {
      return sendJson(res, 502, {
        error: { message: error.message, type: "upstream_error", code: 502 },
      });
    }
    console.error("[stitch-free-api] unhandled error:", error);
    return sendJson(res, 500, {
      error: { message: "Internal server error.", type: "server_error", code: 500 },
    });
  }
}

/* ------------------------------------------------------------------- boot */

const server = createServer((req, res) => {
  void route(req, res);
});

server.listen(PORT, HOST, () => {
  console.log(`[stitch-free-api] listening on http://${HOST}:${PORT}`);
  console.log(`[stitch-free-api] upstream: ${MCP_ENDPOINT}`);
  console.log(`[stitch-free-api] tool: ${TOOL_NAME ?? "auto-discovered"}`);
  console.log(`[stitch-free-api] auth: ${AUTH_TOKEN ? "bearer token required" : "disabled (bind to localhost!)"}`);

  stitch
    .listTools()
    .then((tools) => {
      console.log(`[stitch-free-api] discovered ${tools.length} Stitch MCP tool(s): ${tools.map((t) => t.name).join(", ")}`);
    })
    .catch((error: unknown) => {
      console.warn(`[stitch-free-api] could not reach Stitch MCP at startup: ${(error as Error)?.message ?? error}`);
    });
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    console.log(`\n[stitch-free-api] ${signal} received, shutting down...`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
