import test from 'node:test';
import assert from 'node:assert/strict';
import {proposeWorkspaces} from '../workspace-picker.mjs';
import {hash} from '../native/forge-contract.mjs';

const base = () => [
  {id: 'ws_alpha0000001', alias: 'alpha', path: 'D:\\repos\\alpha', enabled: true},
  {id: 'ws_beta00000002', alias: 'beta', path: 'D:\\repos\\beta', enabled: false},
];

test('add appends workspace matching forge-host record format and keeps existing records intact', () => {
  const current = base();
  const snapshot = structuredClone(current);
  const nextPath = 'D:\\repos\\gamma';
  const next = proposeWorkspaces(current, {
    type: 'add',
    alias: ' Gamma ',
    path: nextPath,
    normalized: true,
  });

  assert.deepEqual(current, snapshot);
  assert.equal(next.length, 3);
  assert.deepEqual(next.slice(0, 2), snapshot);
  assert.notEqual(next[0], current[0]);
  assert.deepEqual(next[2], {
    id: 'ws_' + hash('gamma:' + nextPath.toLowerCase()).slice(0, 12),
    alias: 'gamma',
    path: nextPath,
    enabled: true,
  });
});

test('add rejects unnormalized, relative, dot-segment, and duplicate alias/path/id', () => {
  const current = base();
  assert.throws(() => proposeWorkspaces(current, {type: 'add', alias: 'gamma', path: 'D:\\repos\\gamma'}), {code: 'PATH_NOT_NORMALIZED'});
  assert.throws(() => proposeWorkspaces(current, {type: 'add', alias: 'gamma', path: 'D:\\repos\\gamma', normalized: false}), {code: 'PATH_NOT_NORMALIZED'});
  assert.throws(() => proposeWorkspaces(current, {type: 'add', alias: 'gamma', path: 'repos/gamma', normalized: true}), {code: 'INVALID_PATH'});
  assert.throws(() => proposeWorkspaces(current, {type: 'add', alias: 'gamma', path: 'D:\\repos\\..\\gamma', normalized: true}), {code: 'INVALID_PATH'});
  assert.throws(() => proposeWorkspaces(current, {type: 'add', alias: 'gamma', path: ' D:\\repos\\gamma ', normalized: true}), {code: 'INVALID_PATH'});
  assert.throws(() => proposeWorkspaces(current, {type: 'add', alias: 'bad alias', path: 'D:\\repos\\gamma', normalized: true}), {code: 'INVALID_ALIAS'});
  assert.throws(() => proposeWorkspaces(current, {type: 'add', alias: 'ALPHA', path: 'D:\\repos\\gamma', normalized: true}), {code: 'ALIAS_CONFLICT'});
  assert.throws(() => proposeWorkspaces(current, {type: 'add', alias: 'gamma', path: 'd:/repos/alpha/', normalized: true}), {code: 'PATH_CONFLICT'});
  assert.throws(() => proposeWorkspaces(current, {type: 'add', alias: 'gamma', path: 'D:\\repos\\gamma', id: 'ws_alpha0000001', normalized: true}), {code: 'ID_CONFLICT'});
});

test('remove deletes only by id when host confirms zero references and preserves other records', () => {
  const current = base();
  const snapshot = structuredClone(current);
  const next = proposeWorkspaces(current, {
    type: 'remove',
    id: 'ws_alpha0000001',
    hasReferences: false,
    projectCount: 0,
    mountCount: 0,
  });

  assert.deepEqual(current, snapshot);
  assert.deepEqual(next, [snapshot[1]]);
});

test('remove rejects unknown references, nonzero counts, missing id, and last workspace', () => {
  const current = base();
  assert.throws(() => proposeWorkspaces(current, {type: 'remove', id: 'ws_alpha0000001'}), {code: 'REFERENCES_UNCONFIRMED'});
  assert.throws(() => proposeWorkspaces(current, {type: 'remove', id: 'ws_alpha0000001', hasReferences: true}), {code: 'REFERENCES_UNCONFIRMED'});
  assert.throws(() => proposeWorkspaces(current, {type: 'remove', id: 'ws_alpha0000001', hasReferences: false, projectCount: 1}), {code: 'WORKSPACE_REFERENCED'});
  assert.throws(() => proposeWorkspaces(current, {type: 'remove', id: 'ws_alpha0000001', hasReferences: false, mountCount: 2}), {code: 'WORKSPACE_REFERENCED'});
  assert.throws(() => proposeWorkspaces(current, {type: 'remove', id: 'missing', hasReferences: false}), {code: 'NOT_FOUND'});
  assert.throws(() => proposeWorkspaces([current[0]], {type: 'remove', id: 'ws_alpha0000001', hasReferences: false}), {code: 'LAST_WORKSPACE'});
});

test('add preserves explicit enabled:false and custom id, and rejects unsupported change types', () => {
  const next = proposeWorkspaces(base(), {
    type: 'add',
    id: 'ws_custom',
    alias: 'extra_1',
    path: 'D:\\repos\\extra-1',
    enabled: false,
    normalized: true,
  });
  assert.deepEqual(next[2], {
    id: 'ws_custom',
    alias: 'extra_1',
    path: 'D:\\repos\\extra-1',
    enabled: false,
  });
  assert.throws(() => proposeWorkspaces(base(), {type: 'rename', id: 'ws_alpha0000001'}), {code: 'INVALID_CHANGE'});
});
