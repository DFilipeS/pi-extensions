// Fake MCP stdio server used as test fixture: no dart, no network.
// Tools: echo (returns text), fail (isError), list_roots (asks the CLIENT for roots).
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

const server = new Server(
  { name: "fake", version: "0.0.0" },
  { capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, () => ({
  tools: [
    { name: "echo", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } },
    { name: "fail", inputSchema: { type: "object" } },
    { name: "list_roots", inputSchema: { type: "object" } },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: args = {} } = req.params;
  if (name === "fail") return { content: [{ type: "text", text: "boom" }], isError: true };
  if (name === "list_roots") {
    const roots = await server.listRoots();
    return { content: [{ type: "text", text: JSON.stringify(roots) }] };
  }
  return { content: [{ type: "text", text: String(args.text ?? "") }] };
});

await server.connect(new StdioServerTransport());
