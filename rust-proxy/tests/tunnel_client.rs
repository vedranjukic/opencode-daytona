//! Integration tests for the smart tunnel client. Verify that a CONNECT
//! request for a non-secret domain bypasses the tunnel and talks directly
//! to the upstream.

use bytes::Bytes;
use futures_util::{SinkExt, StreamExt};
use http_body_util::Full;
use hyper::body::Incoming;
use hyper::service::service_fn;
use hyper::{Request, Response};
use hyper_util::rt::TokioIo;
use opencode_daytona_proxy::tunnel_client::start;
use std::net::TcpListener as StdListener;
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::Mutex;
use tokio_tungstenite::tungstenite::handshake::derive_accept_key;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::WebSocketStream;

/// Bind a listener to an ephemeral port and return its address.
fn free_port() -> u16 {
    let l = StdListener::bind("127.0.0.1:0").expect("bind");
    let p = l.local_addr().unwrap().port();
    drop(l);
    p
}

/// Tiny TCP echo server on an ephemeral port, returns its bound port.
async fn spawn_echo() -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener.accept().await else {
                break;
            };
            tokio::spawn(async move {
                let mut buf = [0u8; 4096];
                while let Ok(n) = sock.read(&mut buf).await {
                    if n == 0 {
                        break;
                    }
                    if sock.write_all(&buf[..n]).await.is_err() {
                        break;
                    }
                }
            });
        }
    });
    port
}

#[tokio::test]
async fn bypasses_non_secret_domain() {
    let upstream = spawn_echo().await;
    let proxy_port = free_port();

    // SECRET_DOMAINS contains api.stripe.com; the test connects to
    // 127.0.0.1 which is *not* in the list, so the proxy must bypass
    // directly to the upstream echo server.
    let domains = vec!["api.stripe.com".to_string()];
    tokio::spawn(async move {
        let _ = start(
            &format!("127.0.0.1:{}", proxy_port),
            "ws://tunnel-never-reached.invalid/tunnel",
            domains,
        )
        .await;
    });
    // give the listener a moment
    tokio::time::sleep(std::time::Duration::from_millis(150)).await;

    let mut client = tokio::net::TcpStream::connect(("127.0.0.1", proxy_port))
        .await
        .unwrap();
    client
        .write_all(format!("CONNECT 127.0.0.1:{} HTTP/1.1\r\n\r\n", upstream).as_bytes())
        .await
        .unwrap();

    // Consume CONNECT 200
    let mut buf = vec![0u8; 256];
    let n = client.read(&mut buf).await.unwrap();
    let response = std::str::from_utf8(&buf[..n]).unwrap();
    assert!(
        response.starts_with("HTTP/1.1 200"),
        "expected 200 Connection Established, got: {:?}",
        response
    );

    // Now we're a bidirectional pipe to the echo server.
    client.write_all(b"ping").await.unwrap();
    let mut reply = [0u8; 4];
    client.read_exact(&mut reply).await.unwrap();
    assert_eq!(&reply, b"ping");
}

/// Spawn a minimal WebSocket server at `/tunnel` that captures every
/// binary frame it receives. Returns (base_url, buffer).
async fn spawn_mock_tunnel() -> (String, Arc<Mutex<Vec<u8>>>) {
    let captured = Arc::new(Mutex::new(Vec::<u8>::new()));
    let captured2 = captured.clone();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else {
                break;
            };
            let captured = captured2.clone();
            tokio::spawn(async move {
                let io = TokioIo::new(stream);
                let captured_svc = captured.clone();
                let svc = service_fn(move |req: Request<Incoming>| {
                    let captured = captured_svc.clone();
                    async move {
                        let key = req
                            .headers()
                            .get("sec-websocket-key")
                            .and_then(|v| v.to_str().ok())
                            .unwrap_or("")
                            .to_string();
                        let accept = derive_accept_key(key.as_bytes());
                        tokio::spawn(async move {
                            if let Ok(upgraded) = hyper::upgrade::on(req).await {
                                let io = TokioIo::new(upgraded);
                                let mut ws = WebSocketStream::from_raw_socket(
                                    io,
                                    tokio_tungstenite::tungstenite::protocol::Role::Server,
                                    None,
                                )
                                .await;
                                while let Some(msg) = ws.next().await {
                                    if let Ok(Message::Binary(data)) = msg {
                                        captured.lock().await.extend_from_slice(&data);
                                        // Echo a mock 200 back so the
                                        // client doesn't hang.
                                        let _ = ws
                                            .send(Message::Binary(Bytes::from_static(
                                                b"HTTP/1.1 200 Connection Established\r\n\r\n",
                                            )))
                                            .await;
                                        break;
                                    }
                                }
                            }
                        });
                        Ok::<_, hyper::Error>(
                            Response::builder()
                                .status(hyper::StatusCode::SWITCHING_PROTOCOLS)
                                .header("upgrade", "websocket")
                                .header("connection", "Upgrade")
                                .header("sec-websocket-accept", accept)
                                .body(Full::<Bytes>::new(Bytes::new()))
                                .unwrap(),
                        )
                    }
                });
                let _ = hyper::server::conn::http1::Builder::new()
                    .serve_connection(io, svc)
                    .with_upgrades()
                    .await;
            });
        }
    });
    (format!("ws://127.0.0.1:{}/tunnel", port), captured)
}

