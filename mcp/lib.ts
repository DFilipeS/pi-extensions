/**
 * Pure logic for the pi MCP extension, extracted for testability.
 * No pi ExtensionAPI dependency here (only pi's bundled utils).
 */
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { UnauthorizedError, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  truncateHead,
  truncateLine,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  getAgentDir,
} from "@earendil-works/pi-coding-agent";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";

export type ServerConfig =
  | { command: string; args?: string[]; env?: Record<string, string> }
  | { url: string; headers?: Record<string, string> };

export const CONNECT_TIMEOUT_MS = 10_000;
export const CALL_TIMEOUT_MS = 120_000;
export const AUTH_TIMEOUT_MS = 5 * 60_000;
// ponytail: fixed-ish port range for the OAuth loopback listener; only ~10 concurrent remote servers supported
const LOOPBACK_PORTS = Array.from({ length: 10 }, (_, i) => 7827 + i);

/** Read .mcp.json from one directory. Missing file -> {}. Invalid JSON -> throws. */
async function loadConfigFile(dir: string): Promise<Record<string, ServerConfig>> {
  let raw: string;
  try {
    raw = await readFile(join(dir, ".mcp.json"), "utf8");
  } catch {
    return {};
  }
  try {
    return JSON.parse(raw).mcpServers ?? {};
  } catch (e) {
    throw new Error(`${join(dir, ".mcp.json")} is not valid JSON: ${e}`);
  }
}

/** Merge global (~/.pi/agent/.mcp.json) and project (.mcp.json) configs; project wins on name conflicts. */
export async function loadConfig(
  cwd: string,
  globalDir: string = getAgentDir(),
): Promise<Record<string, ServerConfig>> {
  const [global, project] = await Promise.all([loadConfigFile(globalDir), loadConfigFile(cwd)]);
  return { ...global, ...project };
}

