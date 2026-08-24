/**
 * SeaTalk MCP Server
 *
 * An MCP (Model Context Protocol) server that connects to the SeaTalk Open Platform API.
 * Exposes SeaTalk messaging, contacts, and group management as MCP tools.
 *
 * Transport: Streamable HTTP — deployable to Railway, Render, etc.
 */

import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import express, { Request, Response } from "express";
import { z } from "zod";

// ──────────────────────────────────────────────
// Configuration
// ──────────────────────────────────────────────

const APP_ID = process.env.SEATALK_APP_ID ?? "";
const APP_SECRET = process.env.SEATALK_APP_SECRET ?? "";
const PORT = parseInt(process.env.PORT ?? "3000", 10);
const BASE_URL = "https://openapi.seatalk.io";

if (!APP_ID || !APP_SECRET) {
  console.error("Missing SEATALK_APP_ID or SEATALK_APP_SECRET environment variables.");
  console.error("Set them before starting the server.");
  process.exit(1);
}

// ──────────────────────────────────────────────
// SeaTalk API Client
// ──────────────────────────────────────────────

class SeaTalkClient {
  private token: string = "";
  private tokenExpiry: number = 0;

  /** Get a valid access token, refreshing if needed */
  private async getToken(): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    // Refresh if token expires within 10 minutes
    if (this.token && this.tokenExpiry - now > 600) {
      return this.token;
    }

    console.log("[SeaTalk] Refreshing access token...");
    const res = await fetch(`${BASE_URL}/auth/app_access_token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ app_id: APP_ID, app_secret: APP_SECRET }),
    });

    const data = await res.json() as any;
    if (data.code !== 0) {
      throw new Error(`Token error (code ${data.code}): ${data.message ?? "unknown"}`);
    }

    this.token = data.app_access_token;
    this.tokenExpiry = data.expire;
    console.log("[SeaTalk] Token refreshed successfully.");
    return this.token;
  }

  /** Make an authenticated API call */
  private async call(method: string, path: string, body?: any): Promise<any> {
    const token = await this.getToken();
    const url = `${BASE_URL}${path}`;

    const opts: RequestInit = {
      method,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
    };
    if (body) opts.body = JSON.stringify(body);

    const res = await fetch(url, opts);
    const data = await res.json() as any;

    // Auto-retry on expired token
    if (data.code === 100) {
      this.token = "";
      const freshToken = await this.getToken();
      const retryOpts = {
        ...opts,
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${freshToken}` },
      };
      const retryRes = await fetch(url, retryOpts);
      return await retryRes.json();
    }

    return data;
  }

  // ── Messaging ──

  async sendDM(employeeCode: string, content: string, format: number = 1): Promise<any> {
    return this.call("POST", "/messaging/v2/single_chat", {
      employee_code: employeeCode,
      message: { tag: "text", text: { format, content } },
    });
  }

  async sendGroupMessage(groupId: string, content: string, format: number = 1): Promise<any> {
    return this.call("POST", "/messaging/v2/group_chat", {
      group_id: groupId,
      message: { tag: "text", text: { format, content } },
    });
  }

  // ── Groups ──

  async listGroups(pageSize: number = 50, cursor?: string): Promise<any> {
    let path = `/messaging/v2/group_chat/joined?page_size=${pageSize}`;
    if (cursor) path += `&cursor=${encodeURIComponent(cursor)}`;
    return this.call("GET", path);
  }

  async getGroupInfo(groupId: string): Promise<any> {
    return this.call("GET", `/messaging/v2/group_chat/info?group_id=${encodeURIComponent(groupId)}`);
  }

  async getGroupHistory(groupId: string, pageSize: number = 50, cursor?: string): Promise<any> {
    let path = `/messaging/v2/group_chat/history?group_id=${encodeURIComponent(groupId)}&page_size=${pageSize}`;
    if (cursor) path += `&cursor=${encodeURIComponent(cursor)}`;
    return this.call("GET", path);
  }

  // ── Contacts ──

  async findEmployeeByEmail(emails: string[]): Promise<any> {
    return this.call("POST", "/contacts/v2/get_employee_code_with_email", { emails });
  }

  // ── Messages ──

  async getMessageById(messageId: string): Promise<any> {
    return this.call("GET", `/messaging/v2/get_message_by_message_id?message_id=${encodeURIComponent(messageId)}`);
  }

  async getGroupThread(groupId: string, threadId: string, pageSize: number = 50, cursor?: string): Promise<any> {
    let path = `/messaging/v2/group_chat/get_thread_by_thread_id?group_id=${encodeURIComponent(groupId)}&thread_id=${encodeURIComponent(threadId)}&page_size=${pageSize}`;
    if (cursor) path += `&cursor=${encodeURIComponent(cursor)}`;
    return this.call("GET", path);
  }
}

// ──────────────────────────────────────────────
// MCP Server + Tools
// ──────────────────────────────────────────────

