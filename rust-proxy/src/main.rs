//! opencode-daytona-proxy entry point.
//!
//! Runtime modes:
//!   - `push-config <file>`       → one-shot: PUT the JSON file at
//!     `127.0.0.1:${ADMIN_PORT}/admin/config` using `$PROXY_AUTH_TOKEN`.
//!     Used by the plugin to bootstrap/update the shared proxy sandbox
//!     without depending on `curl` being in the snapshot.
//!   - `TUNNEL_ENDPOINT_URL` set  → smart tunnel client (per-workspace). Runs
//!     a local HTTP proxy on `TUNNEL_CLIENT_PORT` (default 9339), forwards
//!     secret-domain traffic via WebSocket to the shared proxy, bypasses
//!     everything else direct to the upstream.
//!   - otherwise                  → shared-proxy mode. Starts MITM on
//!     `MITM_PROXY_PORT`, LLM + `/tunnel` on `PROXY_PORT`, admin on
//!     `ADMIN_PORT` (127.0.0.1 only).

use opencode_daytona_proxy::config::Config;
use opencode_daytona_proxy::mitm::cert::CertAuthority;
use opencode_daytona_proxy::{admin, llm, mitm, tunnel_client};
use std::env;
use std::sync::Arc;
use tracing::{error, info, warn};

#[tokio::main]
async fn main() {
    rustls::crypto::ring::default_provider()
        .install_default()
        .expect("failed to install rustls crypto provider");

    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "opencode_daytona_proxy=info".parse().unwrap()),
        )
        .init();

    let args: Vec<String> = env::args().collect();
    if args.get(1).map(String::as_str) == Some("push-config") {
        let file = match args.get(2) {
            Some(f) => f.clone(),
            None => {
                eprintln!("usage: opencode-daytona-proxy push-config <file>");
                std::process::exit(2);
            }
        };
        run_push_config(&file).await;
        return;
    }

    let tunnel_url = env::var("TUNNEL_ENDPOINT_URL").unwrap_or_default();
    if !tunnel_url.is_empty() {
        run_tunnel_client_mode(&tunnel_url).await;
        return;
    }

    run_proxy_mode().await;
}

/// Subcommand: read a JSON file, PUT it to the admin endpoint running on
/// this machine. Picks up `ADMIN_PORT` + `PROXY_AUTH_TOKEN` from env so the
/// invoker doesn't have to thread them through the argv.
async fn run_push_config(file: &str) {
    let admin_port: u16 = env::var("ADMIN_PORT")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(9341);
    let token = env::var("PROXY_AUTH_TOKEN").unwrap_or_default();
    if token.is_empty() {
        eprintln!("PROXY_AUTH_TOKEN must be set");
        std::process::exit(2);
    }

    let body = match std::fs::read(file) {
        Ok(b) => b,
        Err(e) => {
            eprintln!("failed to read {}: {}", file, e);
            std::process::exit(2);
        }
    };

    let url = format!("http://127.0.0.1:{}/admin/config", admin_port);
    let client = reqwest::Client::new();
    let res = match client
        .put(&url)
        .header("Authorization", format!("Bearer {}", token))
        .header("Content-Type", "application/json")
        .body(body)
        .send()
        .await
    {
        Ok(r) => r,
        Err(e) => {
            eprintln!("PUT {} failed: {}", url, e);
            std::process::exit(1);
        }
    };
    let status = res.status();
    let text = res.text().await.unwrap_or_default();
    if !status.is_success() {
        eprintln!("admin push failed: HTTP {} — {}", status, text);
        std::process::exit(1);
    }
    println!("{}", text);
}

async fn run_tunnel_client_mode(tunnel_url: &str) {
    let tunnel_port: u16 = env::var("TUNNEL_CLIENT_PORT")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(9339);

    let domains: Vec<String> = env::var("SECRET_DOMAINS")
        .unwrap_or_default()
        .split(',')
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();

    info!(
        tunnel_port = tunnel_port,
        endpoint = %tunnel_url,
        domain_count = domains.len(),
        "starting in tunnel-client mode"
    );

    let addr = format!("127.0.0.1:{}", tunnel_port);
    if let Err(e) = tunnel_client::start(&addr, tunnel_url, domains).await {
        error!(error = %e, "tunnel client failed");
        std::process::exit(1);
    }
}

async fn run_proxy_mode() {
    let config = Arc::new(Config::from_env());

    info!(
        mitm_port = config.mitm_port,
        proxy_port = config.proxy_port,
        admin_port = config.admin_port,
        "starting in proxy-server mode"
    );

    let ca = if !config.ca_cert_pem.is_empty() && !config.ca_key_pem.is_empty() {
        match CertAuthority::new(&config.ca_cert_pem, &config.ca_key_pem) {
            Ok(ca) => Some(Arc::new(ca)),
            Err(e) => {
                error!(error = %e, "failed to load CA certificate");
                None
            }
        }
    } else {
        warn!("no CA certificate configured, MITM interception disabled");
        None
    };

    let mut handles = Vec::new();

    if config.mitm_port > 0 {
        if let Some(ref ca) = ca {
            let cfg = config.clone();
            let ca = ca.clone();
            handles.push(tokio::spawn(async move {
                if let Err(e) = mitm::start_mitm_proxy(cfg, ca).await {
                    error!(error = %e, "MITM proxy failed");
                }
            }));
        } else {
            warn!("MITM proxy port configured but no CA — skipping");
        }
    }

    if config.proxy_port > 0 {
        let cfg = config.clone();
        let mitm_port = config.mitm_port;
        handles.push(tokio::spawn(async move {
            if let Err(e) = llm::start_llm_proxy(cfg, mitm_port).await {
                error!(error = %e, "LLM proxy failed");
            }
        }));
    }

    if config.admin_port > 0 {
        let cfg = config.clone();
        handles.push(tokio::spawn(async move {
            if let Err(e) = admin::start_admin_server(cfg).await {
                error!(error = %e, "admin server failed");
            }
        }));
    }

    if handles.is_empty() {
        error!("no services enabled — all ports are 0");
        std::process::exit(1);
    }

    for h in handles {
        if let Err(e) = h.await {
            error!(error = %e, "service task panicked");
        }
    }
}
