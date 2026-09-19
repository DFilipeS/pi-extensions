// node --test — unit tests for lib.ts + integration against the fake stdio server.
// Reproducible anywhere with node: no dart, no Flutter, no network.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createServer } from "node:http";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  loadConfig,
  piToolName,
  mapToolResult,
  createClient,
  createTransport,
  createOAuthProvider,
  connectRemote,
  withTimeout,
} from "../lib.ts";
import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";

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

// --- unit: createTransport (url variant; construction is pure, no network) ---

test("createTransport: url config -> streamable HTTP transport, headers passed", async () => {
  const t = createTransport(
    { url: "https://mcp.pscale.dev/mcp/planetscale", headers: { Authorization: "Bearer x" } },
    { cwd: here },
  );
  assert.ok(t instanceof StreamableHTTPClientTransport);
});

// --- unit: OAuth provider (store roundtrip + real loopback callback) ---

test("oauth: persists credentials, answers loopback callback with the code", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mcp-oa-"));
  const store = join(dir, "srv.json");
  const oauth = createOAuthProvider(store);
  try {
    await oauth.ready;
    const p = oauth.provider;

    await p.saveClientInformation({ client_id: "abc" });
    await p.saveCodeVerifier("verifier-1");
    assert.equal((await p.clientInformation())?.client_id, "abc");
    assert.equal(await p.codeVerifier(), "verifier-1");
    assert.equal(String(p.redirectUrl).startsWith("http://127.0.0.1:"), true);

    // simulate the browser hitting the redirect with the code + matching state
    const state = await p.state?.();
    const cb = new URL(String(p.redirectUrl));
    cb.searchParams.set("code", "the-code");
    cb.searchParams.set("state", state);
    const res = await fetch(cb);
    assert.equal(res.status, 200);
    assert.equal(await oauth.waitForCode(), "the-code");
    // the listener shuts itself down after the callback lands
    await new Promise((r) => setTimeout(r, 400));
    oauth.close(); // release the port so the reload below gets the same one

    // fresh provider reloads the store from disk (same port -> client info kept)
    const oauth2 = createOAuthProvider(store);
    await oauth2.ready;
    assert.equal((await oauth2.provider.clientInformation())?.client_id, "abc");
    assert.equal(await oauth2.provider.codeVerifier(), "verifier-1");
    oauth2.close();

    // state mismatch rejects instead of resolving
    const oauth3 = createOAuthProvider(join(dir, "other.json"));
    await oauth3.ready;
    const st = await oauth3.provider.state?.();
    const bad = new URL(String(oauth3.provider.redirectUrl));
    bad.searchParams.set("code", "x");
    bad.searchParams.set("state", "wrong");
    await fetch(bad);
    await assert.rejects(oauth3.waitForCode(), /state mismatch/);
    oauth3.close();
  } finally {
    oauth.close();
    await rm(dir, { recursive: true, force: true });
  }
});

// --- integration: remote server with a real OAuth dance (all local) ---

/** Fake remote MCP server + OAuth authorization server on an ephemeral port.
 *  Auto-consents: /authorize immediately 302s back with a code. */
