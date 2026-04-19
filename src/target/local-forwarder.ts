/**
 * Local loopback forwarder that stands in for Daytona's signed preview URL.
 *
 * OpenCode gets a stable `http://127.0.0.1:<port>` to talk to; this server
 * proxies to whatever URL the `SignedUrlCache` is currently serving, and
 * transparently refreshes the signature when upstream returns 401/403.
 */

import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { request as httpsRequest } from "node:https";
import { connect as netConnect } from "node:net";
import type { AddressInfo, Socket } from "node:net";
import { Buffer } from "node:buffer";
import { URL } from "node:url";
import { connect as tlsConnect } from "node:tls";
import type { SignedUrlCache } from "./signed-url-cache.js";

export interface LocalForwarderOptions {
  urlCache: SignedUrlCache;
  /** 0 = ephemeral port. */
  port?: number;
  /** Extra headers to inject on every proxied request. */
  extraHeaders?: Record<string, string>;
}

export class LocalForwarder {
  private server: Server;
  readonly url: string;

  private constructor(
    server: Server,
    url: string,
    private readonly opts: LocalForwarderOptions,
  ) {
    this.server = server;
    this.url = url;
  }

  static async start(opts: LocalForwarderOptions): Promise<LocalForwarder> {
    const server = createServer();
    const fwd = new LocalForwarder(server, "", opts);
    server.on("request", (req, res) => fwd.handleRequest(req, res));
    server.on("upgrade", (req, socket, head) => fwd.handleUpgrade(req, socket as Socket, head));
    await new Promise<void>((r) => server.listen(opts.port ?? 0, "127.0.0.1", r));
    const addr = server.address() as AddressInfo;
    (fwd as any).url = `http://127.0.0.1:${addr.port}`;
    return fwd;
  }

  async stop(): Promise<void> {
    await new Promise<void>((r) => this.server.close(() => r()));
  }

  // ── HTTP ────────────────────────────────────────────────────────

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await collectBody(req);
    const first = await this.tryHttpOnce(req, res, body, false);
    if (first.status === "sent") return;
    if (first.upstreamStatus && (first.upstreamStatus === 401 || first.upstreamStatus === 403)) {
      this.opts.urlCache.invalidate();
      const second = await this.tryHttpOnce(req, res, body, true);
      if (second.status === "sent") return;
      // If still bad, forward the response we got.
      first.commit?.();
      return;
    }
    first.commit?.();
  }

  private async tryHttpOnce(
    req: IncomingMessage,
    res: ServerResponse,
    body: Buffer,
    isRetry: boolean,
  ): Promise<{
    status: "sent" | "buffered";
    upstreamStatus?: number;
    commit?: () => void;
  }> {
    const upstream = new URL(await this.opts.urlCache.current());
    const target = new URL(req.url ?? "/", upstream);
    target.search = new URL(req.url ?? "/", "http://internal").search;

    const reqImpl = target.protocol === "https:" ? httpsRequest : httpRequest;
    const headers: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined) continue;
      if (k.toLowerCase() === "host") continue; // must not forward loopback host
      headers[k] = v as any;
    }
    if (this.opts.extraHeaders) Object.assign(headers, this.opts.extraHeaders);
    // Preserve the upstream hostname via Host.
    headers["host"] = target.host;

    const upstreamRes = await new Promise<IncomingMessage | null>((resolve, reject) => {
      const up = reqImpl(
        {
          method: req.method,
          protocol: target.protocol,
          hostname: target.hostname,
          port: target.port || (target.protocol === "https:" ? 443 : 80),
          path: target.pathname + target.search,
          headers,
        },
        (r) => resolve(r),
      );
      up.on("error", reject);
      if (body.length > 0) up.write(body);
      up.end();
    });

    if (!upstreamRes) {
      return { status: "buffered" };
    }

    const code = upstreamRes.statusCode ?? 502;
    // If first attempt and we got a retryable auth error, buffer the response
    // so we can retry before committing bytes to the client.
    if (!isRetry && (code === 401 || code === 403)) {
      const bufChunks: Buffer[] = [];
      upstreamRes.on("data", (c) => bufChunks.push(c));
      await new Promise<void>((r) => upstreamRes.on("end", () => r()));
      return {
        status: "buffered",
        upstreamStatus: code,
        commit: () => {
          res.writeHead(code, upstreamRes.headers as any);
          if (bufChunks.length > 0) res.write(Buffer.concat(bufChunks));
          res.end();
        },
      };
    }

    res.writeHead(code, upstreamRes.headers as any);
    upstreamRes.pipe(res);

    // Tear down upstream if downstream goes away (cancelled fetch, client
    // reload, etc.) — otherwise SSE / chunked streams keep the upstream
    // request open and block server shutdown.
    const teardown = () => {
      try {
        (upstreamRes as any).destroy?.();
      } catch {
        /* ignore */
      }
    };
    res.on("close", teardown);
    res.on("error", teardown);

    return { status: "sent" };
  }

  // ── WebSocket ───────────────────────────────────────────────────

  private async handleUpgrade(
    req: IncomingMessage,
    socket: Socket,
    head: Buffer,
  ): Promise<void> {
    try {
      const upstream = new URL(await this.opts.urlCache.current());
      const target = new URL(req.url ?? "/", upstream);
      target.search = new URL(req.url ?? "/", "http://internal").search;

      const port = target.port
        ? Number(target.port)
        : target.protocol === "https:" || target.protocol === "wss:"
          ? 443
          : 80;

      const tls = target.protocol === "https:" || target.protocol === "wss:";
      const upstreamSocket = tls
        ? tlsConnect({ host: target.hostname, port, servername: target.hostname })
        : netConnect({ host: target.hostname, port });

      // Build the raw HTTP upgrade request to forward.
      const reqLines: string[] = [
        `${req.method ?? "GET"} ${target.pathname}${target.search} HTTP/1.1`,
      ];
      for (const [k, v] of Object.entries(req.headers)) {
        if (v === undefined) continue;
        if (k.toLowerCase() === "host") continue;
        const vals = Array.isArray(v) ? v : [v];
        for (const val of vals) reqLines.push(`${k}: ${val}`);
      }
      reqLines.push(`host: ${target.host}`);
      reqLines.push("", "");
      const upgradePayload = reqLines.join("\r\n");

      upstreamSocket.on("connect", () => {
        upstreamSocket.write(upgradePayload);
        if (head && head.length > 0) upstreamSocket.write(head);
        upstreamSocket.pipe(socket);
        socket.pipe(upstreamSocket);
      });

      // TLS variant fires `secureConnect`, not `connect`, for the usable moment.
      upstreamSocket.on("secureConnect", () => {
        upstreamSocket.write(upgradePayload);
        if (head && head.length > 0) upstreamSocket.write(head);
        upstreamSocket.pipe(socket);
        socket.pipe(upstreamSocket);
      });

      const cleanup = () => {
        try {
          upstreamSocket.destroy();
        } catch {
          /* ignore */
        }
        try {
          socket.destroy();
        } catch {
          /* ignore */
        }
      };
      upstreamSocket.on("error", cleanup);
      socket.on("error", cleanup);
      upstreamSocket.on("close", cleanup);
      socket.on("close", cleanup);
    } catch {
      try {
        socket.destroy();
      } catch {
        /* ignore */
      }
    }
  }
}

async function collectBody(req: IncomingMessage): Promise<Buffer> {
  const method = (req.method ?? "GET").toUpperCase();
  if (method === "GET" || method === "HEAD") return Buffer.alloc(0);
  const chunks: Buffer[] = [];
  return await new Promise((resolve, reject) => {
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}