const seatalk = new SeaTalkClient();

function createMcpServer(): McpServer {
  const server = new McpServer({
    name: "seatalk-mcp",
    version: "1.0.0",
  });

  // ── Tool: Send Direct Message ──
  server.tool(
    "send_direct_message",
    "Send a text message to a SeaTalk user via the bot (DM). The user must have subscribed to the bot first.",
    {
      employee_code: z.string().describe("The employee code of the recipient"),
      message: z.string().describe("The message text to send"),
      markdown: z.boolean().optional().default(false).describe("If true, send as markdown format"),
    },
    async ({ employee_code, message, markdown }) => {
      try {
        const result = await seatalk.sendDM(employee_code, message, markdown ? 2 : 1);
        if (result.code !== 0) {
          return { content: [{ type: "text" as const, text: `Failed: ${result.message ?? JSON.stringify(result)}` }] };
        }
        return { content: [{ type: "text" as const, text: `Message sent to employee ${employee_code}` }] };
      } catch (e: any) {
        return { content: [{ type: "text" as const, text: `Error: ${e.message}` }] };
      }
    }
  );

  // ── Tool: Send Group Message ──
  server.tool(
    "send_group_message",
    "Send a text message to a SeaTalk group chat. The bot must be a member of the group.",
    {
      group_id: z.string().describe("The group chat ID"),
      message: z.string().describe("The message text to send"),
      markdown: z.boolean().optional().default(false).describe("If true, send as markdown format"),
    },
    async ({ group_id, message, markdown }) => {
      try {
        const result = await seatalk.sendGroupMessage(group_id, message, markdown ? 2 : 1);
        if (result.code !== 0) {
          return { content: [{ type: "text" as const, text: `Failed: ${result.message ?? JSON.stringify(result)}` }] };
        }
        return { content: [{ type: "text" as const, text: `Message sent to group ${group_id}` }] };
      } catch (e: any) {
        return { content: [{ type: "text" as const, text: `Error: ${e.message}` }] };
      }
    }
  );

  // ── Tool: List Groups ──
  server.tool(
    "list_groups",
    "List all group chats the SeaTalk bot has joined.",
    {
      page_size: z.number().optional().default(50).describe("Number of groups per page (1-100)"),
      cursor: z.string().optional().describe("Pagination cursor from previous response"),
    },
    async ({ page_size, cursor }) => {
      try {
        const result = await seatalk.listGroups(page_size, cursor);
        if (result.code !== 0) {
          return { content: [{ type: "text" as const, text: `Failed: ${result.message ?? JSON.stringify(result)}` }] };
        }
        return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
      } catch (e: any) {
        return { content: [{ type: "text" as const, text: `Error: ${e.message}` }] };
      }
    }
  );

  // ── Tool: Get Group Info ──
  server.tool(
    "get_group_info",
    "Get detailed information about a specific SeaTalk group chat.",
    {
      group_id: z.string().describe("The group chat ID"),
    },
    async ({ group_id }) => {
      try {
        const result = await seatalk.getGroupInfo(group_id);
        if (result.code !== 0) {
          return { content: [{ type: "text" as const, text: `Failed: ${result.message ?? JSON.stringify(result)}` }] };
        }
        return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
      } catch (e: any) {
        return { content: [{ type: "text" as const, text: `Error: ${e.message}` }] };
      }
    }
  );

  // ── Tool: Get Group Chat History ──
  server.tool(
    "get_group_history",
    "Get recent message history from a SeaTalk group chat (up to 7 days).",
    {
      group_id: z.string().describe("The group chat ID"),
      page_size: z.number().optional().default(50).describe("Number of messages per page (1-100)"),
      cursor: z.string().optional().describe("Pagination cursor for older messages"),
    },
    async ({ group_id, page_size, cursor }) => {
      try {
        const result = await seatalk.getGroupHistory(group_id, page_size, cursor);
        if (result.code !== 0) {
          return { content: [{ type: "text" as const, text: `Failed: ${result.message ?? JSON.stringify(result)}` }] };
        }
        return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
      } catch (e: any) {
        return { content: [{ type: "text" as const, text: `Error: ${e.message}` }] };
      }
    }
  );

  // ── Tool: Find Employee by Email ──
  server.tool(
    "find_employee_by_email",
    "Look up SeaTalk employee codes using their email addresses. Returns employee codes that can be used with other tools.",
    {
      emails: z.array(z.string()).describe("List of email addresses to look up (max 500)"),
    },
    async ({ emails }) => {
      try {
        const result = await seatalk.findEmployeeByEmail(emails);
        if (result.code !== 0) {
          return { content: [{ type: "text" as const, text: `Failed: ${result.message ?? JSON.stringify(result)}` }] };
        }
        return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
      } catch (e: any) {
        return { content: [{ type: "text" as const, text: `Error: ${e.message}` }] };
      }
    }
  );

  // ── Tool: Get Message by ID ──
  server.tool(
    "get_message",
    "Retrieve a specific SeaTalk message by its message ID.",
    {
      message_id: z.string().describe("The message ID to retrieve"),
    },
    async ({ message_id }) => {
      try {
        const result = await seatalk.getMessageById(message_id);
        if (result.code !== 0) {
          return { content: [{ type: "text" as const, text: `Failed: ${result.message ?? JSON.stringify(result)}` }] };
        }
        return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
      } catch (e: any) {
        return { content: [{ type: "text" as const, text: `Error: ${e.message}` }] };
      }
    }
  );

  // ── Tool: Get Thread Messages ──
  server.tool(
    "get_thread_messages",
    "Get messages from a specific thread in a SeaTalk group chat.",
    {
      group_id: z.string().describe("The group chat ID"),
      thread_id: z.string().describe("The thread ID"),
      page_size: z.number().optional().default(50).describe("Number of messages per page (1-100)"),
      cursor: z.string().optional().describe("Pagination cursor for older messages"),
    },
    async ({ group_id, thread_id, page_size, cursor }) => {
      try {
        const result = await seatalk.getGroupThread(group_id, thread_id, page_size, cursor);
        if (result.code !== 0) {
          return { content: [{ type: "text" as const, text: `Failed: ${result.message ?? JSON.stringify(result)}` }] };
        }
        return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
      } catch (e: any) {
        return { content: [{ type: "text" as const, text: `Error: ${e.message}` }] };
      }
    }
  );

  return server;
}

