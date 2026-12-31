import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { renderAgentSettingsSurface } from '../../settings/schema/sidebar-surfaces.js';

test('desktop model protocol: form draft, quick switch, save, reload and reset', async t => {
  const { window: w } = new JSDOM('<main id="agentSettingsContainer"></main>', {
    runScripts: 'outside-only', pretendToBeVisual: true, url: 'https://fixture.invalid'
  });
  t.after(() => w.close());
  w.structuredClone = structuredClone;
  w.ResizeObserver = w.IntersectionObserver = class { observe() {} disconnect() {} };
  const el = id => w.document.getElementById(id);
  const host = el('agentSettingsContainer');
  const form = renderAgentSettingsSurface(host);
  w.eval(await readFile(new URL('../../settingsManager.js', import.meta.url), 'utf8'));
  const a = { id: 'alice', type: 'agent', config: { name: 'Alice', model: 'one' } };
  const b = { id: 'bob', type: 'agent', config: { name: 'Bob', model: 'two' } };
  let selected = a;
  const saved = [];
  const ui = w.settingsManager;
  ui.init({
    elements: { agentSettingsContainer: host },
    refs: { currentSelectedItemRef: { get: () => selected, set: value => { selected = value; } } },
    uiHelper: { showToastNotification() {}, showSaveFeedback() {} },
    mainRendererFunctions: { getCroppedFile: () => null },
    electronAPI: {
      getAgentConfig: async () => selected.config,
      async saveAgentConfig(id, config) {
        assert.equal(id, selected.id);
        saved.push(structuredClone(config));
        selected.config = { ...selected.config, ...config };
        return { success: true };
      }
    }
  });
  function switchTo(id, event = 'change') {
    const input = el('agentModel');
    input.value = id;
    input.dispatchEvent(new w.Event(event, { bubbles: true }));
  }
  function check(id, chat) {
    assert.equal(el('agentModel').value, id);
    assert.equal(el('foldChat').checked, chat);
    assert.equal(el('foldResponses').checked, !chat);
  }
  async function save() {
    const ack = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(Error('save timeout')), 3000);
      form.addEventListener('vcp-settings-save-result', event => {
        clearTimeout(timeout);
        resolve(event.detail);
      }, { once: true });
    });
    form.dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
    assert.equal((await ack).success, true);
  }
  await ui.displaySettingsForItem(a);
  check('one', false);
  el('foldChat').click();
  switchTo('two'); check('two', false);
  switchTo('one', 'input'); check('one', true);
  selected = b;
  await ui.displaySettingsForItem(b);
  switchTo('one'); check('one', false);
  selected = a;
  await ui.displaySettingsForItem(a);
  check('one', true);
  await save();
  assert.deepEqual(saved.at(-1).foldChatModels, ['one']);
  await ui.reloadAgentSettings('alice'); check('one', true);
  el('foldResponses').click();
  await save();
  assert.deepEqual(saved.at(-1).foldChatModels, []);
});
