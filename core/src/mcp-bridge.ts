import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export type McpContentItem =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export const SOFTDIVE_MCP_TOOLS = [
  {
    name: "screen_observe",
    description:
      "Capture the current macOS screen and optional macOS Accessibility UI tree snapshot. Returns metadata text plus image/jpeg when visual inspection is needed.",
    inputSchema: {
      type: "object",
      properties: {
        preferDom: {
          type: "boolean",
          description: "If true and the active app exposes a macOS Accessibility UI tree, return compact UI tree text without an image.",
        },
        display: {
          type: "number",
          description: "Optional 1-based display index (e.g. 1 for main, 2 for secondary). Omit for display 1 / current active display.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "screen_act",
    description:
      "Execute one or more macOS desktop actions in order (coordinates normalized 0..1000) and return the post-action screenshot in the same response.",
    inputSchema: {
      type: "object",
      required: ["actions"],
      properties: {
        display: {
          type: "number",
          description: "Optional 1-based display index for coordinates. Defaults to the last observed display.",
        },
        skip_screenshot: {
          type: "boolean",
          description: "Set true ONLY on intermediate blind drawing strokes (draw_path/drag). Never set true on clicks or interactive actions.",
        },
        actions: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            required: ["action"],
            properties: {
              action: {
                type: "string",
                enum: [
                  "click",
                  "double_click",
                  "right_click",
                  "move",
                  "drag",
                  "draw_path",
                  "type",
                  "key_combo",
                  "scroll",
                  "open",
                  "wait",
                ],
              },
              app: { type: "string", description: "For open: app name, e.g. Notes" },
              url: { type: "string", description: "For open: http(s) or x-apple.systempreferences URL" },
              x: { type: "number", description: "Normalized X (0..1000)" },
              y: { type: "number", description: "Normalized Y (0..1000)" },
              end_x: { type: "number", description: "Drag end X (0..1000)" },
              end_y: { type: "number", description: "Drag end Y (0..1000)" },
              points: {
                type: "array",
                minItems: 2,
                description: "Ordered normalized (0..1000) points [{x,y}, ...] for draw_path smooth curves/polylines.",
                items: {
                  type: "object",
                  required: ["x", "y"],
                  properties: {
                    x: { type: "number" },
                    y: { type: "number" },
                  },
                },
              },
              text: { type: "string" },
              press_enter: { type: "boolean" },
              clear_before_typing: { type: "boolean" },
              keys: { type: "string", description: "e.g. Return, Command+L, Left, Up" },
              direction: { type: "string", enum: ["up", "down", "left", "right"] },
              amount: { type: "number" },
              duration_ms: { type: "number" },
              risk: { type: "string", enum: ["safe", "irreversible"] },
              risk_reason: { type: "string" },
            },
          },
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "browser_dom_act",
    description:
      "Inspect or operate the active app via the macOS Accessibility UI tree (browsers and native apps). Supports clicking/filling by `ref` (@a1) or `matchText`.",
    inputSchema: {
      type: "object",
      properties: {
        mode: {
          type: "string",
          enum: ["snapshot", "act"],
          description: "Use 'snapshot' to read the current UI tree, or 'act' to execute actions.",
        },
        actions: {
          type: "array",
          items: {
            type: "object",
            required: ["op", "intent"],
            properties: {
              op: {
                type: "string",
                enum: [
                  "click",
                  "fill",
                  "select",
                  "press",
                  "goto",
                  "scroll",
                  "scroll_collect",
                  "wait",
                  "wait_for",
                ],
              },
              ref: { type: "string" },
              value: { type: "string" },
              key: { type: "string" },
              url: { type: "string" },
              direction: { type: "string", enum: ["down", "up"] },
              amount: { type: "number" },
              durationMs: { type: "number" },
              matchText: { type: "string" },
              matchRole: {
                type: "string",
                enum: ["input", "search", "button", "link", "select", "any"],
              },
              times: { type: "number" },
              timeoutMs: { type: "number" },
              intent: { type: "string" },
            },
          },
        },
        risk: { type: "string", enum: ["safe", "irreversible"] },
        risk_reason: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "screen_annotate",
    description:
      "Draw persistent visual guide overlays (rect, circle, arrow, polyline + short Korean label) on the macOS screen without clicking. Coordinates normalized 0..1000.",
    inputSchema: {
      type: "object",
      required: ["shapes"],
      properties: {
        display: {
          type: "number",
          description: "Optional 1-based display index for coordinates.",
        },
        shapes: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            required: ["kind"],
            properties: {
              kind: { type: "string", enum: ["rect", "circle", "arrow", "polyline"] },
              x: { type: "number" },
              y: { type: "number" },
              width: { type: "number" },
              height: { type: "number" },
              radius: { type: "number" },
              x1: { type: "number" },
              y1: { type: "number" },
              x2: { type: "number" },
              y2: { type: "number" },
              points: {
                type: "array",
                items: {
                  type: "object",
                  required: ["x", "y"],
                  properties: {
                    x: { type: "number" },
                    y: { type: "number" },
                  },
                },
              },
              label: { type: "string" },
              color: { type: "string" },
            },
          },
        },
      },
      additionalProperties: false,
    },
  },
] as const;

interface DisplaySummary {
  index: number;
  width: number;
  height: number;
  originX: number;
  originY: number;
  isMain: boolean;
}

interface CoreObserveResponse {
  ok: boolean;
  error?: string;
  activeApp?: string;
  screenWidth?: number;
  screenHeight?: number;
  displayIndex?: number;
  originX?: number;
  originY?: number;
  displays?: DisplaySummary[];
  base64Jpeg?: string;
  domText?: string;
  steeringNote?: string;
}

interface CoreActResponse {
  ok: boolean;
  error?: string;
  executed?: number;
  total?: number;
  summary?: string;
  activeApp?: string;
  screenWidth?: number;
  screenHeight?: number;
  displayIndex?: number;
  originX?: number;
  originY?: number;
  displays?: DisplaySummary[];
  base64Jpeg?: string;
  steeringNote?: string;
}

interface CoreDomResponse {
  ok: boolean;
  error?: string;
  summary?: string;
  collectedText?: string;
  domText?: string;
  base64Jpeg?: string;
  steeringNote?: string;
}

interface CoreAnnotateResponse {
  ok: boolean;
  error?: string;
  count?: number;
  summary?: string;
  steeringNote?: string;
}

async function postCore<T>(
  coreUrl: string,
  path: string,
  body: Record<string, unknown>,
  fetchImpl: typeof fetch,
  authToken?: string,
): Promise<T> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
  };
  const res = await fetchImpl(`${coreUrl.replace(/\/$/, "")}${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }))) as T & {
    ok?: boolean;
    error?: string;
  };
  if (!res.ok && data.ok !== false) {
    return { ok: false, error: `HTTP ${res.status}` } as T;
  }
  return data;
}

export async function handleMcpRequest(
  req: JsonRpcRequest,
  coreUrl: string,
  fetchImpl: typeof fetch = fetch,
  authToken?: string,
): Promise<JsonRpcResponse | null> {
  const method = req.method ?? "";
  if (req.id === undefined) {
    return null;
  }
  const id = req.id;

  if (method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: {
          tools: {},
        },
        serverInfo: {
          name: "softdive-mcp",
          version: "1.0.0",
        },
      },
    };
  }

  if (method === "ping") {
    return { jsonrpc: "2.0", id, result: {} };
  }

  if (method === "tools/list") {
    return {
      jsonrpc: "2.0",
      id,
      result: { tools: SOFTDIVE_MCP_TOOLS },
    };
  }

  if (method === "tools/call") {
    const params = req.params ?? {};
    const toolName = String(params.name ?? "");
    const args =
      params.arguments && typeof params.arguments === "object"
        ? (params.arguments as Record<string, unknown>)
        : {};

    try {
      if (toolName === "screen_observe") {
        const data = await postCore<CoreObserveResponse>(
          coreUrl,
          "/mcp/observe",
          {
            preferDom: Boolean(args.preferDom),
            ...(typeof args.display === "number" ? { display: args.display } : {}),
          },
          fetchImpl,
          authToken,
        );
        if (!data.ok) {
          return {
            jsonrpc: "2.0",
            id,
            result: {
              isError: true,
              content: [{ type: "text", text: data.error || "screen_observe failed" }],
            },
          };
        }
        const content: McpContentItem[] = [];
        const lines: string[] = [
          `Active app: ${data.activeApp ?? "unknown"} (${data.screenWidth ?? 0}x${data.screenHeight ?? 0})`,
        ];
        if (typeof data.displayIndex === "number") {
          lines.push(
            `Display: #${data.displayIndex} (${data.screenWidth ?? 0}x${data.screenHeight ?? 0} @ ${data.originX ?? 0},${data.originY ?? 0})`,
          );
        }
        if (Array.isArray(data.displays) && data.displays.length > 1) {
          const listStr = data.displays
            .map(
              (d) =>
                `[${d.index}] ${d.width}x${d.height} @ ${d.originX},${d.originY}${d.isMain ? " (main)" : ""}`,
            )
            .join(", ");
          lines.push(`Displays: ${listStr}`);
        }
        if (data.domText) {
          lines.push(data.domText);
        }
        const text = data.steeringNote
          ? `${lines.join("\n")}\n\n${data.steeringNote}`
          : lines.join("\n");
        content.push({ type: "text", text });
        if (data.base64Jpeg) {
          content.push({
            type: "image",
            data: data.base64Jpeg,
            mimeType: "image/jpeg",
          });
        }
        return { jsonrpc: "2.0", id, result: { content } };
      }

      if (toolName === "screen_act") {
        const data = await postCore<CoreActResponse>(
          coreUrl,
          "/mcp/act",
          {
            actions: Array.isArray(args.actions) ? args.actions : [],
            ...(typeof args.display === "number" ? { display: args.display } : {}),
            ...(args.skip_screenshot ? { skipScreenshot: true } : {}),
          },
          fetchImpl,
          authToken,
        );
        const baseText = data.ok
          ? data.summary || `Executed ${data.executed ?? 0}/${data.total ?? 0} actions`
          : data.error || "screen_act failed";
        const content: McpContentItem[] = [
          {
            type: "text",
            text: data.steeringNote ? `${baseText}\n\n${data.steeringNote}` : baseText,
          },
        ];
        if (data.base64Jpeg) {
          content.push({
            type: "image",
            data: data.base64Jpeg,
            mimeType: "image/jpeg",
          });
        }
        return {
          jsonrpc: "2.0",
          id,
          result: { isError: !data.ok, content },
        };
      }

      if (toolName === "browser_dom_act") {
        const data = await postCore<CoreDomResponse>(
          coreUrl,
          "/mcp/dom_act",
          {
            mode: args.mode === "act" ? "act" : "snapshot",
            actions: Array.isArray(args.actions) ? args.actions : undefined,
            risk: typeof args.risk === "string" ? args.risk : undefined,
            riskReason: typeof args.risk_reason === "string" ? args.risk_reason : undefined,
          },
          fetchImpl,
          authToken,
        );
        const parts: string[] = [];
        if (data.summary) parts.push(data.summary);
        if (data.collectedText) parts.push(`[collected]\n${data.collectedText}`);
        if (data.domText) parts.push(data.domText);
        if (!data.ok && data.error) parts.unshift(`ERROR: ${data.error}`);
        if (data.steeringNote) parts.push(data.steeringNote);
        const content: McpContentItem[] = [
          { type: "text", text: parts.join("\n\n") || (data.ok ? "ok" : "error") },
        ];
        if (data.base64Jpeg) {
          content.push({ type: "image", data: data.base64Jpeg, mimeType: "image/jpeg" });
        }
        // The Claude API rejects images inside error tool results, and a partial batch needs its screenshot.
        return { jsonrpc: "2.0", id, result: { isError: !data.ok && !data.base64Jpeg, content } };
      }

      if (toolName === "screen_annotate") {
        const data = await postCore<CoreAnnotateResponse>(
          coreUrl,
          "/mcp/annotate",
          {
            shapes: Array.isArray(args.shapes) ? args.shapes : [],
            ...(typeof args.display === "number" ? { display: args.display } : {}),
          },
          fetchImpl,
          authToken,
        );
        const baseText = data.ok
          ? data.summary || `Annotated ${data.count ?? 0} shape(s)`
          : data.error || "screen_annotate failed";
        return {
          jsonrpc: "2.0",
          id,
          result: {
            isError: !data.ok,
            content: [
              {
                type: "text",
                text: data.steeringNote ? `${baseText}\n\n${data.steeringNote}` : baseText,
              },
            ],
          },
        };
      }

      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Unknown tool: ${toolName}` },
      };
    } catch (err) {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          isError: true,
          content: [
            {
              type: "text",
              text: err instanceof Error ? err.message : String(err),
            },
          ],
        },
      };
    }
  }

  return {
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Method not found: ${method}` },
  };
}

function resolveCoreAuthToken(): string {
  const fromEnv = process.env.SOFTDIVE_AUTH_TOKEN?.trim();
  if (fromEnv) return fromEnv;
  try {
    const tokenPath = join(homedir(), ".softdive", "core.token");
    if (existsSync(tokenPath)) {
      return readFileSync(tokenPath, "utf8").trim();
    }
  } catch {}
  return "";
}

async function runStdioServer(): Promise<void> {
  const coreUrl = process.env.SOFTDIVE_CORE_URL || "http://127.0.0.1:4789";
  const authToken = resolveCoreAuthToken();
  const reader = Bun.stdin.stream().getReader();
  const decoder = new TextDecoder();
  let buf = "";

  const writeResponse = (resp: JsonRpcResponse) => {
    process.stdout.write(JSON.stringify(resp) + "\n");
  };

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let req: JsonRpcRequest;
      try {
        req = JSON.parse(line) as JsonRpcRequest;
      } catch {
        writeResponse({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error" },
        });
        continue;
      }
      const resp = await handleMcpRequest(req, coreUrl, fetch, authToken);
      if (resp) writeResponse(resp);
    }
  }
}

if (import.meta.main) {
  void runStdioServer();
}