// ──────────────────────────────────────────────
// Streamable HTTP Transport
// ──────────────────────────────────────────────

const app = express();
app.use(express.json());

// Store active transports by session ID
const transports = new Map<string, StreamableHTTPServerTransport>();

// Health check endpoint
app.get("/", (_req: Request, res: Response) => {
  res.json({
    name: "seatalk-mcp-server",
    version: "1.0.0",
    status: "running",
    transport: "streamable-http",
    endpoint: "/mcp",
    tools: [
      "send_direct_message",
      "send_group_message",
      "list_groups",
      "get_group_info",
      "get_group_history",
      "find_employee_by_email",
      "get_message",
      "get_thread_messages",
    ],
  });
});

// POST /mcp — handle JSON-RPC requests (including initialization)
app.post("/mcp", async (req: Request, res: Response) => {
  const sessionId = req.headers["mcp-session-id"] as string | undefined;

  let transport: StreamableHTTPServerTransport;

  if (sessionId && transports.has(sessionId)) {
    // Existing session
    transport = transports.get(sessionId)!;
  } else if (!sessionId) {
    // New session — create transport and connect to a fresh MCP server
    transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
    });

    transport.onclose = () => {
      const sid = transport.sessionId;
      if (sid) {
        console.log(`[MCP] Session closed: ${sid}`);
        transports.delete(sid);
      }
    };

    const mcpServer = createMcpServer();
    await mcpServer.connect(transport);

    if (transport.sessionId) {
      transports.set(transport.sessionId, transport);
      console.log(`[MCP] New session: ${transport.sessionId}`);
    }
  } else {
    // Session ID provided but not found
    res.status(404).json({ jsonrpc: "2.0", error: { code: -32000, message: "Session not found" }, id: null });
    return;
  }

  await transport.handleRequest(req, res, req.body);
});

// GET /mcp — SSE stream for server-initiated notifications
app.get("/mcp", async (req: Request, res: Response) => {
  const sessionId = req.headers["mcp-session-id"] as string | undefined;

  if (!sessionId || !transports.has(sessionId)) {
    res.status(400).json({ error: "Valid mcp-session-id header required" });
    return;
  }

  const transport = transports.get(sessionId)!;
  await transport.handleRequest(req, res);
});

// DELETE /mcp — close a session
app.delete("/mcp", async (req: Request, res: Response) => {
  const sessionId = req.headers["mcp-session-id"] as string | undefined;

  if (!sessionId || !transports.has(sessionId)) {
    res.status(404).json({ error: "Session not found" });
    return;
  }

  const transport = transports.get(sessionId)!;
  await transport.handleRequest(req, res);
});

// Start the server
app.listen(PORT, "0.0.0.0", () => {
  console.log("");
  console.log("========================================");
  console.log("  SeaTalk MCP Server is running!");
  console.log("========================================");
  console.log(`  Port:      ${PORT}`);
  console.log(`  Transport: Streamable HTTP`);
  console.log(`  Endpoint:  http://0.0.0.0:${PORT}/mcp`);
  console.log("");
  console.log("  8 tools available:");
  console.log("  - send_direct_message");
  console.log("  - send_group_message");
  console.log("  - list_groups");
  console.log("  - get_group_info");
  console.log("  - get_group_history");
  console.log("  - find_employee_by_email");
  console.log("  - get_message");
  console.log("  - get_thread_messages");
  console.log("========================================");
  console.log("");
});
