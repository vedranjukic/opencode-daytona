//! Smart in-workspace tunnel client.
//!
//! Runs as an HTTP forward proxy on a loopback port (default 9339). For each
//! CONNECT (or absolute-URI HTTP) request:
//!
//!   - If the target hostname matches the baked `SECRET_DOMAINS` list,
//!     open a WebSocket to `TUNNEL_ENDPOINT_URL` (the shared proxy sandbox)
//!     and bridge raw bytes — the shared MITM proxy injects the real secret.
//!   - Otherwise, open a plain TCP connection straight to the upstream and
//!     pipe bidirectionally. Non-secret traffic (npm, crates.io, docker pull,
//!     etc.) bypasses the shared proxy entirely.
//!
//! This replaces codeany's dumb-tunnel-everything client.

use crate::config::host_matches;
use bytes::Bytes;
use futures_util::{SinkExt, StreamExt};
use std::collections::HashSet;
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::tungstenite::Message;
use tracing::{debug, info, warn};

/// Start the filter-aware tunnel client.
///
/// `domains` — hostnames or `*.suffix` patterns (matched by
/// [`host_matches`]). A match routes traffic through the WebSocket tunnel
/// at `ws_endpoint_url`; everything else goes directly to the upstream.
pub async fn start(
    listen_addr: &str,
    ws_endpoint_url: &str,
    domains: Vec<String>,
) -> Result<(), Box<dyn std::error::Error>> {
    let listener = TcpListener::bind(listen_addr).await?;
    let ws_url = ws_endpoint_url
        .replacen("https://", "wss://", 1)
        .replacen("http://", "ws://", 1);
    let domains = Arc::new(HashSet::from_iter(
        domains.into_iter().map(|d| d.trim().to_ascii_lowercase()),
    ));
    info!(
        addr = %listen_addr,
        endpoint = %ws_url,
        domain_count = domains.len(),
        "tunnel client listening"
    );

    loop {
        let (stream, peer) = listener.accept().await?;
        let ws_url = ws_url.clone();
        let domains = domains.clone();
        tokio::spawn(async move {
            if let Err(e) = handle_connection(stream, &ws_url, &domains).await {
                debug!(peer = %peer, error = %e, "client connection error");
            }
        });
    }
}

async fn handle_connection(
    mut stream: TcpStream,
    ws_url: &str,
    domains: &HashSet<String>,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let mut buf = vec![0u8; 8192];
    let n = stream.read(&mut buf).await?;
    if n == 0 {
        return Ok(());
    }

    let mut headers = [httparse::EMPTY_HEADER; 32];
    let mut req = httparse::Request::new(&mut headers);
    let status = req.parse(&buf[..n])?;
    if !status.is_complete() {
        warn!("incomplete request header — closing");
        return Ok(());
    }

    let method = req.method.unwrap_or("GET").to_string();
    let path = req.path.unwrap_or("/").to_string();

    if method.eq_ignore_ascii_case("CONNECT") {
        handle_connect(stream, &path, ws_url, domains).await
    } else {
        // Absolute-URI HTTP proxy (plain http:// without CONNECT).
        handle_http(stream, &method, &path, &buf[..n], ws_url, domains).await
    }
}

