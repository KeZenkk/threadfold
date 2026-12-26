import test from 'node:test';
import { probe } from '../scripts/pi-probe.mjs';

for (const mode of ['plain', 'allowed', 'denied', 'truncated']) {
  test(`Pi: ${mode}`, { timeout: 10000 }, () => probe(mode));
}
