#!/usr/bin/env bash
# From the reconstructed checkout in Git Bash; no Electron or live account.
set -euo pipefail
test -f rust_chat_data_service/Cargo.lock
test -f modules/fold/test/integration/committed-cds.mjs
mkdir -p artifacts
out=$(mktemp -d "$PWD/artifacts/cds-review-XXXXXXXX")
export CARGO_TARGET_DIR="$(cygpath -aw "$out")" CARGO_NET_OFFLINE=true
export CARGO_BUILD_JOBS=4 CARGO_PROFILE_DEV_DEBUG=0 CARGO_PROFILE_TEST_DEBUG=0
printf 'Private build target: %s\n' "$CARGO_TARGET_DIR"
(cd rust_chat_data_service && cargo build --locked --offline && cargo test --locked --offline)
export P02B_CDS="$(cygpath -aw "$out/debug/vcp_chat_data_service.exe")"
node --test --test-reporter=tap modules/fold/test/integration/committed-cds.mjs
