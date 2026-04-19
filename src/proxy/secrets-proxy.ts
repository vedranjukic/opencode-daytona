/**
 * MITM HTTPS proxy for user-defined secrets.
 *
 * Workspace sandboxes set `HTTPS_PROXY` to this server. For each outbound
 * HTTPS CONNECT:
 *   - If the target host matches a configured secret's `domain`, we
 *     terminate TLS with a dynamically minted leaf cert (signed by our CA
 *     that the sandbox trusts), inject the configured auth header, and
 *     re-encrypt to the real upstream.
 *   - Otherwise, we splice client<->upstream as a transparent TCP tunnel.
 *
 * Plain HTTP (non-CONNECT) is rejected to keep the surface small.
 */

import { createServer as createHttpServer } from "node:http";
import type { IncomingMessage, Server as HttpServer } from "node:http";
import { connect as netConnect, type Socket } from "node:net";
import { connect as tlsConnect, createServer as createTlsServer } from "node:tls";
import { URL } from "node:url";
import type { Secret } from "../config.js";
import { mintLeaf, type CaPair } from "./ca.js";

export interface SecretsProxyOptions {
  ca: CaPair;
  secrets: () => Secret[];
  /** Listening port (0 = ephemeral). */
  port?: number;
}

export interface RunningSecretsProxy {
  readonly port: number;
  close(): Promise<void>;
}

export async function startSecretsProxy(opts: SecretsProxyOptions): Promise<RunningSecretsProxy> {
  const server: HttpServer = createHttpServer();
  server.on("request", (_req, res) => {
    res.writeHead(501);
    res.end("HTTPS CONNECT only");
  });
  server.on("connect", (req, socket, head) => handleConnect(req, socket as Socket, head, opts));

  await new Promise<void>((r) => server.listen(opts.port ?? 0, "127.0.0.1", r));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : opts.port!;

  return {
    port,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

function handleConnect(req: IncomingMessage, clientSocket: Socket, head: Buffer, opts: SecretsProxyOptions): void {
  const target = parseConnectTarget(req.url ?? "");
  if (!target) {
    clientSocket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
    clientSocket.destroy();
    return;
  }

  const secret = opts.secrets().find((s) => hostMatches(target.host, s.domain));
  if (!secret) {
    passThroughTunnel(clientSocket, head, target);
    return;
  }

  // MITM: mint a cert for this domain, accept client TLS with it, forward to upstream TLS.
  const leaf = mintLeaf(target.host, opts.ca);
  clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
  if (head && head.length > 0) clientSocket.unshift(head);

  const tlsServer = createTlsServer({
    cert: leaf.certPem,
    key: leaf.keyPem,
  });
  tlsServer.on("secureConnection", (tlsSocket) => {
    const upstream = tlsConnect({
      host: target.host,
      port: target.port,
      servername: target.host,
    });

    // Intercept the first HTTP request/response to inject auth headers.
    injectAuthThenPipe(tlsSocket, upstream, secret);
  });
  tlsServer.emit("connection", clientSocket);
}

function parseConnectTarget(authority: string): { host: string; port: number } | null {
  const [host, portStr] = authority.split(":");
  if (!host) return null;
  const port = portStr ? Number(portStr) : 443;
  if (!Number.isFinite(port)) return null;
  return { host, port };
}

function hostMatches(host: string, pattern: string): boolean {
  if (host === pattern) return true;
  if (pattern.startsWith("*.")) return host.endsWith(pattern.slice(1));
  return false;
}

function passThroughTunnel(clientSocket: Socket, head: Buffer, target: { host: string; port: number }): void {
  const upstream = netConnect({ host: target.host, port: target.port });
  upstream.on("connect", () => {
    clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head && head.length > 0) upstream.write(head);
    upstream.pipe(clientSocket);
    clientSocket.pipe(upstream);
  });
  const destroy = () => {
    try { upstream.destroy(); } catch { /* ignore */ }
    try { clientSocket.destroy(); } catch { /* ignore */ }
  };
  upstream.on("error", destroy);
  clientSocket.on("error", destroy);
}

function injectAuthThenPipe(client: Socket, upstream: Socket, secret: Secret): void {
  let buffered = Buffer.alloc(0);
  let headerDone = false;

  const onData = (chunk: Buffer) => {
    if (headerDone) return;
    buffered = Buffer.concat([buffered, chunk]);
    const idx = buffered.indexOf("\r\n\r\n");
    if (idx < 0) return;
    headerDone = true;

    const headerPart = buffered.slice(0, idx).toString("utf8");
    const bodyPart = buffered.slice(idx + 4);

    const rewritten = injectSecretHeader(headerPart, secret);

    upstream.write(rewritten + "\r\n\r\n");
    if (bodyPart.length > 0) upstream.write(bodyPart);

    client.removeListener("data", onData);
    client.pipe(upstream);
  };

  client.on("data", onData);
  upstream.pipe(client);

  const destroy = () => {
    try { upstream.destroy(); } catch { /* ignore */ }
    try { client.destroy(); } catch { /* ignore */ }
  };
  upstream.on("error", destroy);
  client.on("error", destroy);
  upstream.on("close", destroy);
  client.on("close", destroy);
}

function injectSecretHeader(headerBlock: string, secret: Secret): string {
  const lines = headerBlock.split(/\r\n/);
  const stripKeys = new Set<string>();
  const addLines: string[] = [];

  switch (secret.authType) {
    case "bearer":
      stripKeys.add("authorization");
      addLines.push(`Authorization: Bearer ${secret.value}`);
      break;
    case "apiKey":
      stripKeys.add("x-api-key");
      addLines.push(`x-api-key: ${secret.value}`);
      break;
    case "basic":
      stripKeys.add("authorization");
      addLines.push(
        `Authorization: Basic ${Buffer.from(secret.value).toString("base64")}`,
      );
      break;
    case "header":
      if (secret.header) {
        stripKeys.add(secret.header.toLowerCase());
        addLines.push(`${secret.header}: ${secret.value}`);
      }
      break;
  }

  const kept = lines.filter((l, i) => {
    if (i === 0) return true; // request line
    const k = l.split(":")[0]?.toLowerCase() ?? "";
    return !stripKeys.has(k);
  });

  kept.splice(1, 0, ...addLines);
  return kept.join("\r\n");
}
