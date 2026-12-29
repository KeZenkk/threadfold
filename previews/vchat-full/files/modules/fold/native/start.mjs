import { basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { realpath, lstat, readFile } from 'node:fs/promises';
import { assembleHost } from './assembly.mjs';
import { fixtureModels } from './model-settings.mjs';

// Synthetic pilot only. No production profile, dynamic code path or model URL from IPC.
export async function openIsolatedFold({ app, getWindow, root, composerDraftStore }) {
  const env = process.env;
  if (app.isPackaged || env.VCPCHAT_E2E_TEST !== '1' || !env.VCPCHAT_APP_DATA_DIR ||
      !/^vcpchat-pjomr-[a-zA-Z0-9]{6}$/.test(basename(root)) ||
      resolve(root) !== resolve(env.VCPCHAT_APP_DATA_DIR) ||
      !(await lstat(root)).isDirectory() || dirname(await realpath(root)) !== await realpath(tmpdir()) ||
      await readFile(join(root, '.fold-fixture'), 'utf8') !== 'pjomr-isolated-v1') {
    throw Error('FOLD_REQUIRES_ISOLATED_FIXTURE');
  }
  // Fixture launcher only: no IPC grants, account secrets or user-selected destinations.
  const continuity = env.VCPCHAT_FOLD_CONTINUITY === undefined ? undefined : {
    serviceId:env.VCPCHAT_FOLD_FIXTURE_ID, epoch:Number(env.VCPCHAT_FOLD_EPOCH),
    enabled:env.VCPCHAT_FOLD_CONTINUITY === 'allow' ? true : env.VCPCHAT_FOLD_CONTINUITY === 'revoke' ? false : undefined,
  };
  const multi = env.VCPCHAT_FOLD_ROUTING === 'new';
  if (env.VCPCHAT_FOLD_ROUTING !== undefined && !multi) throw Error('INVALID_FOLD_ROUTING');
  const manifest=env.VCPCHAT_FOLD_MODEL_FIXTURES;
  delete env.VCPCHAT_FOLD_MODEL_FIXTURES;
  if (manifest!==undefined && (!multi || !continuity)) throw Error('INVALID_MODEL_MODE');
  const abilities=env.VCPCHAT_FOLD_ABILITY_FIXTURE;
  delete env.VCPCHAT_FOLD_ABILITY_FIXTURE;
  if (abilities!==undefined && (manifest===undefined || env.VCPCHAT_FOLD_SAMPLE_TOOLS==='1')) throw Error('INVALID_ABILITY_FIXTURE');
  const review=env.VCPCHAT_FOLD_REVIEW_MS;
  delete env.VCPCHAT_FOLD_REVIEW_MS;
  if (review!==undefined && abilities===undefined) throw Error('INVALID_FIXTURE_REVIEW');
  const evidence=env.VCPCHAT_FOLD_EVIDENCE_FIXTURE;
  delete env.VCPCHAT_FOLD_EVIDENCE_FIXTURE;
  if (evidence!==undefined && abilities===undefined) throw Error('INVALID_EVIDENCE_FIXTURE');
  const services=env.VCPCHAT_FOLD_SERVICE_FIXTURE;
  delete env.VCPCHAT_FOLD_SERVICE_FIXTURE;
  if(services!==undefined && abilities===undefined) throw Error('INVALID_SERVICE_GRANT');
  const settings=manifest===undefined ? undefined : fixtureModels(root,manifest,abilities,review,evidence,undefined,services);
  const plan=env.VCPCHAT_FOLD_HANDOFF;
  delete env.VCPCHAT_FOLD_HANDOFF;
  if(plan!==undefined && (!multi || !settings || !continuity?.enabled)) throw Error('HANDOFF_DENIED');
  const handoff=plan===undefined?undefined:JSON.parse(plan);
  if(plan!==undefined && !handoff?.topic) throw Error('HANDOFF_DENIED');
  return assembleHost({app,getWindow,root,composerDraftStore,continuity,settings,multi,handoff,
    sampleTools:env.VCPCHAT_FOLD_SAMPLE_TOOLS==='1',port:Number(env.S12_PORT)});
}
