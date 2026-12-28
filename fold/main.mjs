import { bootDirectory } from '../desktop/vchat/shell.mjs';
import { createMainChatThemeOwner } from '../modules/renderer/mainChatThemeOwner.js';

const get = id => document.getElementById(id);
const tabs = [...document.querySelectorAll('.sidebar-tabs [data-tab]')];
const panels = { agents: get('tabContentAgents'), topics: get('tabContentTopics') };
function showTab(tab) {
  for (const button of tabs) {
    const panel = panels[button.dataset.tab];
    if (!panel) continue;
    const active = button.dataset.tab === tab;
    button.classList.toggle('active', active);
    button.setAttribute('aria-selected', String(active));
    button.tabIndex = active ? 0 : -1;
    panel.classList.toggle('active', active);
    panel.setAttribute('aria-hidden', String(!active));
    panel.hidden = !active;
  }
}
for (const button of tabs) {
  const tab = button.dataset.tab;
  if (tab === 'settings') {
    button.setAttribute('aria-haspopup', 'dialog');
    button.addEventListener('click', () => get('nextUiAccountSettingsBtn').click());
    continue;
  }
  button.role = 'tab';
  button.setAttribute('aria-controls', panels[tab].id);
  button.addEventListener('click', () => showTab(tab));
  button.addEventListener('keydown', event => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const next = event.key === 'Home' ? 'agents' : event.key === 'End' || tab === 'agents' ? 'topics' : 'agents';
    showTab(next);
    tabs.find(b => b.dataset.tab === next).focus();
  });
}
showTab('agents');
get('showTopics').addEventListener('click', () => showTab('topics'));
get('agentList').addEventListener('click', e => {
  if (e.target.closest('button')) showTab('topics');
});
get('nextUiHomeTab').addEventListener('click', () => get('messageInput').focus());

const trigger = get('nextUiPresentationBtn');
const menu = get('nextUiChatPresentationSwitcher');
const select = get('messageMode');
const options = [...menu.querySelectorAll('[data-presentation-mode]')];
const preferences = {};
const theme = createMainChatThemeOwner({
  documentRef: document,
  settingsOwner: { get: () => preferences, update: (key, value) => { preferences[key] = value; } },
  syncControls(mode) {
    for (const option of options) {
      const active = option.dataset.presentationMode === mode;
      option.classList.toggle('active', active);
      option.setAttribute('aria-checked', String(active));
      option.tabIndex = active ? 0 : -1;
    }
  },
});
function setOpen(open) {
  menu.classList.toggle('is-open', open);
  trigger.setAttribute('aria-expanded', String(open));
  menu.inert = !open;
}
function choose(option) {
  const mode = option.dataset.presentationMode;
  select.value = mode === 'bubble' ? 'default' : mode;
  select.dispatchEvent(new Event('change', { bubbles: true }));
}
setOpen(false);
trigger.addEventListener('click', () => {
  setOpen(menu.inert);
  if (!menu.inert) menu.querySelector('.active')?.focus();
});
for (const option of options) option.addEventListener('click', () => {
  choose(option);
  setOpen(false);
  trigger.focus();
});
menu.addEventListener('keydown', event => {
  const direction = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -1, ArrowDown: 1 }[event.key];
  if (!direction) return;
  event.preventDefault();
  const option = options.at((options.indexOf(event.target) + direction) % options.length);
  choose(option);
  option.focus();
});
for (const type of ['pointerdown', 'focusin']) document.addEventListener(type, event => {
  if (!menu.inert && !trigger.parentElement.contains(event.target)) setOpen(false);
});
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || menu.inert) return;
  event.preventDefault();
  setOpen(false);
  trigger.focus();
});
window.addEventListener('pagehide', theme.dispose, { once: true });
await bootDirectory(globalThis.foldRegistry, theme);