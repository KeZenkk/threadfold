import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = path => readFileSync(resolve(root, path), 'utf8');

function localReferences(html) {
  return [...html.matchAll(/\b(?:href|src)="([^"]+)"/g)]
    .map(match => match[1])
    .filter(value => !isAbsolute(value) && !/^(?:[a-z]+:|\/\/|#|data:)/i.test(value));
}

test('package entry and shell assets resolve from the repository root', () => {
  const packageJson = JSON.parse(read('package.json'));
  assert.equal(typeof packageJson.main, 'string');
  assert.ok(existsSync(resolve(root, packageJson.main)), `missing package main: ${packageJson.main}`);
  assert.match(read(packageJson.main), /desktop[\\/]main\.cjs/);

  const shell = 'main.html';
  assert.match(read(shell), /src="fold\/main\.mjs"/);
  assert.doesNotMatch(read(shell), /desktop\/vchat\/render\/index\.mjs/);
  assert.ok(existsSync(resolve(root, shell)), `missing shell document: ${shell}`);
  for (const reference of localReferences(read(shell))) {
    assert.ok(existsSync(resolve(root, dirname(shell), reference)), `missing shell asset: ${reference}`);
  }
});

test('package script entrypoints resolve to checked-in files', () => {
  const packageJson = JSON.parse(read('package.json'));
  for (const [name, command] of Object.entries(packageJson.scripts ?? {})) {
    for (const match of command.matchAll(/(?:^|\s)(scripts\/[A-Za-z0-9._/-]+\.(?:cjs|mjs))(?:\s|$)/g)) {
      assert.ok(existsSync(resolve(root, match[1])), `${name} points to missing file: ${match[1]}`);
    }
  }
});