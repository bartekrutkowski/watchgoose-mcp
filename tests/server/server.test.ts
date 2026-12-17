import { mkdtempSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ServerConfig } from "../../packages/server/src/config.js";
import { createWatchgooseService } from "../../packages/server/src/service.js";
import type { SqliteState } from "../../packages/server/src/database.js";
import {
  MAX_GRANT_LIFETIME,
  MAX_REFRESH_ROWS,
  REFRESH_TOKEN_REUSE_INTERVAL,
  REFRESH_TOKEN_TTL,
  TRANSIENT_TTL,
} from "../../packages/server/src/constants.js";

const ISSUER = "https://mcp.watchgoose.com";
const RESOURCE = `${ISSUER}/mcp`;
const API_KEY = `hcm_${"k".repeat(28)}`;
const UUID = "12345678-1234-5678-9234-567812345678";
const CHANNEL_UUID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

interface RunningService {
  base: string;
  config: ServerConfig;
  state: SqliteState;
  // Every JSON log line the service wrote.
  logs: string[];
  // Extra headers sent with every request() call.
  headers: Record<string, string>;
  close(): Promise<void>;
}

type LogLine = Record<string, unknown>;

function logEntries(service: RunningService, event?: string): LogLine[] {
  return service.logs
    .map((line) => JSON.parse(line) as LogLine)
    .filter((entry) => event === undefined || entry.event === event);
}

const running: RunningService[] = [];

function makeOriginFetch(scope: "read" | "read+write" = "read"): typeof fetch {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.pathname === "/mcp/handoff/exchange/") {
      expect(url.origin).toBe("http://web:8000");
      expect(new Headers(init?.headers).get("Authorization")).toBe(`Bearer ${"w".repeat(32)}`);
      return Response.json({
        api_key: API_KEY,
        connection: {
          id: 91,
          user_id: 42,
          project_id: 73,
          client_id: "replaced-by-flow",
          client_name: "Claude Test",
          scope,
        },
      });
    }
    if (url.pathname === "/api/v3/checks/") {
      return Response.json({
        checks: [
          {
            uuid: UUID,
            name: "Nightly backup",
            status: "up",
            channels: CHANNEL_UUID,
            ping_url: "https://watchgoose.com/private-ping",
            update_url: `https://watchgoose.com/api/v3/checks/${UUID}`,
            remote_addr: "remote-secret",
            ua: "ua-secret",
            rid: "rid-secret",
            body_url: "body-secret",
          },
        ],
      });
    }
    throw new Error("unexpected test origin request");
  }) as typeof fetch;
}

async function start(
  fetchFn: typeof fetch = makeOriginFetch(),
  openAiAppsChallengeToken?: string,
  googleConnectedAppsToken?: string,
  museChallengeToken?: string
): Promise<RunningService> {
  const directory = mkdtempSync(join(tmpdir(), "watchgoose-mcp-server-"));
  const logs: string[] = [];
  const config: ServerConfig = {
    host: "127.0.0.1",
    port: 0,
    databasePath: join(directory, "state.sqlite"),
    issuer: ISSUER,
    resource: RESOURCE,
    apiUrl: "https://watchgoose.com/api/v3",
    connectUrl: "https://watchgoose.com/mcp/connect/",
    handoffUrl: "http://web:8000/mcp/handoff/exchange/",
    callbackUrl: `${ISSUER}/oauth/callback`,
    docsUrl: "https://watchgoose.com/docs/mcp/",
    ...(openAiAppsChallengeToken ? { openAiAppsChallengeToken } : {}),
    ...(googleConnectedAppsToken ? { googleConnectedAppsToken } : {}),
    ...(museChallengeToken ? { museChallengeToken } : {}),
    workerSecret: "w".repeat(32),
    maintenanceSecret: "m".repeat(32),
    encryptionKey: Buffer.alloc(32, 9),
    fetch: fetchFn,
    now: () => Math.floor(Date.now() / 1000),
    log: (line) => logs.push(line),
  };
  const service = createWatchgooseService(config);
  const port = await service.start();
  const item = {
    base: `http://127.0.0.1:${port}`,
    config,
    state: service.state,
    logs,
    headers: {},
    close: () => service.close(),
  };
  running.push(item);
  return item;
}

afterEach(async () => {
  await Promise.all(running.splice(0).map((item) => item.close()));
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function cookieValues(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((value) => value.split(";", 1)[0])
    .join("; ");
}

function mergeCookieValues(current: string, response: Response): string {
  const values = new Map<string, string>();
  for (const pair of current.split("; ").filter(Boolean)) {
    const separator = pair.indexOf("=");
    values.set(pair.slice(0, separator), pair.slice(separator + 1));
  }
  for (const cookie of response.headers.getSetCookie()) {
    const pair = cookie.split(";", 1)[0]!;
    const separator = pair.indexOf("=");
    const name = pair.slice(0, separator);
    const value = pair.slice(separator + 1);
    if (value) values.set(name, value);
    else values.delete(name);
  }
  return [...values].map(([name, value]) => `${name}=${value}`).join("; ");
}

async function request(
  service: RunningService,
  path: string,
  init: RequestInit = {},
  cookies?: string
): Promise<Response> {
  const headers = new Headers(init.headers);
  for (const [name, value] of Object.entries(service.headers)) {
    if (!headers.has(name)) headers.set(name, value);
  }
  headers.set("X-Forwarded-Proto", "https");
  headers.set("X-Forwarded-Host", "mcp.watchgoose.com");
  if (cookies) headers.set("Cookie", cookies);
  return fetch(`${service.base}${path}`, { ...init, headers, redirect: "manual" });
}

function chunkedRequest(service: RunningService, path: string, body: string): Promise<number> {
  const base = new URL(service.base);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: base.hostname,
        port: base.port,
        path,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Forwarded-Host": "mcp.watchgoose.com",
          "X-Forwarded-Proto": "https",
        },
      },
      (response) => {
        response.resume();
        response.once("end", () => resolve(response.statusCode ?? 0));
      }
    );
    req.once("error", reject);
    req.write(body);
    req.end();
  });
}

async function sha256Challenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return Buffer.from(digest).toString("base64url");
}

interface OAuthResult {
  accessToken: string;
  refreshToken?: string;
  authorizationCode: string;
  clientId: string;
  cookies: string;
  callbackState: string;
  codeChallenge: string;
  tokenBody: Record<string, unknown>;
}

interface PendingFlow {
  clientId: string;
  verifier: string;
  codeChallenge: string;
  cookies: string;
  consent: URL;
  state: string;
  beginPath: string;
}

// Registers a client and follows /authorize to the Django connect redirect.
const LOOPBACK_REDIRECT = "http://127.0.0.1:49152/callback";
const GOOGLE_REDIRECT = "https://oauth-redirect.googleusercontent.com/r/watchgoose-test";

async function startAuthorization(
  service: RunningService,
  requestedScope = "mcp:read offline_access",
  clientState = "client-state",
  redirectUri = LOOPBACK_REDIRECT,
  browserCookies = ""
): Promise<PendingFlow> {
  const register = await request(service, "/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "Claude Test",
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      scope: "mcp:read mcp:write offline_access",
    }),
  });
  expect(register.status, await register.clone().text()).toBe(201);
  const clientId = ((await register.json()) as { client_id: string }).client_id;
  const verifier = "v".repeat(64);
  const codeChallenge = await sha256Challenge(verifier);
  const authorize = new URL("/authorize", service.base);
  authorize.search = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: requestedScope,
    state: clientState,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
    resource: RESOURCE,
  }).toString();
  const first = await request(
    service,
    `${authorize.pathname}${authorize.search}`,
    {},
    browserCookies || undefined
  );
  expect(first.status, await first.clone().text()).toBe(303);
  const cookies = browserCookies ? mergeCookieValues(browserCookies, first) : cookieValues(first);
  const interactionCookies = first.headers
    .getSetCookie()
    .filter((cookie) => cookie.startsWith("__Host-wg_interaction"));
  expect(interactionCookies).toHaveLength(2);
  expect(interactionCookies.every((cookie) => cookie.includes("path=/"))).toBe(true);
  const resumeCookies = first.headers
    .getSetCookie()
    .filter((cookie) => cookie.startsWith("__Secure-wg_resume"));
  expect(resumeCookies).toHaveLength(2);
  expect(resumeCookies.every((cookie) => cookie.includes("secure"))).toBe(true);
  const location = first.headers.get("Location");
  expect(location, JSON.stringify(Object.fromEntries(first.headers))).toBeTruthy();
  const internal = new URL(location!, ISSUER);
  expect(internal.origin).toBe(ISSUER);
  expect(internal.pathname).toBe("/oauth/callback");

  const django = await request(service, `${internal.pathname}${internal.search}`, {}, cookies);
  expect(django.status).toBe(302);
  const consent = new URL(django.headers.get("Location")!);
  expect(consent.origin + consent.pathname).toBe("https://watchgoose.com/mcp/connect/");
  expect(Object.fromEntries(consent.searchParams)).toMatchObject({
    redirect_uri: `${ISSUER}/oauth/callback`,
    client_id: clientId,
    client_name: "Claude Test",
    scope: requestedScope,
    code_challenge_method: "S256",
  });
  expect(consent.searchParams.get("expires_at")).toMatch(/^[1-9]\d*$/);
  const state = consent.searchParams.get("state")!;
  return {
    clientId,
    verifier,
    codeChallenge,
    cookies,
    consent,
    state,
    beginPath: `${internal.pathname}${internal.search}`,
  };
}

