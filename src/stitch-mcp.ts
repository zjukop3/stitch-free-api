/**
 * stitch-mcp.ts
 *
 * A dependency-free, minimal MCP (Model Context Protocol) client for the
 * official Stitch MCP server (https://stitch.googleapis.com/mcp).
 *
 * Transport: MCP "streamable HTTP" — a single POST endpoint that answers with
 * either `application/json` or a `text/event-stream` stream of JSON-RPC
 * messages. Only the pieces we need are implemented:
 *
 *   initialize -> notifications/initialized -> tools/list -> tools/call
 *
 * Nothing here is Stitch-specific beyond a few heuristics; every generation is
 * forwarded verbatim to the upstream tool.
 */

const DEFAULT_ENDPOINT = "https://stitch.googleapis.com/mcp";
const DEFAULT_PROTOCOL_VERSION = "2025-06-18";
const CLIENT_INFO = { name: "stitch-free-api", version: "0.1.0" } as const;

/** Error raised by any part of the MCP round-trip. */
export class StitchMcpError extends Error {
  readonly code?: number;
  readonly detail?: unknown;

  constructor(message: string, code?: number, detail?: unknown) {
    super(message);
    this.name = "StitchMcpError";
    this.code = code;
    this.detail = detail;
  }
}

/** Subset of the MCP tool descriptor we actually consume. */
export interface McpTool {
  name: string;
  description?: string;
  inputSchema?: {
    type?: string;
    properties?: Record<string, unknown>;
    required?: string[];
    [key: string]: unknown;
  };
}

export interface StitchMcpOptions {
  /** Stitch API key, sent as `X-Goog-Api-Key`. */
  apiKey: string;
  /** MCP endpoint. Defaults to the official Stitch MCP server. */
  endpoint?: string;
  /** Force a specific tool instead of auto-discovery. */
  toolName?: string;
  /** MCP protocol version to announce during `initialize`. */
  protocolVersion?: string;
  /** Per-request timeout in milliseconds. Generation can be slow. */
  timeoutMs?: number;
}

/** What the HTTP layer asks for. */
export interface GenerateRequest {
  prompt: string;
  projectId?: string;
  deviceType?: string;
  modelId?: string;
}

/** A single usable output asset. Either `url` or `b64` is set. */
export interface GeneratedAsset {
  url?: string;
  b64?: string;
  mimeType?: string;
}

export interface GenerateResult {
  tool: string;
  args: Record<string, unknown>;
  assets: GeneratedAsset[];
  texts: string[];
  raw: unknown;
}

const HTTP_URL_RE = /^https?:\/\/\S+$/i;
const DATA_URL_RE = /^data:(image\/[a-z0-9.+-]+);base64,([a-z0-9+/=\s]+)$/i;
const MAX_WALK_DEPTH = 12;

/** Normalises a key for fuzzy matching (drops `_`, `-`, spaces, case). */
function normalizeKey(value: string): string {
  return value.replace(/[^a-z0-9]/gi, "").toLowerCase();
}

/** Scores a tool by how likely it is to be the "make me a screen" tool. */
function scoreTool(tool: McpTool): number {
  const name = tool.name.toLowerCase();
  const haystack = `${name} ${tool.description ?? ""}`.toLowerCase();
  let score = 0;

  if (/generat/.test(name)) score += 100;
  else if (/generat/.test(haystack)) score += 40;

  if (/screen|ui|design|layout|component/.test(haystack)) score += 20;
  if (/image|asset|mockup|render/.test(haystack)) score += 15;
  if (/(^|_)(list|get|read|search|find|describe|delete|update)(_|$)/.test(name)) score -= 80;

  return score;
}

/**
 * Maps our flat request onto whatever argument names the upstream tool's
 * `inputSchema` happens to use. Stitch tool schemas are not part of any public
 * contract, so we match on normalised names and fall back to `prompt`.
 */
function buildToolArguments(
  inputSchema: McpTool["inputSchema"] | undefined,
  request: GenerateRequest,
): Record<string, unknown> {
  const properties = inputSchema?.properties ?? {};
  const schemaNames = Object.keys(properties);
  const args: Record<string, unknown> = {};
  const used = new Set<string>();

  const candidates: Array<{ value: unknown; aliases: string[] }> = [
    {
      value: request.prompt,
      aliases: ["prompt", "text", "description", "query", "instruction", "message", "content", "input"],
    },
    { value: request.projectId, aliases: ["projectid", "project", "projid", "projectname"] },
    { value: request.deviceType, aliases: ["devicetype", "device", "platform", "target"] },
    { value: request.modelId, aliases: ["modelid", "model", "modelname"] },
  ];

  for (const { value, aliases } of candidates) {
    if (value === undefined || value === null || value === "") continue;
    for (const alias of aliases) {
      const match = schemaNames.find((name) => !used.has(name) && normalizeKey(name) === normalizeKey(alias));
      if (match) {
        args[match] = value;
        used.add(match);
        break;
      }
    }
  }

  // Last resort: most Stitch generation tools accept a plain `prompt`.
  if (args.prompt === undefined && (schemaNames.length === 0 || schemaNames.includes("prompt"))) {
    args.prompt = request.prompt;
  }

  return args;
}