/** MCP tool name -> pi tool name: mcp__<server>__<tool>, pi-legal characters only. */
export function piToolName(server: string, tool: string): string {
  return `mcp__${server}__${tool.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
}

export const CLIENT_NAME = "Daniel's Pi MCP Extension";

/** Client with roots capability; serves the project dir as the single workspace root. */
export function createClient(cwd: string): Client {
  const client = new Client(
    { name: CLIENT_NAME, version: "1.0.0" },
    { capabilities: { roots: { listChanged: true } } },
  );
  client.setRequestHandler(ListRootsRequestSchema, () => ({
    roots: [{ uri: pathToFileURL(cwd).href, name: basename(cwd) }],
  }));
  return client;
}

/** Build the transport for a config: stdio (command) or streamable HTTP (url). */
export function createTransport(
  cfg: ServerConfig,
  opts: { cwd?: string; stderr?: number; authProvider?: OAuthClientProvider },
): Transport {
  if ("url" in cfg) {
    return new StreamableHTTPClientTransport(new URL(cfg.url), {
      requestInit: cfg.headers ? { headers: cfg.headers } : undefined,
      authProvider: opts.authProvider,
    });
  }
  return new StdioClientTransport({
    command: cfg.command,
    args: cfg.args ?? [],
    cwd: opts.cwd!,
    env: cfg.env ? ({ ...process.env, ...cfg.env } as Record<string, string>) : undefined,
    stderr: opts.stderr,
  });
}

/** Connect a remote server, running the OAuth authorization-code flow (with
 *  loopback redirect + browser) when the server demands it and no valid token
 *  is cached. `onAuthUrl` is called with the URL the user must open. */
export async function connectRemote(
  client: Client,
  cfg: { url: string; headers?: Record<string, string> },
  storeDir: string,
  onAuthUrl?: (url: string) => void,
): Promise<void> {
  const oauth = createOAuthProvider(join(storeDir, oauthStoreName(cfg.url)));
  await oauth.ready;
  let transport = createTransport(cfg, { authProvider: oauth.provider }) as StreamableHTTPClientTransport;
  const cleanup = () => transport.close().catch(() => {});
  try {
    try {
      await withTimeout(client.connect(transport), CONNECT_TIMEOUT_MS, cleanup);
    } catch (e) {
      const url = oauth.authUrl();
      if (!(e instanceof UnauthorizedError) || !url) throw e;
      onAuthUrl?.(url); // browser was spawned; this is the fallback for headless
      const code = await withTimeout(oauth.waitForCode(), AUTH_TIMEOUT_MS, oauth.close);
      await transport.finishAuth(code); // exchanges code for tokens via the provider
      // start() is one-shot on this transport class, and the failed connect
      // already consumed it — swap in a fresh one; the provider now has tokens
      // so this connect succeeds outright
      cleanup();
      transport = createTransport(cfg, { authProvider: oauth.provider }) as StreamableHTTPClientTransport;
      await withTimeout(client.connect(transport), CONNECT_TIMEOUT_MS, cleanup);
    }
  } finally {
    oauth.close();
  }
}

type OAuthStore = {
  redirectUrl?: string;
  clientInformation?: OAuthClientInformationMixed;
  tokens?: OAuthTokens;
  codeVerifier?: string;
  state?: string;
};

export type OAuthHelper = {
  provider: OAuthClientProvider;
  /** Resolves when the store is loaded and the loopback listener is bound (or threw). */
  ready: Promise<void>;
  /** The authorization URL, set once the SDK demands authorization. */
  authUrl: () => string | undefined;
  /** Resolves with the code once the browser lands on the loopback redirect. */
  waitForCode: () => Promise<string>;
  close: () => void;
};

/** File-backed OAuth provider: loopback redirect listener + cached credentials. */
export function createOAuthProvider(storePath: string): OAuthHelper {
  let store: OAuthStore = {};
  let authUrl: string | undefined;
  let resolveCode!: (code: string) => void;
  let failCode!: (e: Error) => void;
  const codePromise = new Promise<string>((res, rej) => {
    resolveCode = res;
    failCode = rej;
  });
  // mark the root as handled so an early failure (browser error page, state
  // mismatch) isn't reported as unhandled before waitForCode is awaited
  codePromise.catch(() => {});
  let listener: ReturnType<typeof createServer> | undefined;
  let port: number | undefined;

  const persist = async () => {
    await mkdir(dirname(storePath), { recursive: true });
    await writeFile(storePath, JSON.stringify(store, null, 2) + "\n", { mode: 0o600 });
  };

  const listen = (p: number) =>
    new Promise<number>((resolve, reject) => {
      const s = createServer((req, res) => {
        const u = new URL(req.url ?? "/", "http://127.0.0.1");
        const code = u.searchParams.get("code");
        const error = u.searchParams.get("error_description") ?? u.searchParams.get("error");
        const stateOk = u.searchParams.get("state") === store.state;
        const page = !code && !error
          ? oauthPage(false, "Waiting for authorization…", "This page is the local OAuth listener for " + CLIENT_NAME + ".")
          : error
            ? oauthPage(false, "Authorization failed", String(error))
            : stateOk
              ? oauthPage(true, "Authorization received", "You can close this tab and return to the terminal.")
              : oauthPage(false, "Authorization failed", "The security state did not match. Please retry the connection.");
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(page);
        if (!code && !error) return;
        // let the response flush before tearing the socket down
        setTimeout(() => {
          listener?.closeAllConnections();
          listener?.close();
          listener = undefined;
        }, 250);
        if (error) failCode(new Error(`authorization failed: ${error}`));
        else if (!stateOk) failCode(new Error("oauth state mismatch"));
        else resolveCode(code!);
      });
      s.once("error", reject);
      s.listen(p, "127.0.0.1", () => {
        listener = s;
        port = p;
        resolve(p);
      });
    });

  const ready = (async () => {
    try {
      store = JSON.parse(await readFile(storePath, "utf8"));
    } catch {
      store = {};
    }
    for (const p of LOOPBACK_PORTS) {
      try {
        await listen(p);
        return;
      } catch {
        /* port busy, try next */
      }
    }
    throw new Error(`no free loopback port in ${LOOPBACK_PORTS[0]}-${LOOPBACK_PORTS.at(-1)}`);
  })();

  const redirectUrl = () => `http://127.0.0.1:${port}/callback`;
  const provider: OAuthClientProvider = {
    get redirectUrl() {
      return redirectUrl();
    },
    get clientMetadata(): OAuthClientMetadata {
      return {
        client_name: CLIENT_NAME,
        redirect_uris: [redirectUrl()],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      };
    },
    state() {
      // one random state per provider (= per session); the listener compares against this
      if (!store.state) store.state = randomBytes(16).toString("hex");
      return store.state;
    },
    async clientInformation() {
      await ready;
      // a client registered for a different redirect URI must re-register
      return store.redirectUrl === redirectUrl() ? store.clientInformation : undefined;
    },
    async saveClientInformation(ci) {
      store.clientInformation = ci;
      store.redirectUrl = redirectUrl();
      await persist();
    },
    async tokens() {
      await ready;
      return store.tokens;
    },
    async saveTokens(tokens) {
      store.tokens = tokens;
      await persist();
    },
    async saveCodeVerifier(v) {
      store.codeVerifier = v;
      await persist();
    },
    async codeVerifier() {
      await ready;
      if (!store.codeVerifier) throw new Error("no saved code verifier");
      return store.codeVerifier;
    },
    async redirectToAuthorization(url) {
      authUrl = url.href;
      if (process.env.PI_MCP_NO_BROWSER) return; // tests / headless: caller prints the URL
      const opener =
        process.platform === "darwin" ? ["open", url.href]
          : process.platform === "win32" ? ["cmd", "/c", "start", "", url.href]
            : ["xdg-open", url.href];
      try {
        spawn(opener[0], opener.slice(1), { detached: true, stdio: "ignore" }).unref();
      } catch {
        /* headless: onAuthUrl already surfaces the URL */
      }
    },
    async invalidateCredentials(scope) {
      if (scope === "all" || scope === "tokens") delete store.tokens;
      if (scope === "all" || scope === "client") delete store.clientInformation;
      if (scope === "all" || scope === "verifier") delete store.codeVerifier;
      await persist();
    },
  };

  return {
    provider,
    ready,
    authUrl: () => authUrl,
    waitForCode: () => codePromise,
    close: () => {
      listener?.closeAllConnections();
      listener?.close();
      listener = undefined;
    },
  };
}