async function oauthFlow(
  service: RunningService,
  requestedScope = "mcp:read offline_access",
  effectiveScope: "read" | "read+write" = "read",
  handoffControl?: { started(): void; wait: Promise<void> },
  clientState = "client-state",
  beforeCallback?: () => void,
  redirectUri = LOOPBACK_REDIRECT
): Promise<OAuthResult> {
  const pending = await startAuthorization(service, requestedScope, clientState, redirectUri);
  const { clientId, verifier, state } = pending;
  let cookies = pending.cookies;
  beforeCallback?.();

  const originalFetch = service.config.fetch as ReturnType<typeof vi.fn>;
  originalFetch.mockImplementationOnce(async (_input: RequestInfo | URL, init?: RequestInit) => {
    handoffControl?.started();
    await handoffControl?.wait;
    expect(new Headers(init?.headers).get("Authorization")).toBe(`Bearer ${"w".repeat(32)}`);
    return Response.json({
      api_key: API_KEY,
      connection: {
        id: 91,
        user_id: 42,
        project_id: 73,
        client_id: clientId,
        client_name: "Claude Test",
        scope: effectiveScope,
      },
    });
  });
  const callback = await request(
    service,
    `/oauth/callback?state=${state}&code=single-use-handoff`,
    {},
    cookies
  );
  expect(callback.status, await callback.clone().text()).toBe(303);
  cookies = mergeCookieValues(cookies, callback);
  const callbackLocation = callback.headers.get("Location");
  expect(
    callbackLocation?.startsWith("/oauth/callback"),
    callbackLocation ?? "missing callback location"
  ).toBe(false);
  const clientRedirect = new URL(callbackLocation!);
  expect(clientRedirect.origin + clientRedirect.pathname).toBe(redirectUri);
  expect(clientRedirect.searchParams.get("state")).toBe(clientState);
  const authorizationCode = clientRedirect.searchParams.get("code")!;

  const wrong = await request(service, "/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: clientId,
      code: authorizationCode,
      redirect_uri: redirectUri,
      code_verifier: "wrong".repeat(13),
      resource: RESOURCE,
    }),
  });
  expect(wrong.status).toBe(400);
  const token = await request(service, "/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: clientId,
      code: authorizationCode,
      redirect_uri: redirectUri,
      code_verifier: verifier,
      resource: RESOURCE,
    }),
  });
  expect(token.status, await token.clone().text()).toBe(200);
  const tokenBody = (await token.json()) as Record<string, unknown>;
  expect(tokenBody.token_type).toBe("Bearer");
  expect(tokenBody.expires_in).toBe(3600);
  expect(JSON.stringify(tokenBody)).not.toContain("hcm_");
  return {
    accessToken: tokenBody.access_token as string,
    ...(typeof tokenBody.refresh_token === "string"
      ? { refreshToken: tokenBody.refresh_token }
      : {}),
    authorizationCode,
    clientId,
    cookies,
    callbackState: state,
    codeChallenge: pending.codeChallenge,
    tokenBody,
  };
}

function refreshWith(
  service: RunningService,
  clientId: string,
  refreshToken: string
): Promise<Response> {
  return request(service, "/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: refreshToken,
      resource: RESOURCE,
    }),
  });
}

function toolListBody(): string {
  return JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
}

