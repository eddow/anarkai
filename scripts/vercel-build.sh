#!/usr/bin/env bash
# Vercel build for apps/browser (ssh-browser).
# Installs the Rust toolchain + wasm-pack (absent from the Vercel image),
# builds the anarkai-core WASM pkg (gitignored), then builds the Vite SPA.
set -euo pipefail

# Vercel's image ships a non-rustup system Rust (e.g. /rust/bin) without the
# wasm32 target and no way to add it — so ignore it and force our own rustup
# toolchain to the front of PATH.
export RUSTUP_HOME="${RUSTUP_HOME:-$HOME/.rustup}"
export CARGO_HOME="${CARGO_HOME:-$HOME/.cargo}"
export PATH="$CARGO_HOME/bin:$PATH"

if ! command -v rustup >/dev/null 2>&1; then
	curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain stable
fi

rustup default stable
rustup target add wasm32-unknown-unknown

if ! command -v wasm-pack >/dev/null 2>&1; then
	curl https://rustwasm.github.io/wasm-pack/installer/init.sh -sSf | sh
fi

pnpm --filter anarkai-core build
pnpm --filter ssh-browser build
