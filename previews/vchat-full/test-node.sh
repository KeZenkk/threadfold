#!/usr/bin/env bash
# Run from the reconstructed VCPChat root, after installing dependencies.
set -euo pipefail
test -f modules/fold/verify-workspace.mjs
node modules/fold/verify-workspace.mjs
node --test --test-reporter=tap \
  modules/fold/test/*.test.mjs \
  tests/fold-speaker-projection.test.mjs \
  tests/main-chat-preview.test.mjs \
  tests/chat-early-header-copy.test.mjs \
  tests/copy-result-feedback.test.mjs \
  tests/fold-product-minimal-runtime.test.mjs \
  tests/topic-submission.test.cjs \
  tests/chat-data-service-required.test.js \
  tests/chat-data-service-startup.test.js \
  tests/chat-core-client*.test.mjs \
  tests/chat-core-host*.test.js \
  tests/chat-core-effects.test.js \
  tests/chat-core-context-host.test.mjs \
  tests/chat-core-down.test.js \
  tests/side-chat-core.test.mjs \
  tests/composer-draft-store.test.mjs \
  tests/main-chat-draft-owner.test.mjs \
  tests/hosted-fc-rendering.test.mjs \
  tests/live-fc.test.mjs tests/diary-fc-card.test.mjs \
  tests/agent-unread-badge.test.cjs \
  tests/desktop-task-notification.test.mjs \
  tests/model-trajectory-recorder.test.js \
  tests/topic-title-input.test.cjs \
  tests/topic-unread-unified.test.js \
  tests/topic-auto-summary-background.test.mjs \
  tests/chat-reply-finish.test.cjs \
  tests/history-mutation-queue.test.cjs \
  tests/topic-library-query.test.cjs \
  tests/topic-archive-{host,transaction,location}.test.cjs \
  tests/side-chat-{authorization,ipc-metadata,branch-projection,branch-race}.test.mjs \
  tests/main-close-guard-and-modal-shell.test.mjs \
  tests/chat-island-width.test.mjs tests/message-tag-layout.test.mjs \
  tests/chat-animation-tags.test.mjs tests/strict-animation-island.test.mjs \
  tests/stream-whitebox-and-smooth-style.test.mjs tests/stream-island-gate.test.mjs \
  tests/vcp-root-incremental-stream.test.mjs tests/perf35-safety-locks.test.mjs \
  tests/tavern-rules-engine.test.js \
  tests/forge-workbench-entry.test.mjs tests/lutra-polish-suite.test.mjs tests/browser-handlers.test.js tests/loom-skill-directory.test.cjs \
  tests/forge-workbench-foundation.test.mjs tests/forge-restore.test.mjs tests/forge-selective.test.mjs tests/forge-group.test.mjs tests/forge-host-lifecycle.test.mjs tests/unified-side-pane-and-scroll-polish.test.mjs