describe("route and metadata policy", () => {
  it("serves only the exact route allowlist with no-store", async () => {
    const service = await start();
    const root = await request(service, "/");
    expect(root.status).toBe(302);
    expect(root.headers.get("Location")).toBe("https://watchgoose.com/docs/mcp/");
    expect(root.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(root.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(root.headers.get("X-Frame-Options")).toBe("DENY");
    const health = await request(service, "/healthz");
    expect(await health.json()).toEqual({ status: "ok" });
    const unauthenticatedPrune = await request(service, "/internal/prune", { method: "POST" });
    expect(unauthenticatedPrune.status).toBe(401);
    const handoffSecretPrune = await request(service, "/internal/prune", {
      method: "POST",
      headers: { Authorization: `Bearer ${"w".repeat(32)}` },
    });
    expect(handoffSecretPrune.status).toBe(401);
    const prune = await request(service, "/internal/prune", {
      method: "POST",
      headers: { Authorization: `Bearer ${"m".repeat(32)}` },
    });
    expect(prune.status).toBe(204);
    for (const path of ["/unknown", "/mcp/", "/mcp-other", "/authorize/anything"]) {
      const response = await request(service, path);
      expect(response.status).toBe(404);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
    }
    for (const method of ["GET", "DELETE"]) {
      const response = await request(service, "/mcp", { method });
      expect(response.status).toBe(405);
      expect(response.headers.get("Allow")).toBe("POST");
    }
    const misdirected = await fetch(`${service.base}/mcp`, { redirect: "manual" });
    expect(misdirected.status).toBe(421);
  });

  it("publishes canonical authorization and protected-resource metadata", async () => {
    const service = await start();
    const authorization = await request(service, "/.well-known/oauth-authorization-server");
    const metadata = (await authorization.json()) as Record<string, unknown>;
    expect(metadata).toMatchObject({
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/authorize`,
      token_endpoint: `${ISSUER}/token`,
      registration_endpoint: `${ISSUER}/register`,
      response_types_supported: ["code"],
      code_challenge_methods_supported: ["S256"],
    });
    expect(metadata.scopes_supported).toEqual(["mcp:read", "mcp:write", "offline_access"]);
    const resource = await request(service, "/.well-known/oauth-protected-resource/mcp");
    expect(await resource.json()).toMatchObject({
      resource: RESOURCE,
      authorization_servers: [ISSUER],
      scopes_supported: ["mcp:read", "mcp:write"],
    });
  });

  it("serves the exact OpenAI Apps challenge without disturbing OAuth metadata", async () => {
    const challengeToken = `openai-test-${crypto.randomUUID()}`;
    const service = await start(makeOriginFetch(), challengeToken);
    const challenge = await request(service, "/.well-known/openai-apps-challenge");

    expect(challenge.status).toBe(200);
    expect(challenge.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    expect(await challenge.text()).toBe(challengeToken);
    const head = await request(service, "/.well-known/openai-apps-challenge", { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    expect(await head.text()).toBe("");
    const rejected = await request(service, "/.well-known/openai-apps-challenge", {
      method: "POST",
    });
    expect(rejected.status).toBe(405);
    expect(rejected.headers.get("Allow")).toBe("GET, HEAD");
    expect((await request(service, "/.well-known/oauth-authorization-server")).status).toBe(200);
    expect((await request(service, "/.well-known/oauth-protected-resource/mcp")).status).toBe(200);
  });

  it("hides the OpenAI Apps challenge when it is not configured", async () => {
    const service = await start();
    const challenge = await request(service, "/.well-known/openai-apps-challenge");

    expect(challenge.status).toBe(404);
    expect(await challenge.text()).toBe("Not found");
  });

  it("serves the exact Google Connected Apps verification file", async () => {
    // Shape of the google-connected-apps.json file the console downloads.
    const token = JSON.stringify({ verification_tokens: [`google-test-${crypto.randomUUID()}`] });
    const service = await start(makeOriginFetch(), undefined, token);
    const file = await request(service, "/.well-known/google-connected-apps", {
      redirect: "manual",
    });

    expect(file.status).toBe(200);
    expect(file.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
    expect(await file.text()).toBe(token);
    const head = await request(service, "/.well-known/google-connected-apps", { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
    const rejected = await request(service, "/.well-known/google-connected-apps", {
      method: "POST",
    });
    expect(rejected.status).toBe(405);
    expect(rejected.headers.get("Allow")).toBe("GET, HEAD");
    expect((await request(service, "/.well-known/openai-apps-challenge")).status).toBe(404);
  });

  it("hides the Google Connected Apps verification file when it is not configured", async () => {
    const service = await start();
    const file = await request(service, "/.well-known/google-connected-apps");

    expect(file.status).toBe(404);
    expect(await file.text()).toBe("Not found");
  });

  it("serves the Meta Muse domain verification challenge when configured", async () => {
    const token = "a".repeat(64);
    const otherToken = "b".repeat(64);
    const service = await start(makeOriginFetch(), undefined, undefined, token);

    const challenge = await request(service, `/.well-known/muse-challenge/${token}`);
    expect(challenge.status).toBe(200);
    expect(challenge.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    expect(await challenge.text()).toBe(`muse-challenge=${token}`);

    const head = await request(service, `/.well-known/muse-challenge/${token}`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    expect(await head.text()).toBe("");

    const wrongToken = await request(service, `/.well-known/muse-challenge/${otherToken}`);
    expect(wrongToken.status).toBe(404);
    expect(await wrongToken.text()).toBe("Not found");

    const bare = await request(service, "/.well-known/muse-challenge/");
    expect(bare.status).toBe(404);

    const rejected = await request(service, `/.well-known/muse-challenge/${token}`, {
      method: "POST",
    });
    expect(rejected.status).toBe(405);
    expect(rejected.headers.get("Allow")).toBe("GET, HEAD");

    const misdirected = await fetch(`${service.base}/.well-known/muse-challenge/${token}`, {
      headers: {
        "X-Forwarded-Proto": "http",
        "X-Forwarded-Host": "wrong.example",
      },
    });
    expect(misdirected.status).toBe(421);

    const logOutput = service.logs.join("\n");
    expect(logOutput).not.toContain(token);
    const requestLogs = service.logs
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((entry) => entry.event === "http_request");
    expect(requestLogs.length).toBeGreaterThanOrEqual(6);
    expect(requestLogs.every((entry) => entry.route === "other")).toBe(true);
  });

  it("hides the Meta Muse domain verification challenge when it is not configured", async () => {
    const service = await start();
    const challenge = await request(service, `/.well-known/muse-challenge/${"a".repeat(64)}`);

    expect(challenge.status).toBe(404);
    expect(await challenge.text()).toBe("Not found");
  });

  it("registers a Google account-linking redirect URI", async () => {
    const service = await start();
    const redirect = "https://oauth-redirect.googleusercontent.com/r/watchgoose-test";
    const response = await request(service, "/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        redirect_uris: [redirect],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        scope: "mcp:read offline_access",
        client_name: "Google",
      }),
    });

    expect(response.status, await response.clone().text()).toBe(201);
    expect(await response.json()).toMatchObject({ redirect_uris: [redirect] });
  });

  it("registers the request shapes Gemini may send", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const service = await start();
    const register = (body: Record<string, unknown>) =>
      request(service, "/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    const google = ["https://oauth-redirect-sandbox.googleusercontent.com/a/watchgoose-test"];

    const unnamed = await register({ redirect_uris: google });
    expect(unnamed.status, await unnamed.clone().text()).toBe(201);
    expect(await unnamed.json()).toMatchObject({
      client_name: "Gemini",
      token_endpoint_auth_method: "none",
    });

    const confidential = await register({
      redirect_uris: [GOOGLE_REDIRECT],
      client_name: "Google",
      token_endpoint_auth_method: "client_secret_basic",
    });
    expect(confidential.status, await confidential.clone().text()).toBe(201);
    const confidentialBody = (await confidential.json()) as Record<string, unknown>;
    expect(confidentialBody.token_endpoint_auth_method).toBe("none");
    expect(confidentialBody).not.toHaveProperty("client_secret");

    const oidc = await register({
      redirect_uris: [GOOGLE_REDIRECT],
      client_name: "Google",
      scope: "openid profile email mcp:read offline_access",
    });
    expect(oidc.status, await oidc.clone().text()).toBe(201);
    expect(await oidc.json()).toMatchObject({ scope: "mcp:read offline_access" });

    // Without the refresh_token grant the link would end after one hour.
    const codeOnly = await register({
      redirect_uris: [GOOGLE_REDIRECT],
      grant_types: ["authorization_code"],
    });
    expect(codeOnly.status, await codeOnly.clone().text()).toBe(201);
    expect(await codeOnly.json()).toMatchObject({
      grant_types: ["authorization_code", "refresh_token"],
    });

    // The provider reads the normalised body as a stream, so it never falls
    // back to a pre-parsed body (which it reports with a plain-text warning).
    expect(warn.mock.calls.flat().join(" ")).not.toContain("oidc-provider WARNING");
  });

  it("keeps the strict registration policy for other clients", async () => {
    const service = await start();
    const register = (body: Record<string, unknown>) =>
      request(service, "/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    const other = "https://client.example/callback";
    expect((await register({ redirect_uris: [other] })).status).toBe(400);
    expect(
      (
        await register({
          redirect_uris: [other],
          client_name: "Other",
          token_endpoint_auth_method: "client_secret_basic",
        })
      ).status
    ).toBe(400);
    // Mixing a Google redirect with another one gets no Google defaults.
    expect((await register({ redirect_uris: [GOOGLE_REDIRECT, other] })).status).toBe(400);
    expect(
      (
        await register({
          redirect_uris: ["https://oauth-redirect.googleusercontent.com.evil.example/r/x"],
        })
      ).status
    ).toBe(400);
  });

  it("registers hosted Claude with the advertised scopes", async () => {
    const service = await start();
    const response = await request(service, "/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        scope: "mcp:read mcp:write offline_access",
        client_name: "Claude",
        application_type: "web",
      }),
    });

    expect(response.status, await response.clone().text()).toBe(201);
    expect(await response.json()).toMatchObject({
      redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
      token_endpoint_auth_method: "none",
      scope: "mcp:read mcp:write offline_access",
      client_name: "Claude",
      application_type: "web",
    });
  });

  it("bounds repeated registrations as distinct expiring client records", async () => {
    const service = await start();
    const metadata = {
      redirect_uris: ["https://chatgpt.com/connector/oauth/callback"],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      scope: "mcp:read mcp:write offline_access",
      client_name: "OpenAI Test",
    };
    const register = () =>
      request(service, "/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(metadata),
      });
    const first = await register();
    const second = await register();

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    const firstBody = (await first.json()) as { client_id: string };
    const secondBody = (await second.json()) as { client_id: string };
    expect(secondBody.client_id).not.toBe(firstBody.client_id);
    expect(
      service.state.db.prepare("SELECT COUNT(*) AS count FROM dcr_clients").get()
    ).toMatchObject({ count: 2 });
  });

  it("rejects unsafe DCR metadata", async () => {
    const service = await start();
    for (const redirect of ["http://client.example/callback", "custom://callback"]) {
      const response = await request(service, "/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client_name: "Unsafe",
          redirect_uris: [redirect],
          token_endpoint_auth_method: "none",
          grant_types: ["authorization_code"],
          response_types: ["code"],
        }),
      });
      expect(response.status).toBe(400);
      const errBody = (await response.json()) as { error_description?: string };
      expect(errBody.error_description).toContain("redirect_uris");
    }
    const sector = await request(service, "/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Unsafe sector fetch",
        redirect_uris: ["https://client.example/callback"],
        sector_identifier_uri: "https://attacker.example/sector.json",
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code"],
        response_types: ["code"],
      }),
    });
    expect(sector.status).toBe(400);
    expect(await chunkedRequest(service, "/register", JSON.stringify({ client_name: "x" }))).toBe(
      411
    );
  });
});

describe("OAuth and MCP integration", () => {
  it("round-trips OpenAI's 521-character authorization state", async () => {
    const service = await start();

    await oauthFlow(service, "mcp:read mcp:write", "read+write", undefined, "s".repeat(521));
  });

  it("enforces PKCE/resource binding, encrypts handoff, refreshes, and exposes three read tools", async () => {
    const service = await start();
    const flow = await oauthFlow(service, "mcp:read mcp:write offline_access", "read");
    expect(flow.tokenBody.scope).toBe("mcp:read");
    expect(flow.refreshToken).toBeTypeOf("string");
    const visibleState = JSON.stringify(
      service.state.db
        .prepare("SELECT model, payload, hex(ciphertext) AS ciphertext FROM refresh_grants")
        .all()
    );
    expect(visibleState).not.toContain(API_KEY);
    const serializedState = service.state.db.serialize().toString("latin1");
    expect(serializedState).not.toContain(flow.accessToken);
    expect(serializedState).not.toContain(flow.refreshToken!);
    const replay = await request(
      service,
      `/oauth/callback?state=${flow.callbackState}&code=single-use-handoff`,
      {},
      flow.cookies
    );
    expect(replay.status).toBe(400);

    const mcp = await request(service, "/mcp", {
      method: "POST",
      headers: {
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${flow.accessToken}`,
        "Content-Type": "application/json",
      },
      body: toolListBody(),
    });
    const body = (await mcp.json()) as { result: { tools: unknown[] } };
    expect(mcp.status).toBe(200);
    expect(body.result.tools).toHaveLength(5);

    const refreshRequest = () =>
      request(service, "/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          client_id: flow.clientId,
          refresh_token: flow.refreshToken!,
          resource: RESOURCE,
        }),
      });
    const refreshes = await Promise.all([refreshRequest(), refreshRequest()]);
    expect(refreshes.map((response) => response.status)).toEqual([200, 200]);
    const rotated = new Set<unknown>();
    for (const response of refreshes) {
      const refreshed = (await response.json()) as Record<string, unknown>;
      expect(refreshed).toMatchObject({ expires_in: 3600, scope: "mcp:read" });
      expect(refreshed.refresh_token).toBeTypeOf("string");
      expect(refreshed.refresh_token).not.toBe(flow.refreshToken);
      rotated.add(refreshed.refresh_token);
    }
    expect(rotated.size).toBe(2);
  });

  it("issues a refresh token to clients that don't request offline_access", async () => {
    const service = await start(makeOriginFetch("read+write"));
    const flow = await oauthFlow(service, "mcp:read mcp:write", "read+write");
    expect(flow.tokenBody.scope).toBe("mcp:read mcp:write");
    expect(flow.refreshToken).toBeTypeOf("string");
    const refreshed = await refreshWith(service, flow.clientId, flow.refreshToken!);
    expect(refreshed.status, await refreshed.clone().text()).toBe(200);
    expect(await refreshed.json()).toMatchObject({ scope: "mcp:read mcp:write" });
  });

  it("extends the connection on every refresh, up to one year after sign-in", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-01-01T00:00:00Z") });
    const service = await start();
    const flow = await oauthFlow(service);
    const signedInAt = Math.floor(Date.now() / 1000);
    const tools = (accessToken: string) =>
      request(service, "/mcp", {
        method: "POST",
        headers: {
          Accept: "application/json, text/event-stream",
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: toolListBody(),
      });
    const credentialExpiry = () =>
      (
        service.state.db
          .prepare("SELECT MAX(expires_at) AS expires FROM refresh_grants WHERE model='Credential'")
          .get() as { expires: number }
      ).expires;
    expect(credentialExpiry()).toBe(signedInAt + REFRESH_TOKEN_TTL);

    // Refreshing every 29 days keeps the connection alive well past the
    // original 30 days.
    let refreshToken = flow.refreshToken!;
    let accessToken = flow.accessToken;
    const step = REFRESH_TOKEN_TTL - 24 * 60 * 60;
    let elapsed = 0;
    while (elapsed + step < MAX_GRANT_LIFETIME) {
      elapsed += step;
      vi.setSystemTime((signedInAt + elapsed) * 1000);
      const response = await refreshWith(service, flow.clientId, refreshToken);
      expect(response.status, `refresh after ${elapsed / 86400} days`).toBe(200);
      const body = (await response.json()) as { access_token: string; refresh_token: string };
      refreshToken = body.refresh_token;
      accessToken = body.access_token;
      expect(credentialExpiry()).toBe(
        Math.min(signedInAt + elapsed + REFRESH_TOKEN_TTL, signedInAt + MAX_GRANT_LIFETIME)
      );
      expect((await tools(accessToken)).status).toBe(200);
    }

    // With a single grant, the client registration expires at the cap too,
    // so the token endpoint rejects the client itself. The test below covers
    // a registration that outlives the grant.
    vi.setSystemTime((signedInAt + MAX_GRANT_LIFETIME) * 1000);
    const capped = await refreshWith(service, flow.clientId, refreshToken);
    expect(capped.status).toBe(401);
    expect(await capped.json()).toMatchObject({ error: "invalid_client" });
    expect((await tools(accessToken)).status).toBe(401);
  });

  it("ends a connection that isn't refreshed for 30 days", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-01-01T00:00:00Z") });
    const service = await start();
    const flow = await oauthFlow(service);
    const signedInAt = Math.floor(Date.now() / 1000);
    vi.setSystemTime((signedInAt + 10 * 24 * 60 * 60) * 1000);
    const first = await refreshWith(service, flow.clientId, flow.refreshToken!);
    expect(first.status).toBe(200);
    const { refresh_token: refreshToken } = (await first.json()) as { refresh_token: string };

    // With a single grant, the client registration expires with it.
    vi.setSystemTime((signedInAt + 10 * 24 * 60 * 60 + REFRESH_TOKEN_TTL) * 1000);
    const idle = await refreshWith(service, flow.clientId, refreshToken);
    expect(idle.status).toBe(401);
    expect(await idle.json()).toMatchObject({ error: "invalid_client" });
  });

  // The tests below keep the client registration alive, as another grant of
  // the same client would, so they show the grant expiring on its own rather
  // than with the registration.
  function keepRegistration(service: RunningService): void {
    service.state.db.prepare("UPDATE dcr_clients SET expires_at=4102444800").run();
  }

  function mcpTools(service: RunningService, accessToken: string): Promise<Response> {
    return request(service, "/mcp", {
      method: "POST",
      headers: {
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: toolListBody(),
    });
  }

  it("ends the grant at the year cap while its registration and access token are still valid", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-01-01T00:00:00Z") });
    const service = await start();
    const flow = await oauthFlow(service);
    keepRegistration(service);
    const signedInAt = Math.floor(Date.now() / 1000);
    const cap = signedInAt + MAX_GRANT_LIFETIME;

    let refreshToken = flow.refreshToken!;
    const step = REFRESH_TOKEN_TTL - 24 * 60 * 60;
    for (let at = signedInAt + step; at < cap - 30 * 60; at += step) {
      vi.setSystemTime(at * 1000);
      const response = await refreshWith(service, flow.clientId, refreshToken);
      expect(response.status).toBe(200);
      refreshToken = ((await response.json()) as { refresh_token: string }).refresh_token;
    }

    // Half an hour before the cap, a refresh still issues a one-hour access
    // token, but no stored artifact of the grant outlives the cap.
    vi.setSystemTime((cap - 30 * 60) * 1000);
    const last = await refreshWith(service, flow.clientId, refreshToken);
    expect(last.status).toBe(200);
    const fresh = (await last.json()) as {
      access_token: string;
      refresh_token: string;
      expires_in: number;
    };
    expect(fresh.expires_in).toBe(3600);
    expect(
      service.state.db
        .prepare(
          "SELECT MAX(expires_at) AS expires FROM refresh_grants WHERE model IN ('Grant', 'Credential', 'RefreshToken')"
        )
        .get()
    ).toEqual({ expires: cap });
    vi.setSystemTime((cap - 1) * 1000);
    expect((await mcpTools(service, fresh.access_token)).status).toBe(200);

    vi.setSystemTime(cap * 1000);
    expect((await mcpTools(service, fresh.access_token)).status).toBe(401);
    const capped = await refreshWith(service, flow.clientId, fresh.refresh_token);
    expect(capped.status).toBe(400);
    expect(await capped.json()).toMatchObject({ error: "invalid_grant" });
  });

  it("ends a grant that isn't refreshed for 30 days while its registration is still valid", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-01-01T00:00:00Z") });
    const service = await start();
    const flow = await oauthFlow(service);
    keepRegistration(service);
    const signedInAt = Math.floor(Date.now() / 1000);
    const refreshedAt = signedInAt + 10 * 24 * 60 * 60;
    vi.setSystemTime(refreshedAt * 1000);
    const first = await refreshWith(service, flow.clientId, flow.refreshToken!);
    expect(first.status).toBe(200);
    const { refresh_token: refreshToken } = (await first.json()) as { refresh_token: string };

    // The refresh moved expiry from sign-in + 30 days to refresh + 30 days.
    vi.setSystemTime((refreshedAt + REFRESH_TOKEN_TTL - 1) * 1000);
    const extended = await refreshWith(service, flow.clientId, refreshToken);
    expect(extended.status).toBe(200);
    const { refresh_token: idleToken, access_token: accessToken } = (await extended.json()) as {
      refresh_token: string;
      access_token: string;
    };

    vi.setSystemTime((refreshedAt + 2 * REFRESH_TOKEN_TTL - 1) * 1000);
    expect((await mcpTools(service, accessToken)).status).toBe(401);
    const idle = await refreshWith(service, flow.clientId, idleToken);
    expect(idle.status).toBe(400);
    expect(await idle.json()).toMatchObject({ error: "invalid_grant" });
  });

  it("accepts a rotated refresh token within the reuse interval and revokes after it", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-01-01T00:00:00Z") });
    const service = await start();
    const flow = await oauthFlow(service);
    const signedInAt = Math.floor(Date.now() / 1000);

    const first = await refreshWith(service, flow.clientId, flow.refreshToken!);
    expect(first.status).toBe(200);
    const rotated = (await first.json()) as { access_token: string; refresh_token: string };

    // A client that lost the first response retries with the old token.
    vi.setSystemTime((signedInAt + REFRESH_TOKEN_REUSE_INTERVAL) * 1000);
    const retry = await refreshWith(service, flow.clientId, flow.refreshToken!);
    expect(retry.status, await retry.clone().text()).toBe(200);

    // After the interval, the old token is treated as stolen and the whole
    // connection is revoked, including tokens issued from it.
    vi.setSystemTime((signedInAt + REFRESH_TOKEN_REUSE_INTERVAL + 1) * 1000);
    const late = await refreshWith(service, flow.clientId, flow.refreshToken!);
    expect(late.status).toBe(400);
    expect(await late.json()).toMatchObject({ error: "invalid_grant" });
    expect((await refreshWith(service, flow.clientId, rotated.refresh_token)).status).toBe(400);
    expect(
      service.state.db
        .prepare("SELECT COUNT(*) AS count FROM refresh_grants WHERE model='Credential'")
        .get()
    ).toEqual({ count: 0 });
  });

  it("keeps a Google refresh token and extends it on each refresh", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-01-01T00:00:00Z") });
    const service = await start();
    const flow = await oauthFlow(
      service,
      "mcp:read offline_access",
      "read",
      undefined,
      "client-state",
      undefined,
      GOOGLE_REDIRECT
    );
    keepRegistration(service);
    const signedInAt = Math.floor(Date.now() / 1000);

    // Google requires the same refresh token back, also after the reuse
    // interval that would revoke a rotated token.
    vi.setSystemTime((signedInAt + 10 * 24 * 60 * 60) * 1000);
    const first = await refreshWith(service, flow.clientId, flow.refreshToken!);
    expect(first.status, await first.clone().text()).toBe(200);
    expect(((await first.json()) as { refresh_token: string }).refresh_token).toBe(
      flow.refreshToken
    );

    // Its expiry moved to refresh + 30 days, past sign-in + 30 days.
    vi.setSystemTime((signedInAt + 10 * 24 * 60 * 60 + REFRESH_TOKEN_TTL - 1) * 1000);
    const second = await refreshWith(service, flow.clientId, flow.refreshToken!);
    expect(second.status, await second.clone().text()).toBe(200);
    const body = (await second.json()) as { refresh_token: string; access_token: string };
    expect(body.refresh_token).toBe(flow.refreshToken);
    expect((await mcpTools(service, body.access_token)).status).toBe(200);

    // Idle for 30 days still ends the connection.
    vi.setSystemTime((signedInAt + 10 * 24 * 60 * 60 + 2 * REFRESH_TOKEN_TTL) * 1000);
    const idle = await refreshWith(service, flow.clientId, flow.refreshToken!);
    expect(idle.status).toBe(400);
    expect(await idle.json()).toMatchObject({ error: "invalid_grant" });
  });

  it("ends a Google connection at the year cap with the same refresh token throughout", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-01-01T00:00:00Z") });
    const service = await start();
    const flow = await oauthFlow(
      service,
      "mcp:read offline_access",
      "read",
      undefined,
      "client-state",
      undefined,
      GOOGLE_REDIRECT
    );
    keepRegistration(service);
    const signedInAt = Math.floor(Date.now() / 1000);
    const cap = signedInAt + MAX_GRANT_LIFETIME;
    const refreshTokenExpiry = () =>
      service.state.db
        .prepare("SELECT MAX(expires_at) AS expires FROM refresh_grants WHERE model='RefreshToken'")
        .get() as { expires: number };

    const step = REFRESH_TOKEN_TTL - 24 * 60 * 60;
    for (let at = signedInAt + step; at < cap - 30 * 60; at += step) {
      vi.setSystemTime(at * 1000);
      const response = await refreshWith(service, flow.clientId, flow.refreshToken!);
      expect(response.status, `refresh after ${(at - signedInAt) / 86400} days`).toBe(200);
      expect(((await response.json()) as { refresh_token: string }).refresh_token).toBe(
        flow.refreshToken
      );
      expect(refreshTokenExpiry()).toEqual({ expires: Math.min(at + REFRESH_TOKEN_TTL, cap) });
    }

    // The kept token's expiry never passes the cap, and it stops working there.
    vi.setSystemTime((cap - 30 * 60) * 1000);
    const last = await refreshWith(service, flow.clientId, flow.refreshToken!);
    expect(last.status).toBe(200);
    expect(refreshTokenExpiry()).toEqual({ expires: cap });
    vi.setSystemTime(cap * 1000);
    const capped = await refreshWith(service, flow.clientId, flow.refreshToken!);
    expect(capped.status).toBe(400);
    expect(await capped.json()).toMatchObject({ error: "invalid_grant" });
  });

  it("still rotates refresh tokens for clients outside Google's redirect hosts", async () => {
    const service = await start();
    const flow = await oauthFlow(service);
    const refreshed = await refreshWith(service, flow.clientId, flow.refreshToken!);
    expect(refreshed.status).toBe(200);
    expect(((await refreshed.json()) as { refresh_token: string }).refresh_token).not.toBe(
      flow.refreshToken
    );
  });

  it("fills a missing resource and scope on authorization", async () => {
    const service = await start();
    const register = await request(service, "/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "Gemini", redirect_uris: [GOOGLE_REDIRECT] }),
    });
    expect(register.status, await register.clone().text()).toBe(201);
    const clientId = ((await register.json()) as { client_id: string }).client_id;
    const challenge = await sha256Challenge("v".repeat(64));
    for (const [extra, expectedScope] of [
      [{ scope: "mcp:read offline_access" }, "mcp:read offline_access"],
      [{}, "mcp:read mcp:write offline_access"],
      [{ scope: "openid profile email" }, "mcp:read mcp:write offline_access"],
      [{ scope: "openid mcp:write" }, "mcp:read mcp:write"],
    ] as const) {
      const authorize = new URL("/authorize", service.base);
      authorize.search = new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: GOOGLE_REDIRECT,
        state: "client-state",
        code_challenge: challenge,
        code_challenge_method: "S256",
        ...extra,
      }).toString();
      const first = await request(service, `${authorize.pathname}${authorize.search}`);
      expect(first.status, JSON.stringify(extra)).toBe(303);
      const internal = new URL(first.headers.get("Location")!, ISSUER);
      expect(internal.pathname, JSON.stringify(extra)).toBe("/oauth/callback");
      const django = await request(
        service,
        `${internal.pathname}${internal.search}`,
        {},
        cookieValues(first)
      );
      const consent = new URL(django.headers.get("Location")!);
      expect(consent.searchParams.get("scope"), JSON.stringify(extra)).toBe(expectedScope);
    }
  });

  it("keeps authorization defaults within the client's registered scope", async () => {
    const service = await start();
    const challenge = await sha256Challenge("v".repeat(64));
    async function consentScope(registered: string, extra: Record<string, string>) {
      const register = await request(service, "/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client_name: "Scoped",
          redirect_uris: [GOOGLE_REDIRECT],
          scope: registered,
        }),
      });
      expect(register.status, await register.clone().text()).toBe(201);
      const client = (await register.json()) as { client_id: string; scope: string };
      const authorize = new URL("/authorize", service.base);
      authorize.search = new URLSearchParams({
        response_type: "code",
        client_id: client.client_id,
        redirect_uri: GOOGLE_REDIRECT,
        state: "client-state",
        code_challenge: challenge,
        code_challenge_method: "S256",
        ...extra,
      }).toString();
      const first = await request(service, `${authorize.pathname}${authorize.search}`);
      const label = `${registered} ${JSON.stringify(extra)}: ${first.headers.get("Location")}`;
      expect(first.status, label).toBe(303);
      const internal = new URL(first.headers.get("Location")!, ISSUER);
      expect(internal.pathname, label).toBe("/oauth/callback");
      const django = await request(
        service,
        `${internal.pathname}${internal.search}`,
        {},
        cookieValues(first)
      );
      return {
        registered: client.scope,
        consent: new URL(django.headers.get("Location")!).searchParams.get("scope"),
      };
    }

    // Read-only registration, no scope or only OIDC scopes requested.
    expect(await consentScope("mcp:read offline_access", {})).toEqual({
      registered: "mcp:read offline_access",
      consent: "mcp:read offline_access",
    });
    expect(await consentScope("mcp:read", { scope: "openid profile email" })).toEqual({
      registered: "mcp:read",
      consent: "mcp:read",
    });
    // A write-only registration is stored with read implied, so a write
    // request works.
    expect(await consentScope("mcp:write", { scope: "mcp:write" })).toEqual({
      registered: "mcp:read mcp:write",
      consent: "mcp:read mcp:write",
    });
  });

  it("rejects ambiguous token resource indicators", async () => {
    const service = await start();
    const flow = await oauthFlow(service);
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      client_id: flow.clientId,
      refresh_token: flow.refreshToken!,
    });
    body.append("resource", RESOURCE);
    body.append("resource", RESOURCE);
    const response = await request(service, "/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "invalid_target" });
  });

  it("exposes ten tools only for an effective write grant and never reuses transports", async () => {
    const service = await start(makeOriginFetch("read+write"));
    const flow = await oauthFlow(service, "mcp:read mcp:write", "read+write");
    const run = () =>
      request(service, "/mcp", {
        method: "POST",
        headers: {
          Accept: "application/json, text/event-stream",
          Authorization: `Bearer ${flow.accessToken}`,
          "Content-Type": "application/json",
        },
        body: toolListBody(),
      });
    const concurrent = await Promise.all([run(), run(), run(), run()]);
    for (const response of concurrent) {
      expect(response.status).toBe(200);
      expect(
        ((await response.json()) as { result: { tools: unknown[] } }).result.tools
      ).toHaveLength(16);
    }
    expect((await run()).status).toBe(200);
    expect((await run()).status).toBe(200);
  });

  it("does not consume a refresh token rejected at the concurrent capacity gate", async () => {
    const service = await start();
    const first = await oauthFlow(service);
    const second = await oauthFlow(service);
    const current = (
      service.state.db.prepare("SELECT COUNT(*) AS count FROM refresh_grants").get() as {
        count: number;
      }
    ).count;
    const fillers = MAX_REFRESH_ROWS - current - 2;
    service.state.db.exec(`
      WITH RECURSIVE rows(value) AS (
        SELECT 1 UNION ALL SELECT value + 1 FROM rows WHERE value < ${fillers}
      )
      INSERT INTO refresh_grants (id, model, payload, expires_at)
      SELECT printf('capacity-%06d', value), 'CapacityTest', '{}', 4102444800 FROM rows
    `);

    const refresh = (flow: OAuthResult) =>
      request(service, "/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          client_id: flow.clientId,
          refresh_token: flow.refreshToken!,
          resource: RESOURCE,
        }),
      });
    const attempts = await Promise.all([refresh(first), refresh(second)]);
    expect(attempts.map((response) => response.status).sort()).toEqual([200, 503]);
    const rejected = attempts[0]!.status === 503 ? first : second;
    service.state.db.prepare("DELETE FROM refresh_grants WHERE model='CapacityTest'").run();
    expect((await refresh(rejected)).status).toBe(200);
  });

  it("does not block token refresh behind a slow handoff exchange", async () => {
    const service = await start();
    const existing = await oauthFlow(service);
    let markStarted!: () => void;
    let releaseHandoff!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const handoffWait = new Promise<void>((resolve) => {
      releaseHandoff = resolve;
    });
    const slowFlow = oauthFlow(service, "mcp:read", "read", {
      started: markStarted,
      wait: handoffWait,
    });
    await started;

    let timeout: NodeJS.Timeout | undefined;
    try {
      const refresh = request(service, "/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          client_id: existing.clientId,
          refresh_token: existing.refreshToken!,
          resource: RESOURCE,
        }),
      });
      const response = await Promise.race([
        refresh,
        new Promise<undefined>((resolve) => {
          timeout = setTimeout(() => resolve(undefined), 2_000);
        }),
      ]);
      expect(response, "refresh was blocked by the handoff exchange").toBeDefined();
      expect(response!.status).toBe(200);
    } finally {
      if (timeout) clearTimeout(timeout);
      releaseHandoff();
      await slowFlow;
    }
  });

  it("reuses a retained client ID and forces consent for a returning provider session", async () => {
    const service = await start();
    const flow = await oauthFlow(service, "mcp:read", "read");
    expect(flow.cookies).toContain("__Host-wg_session=");
    expect(
      service.state.db.prepare("SELECT COUNT(*) AS count FROM dcr_clients").get()
    ).toMatchObject({ count: 1 });
    const verifier = "r".repeat(64);
    const authorize = new URL("/authorize", service.base);
    authorize.search = new URLSearchParams({
      response_type: "code",
      client_id: flow.clientId,
      redirect_uri: "http://127.0.0.1:49152/callback",
      scope: "mcp:read",
      state: "returning-client-state",
      code_challenge: await sha256Challenge(verifier),
      code_challenge_method: "S256",
      resource: RESOURCE,
    }).toString();
    // A missing resource defaults to the only protected resource.
    const withoutResource = new URL(authorize);
    withoutResource.searchParams.delete("resource");
    const defaulted = await request(
      service,
      `${withoutResource.pathname}${withoutResource.search}`,
      {},
      flow.cookies
    );
    expect(defaulted.status).toBe(303);
    expect(new URL(defaulted.headers.get("Location")!, ISSUER).pathname).toBe("/oauth/callback");

    // A resource that isn't ours is still rejected.
    const wrongResource = new URL(authorize);
    wrongResource.searchParams.set("resource", "https://other.example/mcp");
    const rejected = await request(
      service,
      `${wrongResource.pathname}${wrongResource.search}`,
      {},
      flow.cookies
    );
    expect(rejected.status).toBe(303);
    const rejectedLocation = new URL(rejected.headers.get("Location")!);
    expect(rejectedLocation.origin + rejectedLocation.pathname).toBe(
      "http://127.0.0.1:49152/callback"
    );
    expect(rejectedLocation.searchParams.get("error")).toBe("invalid_target");
    expect(rejectedLocation.searchParams.get("state")).toBe("returning-client-state");

    const duplicateResource = new URL(authorize);
    duplicateResource.searchParams.append("resource", RESOURCE);
    const duplicate = await request(
      service,
      `${duplicateResource.pathname}${duplicateResource.search}`,
      {},
      flow.cookies
    );
    expect(duplicate.status).toBe(303);
    expect(new URL(duplicate.headers.get("Location")!).searchParams.get("error")).toBe(
      "invalid_target"
    );

    const withoutState = new URL(authorize);
    withoutState.searchParams.delete("state");
    const missingState = await request(
      service,
      `${withoutState.pathname}${withoutState.search}`,
      {},
      flow.cookies
    );
    expect(missingState.status).toBe(303);
    expect(new URL(missingState.headers.get("Location")!).searchParams.get("error")).toBe(
      "invalid_request"
    );

    const maximumState = new URL(authorize);
    maximumState.searchParams.set("state", "s".repeat(2_048));
    const maximum = await request(
      service,
      `${maximumState.pathname}${maximumState.search}`,
      {},
      flow.cookies
    );
    expect(maximum.status).toBe(303);
    const maximumLocation = new URL(maximum.headers.get("Location")!, ISSUER);
    expect(maximumLocation.origin).toBe(ISSUER);
    expect(maximumLocation.pathname).toBe("/oauth/callback");

    const oversizedState = new URL(authorize);
    oversizedState.searchParams.set("state", "s".repeat(2_049));
    const oversized = await request(
      service,
      `${oversizedState.pathname}${oversizedState.search}`,
      {},
      flow.cookies
    );
    expect(oversized.status).toBe(303);
    expect(new URL(oversized.headers.get("Location")!).searchParams.get("error")).toBe(
      "invalid_request"
    );

    const response = await request(
      service,
      `${authorize.pathname}${authorize.search}`,
      {},
      flow.cookies
    );
    expect(response.status).toBe(303);
    const interaction = new URL(response.headers.get("Location")!, ISSUER);
    expect(interaction.pathname).toBe("/oauth/callback");
    expect(interaction.searchParams.has("begin")).toBe(true);
    expect(
      service.state.db.prepare("SELECT COUNT(*) AS count FROM dcr_clients").get()
    ).toMatchObject({ count: 1 });
  });

  it("completes a different account's sign-in from the same browser", async () => {
    const service = await start();
    const first = await oauthFlow(service, "mcp:read", "read");
    expect(first.cookies).toContain("__Host-wg_session=");

    // Same browser, so the first account's provider session cookie is sent.
    const pending = await startAuthorization(
      service,
      "mcp:read",
      "second-account-state",
      LOOPBACK_REDIRECT,
      first.cookies
    );
    expect(pending.cookies).toContain("__Host-wg_session=");
    const originFetch = service.config.fetch as ReturnType<typeof vi.fn>;
    originFetch.mockImplementationOnce(async () =>
      Response.json({
        api_key: `hcm_${"j".repeat(28)}`,
        connection: {
          id: 92,
          user_id: 43,
          project_id: 74,
          client_id: pending.clientId,
          client_name: "Claude Test",
          scope: "read",
        },
      })
    );
    const callback = await request(
      service,
      `/oauth/callback?state=${pending.state}&code=second-account-handoff`,
      {},
      pending.cookies
    );
    // Before the fix the provider answered 200 with a logout form posting to
    // the unrouted /session/end/confirm, so the client never got a code.
    expect(callback.status, await callback.clone().text()).toBe(303);
    const clientRedirect = new URL(callback.headers.get("Location")!);
    expect(clientRedirect.origin + clientRedirect.pathname).toBe(LOOPBACK_REDIRECT);
    expect(clientRedirect.searchParams.get("state")).toBe("second-account-state");

    const token = await request(service, "/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: pending.clientId,
        code: clientRedirect.searchParams.get("code")!,
        redirect_uri: LOOPBACK_REDIRECT,
        code_verifier: pending.verifier,
        resource: RESOURCE,
      }),
    });
    expect(token.status, await token.clone().text()).toBe(200);
    expect(
      logEntries(service, "oauth_complete").filter((entry) => entry.result === "ok")
    ).toHaveLength(2);
  });

  it("negotiates the modern protocol with a fresh JSON-only exchange", async () => {
    const service = await start();
    const flow = await oauthFlow(service, "mcp:read", "read");
    const response = await request(service, "/mcp", {
      method: "POST",
      headers: {
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${flow.accessToken}`,
        "Content-Type": "application/json",
        "MCP-Method": "tools/list",
        "MCP-Protocol-Version": "2026-07-28",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 9,
        method: "tools/list",
        params: {
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientCapabilities": {},
            "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" },
          },
        },
      }),
    });
    expect(response.status, await response.clone().text()).toBe(200);
    expect(response.headers.get("Content-Type")).toContain("application/json");
    expect(await response.text()).not.toContain("text/event-stream");
  });

  it("negotiates server/discover with the pinned v2 HTTP client", async () => {
    const service = await start();
    const flow = await oauthFlow(service, "mcp:read", "read");
    const client = new Client(
      { name: "watchgoose-server-test", version: "0.1.0" },
      { versionNegotiation: { mode: { pin: "2026-07-28" } } }
    );
    const transport = new StreamableHTTPClientTransport(new URL(`${service.base}/mcp`), {
      authProvider: { token: async () => flow.accessToken },
      requestInit: {
        headers: {
          "X-Forwarded-Host": "mcp.watchgoose.com",
          "X-Forwarded-Proto": "https",
        },
      },
    });
    try {
      await client.connect(transport);
      expect(client.getDiscoverResult()).toBeDefined();
      expect(client.getInstructions()).toContain("get_health_summary");
      expect((await client.listTools()).tools).toHaveLength(5);
      expect((await client.listPrompts()).prompts).toHaveLength(4);
      const result = await client.callTool({ name: "list_checks", arguments: { limit: 1 } });
      expect(result.isError).not.toBe(true);
      const text = result.content[0]?.type === "text" ? result.content[0].text : "";
      expect(result.structuredContent).toEqual(JSON.parse(text));
      expect(JSON.stringify(result.structuredContent)).toBe(text);
      expect(logEntries(service, "mcp_stage").map((entry) => entry.stage)).toEqual([
        "server/discover",
        "tools/list",
        "tools/call",
      ]);
    } finally {
      await client.close();
    }
  });

  it("links authenticated stages to grants without logging RPC input or counting API calls as tools", async () => {
    const service = await start();
    const reader = await oauthFlow(service);
    const writer = await oauthFlow(service, "mcp:read mcp:write", "read+write");
    const refreshed = await refreshWith(service, reader.clientId, reader.refreshToken!);
    expect(refreshed.status).toBe(200);
    const { access_token: renewed } = (await refreshed.json()) as { access_token: string };
    const grants = logEntries(service, "oauth_grant_issued").map((entry) => entry.grant_ref);
    expect(grants).toHaveLength(2);
    expect(grants[0]).not.toBe(grants[1]);
    const post = (token: string, body: string) =>
      request(service, "/mcp", {
        method: "POST",
        headers: {
          Accept: "application/json, text/event-stream",
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body,
      });
    const rpc = (method: string, params: object = {}) =>
      JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
    await post("bad-token", toolListBody());
    expect(logEntries(service, "mcp_stage")).toHaveLength(0);
    await post(
      reader.accessToken,
      rpc("initialize", {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "lab", version: "1" },
      })
    );
    await post(renewed, toolListBody());
    await post(
      reader.accessToken,
      rpc("tools/call", { name: "create_check", arguments: { name: "PRIVATE-ARGUMENT" } })
    );
    await post(reader.accessToken, rpc("tools/call", { name: "PRIVATE-TOOL" }));
    await post(reader.accessToken, rpc("PRIVATE-METHOD"));
    await post(reader.accessToken, "PRIVATE-BAD-JSON");
    await post(reader.accessToken, rpc("resources/subscribe"));
    const origin = vi.mocked(service.config.fetch);
    origin.mockClear();
    origin
      .mockImplementationOnce(makeOriginFetch())
      .mockResolvedValueOnce(Response.json({ channels: [] }));
    const summary = await post(
      writer.accessToken,
      rpc("tools/call", { name: "get_health_summary", arguments: {} })
    );
    expect(origin).toHaveBeenCalledTimes(2);
    expect(await summary.json()).toMatchObject({
      result: { structuredContent: { summary: { total: 1 } } },
    });
    const events = logEntries(service, "mcp_stage");
    for (const event of events) {
      expect(event.client_family).toBe("claude");
      expect(event.access).toBe(event.grant_ref === grants[1] ? "read-write" : "read-only");
      expect(JSON.stringify(event)).not.toContain("Claude Test");
    }
    expect(events.map((e) => [e.stage, e.outcome, e.grant_ref])).toEqual([
      ["initialize", "http_ok", grants[0]],
      ["tools/list", "http_ok", grants[0]],
      ["tools/call", "no_api_dispatch", grants[0]],
      ["tools/call", "no_api_dispatch", grants[0]],
      ["request", "invalid_json", grants[0]],
      ["request", "unsupported", grants[0]],
      ["tools/call", "api_attempted", grants[1]],
    ]);
    expect(service.logs.join("\n")).not.toContain("PRIVATE-");
    expect(service.logs.join("\n")).not.toContain(reader.accessToken);
  });

  it("keeps legacy tool text and structured output identical", async () => {
    const service = await start();
    const flow = await oauthFlow(service, "mcp:read", "read");
    const response = await request(service, "/mcp", {
      method: "POST",
      headers: {
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${flow.accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "list_checks", arguments: { limit: 1 } },
      }),
    });
    const body = (await response.json()) as {
      result: { content: Array<{ type: string; text?: string }>; structuredContent: unknown };
    };
    const text = body.result.content[0]?.text ?? "";

    expect(response.status).toBe(200);
    expect(body.result.structuredContent).toEqual(JSON.parse(text));
    expect(JSON.stringify(body.result.structuredContent)).toBe(text);
  });

  it("does not disclose request, credential, or origin sentinels", async () => {
    const service = await start();
    const spies = ["log", "info", "warn", "error"].map((method) =>
      vi.spyOn(console, method as "log").mockImplementation(() => undefined)
    );
    const flow = await oauthFlow(service);
    const response = await request(service, "/mcp", {
      method: "POST",
      headers: {
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${flow.accessToken}`,
        Cookie: "session=cookie-secret",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "list_checks", arguments: { slug: "payload-secret" } },
      }),
    });
    const text = await response.text();
    const errorResponse = await request(service, "/mcp", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${"bearer-error-sentinel".padEnd(40, "x")}`,
        Cookie: "session=error-cookie-sentinel",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ tool_payload: "error-payload-sentinel" }),
    });
    const errorText = await errorResponse.text();
    const logs = spies
      .flatMap((spy) => spy.mock.calls)
      .flat()
      .join(" ");
    expect(logs).toBe("");
    const structured = service.logs.join("\n");
    expect(structured).toContain('"event":"mcp_auth_rejected"');
    for (const sentinel of [
      API_KEY,
      flow.accessToken,
      flow.refreshToken!,
      UUID,
      CHANNEL_UUID,
      "cookie-secret",
      "payload-secret",
      "remote-secret",
      "ua-secret",
      "rid-secret",
      "body-secret",
      "single-use-handoff",
      "bearer-error-sentinel",
      "error-cookie-sentinel",
      "error-payload-sentinel",
    ]) {
      expect(text).not.toContain(sentinel);
      expect(errorText).not.toContain(sentinel);
      expect(logs).not.toContain(sentinel);
      expect(structured).not.toContain(sentinel);
    }
  });

  it("turns the same origin 401 into OAuth 401 and invalidates the local grant", async () => {
    const fetchFn = makeOriginFetch();
    const service = await start(fetchFn);
    const flow = await oauthFlow(service);
    (fetchFn as ReturnType<typeof vi.fn>).mockImplementationOnce(async () =>
      Response.json({ error: API_KEY }, { status: 401 })
    );
    const call = () =>
      request(service, "/mcp", {
        method: "POST",
        headers: {
          Accept: "application/json, text/event-stream",
          Authorization: `Bearer ${flow.accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "list_checks", arguments: {} },
        }),
      });
    const first = await call();
    expect(first.status).toBe(401);
    expect(first.headers.get("WWW-Authenticate")).toContain('error="invalid_token"');
    expect(await first.text()).not.toContain(API_KEY);
    expect((await call()).status).toBe(401);
  });

  it("sends the request id to the Watchgoose app as X-Correlation-ID", async () => {
    const fetchFn = makeOriginFetch();
    const service = await start(fetchFn);
    service.headers = { "X-Request-ID": "corr-test-1" };
    const flow = await oauthFlow(service);
    await request(service, "/mcp", {
      method: "POST",
      headers: {
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${flow.accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "list_checks", arguments: {} },
      }),
    });
    const calls = (fetchFn as ReturnType<typeof vi.fn>).mock.calls as [
      RequestInfo | URL,
      RequestInit | undefined,
    ][];
    const sent = calls.map(([input, init]) => ({
      path: new URL(input instanceof Request ? input.url : input).pathname,
      correlation: new Headers(init?.headers).get("X-Correlation-ID"),
    }));
    expect(sent).toContainEqual({ path: "/mcp/handoff/exchange/", correlation: "corr-test-1" });
    expect(sent).toContainEqual({ path: "/api/v3/checks/", correlation: "corr-test-1" });
  });

  it("logs failed tool calls with the API status and no response detail", async () => {
    const fetchFn = makeOriginFetch();
    const service = await start(fetchFn);
    const flow = await oauthFlow(service);
    (fetchFn as ReturnType<typeof vi.fn>).mockImplementationOnce(async () =>
      Response.json({ error: "detail-secret" }, { status: 503 })
    );
    const response = await request(service, "/mcp", {
      method: "POST",
      headers: {
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${flow.accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "list_checks", arguments: {} },
      }),
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('"isError":true');
    const failures = service.logs
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((entry) => entry.event === "mcp_tool_failed");
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({ level: "warn", api_status: 503 });
    expect(service.logs.join("\n")).not.toContain("detail-secret");
    expect(service.logs.join("\n")).not.toContain(API_KEY);
  });

  it("rejects missing PKCE, wrong audience, callback replay, and unsupported MCP modes", async () => {
    const service = await start();
    const register = await request(service, "/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Claude Test",
        redirect_uris: ["https://client.example/callback"],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code"],
        response_types: ["code"],
      }),
    });
    const clientId = ((await register.json()) as { client_id: string }).client_id;
    for (const query of [
      new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: "https://client.example/callback",
        scope: "mcp:read",
        resource: RESOURCE,
      }),
      new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: "https://client.example/callback",
        scope: "mcp:read",
        resource: `${ISSUER}/other`,
        code_challenge: "a".repeat(43),
        code_challenge_method: "S256",
      }),
    ]) {
      const response = await request(service, `/authorize?${query}`);
      expect([302, 303, 400]).toContain(response.status);
      expect(response.headers.get("Location") ?? "").not.toContain("watchgoose.com/mcp/connect");
    }
    const unauthorized = await request(service, "/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: toolListBody(),
    });
    expect(unauthorized.status).toBe(401);
    expect(unauthorized.headers.get("WWW-Authenticate")).toContain(
      `${ISSUER}/.well-known/oauth-protected-resource/mcp`
    );
  });
});

