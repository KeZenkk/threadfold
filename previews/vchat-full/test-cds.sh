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
# The daily facade resolves its own binary. Never replace a bundled or running service.
index=modules/services/chatDataService/bin/win32-x64/vcp_fold_index.exe
if [[ -e "$index" || -L "$index" ]]; then
  echo 'Review target already exists. Use a fresh, disposable checkout.' >&2
  exit 1
fi
cp -n "$out/debug/vcp_chat_data_service.exe" "$index"
cmp "$out/debug/vcp_chat_data_service.exe" "$index"
node --test --test-reporter=tap modules/fold/test/integration/{committed-cds,daily-index}.mjs
