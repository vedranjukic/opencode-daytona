//! Shared, hot-swappable runtime config for the proxy binary.
//!
//! The static half (ports, CA PEMs, bearer token) is read from env once at
//! startup. The mutable half (LLM provider keys + user secrets) starts empty
//! and is populated via `PUT /admin/config` on the internal admin port.

use arc_swap::ArcSwap;
use serde::{Deserialize, Serialize};
use std::env;
use std::sync::Arc;
use std::time::Instant;

/// Single user-defined secret. Applied at request time by the MITM proxy on
/// any request whose target hostname matches `domain`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Secret {
    pub name: String,
    pub domain: String,
    /// One of "bearer" | "x-api-key" | "basic" | "header:<name>".
    #[serde(rename = "authType", default = "default_auth_type")]
    pub auth_type: String,
    /// Present only on PUT /admin/config payloads. Redacted by GET.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
}

fn default_auth_type() -> String {
    "bearer".to_string()
}

/// Mutable half of the runtime config. Swapped atomically via `arc-swap`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct MutableConfig {
    #[serde(default)]
    pub keys: ProviderKeys,
    #[serde(default)]
    pub secrets: Vec<Secret>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ProviderKeys {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anthropic: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub openai: Option<String>,
}

/// Static config assembled from env vars at process start.
#[derive(Debug)]
pub struct Config {
    pub mitm_port: u16,
    pub mitm_host: String,
    pub proxy_port: u16,
    pub admin_port: u16,
    pub ca_cert_pem: String,
    pub ca_key_pem: String,
    /// Bearer token gating `/admin/*` and `/llm-proxy/*` auth.
    pub proxy_auth_token: String,
    /// Mutable half, replaced wholesale by `/admin/config`.
    pub mutable: ArcSwap<MutableConfig>,
    /// Process start, used for /health.
    pub started_at: Instant,
}

impl Config {
    pub fn from_env() -> Self {
        Config {
            mitm_port: env::var("MITM_PROXY_PORT")
                .ok()
                .and_then(|v| v.parse().ok())
                .unwrap_or(9340),
            mitm_host: env::var("MITM_LISTEN_HOST").unwrap_or_else(|_| "127.0.0.1".to_string()),
            proxy_port: env::var("PROXY_PORT")
                .ok()
                .and_then(|v| v.parse().ok())
                .unwrap_or(3000),
            admin_port: env::var("ADMIN_PORT")
                .ok()
                .and_then(|v| v.parse().ok())
                .unwrap_or(9341),
            ca_cert_pem: env::var("CA_CERT_PEM").unwrap_or_default(),
            ca_key_pem: env::var("CA_KEY_PEM").unwrap_or_default(),
            proxy_auth_token: env::var("PROXY_AUTH_TOKEN").unwrap_or_default(),
            mutable: ArcSwap::from_pointee(MutableConfig::default()),
            started_at: Instant::now(),
        }
    }

    /// Atomic replace of the mutable half. Omitted top-level fields are
    /// preserved; sub-fields are replaced wholesale (sending an empty array
    /// wipes secrets).
    pub fn apply_admin_patch(&self, patch: AdminPatch) {
        let current = self.mutable.load_full();
        let mut next = (*current).clone();
        if let Some(keys) = patch.keys {
            next.keys = keys;
        }
        if let Some(secrets) = patch.secrets {
            next.secrets = secrets;
        }
        self.mutable.store(Arc::new(next));
    }

    /// Look up a secret by target host (with suffix `*.example.com` support).
    pub fn resolve_secret(&self, host: &str) -> Option<Secret> {
        let host = host.to_ascii_lowercase();
        let mutable = self.mutable.load();
        for s in mutable.secrets.iter() {
            if host_matches(&host, &s.domain) {
                return Some(s.clone());
            }
        }
        None
    }

    pub fn anthropic_key(&self) -> Option<String> {
        self.mutable.load().keys.anthropic.clone()
    }

    pub fn openai_key(&self) -> Option<String> {
        self.mutable.load().keys.openai.clone()
    }

    pub fn secrets_count(&self) -> usize {
        self.mutable.load().secrets.len()
    }

    pub fn keys_present(&self) -> Vec<&'static str> {
        let mutable = self.mutable.load();
        let mut out = Vec::new();
        if mutable.keys.anthropic.as_deref().is_some_and(|s| !s.is_empty()) {
            out.push("anthropic");
        }
        if mutable.keys.openai.as_deref().is_some_and(|s| !s.is_empty()) {
            out.push("openai");
        }
        out
    }
}

