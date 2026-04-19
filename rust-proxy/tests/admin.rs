//! Integration tests for the admin HTTP server. Spawn `start_admin_server`
//! on an ephemeral port and exercise it via `reqwest`.

use opencode_daytona_proxy::admin::start_admin_server;
use opencode_daytona_proxy::config::{Config, MutableConfig, ProviderKeys, Secret, SharedConfig};
use std::net::TcpListener as StdListener;
use std::sync::{Arc, Once};
use std::time::Instant;

/// `reqwest` with `rustls-tls-*-no-provider` requires a process-wide rustls
/// crypto provider. `main.rs` installs ring; tests don't call main, so do it
/// once here.
fn install_ring_once() {
    static ONCE: Once = Once::new();
    ONCE.call_once(|| {
        let _ = rustls::crypto::ring::default_provider().install_default();
    });
}

/// Build a config wired to an ephemeral admin port. Returns the port so
/// tests can address `127.0.0.1:<port>`.
fn spawn_admin() -> (u16, SharedConfig) {
    install_ring_once();
    let listener = StdListener::bind("127.0.0.1:0").expect("bind");
    let port = listener.local_addr().unwrap().port();
    drop(listener); // the server re-binds this port; tiny race is OK in tests

    let config = Config {
        mitm_port: 0,
        mitm_host: "127.0.0.1".into(),
        proxy_port: 0,
        admin_port: port,
        ca_cert_pem: String::new(),
        ca_key_pem: String::new(),
        proxy_auth_token: "test-token".into(),
        mutable: arc_swap::ArcSwap::from_pointee(MutableConfig::default()),
        started_at: Instant::now(),
    };
    let shared: SharedConfig = Arc::new(config);
    let shared2 = shared.clone();
    tokio::spawn(async move {
        let _ = start_admin_server(shared2).await;
    });
    (port, shared)
}

/// Poll the admin server until it responds (or timeout).
async fn wait_ready(port: u16) {
    for _ in 0..40 {
        if reqwest::get(format!("http://127.0.0.1:{}/health", port))
            .await
            .is_ok()
        {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    panic!("admin server did not come up");
}

#[tokio::test]
async fn health_no_auth() {
    let (port, _) = spawn_admin();
    wait_ready(port).await;
    let res = reqwest::get(format!("http://127.0.0.1:{}/health", port))
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    let body: serde_json::Value = res.json().await.unwrap();
    assert_eq!(body["ok"], serde_json::Value::Bool(true));
    assert!(body["uptime_secs"].is_u64());
}

#[tokio::test]
async fn put_requires_bearer() {
    let (port, _) = spawn_admin();
    wait_ready(port).await;
    let client = reqwest::Client::new();
    let res = client
        .put(format!("http://127.0.0.1:{}/admin/config", port))
        .json(&serde_json::json!({"keys": {}, "secrets": []}))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 401);
}

#[tokio::test]
async fn put_wrong_bearer() {
    let (port, _) = spawn_admin();
    wait_ready(port).await;
    let client = reqwest::Client::new();
    let res = client
        .put(format!("http://127.0.0.1:{}/admin/config", port))
        .header("Authorization", "Bearer nope")
        .json(&serde_json::json!({"keys": {}, "secrets": []}))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 401);
}

#[tokio::test]
async fn put_happy_path() {
    let (port, shared) = spawn_admin();
    wait_ready(port).await;
    let client = reqwest::Client::new();
    let body = serde_json::json!({
        "keys": { "anthropic": "sk-ant-abc", "openai": null },
        "secrets": [
            { "name": "STRIPE", "domain": "api.stripe.com", "authType": "bearer", "value": "sk-live-x" },
            { "name": "CUSTOM", "domain": "api.custom.com", "authType": "header:X-Api-Token", "value": "v" }
        ]
    });
    let res = client
        .put(format!("http://127.0.0.1:{}/admin/config", port))
        .header("Authorization", "Bearer test-token")
        .json(&body)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    let resp: serde_json::Value = res.json().await.unwrap();
    assert_eq!(resp["ok"], serde_json::Value::Bool(true));
    assert_eq!(resp["secrets_count"].as_u64().unwrap(), 2);
    let keys = resp["keys_present"].as_array().unwrap();
    assert!(keys.iter().any(|k| k == "anthropic"));
    assert!(!keys.iter().any(|k| k == "openai"));

    // State reflects on the shared config.
    assert_eq!(shared.secrets_count(), 2);
    assert_eq!(shared.anthropic_key().as_deref(), Some("sk-ant-abc"));
}

