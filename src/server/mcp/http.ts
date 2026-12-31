import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { getActor } from "@/server/auth";
import { getAuthContext } from "@/server/container";
import { ServiceError } from "@/server/service";
import { createKairoMcpServer } from "./server";

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Accept, Authorization, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-ID",
  "Access-Control-Expose-Headers": "Mcp-Session-Id, MCP-Protocol-Version",
};

export function mcpOptionsResponse() {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

function requestOrigin(request: Request): string {
  const url = new URL(request.url);
  const host = request.headers.get("x-forwarded-host") ?? request.headers.get("host") ?? url.host;
  const proto = request.headers.get("x-forwarded-proto") ?? url.protocol.replace(":", "");
  return `${proto}://${host}`;
}

/** When MCP_TOKEN is set, Claude must send it as a Bearer token or as ?token=. */
export function mcpTokenProblem(request: Request): string | null {
  const expected = process.env.MCP_TOKEN?.trim();
  if (!expected) return null;
  const header = request.headers.get("authorization") ?? "";
  const bearer = header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
  const query = new URL(request.url).searchParams.get("token")?.trim() ?? "";
  if (bearer === expected || query === expected) return null;
  return "This MCP endpoint needs its token.";
}

export async function handleMcpRequest(request: Request) {
  const tokenProblem = mcpTokenProblem(request);
  if (tokenProblem) {
    return Response.json({ error: tokenProblem }, { status: 401, headers: CORS_HEADERS });
  }

  let actor;
  try {
    actor = await getActor(request, getAuthContext);
  } catch (error) {
    const message = error instanceof ServiceError ? error.message : "Sign in to continue.";
    const status = error instanceof ServiceError && error.code === "FORBIDDEN" ? 403 : 401;
    return Response.json({ error: message }, { status, headers: CORS_HEADERS });
  }

  const headers = new Headers(request.headers);
  if (!headers.get("accept")) headers.set("accept", "application/json, text/event-stream");
  const normalized = new Request(request, { headers });

  const server = createKairoMcpServer(actor, requestOrigin(request));
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  const response = await transport.handleRequest(normalized);
  const outgoing = new Headers(response.headers);
  for (const [key, value] of Object.entries(CORS_HEADERS)) outgoing.set(key, value);
  return new Response(response.body, { status: response.status, headers: outgoing });
}
