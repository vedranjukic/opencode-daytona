//! Library entry point for integration tests. Re-exports internal modules.
//!
//! The binary (`src/main.rs`) doesn't depend on this file — it includes the
//! modules directly — but Cargo's test harness builds the crate as a
//! library, so tests under `tests/` need this `lib.rs` to reach the
//! internals.

pub mod admin;
pub mod config;
pub mod llm;
pub mod mitm;
pub mod tunnel;
pub mod tunnel_client;
