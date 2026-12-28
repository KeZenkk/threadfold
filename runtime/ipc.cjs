'use strict';

const fields = new Map([
  ['snapshot', ['revision']], ['send', ['requestId', 'revision', 'user']],
  ['steer', ['runId', 'inputId', 'user']],
  ['remove', ['runId', 'revision']], ['stop', ['runId']], ['retry', ['runId']],
]);

function fromMainFrame(event, contents, url) {
  const frame = event.senderFrame;
  return !!frame && event.sender === contents && frame === contents.mainFrame && frame.url === url;
}

function bridge(ipc, contents, url, topics) {
  const dirty = new Set();
  function notify(scope, event) {
    if (dirty.has(scope) || contents.isDestroyed() || contents.getURL() !== url) return;
    dirty.add(scope);
    contents.send('fold:changed', { scope, ...event });
  }
  ipc.handle('fold:command', async (event, input) => {
    if (!fromMainFrame(event, contents, url)) return { error: 'FORBIDDEN' };
    const keys = fields.get(input?.op);
    const session = topics.get(input?.scope);
    const hasOptionalImages = input?.op === 'send' && Object.hasOwn(input, 'images');
    const expectedKeys = keys ? (hasOptionalImages ? [...keys, 'images'] : keys) : null;
    if (!session || input.v !== 1 || !expectedKeys || Object.keys(input).length !== expectedKeys.length + 3 ||
        !['op', 'scope', 'v', ...expectedKeys].every(k => Object.hasOwn(input, k))) return { error: 'INVALID' };
    const { scope, revision, runId } = input;
    switch (input.op) {
      case 'snapshot': {
        if (!Number.isSafeInteger(revision) || revision < -1) return { error: 'INVALID' };
        dirty.delete(scope);
        return session.snapshot(revision);
      }
      case 'send': return session.send(input);
      case 'steer': {
        const ack = session.steer({ runId, inputId: input.inputId, user: input.user });
        return ack?.accepted ? { accepted: true } : ack;
      }
      case 'remove': return session.remove(runId, revision);
      case 'stop': case 'retry':
        return typeof runId === 'string' && runId.length === 36 && await session[input.op](runId);
    }
  });
  return { notify, dispose: () => ipc.removeHandler('fold:command') };
}
module.exports = { bridge, fromMainFrame };
