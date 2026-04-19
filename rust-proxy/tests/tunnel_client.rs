//! Integration tests for the smart tunnel client. Verify that a CONNECT
//! request for a non-secret domain bypasses the tunnel and talks directly
//! to the upstream.

use opencode_daytona_proxy::tunnel_client::start;
use std::net::TcpListener as StdListener;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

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