#[tokio::test]
async fn put_rejects_invalid_auth_type() {
    let (port, _) = spawn_admin();
    wait_ready(port).await;
    let client = reqwest::Client::new();
    let body = serde_json::json!({
        "secrets": [{ "name": "x", "domain": "api.example.com", "authType": "weird", "value": "v" }]
    });
    let res = client
        .put(format!("http://127.0.0.1:{}/admin/config", port))
        .header("Authorization", "Bearer test-token")
        .json(&body)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 400);
    let body: serde_json::Value = res.json().await.unwrap();
    assert!(body["error"].as_str().unwrap().contains("invalid authType"));
}

#[tokio::test]
async fn put_rejects_missing_value() {
    let (port, _) = spawn_admin();
    wait_ready(port).await;
    let client = reqwest::Client::new();
    let body = serde_json::json!({
        "secrets": [{ "name": "x", "domain": "api.example.com", "authType": "bearer" }]
    });
    let res = client
        .put(format!("http://127.0.0.1:{}/admin/config", port))
        .header("Authorization", "Bearer test-token")
        .json(&body)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 400);
}

#[tokio::test]
async fn put_partial_update_preserves_other_field() {
    let (port, shared) = spawn_admin();
    wait_ready(port).await;
    // Pre-seed state.
    shared.mutable.store(Arc::new(MutableConfig {
        keys: ProviderKeys {
            anthropic: Some("preexisting".into()),
            openai: None,
        },
        secrets: vec![],
    }));

    let client = reqwest::Client::new();
    let body = serde_json::json!({
        "secrets": [{ "name": "S", "domain": "api.x.com", "authType": "bearer", "value": "v" }]
    });
    let res = client
        .put(format!("http://127.0.0.1:{}/admin/config", port))
        .header("Authorization", "Bearer test-token")
        .json(&body)
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);

    // Keys weren't mentioned → still present.
    assert_eq!(shared.anthropic_key().as_deref(), Some("preexisting"));
    assert_eq!(shared.secrets_count(), 1);
}

#[tokio::test]
async fn get_redacts_values() {
    let (port, shared) = spawn_admin();
    wait_ready(port).await;
    shared.mutable.store(Arc::new(MutableConfig {
        keys: ProviderKeys {
            anthropic: Some("sk-should-not-appear".into()),
            openai: None,
        },
        secrets: vec![Secret {
            name: "X".into(),
            domain: "api.x.com".into(),
            auth_type: "bearer".into(),
            value: Some("super-secret".into()),
        }],
    }));

    let client = reqwest::Client::new();
    let res = client
        .get(format!("http://127.0.0.1:{}/admin/config", port))
        .header("Authorization", "Bearer test-token")
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 200);
    let text = res.text().await.unwrap();
    assert!(!text.contains("sk-should-not-appear"));
    assert!(!text.contains("super-secret"));
    let body: serde_json::Value = serde_json::from_str(&text).unwrap();
    assert_eq!(body["keys"]["anthropic"], serde_json::Value::Bool(true));
    assert_eq!(body["keys"]["openai"], serde_json::Value::Bool(false));
    assert_eq!(body["secrets"][0]["name"], "X");
    assert_eq!(body["secrets"][0]["domain"], "api.x.com");
    assert_eq!(body["secrets"][0]["authType"], "bearer");
    assert!(body["secrets"][0].get("value").is_none());
}
