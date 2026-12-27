import test from 'node:test';
import { probe, probeChanges } from '../scripts/pi-probe.mjs';

for (const hook of ['prepareNextTurn', 'prepareRequest']) {
  test(`Pi: projection and tool declaration timing at ${hook}`, () => probeChanges(hook));
}

for (const mode of ['plain', 'allowed', 'denied', 'truncated']) {
  test(`Pi: ${mode}`, { timeout: 10000 }, () => probe(mode));
}
