/**
 * MCP client extension for pi.
 * Reads .mcp.json from the project root and ~/.pi/agent/.mcp.json (project
 * wins on conflicts), connects to each MCP server (stdio or remote
 * streamable HTTP) at session_start, and registers that server's tools as pi
 * tools named mcp__<server>__<tool>.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { openSync } from "node:fs";
import { join } from "node:path";
import { Type } from "typebox";
import {
  loadConfig,
  piToolName,
  mapToolResult,
  createClient,
  createTransport,
  connectRemote,
  withTimeout,
  CONNECT_TIMEOUT_MS,
  CALL_TIMEOUT_MS,
  type ServerConfig,
  type McpToolResult,
} from "./lib.ts";

type Ctx = { hasUI?: boolean; ui: { notify: (m: string, t: string) => void; setStatus: (k: string, t?: string) => void } };
type ServerState = { client?: ReturnType<typeof createClient>; toolNames: string[]; status: string; error?: string };

// Server stderr goes here instead of the TUI (SDK default is "inherit").
export const MCP_LOG_PATH = join(getAgentDir(), "mcp.log");
// OAuth credentials (tokens, client info) for remote servers, one file per server.
export const MCP_OAUTH_DIR = join(getAgentDir(), "mcp-oauth");
let logFd: number | undefined;
function stderrFd(): number {
  if (logFd === undefined) {
    logFd = openSync(MCP_LOG_PATH, "a");
  }
  return logFd;
}

export default function mcpExtension(pi: ExtensionAPI) {
  const servers = new Map<string, ServerState>();
  const registered = new Set<string>();
  let spinner: ReturnType<typeof setInterval> | undefined;

  pi.on("session_start", async (_event, ctx) => {
    const config = await loadConfig(ctx.cwd);
    const entries = Object.entries(config);
    if (entries.length === 0) return;
    const c = ctx as unknown as Ctx;
    // Connect in the background so session start (pi -c resume) isn't blocked;
    // tools appear as each server comes up. Footer shows an animated spinner.
    let pending = entries.map(([name]) => name);
    const frames = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";
    let tick = 0;
    const render = () =>
      c.ui.setStatus(
        "mcp",
        pending.length ? `${frames[tick++ % frames.length]} mcp: connecting ${pending.join(", ")}` : undefined,
      );
    const timer = c.hasUI ? (spinner = setInterval(render, 80)) : undefined;
    if (c.hasUI) render();
    for (const [name, cfg] of entries) {
      connectServer(name, cfg, ctx.cwd, c).finally(() => {
        pending = pending.filter((n) => n !== name);
        if (c.hasUI) {
          if (pending.length === 0) {
            clearInterval(timer);
            spinner = undefined;
          }
          render();
        }
      });
    }
  });

  pi.on("session_shutdown", async () => {
    clearInterval(spinner);
    spinner = undefined;
    for (const s of servers.values()) s.client?.close().catch(() => { });
    servers.clear();
  });

  async function connectServer(name: string, cfg: ServerConfig, cwd: string, ctx: Ctx) {
    const state: ServerState = { toolNames: [], status: "connecting" };
    servers.set(name, state);
    try {
      const client = createClient(cwd);
      if ("url" in cfg) {
        await connectRemote(client, cfg, MCP_OAUTH_DIR, (url) =>
          ctx?.hasUI
            ? ctx.ui.notify(`mcp: ${name} — authorize in your browser (opened): ${url}`, "info")
            : console.error(`mcp: ${name} — authorize at: ${url}`),
        );
      } else {
        const transport = createTransport(cfg, { cwd, stderr: stderrFd() });
        await withTimeout(
          client.connect(transport),
          CONNECT_TIMEOUT_MS,
          () => client.close().catch(() => { }),
        );
      }
      const { tools } = await client.listTools();
      for (const t of tools) registerMcpTool(name, t);
      state.client = client;
      state.toolNames = tools.map((t) => t.name);
      state.status = `connected (${tools.length} tools)`;
      if (ctx?.hasUI) ctx.ui.notify(`mcp: ${name} connected, ${tools.length} tools`, "info");
    } catch (e) {
      state.status = "failed";
      state.error = String(e instanceof Error ? e.message : e);
      if (ctx?.hasUI) ctx.ui.notify(`mcp: ${name} failed — ${state.error}`, "error");
    }
  }

  function registerMcpTool(server: string, tool: { name: string; description?: string; inputSchema?: unknown }) {
    const name = piToolName(server, tool.name);
    if (registered.has(name)) return;
    registered.add(name);
    const schema =
      tool.inputSchema && typeof tool.inputSchema === "object"
        ? tool.inputSchema
        : { type: "object" };

    pi.registerTool({
      name,
      label: `${server}/${tool.name}`,
      description: `[mcp:${server}] ${tool.description ?? tool.name}`,
      parameters: Type.Unsafe(schema as never),
      async execute(_toolCallId, args, signal) {
        const client = servers.get(server)?.client;
        if (!client) throw new Error(`MCP server "${server}" is not connected`);
        const result = await client.callTool(
          { name: tool.name, arguments: args as Record<string, unknown> },
          undefined,
          { signal, timeout: CALL_TIMEOUT_MS },
        );
        const mapped = mapToolResult(server, tool.name, result as McpToolResult);
        if (mapped.isError) {
          throw new Error(mapped.content[0]?.type === "text" ? mapped.content[0].text : `MCP tool ${tool.name} failed`);
        }
        return { content: mapped.content, details: mapped.details };
      },
    });
  }

  pi.registerCommand("mcp", {
    description: "Show MCP server status",
    handler: async (_args, ctx) => {
      const lines = [...servers.entries()].map(([n, s]) => {
        const tools = s.toolNames.length ? ` [${s.toolNames.join(", ")}]` : "";
        const err = s.error ? ` — ${s.error}` : "";
        return `${n}: ${s.status}${tools}${err}`;
      });
      const body = lines.join("\n") || "No MCP servers configured (.mcp.json)";
      ctx.ui.notify(`${body}\nserver logs: ${MCP_LOG_PATH}`, "info");
    },
  });
}
