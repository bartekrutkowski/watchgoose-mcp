import type { IncomingMessage } from "node:http";
import {
  McpServer,
  WebStandardStreamableHTTPServerTransport,
  createMcpHandler,
  isLegacyRequest,
} from "@modelcontextprotocol/server";
import {
  mapToolError,
  registerWatchgoosePrompts,
  registerWatchgooseTools,
  WATCHGOOSE_RELEASE_VERSION,
  WATCHGOOSE_SERVER_INSTRUCTIONS,
} from "@watchgoose/mcp-core";
import type Provider from "oidc-provider";
import type { ServerConfig } from "./config.js";
import { MAX_MCP_REQUEST_BYTES } from "./constants.js";
import type { SqliteState, StoredCredential } from "./database.js";
import { clientFamily, type Logger, stageClientFamily } from "./logger.js";
import { isAllowedOrigin } from "./security.js";

const REJECTED_METHODS = new Set([
  "resources/subscribe",
  "resources/unsubscribe",
  "subscriptions/listen",
]);
const JSON_MODE_WARNING =
  "responseMode: 'json' drops mid-call notifications. subscriptions/listen streams are always served over SSE regardless; other notifications emitted before a result are dropped.";

function jsonError(status: number, code: number, message: string): Response {
  return Response.json(
    { jsonrpc: "2.0", error: { code, message }, id: null },
    { status, headers: { "Content-Type": "application/json" } }
  );
}

export type AuthRejection =
  | "no_token"
  | "malformed"
  | "unknown_or_expired_token"
  | "no_credential"
  | "insufficient_scope"
  | "origin_unauthorized";

function logRejection(
  logger: Logger,
  req: IncomingMessage,
  reason: AuthRejection,
  fields: { clientName?: string | undefined; grantId?: string | undefined } = {}
): void {
  logger.setClientName(fields.clientName);
  const clientName = logger.clientName();
  logger.write(reason === "no_token" ? "info" : "warn", "mcp_auth_rejected", {
    reason,
    ...(clientName
      ? { client_name: clientName }
      : { client_family: clientFamily(req.headers["user-agent"]) }),
    grant_ref: logger.ref(fields.grantId),
  });
}

export function bearerError(
  config: ServerConfig,
  status: 401 | 403,
  error: "invalid_token" | "insufficient_scope"
): Response {
  const scope = error === "insufficient_scope" ? ', scope="mcp:read"' : "";
  return new Response(null, {
    status,
    headers: {
      "WWW-Authenticate": `Bearer error="${error}", resource_metadata="${config.issuer}/.well-known/oauth-protected-resource/mcp"${scope}`,
    },
  });
}

async function readBody(req: IncomingMessage): Promise<Buffer | undefined> {
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > MAX_MCP_REQUEST_BYTES) return undefined;
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    length += buffer.length;
    if (length > MAX_MCP_REQUEST_BYTES) return undefined;
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

function isJsonContentType(value: string | undefined): boolean {
  return value?.split(";", 1)[0]?.trim().toLowerCase() === "application/json";
}

function acceptsJson(value: string | undefined): boolean {
  if (value === undefined) return true;
  return value
    .split(",")
    .map((part) => part.split(";", 1)[0]!.trim().toLowerCase())
    .some((part) => part === "*/*" || part === "application/json");
}

function requestMethods(body: unknown): string[] {
  const messages = Array.isArray(body) ? body : [body];
  return messages.flatMap((message) => {
    if (typeof message !== "object" || message === null) return [];
    const method = (message as { method?: unknown }).method;
    return typeof method === "string" ? [method] : [];
  });
}

function createWebRequest(req: IncomingMessage, config: ServerConfig, body: Buffer): Request {
  const headers = new Headers();
  for (const name of ["accept", "content-type", "mcp-method", "mcp-name", "mcp-protocol-version"]) {
    const value = req.headers[name];
    if (typeof value === "string") headers.set(name, value);
  }
  return new Request(config.resource, {
    method: "POST",
    headers,
    body: new Uint8Array(body),
  });
}

// Tool failures become a friendly message for the assistant; log the error
// class and API status so they are visible to us too. Never the message
// body, arguments or API detail, which may contain user data.
function toolErrorLogger(logger: Logger, grantId: string): (error: unknown) => string {
  return (error) => {
    const status =
      typeof error === "object" && error !== null && "status" in error
        ? Number((error as { status: unknown }).status)
        : undefined;
    logger.warn("mcp_tool_failed", {
      error_name: error instanceof Error ? error.name.slice(0, 60) : typeof error,
      api_status: Number.isInteger(status) ? status : undefined,
      grant_ref: logger.ref(grantId),
      client_name: logger.clientName(),
    });
    return mapToolError(error);
  };
}

