#!/usr/bin/env bash
# Build the Rust proxy binary for linux (musl) AND darwin, then stage
# them under ./bin for the npm package to ship.
#
# Linux targets (musl, used inside Daytona sandboxes + Docker / Apple
# Container workspaces):
#   - x86_64-unknown-linux-musl
#   - aarch64-unknown-linux-musl
#
# Darwin targets (used by the host-side LocalProxyDaemon for the
# `container` workspace type):
#   - x86_64-apple-darwin
#   - aarch64-apple-darwin
#
# Prereqs on macOS hosts:
#   brew tap messense/macos-cross-toolchains
#   brew install \
#     messense/macos-cross-toolchains/x86_64-unknown-linux-musl \
#     messense/macos-cross-toolchains/aarch64-unknown-linux-musl
#   rustup target add \
#     x86_64-unknown-linux-musl aarch64-unknown-linux-musl \
#     x86_64-apple-darwin aarch64-apple-darwin
#
# Darwin targets can only be built ON darwin hosts — skipped
# automatically when run from Linux CI.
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

# Linux builds always run.
build_target x86_64-unknown-linux-musl   opencode-daytona-proxy-linux-amd64
build_target aarch64-unknown-linux-musl  opencode-daytona-proxy-linux-arm64

# Darwin builds only run on darwin hosts — cross-compiling darwin from
# linux requires Apple SDKs we can't ship.
if [[ "$(uname -s)" == "Darwin" ]]; then
  build_target x86_64-apple-darwin       opencode-daytona-proxy-darwin-amd64
  build_target aarch64-apple-darwin      opencode-daytona-proxy-darwin-arm64
else
  echo "skipping darwin builds (not running on macOS)"
fi

ls -la "$BIN_DIR"/opencode-daytona-proxy-*