/** Server URL -> stable file name for its credential store. */
function oauthStoreName(url: string): string {
  const u = new URL(url);
  return (u.host + u.pathname).replace(/[^a-zA-Z0-9.-]/g, "_") + ".json";
}

/** Standalone OAuth result page: centered card, system fonts, dark-mode aware. */
function oauthPage(ok: boolean, title: string, detail?: string): string {
  const icon = ok
    ? '<svg viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="10"/><path class="mark" d="M7.5 12.5l3 3 6-7"/></svg>'
    : '<svg viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="10"/><path class="mark" d="M9 9l6 6M15 9l-6 6"/></svg>';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>
  :root { color-scheme: light dark; }
  * { margin: 0; box-sizing: border-box; }
  body {
    min-height: 100dvh; display: grid; place-items: center; padding: 24px;
    background: light-dark(#f6f7f9, #101318);
    color: light-dark(#1c2128, #e6e9ee);
    font: 16px/1.5 ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  }
  .card {
    max-width: 26rem; text-align: center; padding: 40px 32px;
    background: light-dark(#ffffff, #1a1f27);
    border: 1px solid light-dark(#e4e7eb, #2a313b);
    border-radius: 16px;
    box-shadow: 0 8px 30px light-dark(rgba(20,24,31,.08), rgba(0,0,0,.4));
    animation: rise .35s cubic-bezier(.2,.9,.3,1.2) both;
  }
  @keyframes rise { from { opacity: 0; transform: translateY(10px) scale(.98); } }
  svg { width: 56px; height: 56px; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
  circle { stroke: light-dark(#d6dee8, #2a313b); fill: none; stroke-dasharray: 63; stroke-dashoffset: 63; animation: draw .5s ease-out .1s forwards; }
  .mark {
    stroke: ${ok ? "#2da44e" : "#d13438"}; fill: none; stroke-dasharray: 24; stroke-dashoffset: 24;
    animation: draw .35s ease-out .45s forwards;
  }
  @keyframes draw { to { stroke-dashoffset: 0; } }
  h1 { margin-top: 20px; font-size: 1.25rem; letter-spacing: -.01em; }
  p { margin-top: 8px; color: light-dark(#57606a, #9aa4b2); font-size: .9375rem; }
  footer { margin-top: 24px; font-size: .8125rem; color: light-dark(#8b949e, #6e7781); }
</style>
</head>
<body>
  <main class="card">
    ${icon}
    <h1>${title}</h1>
    ${detail ? `<p>${detail}</p>` : ""}
    <footer>${CLIENT_NAME}</footer>
  </main>
</body>
</html>`;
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
    | { type: "image"; data: string; mimeType: string }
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
      data: c.data!,
      mimeType: c.mimeType ?? "image/png",
    }));
  const truncated = truncateHead(text, { maxLines: DEFAULT_MAX_LINES, maxBytes: DEFAULT_MAX_BYTES });
  // truncateHead drops a single line larger than maxBytes entirely; byte-cap it instead.
  let out = truncated.content;
  let didTruncate = truncated.truncated;
  if (truncated.firstLineExceedsLimit && text) {
    const line = truncateLine(text, DEFAULT_MAX_BYTES);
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