function createMcpServer(
  credential: StoredCredential,
  config: ServerConfig,
  originFetch: typeof globalThis.fetch,
  access: StoredCredential["access"],
  mapError: (error: unknown) => string
): McpServer {
  const server = new McpServer(
    { name: "watchgoose-mcp", version: WATCHGOOSE_RELEASE_VERSION },
    {
      instructions: WATCHGOOSE_SERVER_INSTRUCTIONS,
      capabilities: {
        tools: { listChanged: false },
        prompts: { listChanged: false },
      },
    }
  );
  const canWrite = access === "read-write";
  registerWatchgooseTools(server, {
    apiKey: credential.apiKey,
    apiUrl: config.apiUrl,
    access,
    enableWrites: canWrite,
    enableMcpEndpoints: true,
    fetch: originFetch,
    mapError,
  });
  registerWatchgoosePrompts(server, {
    access,
    enableWrites: canWrite,
    enableMcpEndpoints: true,
  });
  return server;
}

async function serveLegacy(
  request: Request,
  body: unknown,
  createServer: () => McpServer
): Promise<Response> {
  const server = createServer();
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
    keepAliveMs: 0,
  });
  try {
    await server.connect(transport);
    return await transport.handleRequest(request, { parsedBody: body });
  } finally {
    await transport.close().catch(() => undefined);
    await server.close().catch(() => undefined);
  }
}

async function serveModern(
  request: Request,
  body: unknown,
  createServer: () => McpServer
): Promise<Response> {
  const originalWarn = console.warn;
  console.warn = (message?: unknown, ...args: unknown[]) => {
    if (message !== JSON_MODE_WARNING) originalWarn(message, ...args);
  };
  let handler: ReturnType<typeof createMcpHandler>;
  try {
    // The SDK emits this fixed warning on every JSON-mode construction.
    handler = createMcpHandler(createServer, {
      legacy: "reject",
      responseMode: "json",
      keepAliveMs: 0,
    });
  } finally {
    console.warn = originalWarn;
  }
  try {
    const response = await handler.fetch(request, { parsedBody: body });
    if (response.headers.get("content-type")?.includes("text/event-stream")) {
      await response.body?.cancel();
      return jsonError(406, -32601, "Streaming is not supported");
    }
    return response;
  } finally {
    await handler.close();
  }
}

async function authenticate(
  req: IncomingMessage,
  provider: Provider,
  state: SqliteState,
  config: ServerConfig,
  logger: Logger
): Promise<{ credential: StoredCredential; scopes: Set<string>; grantId: string } | Response> {
  const reject = (
    reason: AuthRejection,
    fields: { clientName?: string | undefined; grantId?: string | undefined } = {}
  ) => {
    logRejection(logger, req, reason, fields);
    return reason === "insufficient_scope"
      ? bearerError(config, 403, "insufficient_scope")
      : bearerError(config, 401, "invalid_token");
  };
  const clientName = async (clientId: string | undefined) => {
    if (!clientId) return undefined;
    try {
      return (await provider.Client.find(clientId))?.clientName;
    } catch {
      return undefined;
    }
  };
  const header = req.headers.authorization;
  if (header === undefined || header === "") return reject("no_token");
  const match = /^Bearer ([A-Za-z0-9_-]{32,})$/i.exec(header);
  if (!match) return reject("malformed");
  const token = await provider.AccessToken.find(match[1]!);
  if (
    !token ||
    token.isExpired ||
    !token.clientId ||
    !token.grantId ||
    (token.aud !== config.resource &&
      !(Array.isArray(token.aud) && token.aud.length === 1 && token.aud[0] === config.resource))
  ) {
    return reject("unknown_or_expired_token", { clientName: await clientName(token?.clientId) });
  }
  const scopes = new Set(token.scope?.split(" ").filter(Boolean));
  if (
    !scopes.has("mcp:read") ||
    [...scopes].some((scope) => !["mcp:read", "mcp:write", "offline_access"].includes(scope))
  ) {
    return reject("insufficient_scope", {
      clientName: await clientName(token.clientId),
      grantId: token.grantId,
    });
  }
  const [client, grant] = await Promise.all([
    provider.Client.find(token.clientId),
    provider.Grant.find(token.grantId),
  ]);
  const granted = new Set(grant?.getResourceScope(config.resource).split(" ").filter(Boolean));
  if (
    !client ||
    !grant ||
    grant.clientId !== token.clientId ||
    grant.accountId !== token.accountId ||
    [...scopes].some((scope) => scope !== "offline_access" && !granted.has(scope))
  ) {
    return reject("unknown_or_expired_token", {
      clientName: client?.clientName,
      grantId: token.grantId,
    });
  }
  logger.setClientName(client.clientName);
  const credential = state.loadCredential(token.grantId);
  if (!credential) return reject("no_credential", { grantId: token.grantId });
  return { credential, scopes, grantId: token.grantId };
}

