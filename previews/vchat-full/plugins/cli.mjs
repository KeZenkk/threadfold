import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCli } from '../../../extension-center/cli.mjs';
export * from '../../../extension-center/cli.mjs';

const isDirectRun =
  typeof process.argv[1] === 'string' &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  runCli(process.argv.slice(2))
    .then((result) => {
      process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    })
    .catch((err) => {
      process.stderr.write(`${err?.message ?? String(err)}\n`);
      process.exitCode = 1;
    });
}