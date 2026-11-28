#!/usr/bin/env bash
# Vercel build for apps/browser (ssh-browser).
# Installs the Rust toolchain + wasm-pack (absent from the Vercel image),
# builds the anarkai-core WASM pkg (gitignored), then builds the Vite SPA.
set -euo pipefail

export PATH="$HOME/.cargo/bin:$PATH"

if ! command -v rustc >/dev/null 2>&1; then
	curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain stable
fi

if ! command -v wasm-pack >/dev/null 2>&1; then
	curl https://rustwasm.github.io/wasm-pack/installer/init.sh -sSf | sh
fi

pnpm --filter anarkai-core build
pnpm --filter ssh-browser build
