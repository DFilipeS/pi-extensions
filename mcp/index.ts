/**
 * MCP client extension for pi.
 * Reads .mcp.json from the project root, connects to each stdio MCP server
 * at session_start, and registers that server's tools as pi tools named
 * mcp__<server>__<tool>.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  truncateHead,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";

type ServerConfig = { command: string; args?: string[]; env?: Record<string, string> };

const CONNECT_TIMEOUT_MS = 10_000;
const CALL_TIMEOUT_MS = 120_000;

type ServerState = {
  client?: Client;
  toolNames: string[];
  status: string;
  error?: string;
};

export default function mcpExtension(pi: ExtensionAPI) {
  const servers = new Map<string, ServerState>();
  const registered = new Set<string>();

  pi.on("session_start", async (_event, ctx) => {
    const config = await loadConfig(ctx.cwd);
    if (Object.keys(config).length === 0) return;
    await Promise.allSettled(
      Object.entries(config).map(([name, cfg]) => connectServer(name, cfg, ctx.cwd, ctx)),
    );
  });

  pi.on("session_shutdown", async () => {
    for (const s of servers.values()) s.client?.close().catch(() => {});
    servers.clear();
  });

  async function loadConfig(cwd: string): Promise<Record<string, ServerConfig>> {
    let raw: string;
    try {
      raw = await readFile(join(cwd, ".mcp.json"), "utf8");
    } catch {
      return {};
    }
    try {
      return JSON.parse(raw).mcpServers ?? {};
    } catch (e) {
      throw new Error(`.mcp.json is not valid JSON: ${e}`);
    }
  }

  async function connectServer(
    name: string,
    cfg: ServerConfig,
    cwd: string,
    ctx: Parameters<Parameters<typeof pi.on>[1]>[1],
  ) {
    const state: ServerState = { toolNames: [], status: "connecting" };
    servers.set(name, state);
    try {
      const client = new Client(
        { name: "pi-mcp", version: "1.0.0" },
        { capabilities: { roots: { listChanged: true } } },
      );
      // Expose the project dir as an MCP workspace root (dart mcp-server requires it).
      client.setRequestHandler(ListRootsRequestSchema, () => ({
        roots: [{ uri: pathToFileURL(cwd).href, name: basename(cwd) }],
      }));
      const transport = new StdioClientTransport({
        command: cfg.command,
        args: cfg.args ?? [],
        cwd,
        env: cfg.env ? { ...process.env, ...cfg.env } : undefined,
      });
      await withTimeout(
        client.connect(transport),
        CONNECT_TIMEOUT_MS,
        () => client.close().catch(() => {}),
      );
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
    const name = `mcp__${server}__${tool.name.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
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
        const result = (await client.callTool(
          { name: tool.name, arguments: args as Record<string, unknown> },
          undefined,
          { signal, timeout: CALL_TIMEOUT_MS },
        )) as {
          content?: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
          isError?: boolean;
        };

        const text = (result.content ?? [])
          .filter((c) => c.type === "text")
          .map((c) => c.text ?? "")
          .join("\n");
        const images = (result.content ?? [])
          .filter((c) => c.type === "image" && c.data)
          .map((c) => ({
            type: "image" as const,
            source: { type: "base64" as const, mediaType: c.mimeType ?? "image/png", data: c.data! },
          }));

        if (result.isError) throw new Error(text || `MCP tool ${tool.name} failed`);

        const truncated = truncateHead(text, { maxLines: DEFAULT_MAX_LINES, maxBytes: DEFAULT_MAX_BYTES });
        return {
          content: [
            ...(truncated.content
              ? [{ type: "text" as const, text: truncated.content }]
              : []),
            ...images,
          ],
          details: { server, tool: tool.name, truncated: truncated.truncated },
        };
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
      ctx.ui.notify(lines.join("\n") || "No MCP servers configured (.mcp.json)", "info");
    },
  });
}

function withTimeout<T>(p: Promise<T>, ms: number, onTimeout: () => void): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      onTimeout();
      reject(new Error(`timed out after ${ms}ms`));
    }, ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}
