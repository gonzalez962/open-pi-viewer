import type { IncomingMessage, ServerResponse } from 'node:http';
import type { EventEmitter } from 'node:events';
import { handleIpcCommand, addSseClient, removeSseClient } from './web-ipc-bridge';
import { createOAuthAccess } from './bridge/oauth-access';
import {
  DETAIL_ERROR, GITHUB_ISSUE_WRITE_SESSION_ERROR, GithubIssueWriteSessionError, isGithubIssueLabelCatalogRequest, isGithubIssueWriteCommand, PRIVATE_ISSUE_DETAIL,
} from './bridge/github-issues';
import { TLSSocket } from 'node:tls';
import { oauthManager } from './bridge/oauth';
import { createWebAuth, validateSameOrigin, type WebAuthConfig } from './bridge/web-auth';
import { openDownloadWorkspaceFile } from './bridge/paths';
import fs from 'node:fs';
import { createWebPush, resolveWebPushConfig, type WebPushConfig } from './bridge/web-push';
import { addPushNotificationHook } from './bridge/rpc';
import { isTerminalCommand, handleTerminalIpcCommand, validateTerminalAccess, getTerminalManager } from './terminal';
import { manageDocker, DockerRequestError, type DockerRunner } from './bridge/docker';
import { createGithubCloneJobs, isGithubCloneJobCommand, type BackgroundGithubClone } from './bridge/github-clone-jobs';

export type Middleware = (req: IncomingMessage, res: ServerResponse, next: (error?: unknown) => void) => void | Promise<void>;
export interface MiddlewareApp {
  use(handler: Middleware): void;
  use(route: string, handler: Middleware): void;
}

function hasGithubIssueOrigin(req: IncomingMessage, secureCookie: boolean): boolean {
  const source = req.headers.origin || req.headers.referer;
  if (!source || !validateSameOrigin(req)) return false;
  // Use the actual socket or the explicit HTTPS reverse proxy setting, not forwarded headers.
  const protocol = req.socket instanceof TLSSocket || secureCookie ? 'https:' : 'http:';
  return new URL(source).protocol === protocol;
}