describe("connection deadline, expiry pages and logs", () => {
  const T0 = new Date("2026-01-01T00:00:00Z");
  const t0 = Math.floor(T0.getTime() / 1000);

  function handoffCalls(service: RunningService): number {
    return (service.config.fetch as ReturnType<typeof vi.fn>).mock.calls.filter(([input]) =>
      String(input instanceof Request ? input.url : input).includes("/mcp/handoff/exchange/")
    ).length;
  }

  async function expectExpiryPage(response: Response): Promise<string> {
    expect(response.status).toBe(400);
    expect(response.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Location")).toBeNull();
    const html = await response.text();
    expect(html).toContain("<title>This connection request has expired</title>");
    expect(html).toContain("already used");
    expect(html).toContain("start connecting Watchgoose again");
    expect(html).toContain('href="https://watchgoose.com/docs/mcp/"');
    expect(html).not.toMatch(/https?:\/\/(?!watchgoose\.com\/docs\/mcp\/)/);
    return html;
  }

  it("sends Django the absolute deadline of the pending authorization", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: T0 });
    const service = await start();
    const pending = await startAuthorization(service);
    expect(TRANSIENT_TTL).toBe(30 * 60);
    expect(pending.consent.searchParams.get("expires_at")).toBe(String(t0 + TRANSIENT_TTL));
    expect(logEntries(service, "oauth_interaction_started")).toEqual([
      expect.objectContaining({
        level: "info",
        client_name: "Claude Test",
        expires_at: t0 + TRANSIENT_TTL,
        interaction_ref: expect.stringMatching(/^[0-9a-f]{12}$/),
      }),
    ]);
    expect(logEntries(service, "oauth_begin")).toEqual([
      expect.objectContaining({ result: "ok", expires_at: t0 + TRANSIENT_TTL }),
    ]);
  });

  it("completes an authorization approved 11 minutes after it started", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: T0 });
    const service = await start();
    const flow = await oauthFlow(
      service,
      "mcp:read offline_access",
      "read",
      undefined,
      "client-state",
      () => vi.setSystemTime((t0 + 11 * 60) * 1000)
    );
    expect(flow.refreshToken).toBeTypeOf("string");
    const tools = await request(service, "/mcp", {
      method: "POST",
      headers: {
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${flow.accessToken}`,
        "Content-Type": "application/json",
      },
      body: toolListBody(),
    });
    expect(tools.status).toBe(200);
    const [completed] = logEntries(service, "oauth_complete");
    expect(completed).toMatchObject({ result: "ok", duration_s: 660, client_name: "Claude Test" });
    expect(logEntries(service, "oauth_grant_issued")).toEqual([
      expect.objectContaining({
        refresh_token_issued: true,
        client_name: "Claude Test",
        flow_duration_s: 660,
        grant_ref: completed!.grant_ref,
      }),
    ]);
  });

  it("shows the expiry page after 30 minutes and never exchanges the handoff", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: T0 });
    const service = await start();
    const pending = await startAuthorization(service);
    vi.setSystemTime((t0 + TRANSIENT_TTL) * 1000);

    await expectExpiryPage(await request(service, pending.beginPath, {}, pending.cookies));
    await expectExpiryPage(
      await request(
        service,
        `/oauth/callback?state=${pending.state}&code=late-handoff`,
        {},
        pending.cookies
      )
    );
    expect(handoffCalls(service)).toBe(0);
    expect(logEntries(service, "oauth_begin").at(-1)).toMatchObject({
      result: "expired",
      reason: "pending_missing",
    });
    expect(logEntries(service, "oauth_complete")).toEqual([
      expect.objectContaining({ level: "info", result: "expired", reason: "pending_missing" }),
    ]);
  });

  it("answers a callback without state with the expiry page", async () => {
    const service = await start();
    await expectExpiryPage(await request(service, "/oauth/callback?code=orphan"));
    expect(handoffCalls(service)).toBe(0);
    expect(logEntries(service, "oauth_complete")).toEqual([
      expect.objectContaining({ result: "expired", reason: "missing_state" }),
    ]);
  });

  it("answers a mismatched interaction with the connection failed page", async () => {
    const service = await start();
    const first = await startAuthorization(service);
    const second = await startAuthorization(service, "mcp:read", "other-state");
    const response = await request(service, first.beginPath, {}, second.cookies);
    expect(response.status).toBe(500);
    expect(response.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Location")).toBeNull();
    const html = await response.text();
    expect(html).toContain("<title>Connection failed</title>");
    expect(html).toContain("nothing was connected");
    expect(logEntries(service, "oauth_begin").at(-1)).toMatchObject({
      level: "error",
      result: "error",
      reason: "binding_mismatch",
    });
  });

  it("logs each MCP authentication rejection reason", async () => {
    const fetchFn = makeOriginFetch();
    const service = await start(fetchFn);
    const call = (headers: Record<string, string>) =>
      request(service, "/mcp", {
        method: "POST",
        headers: {
          Accept: "application/json, text/event-stream",
          "Content-Type": "application/json",
          "User-Agent": "Probe-Client/2.1 (test)",
          ...headers,
        },
        body: toolListBody(),
      });
    const rejection = () => logEntries(service, "mcp_auth_rejected").at(-1);

    expect((await call({})).status).toBe(401);
    expect(rejection()).toMatchObject({
      level: "info",
      reason: "no_token",
      client_family: "Probe-Client/2.1",
    });
    expect((await call({ Authorization: "Basic dXNlcjpwYXNz" })).status).toBe(401);
    expect(rejection()).toMatchObject({ level: "warn", reason: "malformed" });
    expect((await call({ Authorization: `Bearer ${"u".repeat(43)}` })).status).toBe(401);
    expect(rejection()).toMatchObject({ reason: "unknown_or_expired_token" });

    const flow = await oauthFlow(service);
    const accessTokens = service.state.adapter("AccessToken");
    const original = (await accessTokens.find(flow.accessToken))!;
    await accessTokens.upsert(flow.accessToken, { ...original, scope: "offline_access" }, 3600);
    expect((await call({ Authorization: `Bearer ${flow.accessToken}` })).status).toBe(403);
    expect(rejection()).toMatchObject({
      reason: "insufficient_scope",
      client_name: "Claude Test",
      grant_ref: expect.stringMatching(/^[0-9a-f]{12}$/),
    });
    await accessTokens.upsert(flow.accessToken, original, 3600);

    service.state.db
      .prepare("UPDATE refresh_grants SET expires_at=1 WHERE model='Credential'")
      .run();
    expect((await call({ Authorization: `Bearer ${flow.accessToken}` })).status).toBe(401);
    expect(rejection()).toMatchObject({ reason: "no_credential", client_name: "Claude Test" });

    const second = await oauthFlow(service);
    (fetchFn as ReturnType<typeof vi.fn>).mockImplementationOnce(async () =>
      Response.json({ error: "unauthorized" }, { status: 401 })
    );
    const origin = await request(service, "/mcp", {
      method: "POST",
      headers: {
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${second.accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "list_checks", arguments: {} },
      }),
    });
    expect(origin.status).toBe(401);
    expect(rejection()).toMatchObject({
      reason: "origin_unauthorized",
      client_name: "Claude Test",
    });
    expect(logEntries(service, "mcp_auth_rejected").map((entry) => entry.reason)).toEqual([
      "no_token",
      "malformed",
      "unknown_or_expired_token",
      "insufficient_scope",
      "no_credential",
      "origin_unauthorized",
    ]);
  });

  it("writes one http_request line per request and accepts only safe request ids", async () => {
    const service = await start();
    for (const requestId of ["req-123-ABC", "bad id!", "x".repeat(65), "caf\u00e9"]) {
      const response = await request(service, "/healthz", {
        headers: { "X-Request-ID": requestId, "User-Agent": "curl/8.7.1" },
      });
      expect(response.status).toBe(200);
    }
    await request(service, "/.well-known/oauth-authorization-server");
    await new Promise((resolve) => setImmediate(resolve));
    const lines = logEntries(service, "http_request");
    expect(lines.map((line) => line.route)).toEqual([
      "health",
      "health",
      "health",
      "health",
      "oauth_discovery",
    ]);
    expect(lines[0]).toMatchObject({
      level: "info",
      method: "GET",
      status: 200,
      client_family: "curl/8.7.1",
      request_id: "req-123-ABC",
    });
    expect(lines[0]!.duration_ms).toBeTypeOf("number");
    expect(new Date(lines[0]!.ts as string).toISOString()).toBe(lines[0]!.ts);
    for (const line of lines.slice(1)) expect(line).not.toHaveProperty("request_id");
    expect(logEntries(service, "server_started")).toEqual([
      expect.objectContaining({
        transient_ttl_s: TRANSIENT_TTL,
        authorization_code_ttl_s: 60,
        callback_host: "mcp.watchgoose.com",
        connect_host: "watchgoose.com",
        version: expect.stringMatching(/^\d+\.\d+\.\d+$/),
      }),
    ]);
  });

  it("never logs tokens, codes, state, secrets, cookies, emails or addresses", async () => {
    const service = await start();
    const email = "owner.sentinel@example.com";
    service.headers = {
      "User-Agent": `Claude-User/1.0 (+${email})`,
      "X-Forwarded-For": "203.0.113.77",
      "X-Request-ID": "flow-redaction-1",
    };
    const flow = await oauthFlow(
      service,
      "mcp:read offline_access",
      "read",
      undefined,
      `state-${email}`
    );
    const refreshed = await refreshWith(service, flow.clientId, flow.refreshToken!);
    expect(refreshed.status).toBe(200);
    const rotated = (await refreshed.json()) as { access_token: string; refresh_token: string };
    const mcp = await request(service, "/mcp", {
      method: "POST",
      headers: {
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${rotated.access_token}`,
        "Content-Type": "application/json",
      },
      body: toolListBody(),
    });
    expect(mcp.status).toBe(200);
    const rejected = await request(service, "/mcp", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${"leaked-bearer-sentinel".padEnd(40, "z")}`,
        "Content-Type": "application/json",
      },
      body: toolListBody(),
    });
    expect(rejected.status).toBe(401);
    await new Promise((resolve) => setImmediate(resolve));

    const output = service.logs.join("\n");
    for (const line of service.logs) {
      const entry = JSON.parse(line) as LogLine;
      expect(entry.ts).toBeTypeOf("string");
      expect(entry.event).toBeTypeOf("string");
      expect(["info", "warn", "error"]).toContain(entry.level);
    }
    for (const event of [
      "server_started",
      "oauth_interaction_started",
      "oauth_begin",
      "oauth_complete",
      "oauth_grant_issued",
      "oidc_refresh_token_consumed",
      "mcp_auth_rejected",
      "http_request",
    ]) {
      expect(output).toContain(`"event":"${event}"`);
    }
    expect(output).toContain('"request_id":"flow-redaction-1"');
    const cookieValues = flow.cookies.split("; ").map((pair) => pair.slice(pair.indexOf("=") + 1));
    for (const secret of [
      flow.accessToken,
      flow.refreshToken!,
      rotated.access_token,
      rotated.refresh_token,
      flow.authorizationCode,
      flow.callbackState,
      flow.codeChallenge,
      flow.clientId,
      ...cookieValues.filter((value) => value.length >= 8),
      "single-use-handoff",
      API_KEY,
      "w".repeat(32),
      "m".repeat(32),
      email,
      "sentinel@",
      "203.0.113.77",
      "leaked-bearer-sentinel",
      "Bearer",
      "client-state",
      "redirect_uri",
      "127.0.0.1",
    ]) {
      expect(output, secret).not.toContain(secret);
    }
  });
});
