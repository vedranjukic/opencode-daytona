//! Build the HTTP auth header to inject when MITMing a secret-domain request.

use crate::config::Secret;
use base64::Engine;

pub struct AuthHeader {
    pub name: String,
    pub value: String,
}

pub fn build_auth_header(secret: &Secret) -> AuthHeader {
    let value = secret.value.clone().unwrap_or_default();
    let auth_type = if secret.auth_type.is_empty() {
        "bearer"
    } else {
        secret.auth_type.as_str()
    };

    match auth_type {
        "bearer" => AuthHeader {
            name: "authorization".to_string(),
            value: format!("Bearer {}", value),
        },
        "x-api-key" => AuthHeader {
            name: "x-api-key".to_string(),
            value,
        },
        "basic" => {
            let encoded = base64::engine::general_purpose::STANDARD.encode(&value);
            AuthHeader {
                name: "authorization".to_string(),
                value: format!("Basic {}", encoded),
            }
        }
        s if s.starts_with("header:") => AuthHeader {
            name: s["header:".len()..].trim().to_ascii_lowercase(),
            value,
        },
        _ => AuthHeader {
            name: "authorization".to_string(),
            value: format!("Bearer {}", value),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(auth_type: &str, value: &str) -> Secret {
        Secret {
            name: "k".into(),
            domain: "api.stripe.com".into(),
            auth_type: auth_type.into(),
            value: Some(value.into()),
        }
    }

    #[test]
    fn bearer_prefixes_value() {
        let h = build_auth_header(&s("bearer", "sk-live-abc"));
        assert_eq!(h.name, "authorization");
        assert_eq!(h.value, "Bearer sk-live-abc");
    }

    #[test]
    fn x_api_key_is_verbatim() {
        let h = build_auth_header(&s("x-api-key", "sk-ant-abc"));
        assert_eq!(h.name, "x-api-key");
        assert_eq!(h.value, "sk-ant-abc");
    }

    #[test]
    fn basic_base64_encodes() {
        let h = build_auth_header(&s("basic", "user:pass"));
        assert_eq!(h.name, "authorization");
        assert_eq!(h.value, "Basic dXNlcjpwYXNz");
    }

    #[test]
    fn header_custom_name() {
        let h = build_auth_header(&s("header:X-Api-Token", "abc"));
        assert_eq!(h.name, "x-api-token");
        assert_eq!(h.value, "abc");
    }

    #[test]
    fn unknown_falls_back_to_bearer() {
        let h = build_auth_header(&s("gibberish", "v"));
        assert_eq!(h.name, "authorization");
        assert_eq!(h.value, "Bearer v");
    }
}
