#!/usr/bin/env bash
# Build the Rust proxy binary for both linux-amd64 and linux-arm64 (musl),
# then stage them under ./bin for the npm package to ship.
#
# Prereqs on macOS hosts:
#   brew tap messense/macos-cross-toolchains
#   brew install \
#     messense/macos-cross-toolchains/x86_64-unknown-linux-musl \
#     messense/macos-cross-toolchains/aarch64-unknown-linux-musl
#   rustup target add x86_64-unknown-linux-musl aarch64-unknown-linux-musl
#
# On Linux hosts the system ar + a musl gcc are sufficient; see
# rust-proxy/.cargo/config.toml for the toolchain aliases.
set -euo pipefail

cd "$(dirname "$0")/.."
BIN_DIR="$(pwd)/bin"
mkdir -p "$BIN_DIR"

build_target() {
  local target="$1"
  local out_name="$2"

  pushd rust-proxy >/dev/null
  cargo build --release --target "$target"
  popd >/dev/null

  local src="rust-proxy/target/${target}/release/opencode-daytona-proxy"
  local dst="${BIN_DIR}/${out_name}"
  cp "$src" "$dst"
  chmod +x "$dst"
  echo "wrote ${dst}"
}

build_target x86_64-unknown-linux-musl  opencode-daytona-proxy-linux-amd64
build_target aarch64-unknown-linux-musl opencode-daytona-proxy-linux-arm64

ls -la "$BIN_DIR"/opencode-daytona-proxy-linux-*
