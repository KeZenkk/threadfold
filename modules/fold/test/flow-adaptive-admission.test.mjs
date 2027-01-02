import test from 'node:test';
import a from 'node:assert/strict';
import { loopback, input, frame, done } from '../test/fixtures/topic-loop.mjs';
import { createResponder } from '../runtime/agent.mjs';
import { flowPack } from '../flow/flow-pack.mjs';
for (const kind of ['ordinary', 'wrong-run', 'not-wake'])
  for (const target of ['forge', 'river'])
    test(`background ${kind} denied before ${target}`, async (t) => {
      const p = await loopback(t, (res) => res.end(frame('no', 'stop') + done));
      const x = input('continue');
      x.history.turns.at(-1).background = true;
      let touched = 0;
      const pack = flowPack(
        { name: 'flow_plan', execute() {}, description: 'plan', parameters: {} },
        { wake: kind !== 'not-wake', runId: kind === 'wrong-run' ? 'other' : x.runId },
      );
      const respond = createResponder(
        { ...p.profile('test'), desktop: true },
        {
          openFlow: () => (kind === 'ordinary' ? undefined : pack),
          snapshot: async () => {
            touched++;
            return {};
          },
          ...(target === 'forge'
            ? {
                openProject() {
                  touched++;
                },
              }
            : { historyPairs: 4 }),
        },
      );
      await a.rejects(respond(x), /FORBIDDEN/);
      a.equal(touched, 0);
      a.equal(p.requests.length, 0);
    });
