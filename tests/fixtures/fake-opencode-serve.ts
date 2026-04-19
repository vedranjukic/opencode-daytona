/**
 * Minimal HTTP server that pretends to be `opencode serve` inside a sandbox.
 *
 * Supports:
 *  - GET  /app          -> 200 "ok"         (legacy health route, kept for existing tests)
 *  - GET  /config       -> 200 "{}"          (health route used by workspace-init)
 *  - GET  /echo/:id     -> echoes back path + headers (used by forwarder tests)
 *  - GET  /sse          -> Server-Sent-Events stream
 *  - WS   /ws           -> echoes frames back
 *
 * Also offers the `expired` mode where every response is 403 with a
 * Daytona-style body; used to exercise the signed-URL cache invalidation
 * path.
 */

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";

export interface FakeOpenCodeServe {
  readonly port: number;
  readonly baseUrl: string;
  /** When true, all responses return 403 — simulates an expired signed URL proxy layer. */
  setExpired(expired: boolean): void;
  close(): Promise<void>;
}

export async function startFakeOpenCodeServe(): Promise<FakeOpenCodeServe> {
  let expired = false;
  const server: Server = createServer((req, res) => {
    if (expired) {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "signature expired" }));
      return;
    }

    const url = new URL(req.url ?? "/", "http://internal");

    if (url.pathname === "/app") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
      return;
    }

    if (url.pathname === "/config") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
      return;
    }

    if (url.pathname.startsWith("/echo/")) {
      const payload = {
        path: url.pathname,
        query: Object.fromEntries(url.searchParams),
        method: req.method,
        headers: req.headers,
      };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
      return;
    }

    if (url.pathname === "/sse") {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      let i = 0;
      const iv = setInterval(() => {
        res.write(`data: ${i++}\n\n`);
      }, 50);
      req.on("close", () => clearInterval(iv));
      return;
    }

    if (url.pathname === "/slow") {
      setTimeout(() => {
        res.writeHead(200);
        res.end("slow-ok");
      }, 200);
      return;
    }

    res.writeHead(404);
    res.end("not found");
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    if (expired) {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }
    const url = new URL(req.url ?? "/", "http://internal");
    if (url.pathname !== "/ws") {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws: WebSocket) => {
      ws.on("message", (data) => ws.send(data));
    });
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;

  return {
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    setExpired(v) {
      expired = v;
    },
    async close() {
      wss.close();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}