export async function handleMcp(
  req: IncomingMessage,
  provider: Provider,
  state: SqliteState,
  config: ServerConfig,
  logger: Logger
): Promise<Response> {
  if (!isAllowedOrigin(req.headers.origin)) {
    return jsonError(403, -32600, "Invalid Origin");
  }
  if (!isJsonContentType(req.headers["content-type"])) {
    return jsonError(415, -32600, "Content-Type must be application/json");
  }
  if (!acceptsJson(req.headers.accept)) {
    return jsonError(406, -32600, "Only JSON responses are supported");
  }
  const authentication = await authenticate(req, provider, state, config, logger);
  if (authentication instanceof Response) return authentication;
  const rawBody = await readBody(req);
  // Use exactly the effective access passed to tool registration, not just
  // the approved credential: a token can carry narrower scopes.
  const access = authentication.scopes.has("mcp:write")
    ? authentication.credential.access
    : "read-only";
  const dimensions = {
    grant_ref: logger.ref(authentication.grantId),
    client_family: stageClientFamily(logger.clientName()),
    access,
  };
  function rejectBody(outcome: "too_large" | "invalid_json" | "unsupported", response: Response) {
    logger.info("mcp_stage", { ...dimensions, stage: "request", outcome });
    return response;
  }
  if (!rawBody) return rejectBody("too_large", jsonError(413, -32600, "Request too large"));
  let body: unknown;
  try {
    body = JSON.parse(rawBody.toString("utf8")) as unknown;
  } catch {
    return rejectBody("invalid_json", jsonError(400, -32700, "Parse error"));
  }
  const methods = requestMethods(body);
  if (methods.some((method) => REJECTED_METHODS.has(method))) {
    return rejectBody("unsupported", jsonError(405, -32601, "Subscriptions are not supported"));
  }

  // One observation per single RPC, not per origin request. Never attribute a
  // batch's API traffic to an individual call, or log caller-supplied names.
  const stage = Array.isArray(body) ? undefined : methods[0];
  let apiAttempted = false;
  let originUnauthorized = false;
  const originFetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const expected = new URL(config.apiUrl);
    if (
      url.origin !== expected.origin ||
      !url.pathname.startsWith(`${expected.pathname.replace(/\/$/, "")}/`)
    ) {
      throw new Error("unexpected origin request");
    }
    const headers = new Headers(init?.headers);
    if (
      headers.has("authorization") ||
      headers.has("cookie") ||
      headers.get("x-api-key") !== authentication.credential.apiKey ||
      [...headers.keys()].some(
        (name) => !["accept", "content-type", "x-api-key"].includes(name.toLowerCase())
      )
    ) {
      throw new Error("unexpected origin headers");
    }
    const correlationId = logger.requestId();
    if (correlationId) headers.set("X-Correlation-ID", correlationId);
    apiAttempted = true;
    const response = await config.fetch(input, { ...init, headers });
    if (response.status === 401) originUnauthorized = true;
    return response;
  };
  const request = createWebRequest(req, config, rawBody);
  const createServer = () =>
    createMcpServer(
      authentication.credential,
      config,
      originFetch,
      access,
      toolErrorLogger(logger, authentication.grantId)
    );
  let response: Response | undefined;
  try {
    response = (await isLegacyRequest(request.clone(), body))
      ? await serveLegacy(request, body, createServer)
      : await serveModern(request, body, createServer);
  } finally {
    // JSON-RPC errors can travel over HTTP 200. Only API audit evidence
    // establishes a successful operation; a fetch attempt may fail in transit.
    if (stage === "tools/call") {
      logger.info("mcp_stage", {
        ...dimensions,
        stage,
        outcome: apiAttempted ? "api_attempted" : "no_api_dispatch",
      });
    } else if (stage === "initialize" || stage === "server/discover" || stage === "tools/list") {
      logger.info("mcp_stage", {
        ...dimensions,
        stage,
        outcome: response?.ok ? "http_ok" : "transport_error",
      });
    }
  }
  if (originUnauthorized) {
    logRejection(logger, req, "origin_unauthorized", { grantId: authentication.grantId });
    state.invalidateGrant(authentication.grantId);
    await response.body?.cancel();
    return bearerError(config, 401, "invalid_token");
  }
  return response;
}
