// Smoke test: connect to `dart mcp-server`, list tools, call one.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { basename } from "node:path";
import { pathToFileURL } from "node:url";

import { realpathSync } from "node:fs";
const cwd = realpathSync(process.argv[2] ?? process.cwd());
const client = new Client(
  { name: "pi-mcp-test", version: "0.0.0" },
  { capabilities: { roots: { listChanged: true } } },
);
client.setRequestHandler(ListRootsRequestSchema, () => ({
  roots: [{ uri: pathToFileURL(cwd).href, name: basename(cwd) }],
}));
await client.connect(
  new StdioClientTransport({ command: "dart", args: ["mcp-server"], cwd }),
);
const { tools } = await client.listTools();
console.log("TOOLS:", tools.map((t) => t.name).join(", "));

const target = tools.find((t) => t.name === "analyze_files");
console.log("CALLING:", target.name, JSON.stringify(target.inputSchema));
const res = await client.callTool(
  { name: target.name, arguments: { roots: [{ root: pathToFileURL(cwd).href }] } },
  undefined,
  { timeout: 120_000 },
);
console.log(
  "RESULT isError=" + res.isError,
  JSON.stringify(res.content).slice(0, 300),
);
await client.close();
console.log("OK");