export function installWebApi(app: MiddlewareApp, server: EventEmitter | null, authConfig: WebAuthConfig, pushConfig: WebPushConfig = resolveWebPushConfig(), options: {
  dockerRunner?: DockerRunner;
  backgroundGithubClone?: BackgroundGithubClone;
} = {}) {
  const webAuth = createWebAuth(authConfig);
  const githubCloneJobs = createGithubCloneJobs(options.backgroundGithubClone);
  // Auth-disabled installations have a single shared server perimeter, not individual viewers.
  const sharedCloneJobOwner = Symbol('auth-disabled clone jobs');
  const secureCookie = authConfig.secureCookie ?? (process.env.PI_VIEWER_AUTH_SECURE_COOKIE === 'true');
  const oauthAccess = createOAuthAccess();
  const activeWebAuthSseClients = new Map<string, Set<ServerResponse>>();

  const isOwnerConnected = (owner: string): boolean => {
    if (!owner) return false;
    if (!webPush.isOwnerAuthorized(owner)) {
      activeWebAuthSseClients.delete(owner);
      return false;
    }
    const clients = activeWebAuthSseClients.get(owner);
    if (!clients || clients.size === 0) return false;
    for (const clientRes of [...clients]) {
      if (clientRes.writableEnded || clientRes.destroyed) {
        clients.delete(clientRes);
      }
    }
    if (clients.size === 0) {
      activeWebAuthSseClients.delete(owner);
      return false;
    }
    return true;
  };

  const webPush = createWebPush({
    webAuth,
    config: pushConfig,
    isOwnerConnected,
  });

  const unsubscribePush = addPushNotificationHook((event) => {
    void webPush.dispatchPushEvent(event);
  });

  server?.once("close", () => {
    githubCloneJobs.dispose();
    unsubscribePush();
    activeWebAuthSseClients.clear();
    webPush.dispose();
    webAuth.dispose();
    void oauthManager.dispose();
    getTerminalManager().dispose();
  });

  // Web authentication middleware must be wired BEFORE all API routes
  app.use(webAuth.middleware);

  app.use("/api/docker", (req, res) => {
    const reply = (status: number, body: unknown) => {
      if (res.writableEnded) return;
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    const owner = webAuth.authenticate(req);
    const authorized = () => !webAuth.isEnabled() || (owner !== null && webAuth.validateOwnerLease(owner));
    if (!authorized()) { reply(401, { error: 'Web login session required' }); return; }
    if (!validateSameOrigin(req)) { reply(403, { error: 'Origin validation failed' }); return; }
    if (req.method !== 'POST' || !req.headers['content-type']?.toLowerCase().startsWith('application/json')) {
      reply(405, { error: 'JSON POST required' }); return;
    }
    let body = '';
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > 2 * 1024 * 1024) { tooLarge = true; reply(413, { error: 'Request body too large' }); return; }
      if (!tooLarge) body += chunk.toString('utf8');
    });
    req.on('end', async () => {
      if (tooLarge) return;
      let input: unknown;
      try { input = JSON.parse(body); } catch { reply(400, { error: 'Invalid JSON request body' }); return; }
      const streaming = (input as any)?.action === 'updateImage';
      let dropped = false;
      const sendEvent = (event: unknown, terminal = false) => {
        if (!authorized() || res.destroyed || res.writableEnded) return;
        if (!res.headersSent) res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store' });
        if (res.writableLength > 256 * 1024) { dropped = true; if (!terminal) return; }
        if (terminal && dropped && res.writableLength <= 256 * 1024) res.write(JSON.stringify({ type: 'truncated' }) + '\n');
        const line = JSON.stringify(event) + '\n';
        if (Buffer.byteLength(line) > 256 * 1024 || res.writableLength + Buffer.byteLength(line) > 512 * 1024) { dropped = true; return; }
        res.write(line);
      };
      try {
        const result = await manageDocker(input, options.dockerRunner, authorized, streaming ? sendEvent : undefined);
        if (!authorized()) { if (res.headersSent) res.end(); else reply(401, { error: 'Web login session required' }); return; }
        if (streaming) { sendEvent({ type: 'result', ok: true }, true); res.end(); }
        else reply(200, result);
      } catch (error) {
        if (!authorized()) { if (res.headersSent) res.end(); else reply(401, { error: 'Web login session required' }); return; }
        const message = error instanceof Error ? error.message : 'Docker command failed';
        if (res.headersSent) { sendEvent({ type: 'result', ok: false, error: message }, true); res.end(); }
        else reply(error instanceof DockerRequestError ? 400 : 502, { error: message });
      }
    });
  });

  app.use("/api/download/availability", (req, res) => {
    if (req.method !== 'POST' || !req.headers['content-type']?.startsWith('application/json')) {
      res.writeHead(405); res.end(); return;
    }
    if ((!req.headers.origin && !req.headers.referer) || !validateSameOrigin(req)) {
      res.writeHead(403); res.end('Origin validation failed'); return;
    }
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (Buffer.byteLength(body) > 16384) { res.writeHead(413); res.end(); req.destroy(); }
    });
    req.on('end', () => {
      if (res.writableEnded) return;
      try {
        const file = openDownloadWorkspaceFile({ payload: JSON.parse(body) });
        fs.closeSync(file.fd);
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ available: true }));
      } catch (error: any) {
        res.writeHead(400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ error: error?.message || 'Download failed' }));
      }
    });
  });

  app.use("/api/download", (req, res) => {
    if (req.method !== 'POST' || !req.headers['content-type']?.startsWith('application/json')) {
      res.writeHead(405); res.end(); return;
    }
    // Unlike the general middleware, do not accept Sec-Fetch-Site alone here.
    if ((!req.headers.origin && !req.headers.referer) || !validateSameOrigin(req)) {
      res.writeHead(403); res.end('Origin validation failed'); return;
    }
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (Buffer.byteLength(body) > 16384) { res.writeHead(413); res.end(); req.destroy(); }
    });
    req.on('end', () => {
      if (res.writableEnded) return;
      try {
        const file = openDownloadWorkspaceFile({ payload: JSON.parse(body) });
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(file.name).replace(/['()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        const stream = fs.createReadStream('', { fd: file.fd, autoClose: true });
        res.on('close', () => stream.destroy());
        stream.on('error', () => res.destroy());
        stream.pipe(res);
      } catch (error: any) {
        res.writeHead(400, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ error: error?.message || 'Download failed' }));
      }
    });
  });

  app.use("/api/push/config", (req, res) => {
    void webPush.handleConfig(req, res);
  });

  app.use("/api/push/subscriptions", (req, res) => {
    void webPush.handleSubscriptions(req, res);
  });

  app.use("/api/oauth/authorize", (req, res) => {
    if (req.method !== "POST" || !req.headers["content-type"]?.startsWith("application/json")) {
      res.statusCode = 405;
      res.end(JSON.stringify({ error: "JSON POST required" }));
      return;
    }
    let body = "";
    let tooLarge = false;
    req.on("data", (chunk) => {
      if (tooLarge) return;
      body += chunk;
      if (Buffer.byteLength(body) > 8192) {
        tooLarge = true;
        res.statusCode = 413;
        res.end(JSON.stringify({ error: "Authorization request too large" }));
      }
    });
    req.on("end", async () => {
      if (tooLarge) return;
      const result = await oauthAccess.authorize(req, res, body);
      res.statusCode = result.status;
      res.setHeader("Content-Type", "application/json");
      res.setHeader("Cache-Control", "no-store");
      res.end(JSON.stringify(result.ok ? { ok: true, expiresAt: result.expiresAt } : { error: result.error }));
    });
  });
  app.use("/api/events", (req, res) => {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      "Connection": "keep-alive",
    });
    res.write("data: {}\n\n");
    const owner = oauthAccess.authenticate(req) ?? undefined;
    addSseClient(res, owner, () => Boolean(owner && oauthAccess.validateOwnerLease(owner)));

    const webAuthOwner = webPush.getRequestOwner(req);
    if (webAuthOwner) {
      let clients = activeWebAuthSseClients.get(webAuthOwner);
      if (!clients) {
        clients = new Set<ServerResponse>();
        activeWebAuthSseClients.set(webAuthOwner, clients);
      }
      clients.add(res);
    }

    let cleanedUp = false;
    const cleanup = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      removeSseClient(res);
      if (webAuthOwner) {
        const clients = activeWebAuthSseClients.get(webAuthOwner);
        if (clients) {
          clients.delete(res);
          if (clients.size === 0) {
            activeWebAuthSseClients.delete(webAuthOwner);
          }
        }
      }
    };

    req.on("close", cleanup);
    res.on("close", cleanup);
  });

  app.use("/api/engram-daemon", async (req, res) => {
    try {
      const queryOrPath = req.url || "";
      if (queryOrPath !== "" && !queryOrPath.startsWith("/") && !queryOrPath.startsWith("?")) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Bad Request: invalid path" }));
        return;
      }

      let decoded = queryOrPath;
      try {
        decoded = decodeURIComponent(queryOrPath);
      } catch {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Bad Request: malformed URL encoding" }));
        return;
      }

      const FORBIDDEN_PATTERN = /[@\\]|\.\.|[\x00-\x1F\x7F]/;
      if (FORBIDDEN_PATTERN.test(queryOrPath) || FORBIDDEN_PATTERN.test(decoded)) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Bad Request: forbidden characters in path" }));
        return;
      }

      const daemonUrl = `http://127.0.0.1:7437${queryOrPath}`;
      const parsedUrl = new URL(daemonUrl);
      if (parsedUrl.origin !== "http://127.0.0.1:7437") {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Bad Request: invalid target" }));
        return;
      }

      const proxyRes = await fetch(daemonUrl, {
        method: req.method || "GET",
      });
      res.writeHead(proxyRes.status, {
        "Content-Type": "application/json",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      });
      const text = await proxyRes.text();
      res.end(text);
    } catch (err: any) {
      res.writeHead(502, {
        "Content-Type": "application/json",
      });
      res.end(JSON.stringify({ error: "Engram daemon unreachable", details: String(err) }));
    }
  });

  app.use("/api/ipc", async (req, res) => {
    if (req.method !== "POST") {
      res.statusCode = 405;
      res.end(JSON.stringify({ error: "Method not allowed" }));
      return;
    }

    // Capture the Viewer identity before reading untrusted IPC data, separately from provider OAuth.
    const authEnabled = webAuth.isEnabled();
    const owner = authEnabled ? webAuth.authenticate(req) : null;
    // Recheck the original request cookie: the owner may still exist after a token rotation.
    const hasLiveViewerSession = owner !== null ? () => webAuth.authenticate(req) === owner : undefined;
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });

    req.on("end", async () => {
      let githubIssueWrite = false;
      try {
        const { cmd, args } = JSON.parse(body || "{}");
        if (isGithubCloneJobCommand(cmd)) {
          res.setHeader('Content-Type', 'application/json');
          res.setHeader('Cache-Control', 'no-store');
          const viewerOwner = authEnabled ? (hasLiveViewerSession?.() ? owner : null) : sharedCloneJobOwner;
          if (!validateSameOrigin(req)) {
            res.statusCode = 403;
            res.end(JSON.stringify({ error: 'Origin validation failed: access denied' }));
          } else if (!viewerOwner) {
            res.statusCode = 401;
            res.end(JSON.stringify({ error: 'Unauthorized: Web login session required' }));
          } else {
            const result = await handleIpcCommand(cmd, args, { viewerOwner, githubCloneJobs });
            res.statusCode = 200;
            res.end(JSON.stringify({ result }));
          }
          return;
        }
        const githubIssueRead = cmd === "get_project_github_issue_detail" || cmd === "list_project_github_issue_comments";
        if (githubIssueRead) {
          res.setHeader("Cache-Control", "no-store");
        }
        githubIssueWrite = isGithubIssueWriteCommand(cmd) || isGithubIssueLabelCatalogRequest(cmd, args?.payload);
        const hasIssueOrigin = (githubIssueWrite || (githubIssueRead && !authEnabled)) &&
          hasGithubIssueOrigin(req, secureCookie);
        // Without Viewer auth, only these Issues commands may rely on the operator's perimeter.
        const canAccessProtectedIssue = githubIssueRead || githubIssueWrite
          ? (authEnabled ? hasLiveViewerSession : hasIssueOrigin ? () => true : undefined)
          : undefined;
        if (githubIssueWrite) {
          res.setHeader('Cache-Control', 'no-store');
          res.setHeader('Content-Type', 'application/json');
          const reject = (status: number, error: string) => {
            res.statusCode = status;
            res.end(JSON.stringify({ error }));
          };
          if (!hasIssueOrigin) {
            return reject(403, 'Origin validation failed: access denied');
          }
          if (!canAccessProtectedIssue?.()) {
            return reject(401, GITHUB_ISSUE_WRITE_SESSION_ERROR);
          }
        }
        if (isTerminalCommand(cmd)) {
          const terminalAccess = validateTerminalAccess(req, webAuth);
          if (!terminalAccess.ok) {
            res.statusCode = terminalAccess.status;
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify({ error: terminalAccess.error }));
            return;
          }
          const abortController = new AbortController();
          const onResClose = () => {
            if (!res.writableEnded) {
              abortController.abort();
            }
          };
          res.once("close", onResClose);
          try {
            const result = await handleTerminalIpcCommand(cmd, args, {
              owner: terminalAccess.owner,
              signal: abortController.signal,
            });
            res.removeListener("close", onResClose);
            if (!res.writableEnded) {
              res.setHeader("Content-Type", "application/json");
              res.statusCode = 200;
              res.end(JSON.stringify({ result }));
            }
          } catch (err: any) {
            res.removeListener("close", onResClose);
            if (!res.writableEnded) {
              res.setHeader("Content-Type", "application/json");
              const msg = err?.message || 'Terminal command failed';
              const isNotFound = /not found/i.test(msg);
              const isDenied = /access denied/i.test(msg);
              res.statusCode = isNotFound ? 404 : (isDenied ? 403 : 400);
              res.end(JSON.stringify({ error: msg }));
            }
          }
          return;
        }

        const access = oauthAccess.requireOAuthOwner(cmd, req);
        if (!access.ok) {
          res.setHeader("Content-Type", "application/json");
          res.statusCode = 200;
          res.end(JSON.stringify({ error: access.error }));
          return;
        }
        const result = await handleIpcCommand(cmd, args, {
          oauthOwner: access.owner,
          hasLivePrivateIssueSession: githubIssueRead ? canAccessProtectedIssue : undefined,
          hasLiveGithubIssueWriteSession: githubIssueWrite ? canAccessProtectedIssue : undefined,
        });
        if (githubIssueRead && result && typeof result === "object" &&
            PRIVATE_ISSUE_DETAIL in result && !canAccessProtectedIssue?.()) {
          throw new Error(DETAIL_ERROR);
        }
        res.setHeader("Content-Type", "application/json");
        res.statusCode = 200;
        res.end(JSON.stringify({ result }));
      } catch (err: any) {
        res.setHeader("Content-Type", "application/json");
        res.statusCode = githubIssueWrite && err instanceof GithubIssueWriteSessionError ? 401 : 200;
        res.end(JSON.stringify({ error: err?.message || String(err) }));
      }
    });
  });
}