#[tokio::test]
async fn tunneled_connect_forwards_original_request() {
    // Regression test: we previously consumed CONNECT locally and sent
    // our own 200 back, piping only the subsequent TLS ClientHello
    // bytes through the WS. The shared MITM on the other side expected
    // a CONNECT line first and rejected the raw TLS with "invalid
    // token". Fix: forward the CONNECT bytes verbatim.
    let (ws_url, captured) = spawn_mock_tunnel().await;
    let proxy_port = free_port();

    let domains = vec!["api.stripe.com".to_string()];
    tokio::spawn(async move {
        let _ = start(&format!("127.0.0.1:{}", proxy_port), &ws_url, domains).await;
    });
    tokio::time::sleep(std::time::Duration::from_millis(150)).await;

    let mut client = tokio::net::TcpStream::connect(("127.0.0.1", proxy_port))
        .await
        .unwrap();
    let connect_line = b"CONNECT api.stripe.com:443 HTTP/1.1\r\nHost: api.stripe.com:443\r\n\r\n";
    client.write_all(connect_line).await.unwrap();

    // Read the mock 200 back through the tunnel.
    let mut buf = vec![0u8; 256];
    let n = client.read(&mut buf).await.unwrap();
    assert!(
        std::str::from_utf8(&buf[..n])
            .unwrap()
            .starts_with("HTTP/1.1 200"),
        "expected 200 piped back from the mock tunnel, got: {:?}",
        String::from_utf8_lossy(&buf[..n])
    );

    // The captured buffer on the tunnel side must contain the original
    // CONNECT line — proves the tunnel-client did NOT strip it.
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    let got = captured.lock().await;
    let got_str = String::from_utf8_lossy(&got);
    assert!(
        got_str.starts_with("CONNECT api.stripe.com:443 HTTP/1.1"),
        "tunnel should receive the verbatim CONNECT, got: {:?}",
        got_str
    );
}

#[tokio::test]
async fn gateway_error_when_direct_connect_fails() {
    let proxy_port = free_port();
    let domains: Vec<String> = Vec::new();
    tokio::spawn(async move {
        let _ = start(
            &format!("127.0.0.1:{}", proxy_port),
            "ws://tunnel-never-reached.invalid/tunnel",
            domains,
        )
        .await;
    });
    tokio::time::sleep(std::time::Duration::from_millis(150)).await;

    let mut client = tokio::net::TcpStream::connect(("127.0.0.1", proxy_port))
        .await
        .unwrap();
    // Port 1 is almost never open; connection will fail → 502.
    client
        .write_all(b"CONNECT 127.0.0.1:1 HTTP/1.1\r\n\r\n")
        .await
        .unwrap();
    let mut buf = vec![0u8; 128];
    let n = client.read(&mut buf).await.unwrap_or(0);
    let response = std::str::from_utf8(&buf[..n]).unwrap_or("");
    assert!(
        response.starts_with("HTTP/1.1 502") || n == 0,
        "expected 502 Bad Gateway or closed connection, got: {:?}",
        response
    );
}
