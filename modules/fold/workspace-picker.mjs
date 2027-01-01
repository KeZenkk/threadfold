import {isAbsolute} from 'node:path';
import {hash} from './native/forge-contract.mjs';

const ALIAS_RE = /^[a-z0-9_-]{1,64}$/;
const WIN_ABS_RE = /^[a-zA-Z]:[\\/]/;
const UNC_RE = /^\\\\[^\\/]+[\\/][^\\/]+/;

const fail = (code, message) => {
  const err = new Error(message);
  err.code = code;
  throw err;
};

const normalizeAlias = value => {
  if (typeof value !== 'string') fail('INVALID_ALIAS', 'Workspace alias must be a string');
  const alias = value.trim().toLowerCase();
  if (!ALIAS_RE.test(alias)) fail('INVALID_ALIAS', 'Workspace alias must match /^[a-z0-9_-]{1,64}$/');
  return alias;
};

const isAbsPath = value => typeof value === 'string' && value.length > 0 && (isAbsolute(value) || WIN_ABS_RE.test(value) || UNC_RE.test(value));

const isNormalizedPath = value => {
  if (!isAbsPath(value)) return false;
  if (value !== value.trim() || value.includes('\0')) return false;
  const trimmed = value.length > 1 && !/^[a-zA-Z]:[\\/]$/.test(value)
    ? value.replace(/[\\/]+$/, '')
    : value;
  const parts = trimmed.split(/[\\/]+/).filter(Boolean);
  if (parts.some(seg => seg === '.' || seg === '..')) return false;
  return true;
};

const pathKey = value => value
  .replace(/\\/g, '/')
  .replace(/\/+$/, match => (value === match ? '/' : ''))
  .replace(/^([a-zA-Z]:)$/, '$1/')
  .toLowerCase();

const cloneEntry = entry => ({
  ...entry,
  id: entry.id,
  alias: entry.alias,
  path: entry.path,
  enabled: entry.enabled !== false,
});

const validateCurrent = current => {
  if (!Array.isArray(current)) fail('INVALID_CURRENT', 'Current workspace list must be an array');
  const ids = new Set();
  const aliases = new Set();
  const paths = new Set();
  const cloned = [];
  for (const item of current) {
    if (!item || typeof item !== 'object') fail('INVALID_CURRENT', 'Invalid workspace entry');
    const alias = normalizeAlias(item.alias);
    if (typeof item.path !== 'string' || !isAbsPath(item.path)) fail('INVALID_CURRENT', 'Existing workspace path must be absolute');
    const id = typeof item.id === 'string' && item.id.length > 0 ? item.id : null;
    if (!id) fail('INVALID_CURRENT', 'Existing workspace entry requires a non-empty id');
    const pk = pathKey(item.path);
    if (ids.has(id) || aliases.has(alias) || paths.has(pk)) fail('INVALID_CURRENT', 'Duplicate id, alias, or path in current workspaces');
    ids.add(id);
    aliases.add(alias);
    paths.add(pk);
    cloned.push(cloneEntry(item));
  }
  return {cloned, ids, aliases, paths};
};

/**
 * Pure transition for forge-host workspace records ({id, alias, path, enabled}).
 *
 * @param {Array<{id:string,alias:string,path:string,enabled?:boolean}>} current
 * @param {{type:'add',alias:string,path:string,id?:string,enabled?:boolean,normalized?:boolean}
 *       | {type:'remove',id:string,hasReferences?:boolean,projectCount?:number,mountCount?:number}} change
 * @returns {Array<{id:string,alias:string,path:string,enabled:boolean}>}
 */
export function proposeWorkspaces(current, change) {
  const {cloned, ids, aliases, paths} = validateCurrent(current);
  if (!change || typeof change !== 'object') fail('INVALID_CHANGE', 'Workspace change must be an object');

  if (change.type === 'add') {
    if (change.normalized !== true) {
      fail('PATH_NOT_NORMALIZED', 'Added workspace path must be confirmed normalized by the host main process');
    }
    const alias = normalizeAlias(change.alias);
    const target = change.path;
    if (typeof target !== 'string' || !isNormalizedPath(target)) {
      fail('INVALID_PATH', 'Workspace path must be a normalized absolute path');
    }
    if (aliases.has(alias)) fail('ALIAS_CONFLICT', `Workspace alias already exists: ${alias}`);
    const pk = pathKey(target);
    if (paths.has(pk)) fail('PATH_CONFLICT', `Workspace path already exists: ${target}`);

    const id = change.id ?? 'ws_' + hash(alias + ':' + target.toLowerCase()).slice(0, 12);
    if (typeof id !== 'string' || !id.length) fail('INVALID_ID', 'Workspace id must be a non-empty string');
    if (ids.has(id)) fail('ID_CONFLICT', `Workspace id already exists: ${id}`);

    return [
      ...cloned,
      {
        id,
        alias,
        path: target,
        enabled: change.enabled !== false,
      },
    ];
  }

  if (change.type === 'remove') {
    if (typeof change.id !== 'string' || !change.id.length) {
      fail('INVALID_ID', 'Remove change requires a non-empty workspace id');
    }
    if (change.hasReferences !== false) {
      fail('REFERENCES_UNCONFIRMED', 'Host must confirm no project or mount references before removing a workspace');
    }
    if (
      (change.projectCount !== undefined && change.projectCount !== 0) ||
      (change.mountCount !== undefined && change.mountCount !== 0)
    ) {
      fail('WORKSPACE_REFERENCED', 'Cannot remove workspace while project or mount references exist');
    }
    const idx = cloned.findIndex(item => item.id === change.id);
    if (idx < 0) fail('NOT_FOUND', `Workspace id not found: ${change.id}`);
    if (cloned.length <= 1) fail('LAST_WORKSPACE', 'Cannot remove the last remaining workspace');
    return cloned.filter(item => item.id !== change.id);
  }

  fail('INVALID_CHANGE', `Unsupported workspace change type: ${String(change.type)}`);
}
