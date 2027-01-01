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
  assert.equal(el('agentModel').hidden,true);
  const face=form.querySelector('.ar-model-face');
  assert.equal(face.tagName,'BUTTON');
  let opens=0;
  el('openModelSelectBtn').addEventListener('click',e=>{e.stopImmediatePropagation();opens++},{capture:true});
  face.click();assert.equal(opens,1);
  form.querySelectorAll('.ar-mark')[3].click();
  const field=form.querySelector('.ar-row:nth-child(4) input:last-of-type');
  field.value='custom_high';field.dispatchEvent(new w.Event('input',{bubbles:true}));
  await save();
  assert.equal(saved.at(-1).foldEffortPresets[0].levels[3].value,'custom_high');
  assert(!Object.hasOwn(saved.at(-1),'stripRegexes'));
  switchTo('two');assert.equal(form.querySelector('.ar-current').textContent,'默认');
  switchTo('one');assert.equal(form.querySelector('.ar-current').textContent,'xhigh');
  el('agentTemperature').value='0.47';
  ui.applyQuickChoice('alice',selected.config,'two');
  check('two',false);assert.equal(el('agentTemperature').value,'0.47');
  el('ar-option-2').click();assert(el('foldGemini').checked);await save();
  switchTo('one');el('ar-option-3').click();assert(el('foldClaude').checked);await save();
  assert.deepEqual(saved.at(-1).foldNativeProtocols,{two:'gemini',one:'anthropic'});
  await ui.reloadAgentSettings('alice');assert(el('foldClaude').checked);
  switchTo('two');assert(el('foldGemini').checked);el('ar-option-1').click();await save();
  assert.deepEqual(saved.at(-1).foldNativeProtocols,{one:'anthropic'});
  assert.deepEqual(saved.at(-1).foldChatModels,['two']);
});