/**
 * Recursively digs through an MCP tool result looking for images.
 * Handles MCP `image` content blocks, `data:` URIs, plain http(s) URLs and
 * `{ base64 | b64 | imageBase64 }` payloads nested anywhere in the JSON.
 */
export function extractAssets(value: unknown): { assets: GeneratedAsset[]; texts: string[] } {
  const assets: GeneratedAsset[] = [];
  const texts: string[] = [];
  const seenUrls = new Set<string>();
  const seenB64 = new Set<string>();

  const addUrl = (candidate: string): void => {
    const url = candidate.replace(/[)\]>.,;]+$/g, "").trim();
    if (!HTTP_URL_RE.test(url) || seenUrls.has(url)) return;
    seenUrls.add(url);
    assets.push({ url });
  };

  const addBase64 = (mimeType: string, base64: string): void => {
    const clean = base64.replace(/\s+/g, "");
    if (clean.length < 32 || seenB64.has(clean)) return;
    seenB64.add(clean);
    assets.push({ b64: clean, mimeType: mimeType.toLowerCase() });
  };

  const walk = (node: unknown, depth: number): void => {
    if (depth > MAX_WALK_DEPTH || node === null || node === undefined) return;

    if (typeof node === "string") {
      const text = node.trim();
      if (!text) return;
      const dataMatch = DATA_URL_RE.exec(text);
      if (dataMatch) {
        addBase64(dataMatch[1], dataMatch[2]);
        return;
      }
      if (HTTP_URL_RE.test(text)) addUrl(text);
      return;
    }

    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
      return;
    }

    if (typeof node === "object") {
      const record = node as Record<string, unknown>;

      // MCP content block: { type: "image", data: "<base64>", mimeType: "image/png" }
      if (record.type === "image" && typeof record.data === "string") {
        addBase64(typeof record.mimeType === "string" ? record.mimeType : "image/png", record.data);
        return;
      }

      if (typeof record.text === "string") {
        const text = record.text.trim();
        if (text) texts.push(text);
        walk(text, depth + 1);
      }

      for (const [key, child] of Object.entries(record)) {
        if (key === "text") continue; // already handled above
        walk(child, depth + 1);
      }
    }
  };

  walk(value, 0);
  return { assets, texts: [...new Set(texts)] };
}

/** Reads a JSON-RPC message out of a plain JSON or SSE response body. */
async function readJsonRpcMessage(response: Response): Promise<any> {
  const contentType = response.headers.get("content-type") ?? "";

  if (!contentType.includes("text/event-stream")) {
    const text = await response.text();
    if (!text.trim()) return null;
    return JSON.parse(text);
  }

  const text = await response.text();
  let last: any = null;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") continue;
    try {
      const parsed = JSON.parse(payload);
      if (parsed && (parsed.result !== undefined || parsed.error !== undefined)) last = parsed;
    } catch {
      // Ignore keep-alives / partial frames.
    }
  }
  return last;
}

/**
 * Minimal Stitch MCP client. One instance per process is enough: the MCP
 * session id is cached and reused across calls.
 */
export class StitchMcpClient {
  private readonly endpoint: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly explicitTool?: string;
  private readonly protocolVersion: string;

  private sessionId: string | null = null;
  private nextId = 1;
  private handshake: Promise<void> | null = null;
  private toolCache: McpTool[] | null = null;

  constructor(options: StitchMcpOptions) {
    if (!options?.apiKey) throw new StitchMcpError("STITCH_API_KEY is required.");
    this.apiKey = options.apiKey;
    this.endpoint = options.endpoint?.trim() || DEFAULT_ENDPOINT;
    this.timeoutMs = options.timeoutMs ?? 120_000; // generation is slow
    this.explicitTool = options.toolName?.trim() || undefined;
    this.protocolVersion = options.protocolVersion ?? DEFAULT_PROTOCOL_VERSION;
  }