/// Shape of `PUT /admin/config` body. Top-level fields are Option so that
/// omitting one leaves the existing value unchanged.
#[derive(Debug, Deserialize)]
pub struct AdminPatch {
    #[serde(default)]
    pub keys: Option<ProviderKeys>,
    #[serde(default)]
    pub secrets: Option<Vec<Secret>>,
}

pub type SharedConfig = Arc<Config>;

/// Case-insensitive hostname match with `*.suffix` support and plain
/// suffix support (e.g. `domain="api.stripe.com"` matches exactly;
/// `domain="*.stripe.com"` matches `api.stripe.com`).
pub fn host_matches(host: &str, pattern: &str) -> bool {
    let host = host.trim().trim_end_matches('.').to_ascii_lowercase();
    let pattern = pattern.trim().trim_end_matches('.').to_ascii_lowercase();
    if host == pattern {
        return true;
    }
    if let Some(suffix) = pattern.strip_prefix("*.") {
        return host == suffix || host.ends_with(&format!(".{}", suffix));
    }
    false
}

/// Validate a secret entry server-side. Returns an Err string suitable for a
/// 400 body.
pub fn validate_secret(s: &Secret) -> Result<(), String> {
    if s.name.is_empty() {
        return Err("secret.name must be non-empty".into());
    }
    if s.domain.is_empty() {
        return Err("secret.domain must be non-empty".into());
    }
    if s.domain != s.domain.to_ascii_lowercase() {
        return Err(format!(
            "secret.domain '{}' must be lowercase",
            s.domain
        ));
    }
    match s.auth_type.as_str() {
        "bearer" | "x-api-key" | "basic" => {}
        t if t.starts_with("header:") => {
            let name = &t["header:".len()..];
            if name.is_empty() {
                return Err("header:<name> must include a header name".into());
            }
        }
        other => {
            return Err(format!(
                "invalid authType '{}' (expected bearer|x-api-key|basic|header:<name>)",
                other
            ));
        }
    }
    if s.value.as_deref().is_none_or(str::is_empty) {
        return Err(format!("secret.value must be provided for '{}'", s.name));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn host_matches_exact() {
        assert!(host_matches("api.stripe.com", "api.stripe.com"));
        assert!(!host_matches("api.stripe.com", "api.openai.com"));
    }

    #[test]
    fn host_matches_wildcard() {
        assert!(host_matches("api.stripe.com", "*.stripe.com"));
        assert!(host_matches("stripe.com", "*.stripe.com"));
        assert!(!host_matches("stripecom", "*.stripe.com"));
        assert!(!host_matches("evil-stripe.com", "*.stripe.com"));
    }

    #[test]
    fn host_matches_case_insensitive() {
        assert!(host_matches("API.stripe.com", "api.stripe.com"));
        assert!(host_matches("api.stripe.com", "API.stripe.com"));
    }

    #[test]
    fn validate_secret_checks_auth_type() {
        let mut s = Secret {
            name: "k".into(),
            domain: "api.stripe.com".into(),
            auth_type: "bearer".into(),
            value: Some("v".into()),
        };
        assert!(validate_secret(&s).is_ok());
        s.auth_type = "header:X-Foo".into();
        assert!(validate_secret(&s).is_ok());
        s.auth_type = "weird".into();
        assert!(validate_secret(&s).is_err());
    }

    #[test]
    fn validate_secret_requires_value() {
        let s = Secret {
            name: "k".into(),
            domain: "api.stripe.com".into(),
            auth_type: "bearer".into(),
            value: None,
        };
        assert!(validate_secret(&s).is_err());
    }

    #[test]
    fn apply_admin_patch_preserves_omitted() {
        let cfg = Config::from_env();
        cfg.mutable.store(Arc::new(MutableConfig {
            keys: ProviderKeys {
                anthropic: Some("a".into()),
                openai: None,
            },
            secrets: vec![Secret {
                name: "x".into(),
                domain: "e.com".into(),
                auth_type: "bearer".into(),
                value: Some("v".into()),
            }],
        }));
        cfg.apply_admin_patch(AdminPatch {
            keys: None,
            secrets: Some(vec![]),
        });
        // keys untouched, secrets wiped
        assert_eq!(cfg.anthropic_key().as_deref(), Some("a"));
        assert_eq!(cfg.secrets_count(), 0);
    }
}
