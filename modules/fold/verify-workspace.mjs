import assert from 'node:assert/strict';
import {readFile,realpath} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {createRequire} from 'node:module';
import {fileURLToPath,pathToFileURL} from 'node:url';

const root=resolve(import.meta.dirname,'../..');
const read=async file=>JSON.parse(await readFile(join(root,file),'utf8'));
const dir='modules/fold';
const pkg=await read(`${dir}/package.json`);
const app=await read('package.json');
const {packages}=await read('package-lock.json');
assert(app.workspaces.includes(dir));
assert.deepEqual(packages[''].workspaces,app.workspaces);
assert.deepEqual(packages[dir].dependencies,pkg.dependencies);
const link=`node_modules/${pkg.name}`;
assert.equal(packages[link].link,true);
assert.equal(packages[link].resolved,dir);
assert.equal(await realpath(join(root,link)),await realpath(join(root,dir)));
async function dependency(scope,name,pin) {
  const from=join(root,scope,'package.json');
  const entry=scope ? fileURLToPath(import.meta.resolve(name)) : createRequire(from).resolve(name);
  const nested=`${scope}/node_modules/${name}`;
  const target=packages[nested]?nested:`node_modules/${name}`;
  const path=await realpath(join(root,target));
  assert.equal(packages[target].version,pin,name);
  assert.equal((await read(`${target}/package.json`)).version,pin,name);
  const relative=await realpath(entry);
  assert(relative.startsWith(join(path,'/')),`unexpected resolution: ${name}`);
  await import(pathToFileURL(relative).href);
  console.log(target,pin);
}
await dependency('','undici',app.dependencies.undici);
for (const [name,pin] of Object.entries(pkg.dependencies)) await dependency(dir,name,pin);
assert.equal(typeof (await import('node:sqlite')).DatabaseSync,'function');
console.log('Fold workspace OK (dependencies only)');