async fn handle_connect(
    mut client: TcpStream,
    authority: &str,
    ws_url: &str,
    domains: &HashSet<String>,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let (host, port) = parse_host_port(authority)?;
    if matches_any(&host, domains) {
        debug!(host = %host, "CONNECT via WS tunnel");
        client
            .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
            .await?;
        forward_via_ws(client, ws_url).await
    } else {
        debug!(host = %host, "CONNECT direct passthrough");
        let mut up = match TcpStream::connect((host.as_str(), port)).await {
            Ok(s) => s,
            Err(e) => {
                let _ = client
                    .write_all(b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n")
                    .await;
                return Err(e.into());
            }
        };
        client
            .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
            .await?;
        tokio::io::copy_bidirectional(&mut client, &mut up).await?;
        Ok(())
    }
}

/// Plain-HTTP forward proxy with absolute URL. Only secret-matching hosts
/// are tunneled; non-matches are direct-connected.
async fn handle_http(
    mut client: TcpStream,
    _method: &str,
    url: &str,
    raw: &[u8],
    ws_url: &str,
    domains: &HashSet<String>,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let parsed = match url::Url::parse(url) {
        Ok(u) => u,
        Err(_) => {
            client
                .write_all(b"HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n")
                .await?;
            return Ok(());
        }
    };
    let host = parsed.host_str().unwrap_or("").to_string();
    let port = parsed.port().unwrap_or(80);

    if matches_any(&host, domains) {
        // Tunnel the whole buffer + rest of the stream through WS.
        let (ws_stream, _) = tokio_tungstenite::connect_async(ws_url).await?;
        let (mut ws_sink, mut ws_rx) = ws_stream.split();
        ws_sink
            .send(Message::Binary(Bytes::copy_from_slice(raw)))
            .await?;
        let (mut client_read, mut client_write) = client.split();
        let c2w = async {
            let mut buf = vec![0u8; 65536];
            loop {
                match client_read.read(&mut buf).await {
                    Ok(0) => break,
                    Ok(n) => {
                        if ws_sink
                            .send(Message::Binary(Bytes::copy_from_slice(&buf[..n])))
                            .await
                            .is_err()
                        {
                            break;
                        }
                    }
                    Err(_) => break,
                }
            }
        };
        let w2c = async {
            while let Some(msg) = ws_rx.next().await {
                match msg {
                    Ok(Message::Binary(data)) => {
                        if client_write.write_all(&data).await.is_err() {
                            break;
                        }
                    }
                    Ok(Message::Close(_)) | Err(_) => break,
                    _ => {}
                }
            }
        };
        tokio::select! { _ = c2w => {}, _ = w2c => {} };
        Ok(())
    } else {
        // Direct: connect to upstream, replay buffer, pipe.
        let mut up = TcpStream::connect((host.as_str(), port)).await?;
        up.write_all(raw).await?;
        tokio::io::copy_bidirectional(&mut client, &mut up).await?;
        Ok(())
    }
}

/// Bridge a fully-connected client TCP stream to a WebSocket tunnel. The
/// client is past CONNECT 200 at this point — it's about to start sending
/// the ClientHello / HTTP request directly.
async fn forward_via_ws(
    mut client: TcpStream,
    ws_url: &str,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let (ws_stream, response) = tokio_tungstenite::connect_async(ws_url).await?;
    debug!(status = %response.status(), "tunnel WS connected");

    let (mut ws_sink, mut ws_rx) = ws_stream.split();
    let (mut client_read, mut client_write) = client.split();

    let c2w = async {
        let mut buf = vec![0u8; 65536];
        loop {
            match client_read.read(&mut buf).await {
                Ok(0) => break,
                Ok(n) => {
                    if ws_sink
                        .send(Message::Binary(Bytes::copy_from_slice(&buf[..n])))
                        .await
                        .is_err()
                    {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
    };

    let w2c = async {
        while let Some(msg) = ws_rx.next().await {
            match msg {
                Ok(Message::Binary(data)) => {
                    if client_write.write_all(&data).await.is_err() {
                        break;
                    }
                }
                Ok(Message::Close(_)) | Err(_) => break,
                _ => {}
            }
        }
    };

    tokio::select! { _ = c2w => {}, _ = w2c => {} }
    Ok(())
}

fn parse_host_port(target: &str) -> Result<(String, u16), Box<dyn std::error::Error + Send + Sync>> {
    if let Some(colon) = target.rfind(':') {
        let host = target[..colon].to_string();
        let port: u16 = target[colon + 1..].parse().unwrap_or(443);
        Ok((host, port))
    } else {
        Ok((target.to_string(), 443))
    }
}

/// Match `host` against any pattern in `domains` (exact or `*.suffix`).
pub fn matches_any(host: &str, domains: &HashSet<String>) -> bool {
    let host = host.to_ascii_lowercase();
    domains.iter().any(|pat| host_matches(&host, pat))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn set(values: &[&str]) -> HashSet<String> {
        values.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn exact_match() {
        let d = set(&["api.stripe.com", "api.openai.com"]);
        assert!(matches_any("api.stripe.com", &d));
        assert!(matches_any("API.Stripe.com", &d));
        assert!(!matches_any("api.example.com", &d));
    }

    #[test]
    fn wildcard_suffix() {
        let d = set(&["*.stripe.com"]);
        assert!(matches_any("api.stripe.com", &d));
        assert!(matches_any("dashboard.stripe.com", &d));
        assert!(matches_any("stripe.com", &d));
        assert!(!matches_any("evil-stripe.com", &d));
    }

    #[test]
    fn bypass_trumps_on_empty() {
        let d: HashSet<String> = HashSet::new();
        assert!(!matches_any("api.stripe.com", &d));
        assert!(!matches_any("registry.npmjs.org", &d));
    }

    #[test]
    fn parse_host_port_variants() {
        let (h, p) = parse_host_port("api.stripe.com:443").unwrap();
        assert_eq!(h, "api.stripe.com");
        assert_eq!(p, 443);
        let (h, p) = parse_host_port("host.example.com").unwrap();
        assert_eq!(h, "host.example.com");
        assert_eq!(p, 443);
    }

}
