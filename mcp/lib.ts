/**
 * Pure logic for the pi MCP extension, extracted for testability.
 * No pi ExtensionAPI dependency here (only pi's bundled utils).
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  truncateHead,
  truncateLine,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
} from "@earendil-works/pi-coding-agent";
import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";

export type ServerConfig = { command: string; args?: string[]; env?: Record<string, string> };

export const CONNECT_TIMEOUT_MS = 10_000;
export const CALL_TIMEOUT_MS = 120_000;

/** Read .mcp.json from a directory. Missing file -> {}. Invalid JSON -> throws. */
export async function loadConfig(cwd: string): Promise<Record<string, ServerConfig>> {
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

/** MCP tool name -> pi tool name: mcp__<server>__<tool>, pi-legal characters only. */
export function piToolName(server: string, tool: string): string {
  return `mcp__${server}__${tool.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
}

/** Client with roots capability; serves the project dir as the single workspace root. */
export function createClient(cwd: string): Client {
  const client = new Client(
    { name: "pi-mcp", version: "1.0.0" },
    { capabilities: { roots: { listChanged: true } } },
  );
  client.setRequestHandler(ListRootsRequestSchema, () => ({
    roots: [{ uri: pathToFileURL(cwd).href, name: basename(cwd) }],
  }));
  return client;
}

export type McpToolResult = {
  content?: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
  isError?: boolean;
};

/** Map an MCP callTool result to a pi tool result (caller throws when isError). */
export function mapToolResult(
  server: string,
  tool: string,
  result: McpToolResult,
): {
  content: Array<
    | { type: "text"; text: string }
    | { type: "image"; source: { type: "base64"; mediaType: string; data: string } }
  >;
  details: { server: string; tool: string; truncated: boolean };
  isError: boolean;
} {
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
  const truncated = truncateHead(text, { maxLines: DEFAULT_MAX_LINES, maxBytes: DEFAULT_MAX_BYTES });
  // truncateHead drops a single line larger than maxBytes entirely; byte-cap it instead.
  let out = truncated.content;
  let didTruncate = truncated.truncated;
  if (truncated.firstLineExceedsLimit && text) {
    const line = truncateLine(text, { maxBytes: DEFAULT_MAX_BYTES });
    out = line.text;
    didTruncate = line.wasTruncated;
  }
  return {
    content: [...(out ? [{ type: "text" as const, text: out }] : []), ...images],
    details: { server, tool, truncated: didTruncate },
    isError: result.isError === true,
  };
}

/** Reject if p doesn't settle within ms; runs onTimeout for cleanup. */
export function withTimeout<T>(p: Promise<T>, ms: number, onTimeout: () => void): Promise<T> {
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