async function fakeRemoteMcp() {
  const readBody = async (req) => {
    let b = "";
    for await (const c of req) b += c;
    return b;
  };
  const srv = createServer(async (req, res) => {
    const json = (obj, status = 200) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    const u = new URL(req.url ?? "/", "http://x");
    const p = u.pathname;
    if (p === "/mcp") {
      if (req.method !== "POST") {
        res.writeHead(405); // no server-push stream; spec-legal
        return res.end();
      }
      if (req.headers.authorization !== "Bearer at1") {
        res.writeHead(401, {
          "www-authenticate": `Bearer resource_metadata="http://127.0.0.1:${port}/.well-known/oauth-protected-resource"`,
        });
        return res.end();
      }
      const body = JSON.parse(await readBody(req));
      const reply = (result) =>
        json(
          { jsonrpc: "2.0", id: body.id, result },
          200,
        );
      if (body.method === "initialize")
        return reply({ protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: { name: "fake-remote", version: "0" } });
      if (body.method === "tools/list")
        return reply({ tools: [{ name: "ping", description: "pong", inputSchema: { type: "object" } }] });
      return reply({});
    }
    if (p === "/.well-known/oauth-protected-resource")
      return json({ resource: `http://127.0.0.1:${port}/mcp`, authorization_servers: [`http://127.0.0.1:${port}/oauth`] });
    // RFC 8414: well-known is path-inserted (/.well-known/oauth-authorization-server/oauth)
    if (p === "/.well-known/oauth-authorization-server/oauth" || p === "/oauth/.well-known/oauth-authorization-server")
      return json({
        issuer: `http://127.0.0.1:${port}/oauth`,
        authorization_endpoint: `http://127.0.0.1:${port}/oauth/authorize`,
        token_endpoint: `http://127.0.0.1:${port}/oauth/token`,
        registration_endpoint: `http://127.0.0.1:${port}/oauth/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
      });
    if (p === "/oauth/register")
      return json({ client_id: "c1", redirect_uris: JSON.parse(await readBody(req) || "{}").redirect_uris }, 201);
    if (p === "/oauth/authorize") {
      const red = new URL(u.searchParams.get("redirect_uri"));
      red.searchParams.set("code", "authcode1");
      red.searchParams.set("state", u.searchParams.get("state") ?? "");
      res.writeHead(302, { location: red.href });
      return res.end();
    }
    if (p === "/oauth/token") {
      const form = new URLSearchParams(await readBody(req));
      if (form.get("code") !== "authcode1" || !form.get("code_verifier")) {
        return json({ error: "invalid_grant" }, 400);
      }
      return json({ access_token: "at1", token_type: "Bearer", expires_in: 3600 });
    }
    res.writeHead(404);
    res.end();
  });
  const port = await new Promise((resolve) => srv.listen(0, "127.0.0.1", () => resolve(srv.address().port)));
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    close: () => new Promise((r) => srv.close(() => r())),
  };
}

test("connectRemote: OAuth dance, reconnect, cached-token reconnect", async () => {
  process.env.PI_MCP_NO_BROWSER = "1";
  const remote = await fakeRemoteMcp();
  const dir = await mkdtemp(join(tmpdir(), "mcp-rem-"));
  try {
    // first connect: 401 -> DCR -> authorize -> loopback code -> token -> reconnect
    let authUrl;
    const client = createClient(dir);
    await connectRemote(client, { url: remote.url }, join(dir, "oauth"), (u) => {
      authUrl = u;
      // play the user: fetch the authorize URL, then follow the 302 (hits our loopback)
      void (async () => {
        const r = await fetch(u, { redirect: "manual" });
        const loc = r.headers.get("location");
        if (loc) await fetch(loc);
      })();
    });
    assert.ok(authUrl, "onAuthUrl fired");
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name), ["ping"]);

    // tokens persisted for next session
    const storeDir = join(dir, "oauth");
    const [file] = (await readdir(storeDir)).filter((f) => f.endsWith(".json"));
    const saved = JSON.parse(await readFile(join(storeDir, file), "utf8"));
    assert.equal(saved.tokens.access_token, "at1");
    await client.close();

    // second session: cached tokens, no new authorization
    const client2 = createClient(dir);
    let authAgain = false;
    await connectRemote(client2, { url: remote.url }, storeDir, () => (authAgain = true));
    assert.equal(authAgain, false);
    assert.deepEqual((await client2.listTools()).tools.map((t) => t.name), ["ping"]);
    await client2.close();
  } finally {
    delete process.env.PI_MCP_NO_BROWSER;
    await remote.close();
    await rm(dir, { recursive: true, force: true });
  }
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
