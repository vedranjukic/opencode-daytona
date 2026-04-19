//! Internal admin HTTP server. Binds to `127.0.0.1:$ADMIN_PORT` only (default
//! 9341) and is deliberately never exposed through the signed-preview edge —
//! the control plane reaches it by running `curl` inside the sandbox via
//! `sandbox.process.executeCommand`.
//!
//! Routes:
//!   GET  /health         → liveness (no auth)
//!   PUT  /admin/config   → atomic replace of `{keys, secrets}` (bearer auth)
//!   GET  /admin/config   → introspect, values redacted           (bearer auth)
//!
//! Semantics: atomic replace — omitted top-level fields (`keys` / `secrets`)
//! are left unchanged; sub-fields are wholesale replaced. Sending
//! `{"secrets":[]}` wipes the secret list.

use crate::config::{validate_secret, AdminPatch, SharedConfig};
use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use serde::Serialize;
use std::convert::Infallible;
use tokio::net::TcpListener;
use tracing::{debug, error, info};

type BoxBody = Full<Bytes>;

fn json_response(status: StatusCode, body: &str) -> Response<BoxBody> {
    Response::builder()
        .status(status)
        .header("content-type", "application/json")
        .body(Full::new(Bytes::from(body.to_string())))
        .unwrap()
}

pub async fn start_admin_server(config: SharedConfig) -> Result<(), Box<dyn std::error::Error>> {
    let addr = format!("127.0.0.1:{}", config.admin_port);
    let listener = TcpListener::bind(&addr).await?;
    info!(addr = %addr, "admin server listening");

    loop {
        let (stream, _peer) = listener.accept().await?;
        let io = TokioIo::new(stream);
        let config = config.clone();

        tokio::spawn(async move {
            let svc = service_fn(move |req| {
                let config = config.clone();
                async move { handle(req, config).await }
            });
            if let Err(e) = http1::Builder::new().serve_connection(io, svc).await {
                debug!(error = %e, "admin connection error");
            }
        });
    }
}

async fn handle(
    req: Request<Incoming>,
    config: SharedConfig,
) -> Result<Response<BoxBody>, Infallible> {
    let method = req.method().clone();
    let path = req.uri().path().to_string();

    // /health is public.
    if method == Method::GET && (path == "/health" || path == "/health/") {
        let uptime = config.started_at.elapsed().as_secs();
        return Ok(json_response(
            StatusCode::OK,
            &format!(r#"{{"ok":true,"uptime_secs":{}}}"#, uptime),
        ));
    }

    // Everything under /admin/* requires bearer auth.
    if !path.starts_with("/admin/") {
        return Ok(json_response(
            StatusCode::NOT_FOUND,
            r#"{"error":"not found"}"#,
        ));
    }
    if !check_bearer(&req, &config) {
        return Ok(json_response(
            StatusCode::UNAUTHORIZED,
            r#"{"error":"unauthorized"}"#,
        ));
    }

    match (method, path.as_str()) {
        (Method::PUT, "/admin/config") => Ok(handle_put_config(req, config).await),
        (Method::GET, "/admin/config") => Ok(handle_get_config(config)),
        _ => Ok(json_response(
            StatusCode::METHOD_NOT_ALLOWED,
            r#"{"error":"method not allowed"}"#,
        )),
    }
}

fn check_bearer(req: &Request<Incoming>, config: &SharedConfig) -> bool {
    if config.proxy_auth_token.is_empty() {
        // An empty token means the operator has not set one up; refuse all
        // admin access rather than silently letting everything through.
        return false;
    }
    let Some(value) = req.headers().get("authorization") else {
        return false;
    };
    let Ok(value) = value.to_str() else {
        return false;
    };
    let Some(token) = value.strip_prefix("Bearer ") else {
        return false;
    };
    // Length-first check avoids obvious timing leaks for mismatched sizes.
    token.len() == config.proxy_auth_token.len()
        && constant_time_eq(token.as_bytes(), config.proxy_auth_token.as_bytes())
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut acc = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        acc |= x ^ y;
    }
    acc == 0
}

async fn handle_put_config(req: Request<Incoming>, config: SharedConfig) -> Response<BoxBody> {
    let body_bytes = match req.collect().await {
        Ok(b) => b.to_bytes(),
        Err(e) => {
            error!(error = %e, "admin: failed to read body");
            return json_response(
                StatusCode::BAD_REQUEST,
                r#"{"error":"failed to read body"}"#,
            );
        }
    };

    let patch: AdminPatch = match serde_json::from_slice(&body_bytes) {
        Ok(p) => p,
        Err(e) => {
            return json_response(
                StatusCode::BAD_REQUEST,
                &format!(r#"{{"error":"invalid JSON: {}"}}"#, escape(&e.to_string())),
            );
        }
    };

    if let Some(ref secrets) = patch.secrets {
        for s in secrets {
            if let Err(e) = validate_secret(s) {
                return json_response(
                    StatusCode::BAD_REQUEST,
                    &format!(r#"{{"error":"{}"}}"#, escape(&e)),
                );
            }
        }
    }

    config.apply_admin_patch(patch);

    let keys_present = config.keys_present();
    let body = serde_json::to_string(&PutResponse {
        ok: true,
        secrets_count: config.secrets_count(),
        keys_present,
    })
    .unwrap_or_else(|_| r#"{"ok":true}"#.to_string());
    info!(
        secrets = config.secrets_count(),
        keys = config.keys_present().len(),
        "admin config updated"
    );

    json_response(StatusCode::OK, &body)
}

fn handle_get_config(config: SharedConfig) -> Response<BoxBody> {
    let mutable = config.mutable.load();
    let body = GetResponse {
        keys: KeysRedacted {
            anthropic: mutable.keys.anthropic.as_deref().is_some_and(|s| !s.is_empty()),
            openai: mutable.keys.openai.as_deref().is_some_and(|s| !s.is_empty()),
        },
        secrets: mutable
            .secrets
            .iter()
            .map(|s| SecretRedacted {
                name: s.name.clone(),
                domain: s.domain.clone(),
                auth_type: s.auth_type.clone(),
            })
            .collect(),
    };
    let json = serde_json::to_string(&body).unwrap_or_else(|_| "{}".to_string());
    json_response(StatusCode::OK, &json)
}

#[derive(Serialize)]
struct PutResponse {
    ok: bool,
    secrets_count: usize,
    keys_present: Vec<&'static str>,
}

#[derive(Serialize)]
struct GetResponse {
    keys: KeysRedacted,
    secrets: Vec<SecretRedacted>,
}

#[derive(Serialize)]
struct KeysRedacted {
    anthropic: bool,
    openai: bool,
}

#[derive(Serialize)]
struct SecretRedacted {
    name: String,
    domain: String,
    #[serde(rename = "authType")]
    auth_type: String,
}

fn escape(s: &str) -> String {
    s.replace('\\', "\\\\").replace('"', "\\\"")
}