  private headers(): Record<string, string> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "x-goog-api-key": this.apiKey,
    };
    if (this.sessionId) headers["mcp-session-id"] = this.sessionId;
    return headers;
  }

  private captureSession(response: Response): void {
    const session = response.headers.get("mcp-session-id");
    if (session) this.sessionId = session;
  }

  private async rpc<T = unknown>(method: string, params: unknown): Promise<T> {
    const id = this.nextId++;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const response = await fetch(this.endpoint, {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params: params ?? {} }),
        signal: controller.signal,
      });
      this.captureSession(response);

      if (!response.ok) {
        const detail = (await response.text().catch(() => "")).slice(0, 800);
        throw new StitchMcpError(`Stitch MCP HTTP ${response.status} on ${method}.`, response.status, detail);
      }

      const message = await readJsonRpcMessage(response);
      if (message?.error) {
        throw new StitchMcpError(
          `Stitch MCP error on ${method}: ${message.error.message ?? "unknown error"}`,
          message.error.code,
          message.error,
        );
      }
      if (!message || message.result === undefined) {
        throw new StitchMcpError(`Stitch MCP returned no result for ${method}.`, undefined, message);
      }
      return message.result as T;
    } catch (error) {
      if (error instanceof StitchMcpError) throw error;
      if ((error as Error)?.name === "AbortError") {
        throw new StitchMcpError(`Stitch MCP request timed out after ${this.timeoutMs}ms (${method}).`);
      }
      throw new StitchMcpError(`Stitch MCP request failed (${method}): ${(error as Error)?.message ?? String(error)}`);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Fire-and-forget JSON-RPC notification (no response expected). */
  private async notify(method: string, params: unknown = {}): Promise<void> {
    try {
      const response = await fetch(this.endpoint, {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify({ jsonrpc: "2.0", method, params }),
      });
      this.captureSession(response);
      await response.body?.cancel();
    } catch {
      // Notifications are best-effort; the next real RPC will surface failures.
    }
  }

  async connect(): Promise<void> {
    if (!this.handshake) {
      this.handshake = this.doHandshake().catch((error) => {
        this.handshake = null;
        throw error;
      });
    }
    return this.handshake;
  }

  private async doHandshake(): Promise<void> {
    await this.rpc("initialize", {
      protocolVersion: this.protocolVersion,
      capabilities: {},
      clientInfo: CLIENT_INFO,
    });
    await this.notify("notifications/initialized");
  }

  async listTools(force = false): Promise<McpTool[]> {
    await this.connect();
    if (!this.toolCache || force) {
      const result = await this.rpc<{ tools?: McpTool[] }>("tools/list", {});
      this.toolCache = Array.isArray(result?.tools) ? result.tools : [];
    }
    return this.toolCache;
  }

  /** Picks the tool that will actually generate the screen. */
  async resolveGenerationTool(): Promise<McpTool> {
    const tools = await this.listTools();
    if (tools.length === 0) {
      throw new StitchMcpError("The Stitch MCP server exposed zero tools.");
    }

    if (this.explicitTool) {
      const forced = tools.find((tool) => tool.name === this.explicitTool);
      if (!forced) {
        throw new StitchMcpError(
          `STITCH_TOOL="${this.explicitTool}" was not found. Available tools: ${tools.map((t) => t.name).join(", ")}`,
        );
      }
      return forced;
    }

    const ranked = [...tools].sort((a, b) => scoreTool(b) - scoreTool(a));
    const best = ranked[0];
    if (!best || scoreTool(best) <= 0) {
      throw new StitchMcpError(
        `Could not guess a generation tool. Set STITCH_TOOL to one of: ${tools.map((t) => t.name).join(", ")}`,
      );
    }
    return best;
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    await this.connect();
    const result = await this.rpc<{ content?: unknown; isError?: boolean; [key: string]: unknown }>("tools/call", {
      name,
      arguments: args,
    });

    if (result && result.isError === true) {
      const { texts } = extractAssets(result);
      const detail = texts.join(" ").slice(0, 400) || "unknown error";
      throw new StitchMcpError(`Stitch tool "${name}" returned an error: ${detail}`, undefined, result);
    }

    return result;
  }

  /** Full pipeline: pick a tool, map arguments, call it, extract assets. */
  async generate(request: GenerateRequest): Promise<GenerateResult> {
    const tool = await this.resolveGenerationTool();
    const args = buildToolArguments(tool.inputSchema, request);
    const raw = await this.callTool(tool.name, args);
    const { assets, texts } = extractAssets(raw);
    return { tool: tool.name, args, assets, texts, raw };
  }
}
