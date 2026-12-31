# vchat-full local plugins CLI (`vcpLite` apiVersion 1)

Minimal CLI manager for trusted local plugins. See [折页桌面工具：添加、注册与使用](../../../docs/desktop-tools.md) for the desktop contract, naming rules and examples.

## Layout

- `cli.mjs` — Plugin management CLI and reusable ESM helpers
- `cli.test.mjs` — Node built-in test suite (`node --test`)
- `demo/package.json` — Sample plugin manifest (`demo`, tool `demo_reverse`)
- `demo/index.mjs` — Sample plugin entry exporting `execute(name, args, signal)`

## Usage

```bash
node previews/vchat-full/plugins/cli.mjs <ROOT> install <SRC>
node previews/vchat-full/plugins/cli.mjs <ROOT> enable <ID> <AGENT>
node previews/vchat-full/plugins/cli.mjs <ROOT> disable <ID> <AGENT>
node previews/vchat-full/plugins/cli.mjs <ROOT> list
node previews/vchat-full/plugins/cli.mjs <ROOT> uninstall <ID>
```

## Desktop trial

Only enable trusted, reviewed local code. Grants control exposure, NOT OS access. Activation can run code. There is no sandbox. Revoking access does not undo prior side effects.

From this directory: `electron manager.cjs <ROOT> <AGENT> <ASSEMBLED_APP_ROOT>`. Use a disposable desktop app data ROOT and its topic.ownerId, not the internal Fold UUID.

Install `demo` and enable it for one role. Discover the target via `vability({action:"get",ref:"desktop-native"})` or call `fc({tool:"plugin_demo_reverse",text:"Sam123"})` directly. Verify the receipt `321maS` with the original call ID, not just the final answer. Disable it: the next turn must omit the target from the VAbility directory and reject a stale call. The outer `fc` declaration stays in place.

## Optional Pi tool (experimental)

Alternative package.json (do not combine with vcpLite):

```json
{"name":"pi","version":"1.0.0","pi":{"extensions":["./index.ts"]}}
```

Place the tool in index.ts beside the manifest. The CLI copies and hashes this entry instead of index.mjs. The assembled host must resolve `@earendil-works/pi-coding-agent` (tested with 1.12.0); the CLI does not install it. Target single-file registerTool extensions returning one text block. This local CLI does not install online packages. TUI and full sessions are unsupported. See `pi.integration.mjs` for the hello fixture.

## Local vcpLite contract & storage

- Plugin ID equals `package.json`'s `name` and must match `/^[a-z][a-z0-9-]{0,31}$/`.
- `package.json` requires `version` and `vcpLite: { apiVersion: 1, tools: [{ name, description, parameters }] }` where each `parameters` is a JSON Schema object with `type: "object"`.
- `index.mjs` must export `async function execute(name, args, signal)` returning a `string`, with no relative dependencies.
- `install` validates and copies only `package.json` and `index.mjs` to `<ROOT>/plugins/<ID>` using raw bytes, rejects symlinks/junctions/hard links, and grants no agents by default.
- `<ROOT>/plugin-grants.json` is atomically written (temp file + `fsync` + `rename`) as `[{ "id", "agentId", "digest" }]`, where `digest` is lowercase hex `sha256(package.json raw bytes || index.mjs raw bytes)`.
- `uninstall` moves `<ROOT>/plugins/<ID>` into `<ROOT>/quarantine/<ID>-<timestamp>-<rand>` and removes matching grants for `<ID>`.

## Tests

```bash
node --test previews/vchat-full/plugins/cli.test.mjs
```

## Desktop Extension Center

From the assembled app root install the optional SDK: npm install --no-save --package-lock=false --ignore-scripts @earendil-works/pi-coding-agent@1.12.0. Ensure Node and npm are on PATH. Open Apps > Extension Center to search npm for pi-package tools, install a pinned version, then separately enable it for the current agent across topics. Built-ins win name conflicts. Revoking removes the target from the authorized directory next turn, not the outer `fc` function; uninstall affects all agents.

Only enable trusted packages: extensions execute local code without a sandbox. Integrity checks and role grants are not OS permissions. Only tool extensions returning one text block are targeted, not TUI, commands or lifecycle hooks.
