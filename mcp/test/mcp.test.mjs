// node --test — unit tests for lib.ts + integration against the fake stdio server.
// Reproducible anywhere with node: no dart, no Flutter, no network.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  loadConfig,
  piToolName,
  mapToolResult,
  createClient,
  withTimeout,
} from "../lib.ts";

const here = dirname(fileURLToPath(import.meta.url));

// --- unit: loadConfig ---

test("loadConfig: missing file -> {}", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mcp-"));
  try {
    assert.deepEqual(await loadConfig(dir, dir), {});
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("loadConfig: parses mcpServers", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mcp-"));
  try {
    await writeFile(
      join(dir, ".mcp.json"),
      JSON.stringify({ mcpServers: { dart: { command: "dart", args: ["mcp-server"] } } }),
    );
    assert.deepEqual(await loadConfig(dir, dir), {
      dart: { command: "dart", args: ["mcp-server"] },
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("loadConfig: invalid JSON throws", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mcp-"));
  try {
    await writeFile(join(dir, ".mcp.json"), "{nope");
    await assert.rejects(loadConfig(dir, dir), /not valid JSON/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("loadConfig: merges global + project, project wins", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mcp-"));
  const global = await mkdtemp(join(tmpdir(), "mcp-g-"));
  try {
    await writeFile(
      join(global, ".mcp.json"),
      JSON.stringify({ mcpServers: { shared: { command: "global" }, onlyGlobal: { command: "g" } } }),
    );
    await writeFile(
      join(dir, ".mcp.json"),
      JSON.stringify({ mcpServers: { shared: { command: "project" } } }),
    );
    assert.deepEqual(await loadConfig(dir, global), {
      shared: { command: "project" },
      onlyGlobal: { command: "g" },
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(global, { recursive: true, force: true });
  }
});

// --- unit: piToolName ---

test("piToolName: prefixes and sanitizes", () => {
  assert.equal(piToolName("dart", "analyze_files"), "mcp__dart__analyze_files");
  assert.equal(piToolName("s", "we ird.tool!"), "mcp__s__we_ird_tool_");
});

// --- unit: mapToolResult ---

test("mapToolResult: text passthrough", () => {
  const r = mapToolResult("s", "t", { content: [{ type: "text", text: "hi" }] });
  assert.equal(r.isError, false);
  assert.deepEqual(r.content, [{ type: "text", text: "hi" }]);
  assert.equal(r.details.truncated, false);
});

test("mapToolResult: joins text blocks, maps images with default mime", () => {
  const r = mapToolResult("s", "t", {
    content: [
      { type: "text", text: "a" },
      { type: "text", text: "b" },
      { type: "image", data: "abc" },
      { type: "image", data: "xyz", mimeType: "image/webp" },
    ],
  });
  assert.deepEqual(r.content, [
    { type: "text", text: "a\nb" },
    { type: "image", data: "abc", mimeType: "image/png" },
    { type: "image", data: "xyz", mimeType: "image/webp" },
  ]);
});

test("mapToolResult: flags isError and truncates huge output", () => {
  const err = mapToolResult("s", "t", { content: [{ type: "text", text: "boom" }], isError: true });
  assert.equal(err.isError, true);

  // multiline: head-truncated
  const multi = mapToolResult("s", "t", {
    content: [{ type: "text", text: Array.from({ length: 3000 }, (_, i) => `line ${i}`).join("\n") }],
  });
  assert.equal(multi.details.truncated, true);
  assert.ok(multi.content[0].text.length > 0);

  // single huge line (minified JSON): still capped, NOT empty
  const big = mapToolResult("s", "t", {
    content: [{ type: "text", text: "x".repeat(80 * 1024) }],
  });
  assert.equal(big.details.truncated, true);
  assert.ok(big.content[0].text.length > 0 && big.content[0].text.length < 80 * 1024);
});

// --- unit: withTimeout ---

test("withTimeout: passes through resolution", async () => {
  assert.equal(await withTimeout(Promise.resolve(1), 1000, () => {}), 1);
});

test("withTimeout: rejects and runs cleanup on timeout", async () => {
  let cleaned = false;
  await assert.rejects(
    withTimeout(new Promise(() => {}), 20, () => (cleaned = true)),
    /timed out/,
  );
  assert.equal(cleaned, true);
});

// --- integration: fake stdio server through the production client ---

test("integration: connect, list, call, roots handshake, error mapping", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "mcp-"));
  const client = createClient(cwd); // same factory the extension uses
  try {
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [join(here, "fake-server.mjs")],
      }),
    );

    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name), ["echo", "fail", "list_roots"]);

    // roots: the bug dart mcp-server exposed — client must answer roots/list
    const roots = await client.callTool({ name: "list_roots", arguments: {} });
    const parsed = JSON.parse(
      (roots.content ?? []).map((c) => c.text ?? "").join(""),
    );
    assert.equal(parsed.roots.length, 1);
    assert.equal(parsed.roots[0].uri, pathToFileURL(cwd).href);

    const echo = await client.callTool({ name: "echo", arguments: { text: "hello" } });
    const mapped = mapToolResult("fake", "echo", echo);
    assert.deepEqual(mapped.content, [{ type: "text", text: "hello" }]);

    const fail = await client.callTool({ name: "fail", arguments: {} });
    assert.equal(mapToolResult("fake", "fail", fail).isError, true);
  } finally {
    await client.close();
    await rm(cwd, { recursive: true, force: true });
  }
});
