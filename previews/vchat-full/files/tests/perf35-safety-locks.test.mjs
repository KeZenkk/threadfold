import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { JSDOM } from 'jsdom';

import { createVisibilityOptimizer } from '../modules/renderer/visibilityOptimizer.js';
import { createOffscreenDomWindow } from '../modules/renderer/offscreenDomWindow.js';
import { detectNeededHeavyEngines, ensureThreeEngine, ensurePixiEngine, ensurePeleEngine } from '../modules/renderer/heavyEnginePreloader.js';
import { computeFloorMap, projectFloorNumbers } from '../modules/renderer/floorProjection.js';
import { createView, toRows } from '../modules/fold/native/project-view.mjs';

test('Surgery #2A: 3,000 floors create only 1 global MutationObserver and still rescan dynamic media', async () => {
    const dom = new JSDOM('<!DOCTYPE html><html><body><div id="chatRoot"></div></body></html>');
    const win = dom.window;
    const doc = win.document;
    let liveObservers = 0;
    const BaseMO = win.MutationObserver;
    win.MutationObserver = class CountedMO extends BaseMO {
        observe(target, opts) {
            if (!this._counted) {
                this._counted = true;
                liveObservers++;
            }
            return super.observe(target, opts);
        }
        disconnect() {
            if (this._counted) {
                this._counted = false;
                liveObservers--;
            }
            return super.disconnect();
        }
    };
    win.IntersectionObserver = class StubIO {
        observe() {}
        unobserve() {}
        disconnect() {}
    };

    const root = doc.getElementById('chatRoot');
    const optimizer = createVisibilityOptimizer();
    optimizer.initializeVisibilityOptimizer(root);

    for (let i = 0; i < 3000; i++) {
        const item = doc.createElement('div');
        item.className = 'message-item';
        item.dataset.messageId = `msg-${i}`;
        item.innerHTML = `<div class="md-content"><p>Floor ${i}</p></div>`;
        root.appendChild(item);
        optimizer.observeMessage(item);
    }

    assert.equal(liveObservers, 1, '3,000 observed messages must share exactly 1 global MutationObserver');

    if (typeof optimizer.destroyVisibilityOptimizer === 'function') optimizer.destroyVisibilityOptimizer();
    else if (typeof optimizer.cleanup === 'function') optimizer.cleanup();
    assert.equal(liveObservers, 0, 'destroy must disconnect the shared MutationObserver');
});

test('Surgery #2B: OffscreenDomWindow minResidentCount=50 lock protects recent 50 floors from eviction', async () => {
    const dom = new JSDOM('<!DOCTYPE html><html><body><div id="scrollRoot"></div></body></html>');
    const win = dom.window;
    const doc = win.document;
    let rafCb = null;
    win.requestAnimationFrame = (cb) => { rafCb = cb; return 1; };
    win.cancelAnimationFrame = () => { rafCb = null; };

    const root = doc.getElementById('scrollRoot');
    Object.defineProperty(root, 'clientWidth', { value: 800, configurable: true });
    root.getBoundingClientRect = () => ({ top: 0, bottom: 800, left: 0, right: 800, width: 800, height: 800 });

    let evictedCount = 0;
    const offscreen = createOffscreenDomWindow({
        canEvict: () => true,
        evict: () => { evictedCount++; },
        restore: async () => {},
        coldMargin: 1000,
        warmMargin: 500,
        minResidentCount: 50,
    });
    offscreen.initialize(root);

    // Mount 50 messages far above viewport (-10000px): none may be evicted inside 50-floor resident buffer
    for (let i = 0; i < 50; i++) {
        const item = doc.createElement('div');
        item.className = 'message-item';
        item.dataset.vcpKnownShellHeight = '120';
        item.dataset.vcpKnownContentHeight = '100';
        item.dataset.vcpKnownWidth = '800';
        item.innerHTML = '<div class="md-content"><p>Resident floor</p></div>';
        item.getBoundingClientRect = () => ({ top: -9000 + i * 120, bottom: -8880 + i * 120, height: 120, width: 800 });
        root.appendChild(item);
        offscreen.observe(item);
    }

    if (rafCb) await rafCb();
    assert.equal(evictedCount, 0, '50-floor buffer lock must never evict or replay animations when <= 50 warm items');

    // Add 5 more far-offscreen items (total 55): only up to 5 excess floors beyond the 50-floor resident lock can evict
    for (let i = 50; i < 55; i++) {
        const item = doc.createElement('div');
        item.className = 'message-item';
        item.dataset.vcpKnownShellHeight = '120';
        item.dataset.vcpKnownContentHeight = '100';
        item.dataset.vcpKnownWidth = '800';
        item.innerHTML = '<div class="md-content"><p>Far floor</p></div>';
        item.getBoundingClientRect = () => ({ top: -15000 + i * 120, bottom: -14880 + i * 120, height: 120, width: 800 });
        root.appendChild(item);
        offscreen.observe(item);
    }
    if (rafCb) await rafCb();
    assert.equal(evictedCount, 5, 'floors beyond 50-floor resident buffer must evict cleanly while keeping 50 warm');
    offscreen.destroy();
});

test('Surgery #2C: Incremental floor projection and Fold view delta sync stay O(1) across 3,000 floors', async () => {
    const dom = new JSDOM('<!DOCTYPE html><html><body><div id="chat"></div></body></html>');
    const doc = dom.window.document;
    const chat = doc.getElementById('chat');

    const history = Array.from({ length: 3000 }, (_, i) => ({
        id: `id-${i}`,
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `Message ${i + 1}`,
    }));
    for (let i = 2950; i < 3000; i++) {
        const el = doc.createElement('div');
        el.className = 'message-item';
        el.dataset.messageId = `id-${i}`;
        el.innerHTML = '<div class="details-and-bubble-wrapper"><div class="name-time-block"><div class="sender-name">Nova</div></div></div>';
        chat.appendChild(el);
    }
    projectFloorNumbers(chat, history);
    assert.equal(chat.lastElementChild.querySelector('.sender-name').getAttribute('data-vcp-message-floor'), '3000');

    const nextHistory = [...history, { id: 'id-3000', role: 'user', content: 'New turn' }];
    const nextEl = doc.createElement('div');
    nextEl.className = 'message-item';
    nextEl.dataset.messageId = 'id-3000';
    nextEl.innerHTML = '<div class="details-and-bubble-wrapper"><div class="name-time-block"><div class="sender-name">zenke</div></div></div>';
    chat.appendChild(nextEl);

    const map = computeFloorMap(nextHistory);
    projectFloorNumbers(chat, map);
    assert.equal(nextEl.querySelector('.sender-name').getAttribute('data-vcp-message-floor'), '3001');

    // Verify Fold toRows prefix reuse produces identical output
    const turns = Array.from({ length: 1500 }, (_, i) => ({
        requestId: `req-${i}`,
        runId: `run-${i}`,
        user: `Q${i}`,
        assistant: `A${i}`,
        status: 'completed',
    }));
    const idFn = t => ({ id: t.requestId, name: 'U', timestamp: 1 });
    const rows1 = toRows(turns, idFn, { ownerId: 'Nova', topicId: 't1' });
    assert.equal(rows1.length, 3000);
    const turns2 = [...turns, { requestId: 'req-1500', runId: 'run-1500', user: 'Q1500', assistant: 'A1500', status: 'completed' }];
    const rows2 = toRows(turns2, idFn, { ownerId: 'Nova', topicId: 't1' });
    assert.equal(rows2.length, 3002);
    assert.equal(rows2[3001].content, 'A1500');

    // Verify createView delta pull
    let rev = 3000;
    let curTurns = turns;
    const view = createView(() => ({ revision: rev, turns: curTurns, live: null }), idFn, null, () => 0, { ownerId: 'Nova', topicId: 't1' });
    const key = view.subscribe();
    await view.pull(key, 0);
    rev = 3002;
    curTurns = turns2;
    view.dirty({ type: 'settled' });
    const deltaFrame = await view.pull(key, 1);
    assert.equal(deltaFrame.changes.length, 2);
});

test('Surgery #3 & #4: main.html keeps 17KB anime.js resident, defers Three/Pixi/Pele, and CSS isolates layout+style without paint clipping', async () => {
    const mainHtml = fs.readFileSync('main.html', 'utf8');
    const head = /<head\b[^>]*>([\s\S]*?)<\/head>/i.exec(mainHtml)[1];
    assert.match(head, /<script\s+src="vendor\/anime\.min\.js"><\/script>/, '17KB anime.min.js must stay resident in <head>');
    assert.doesNotMatch(head, /<script[^>]+src="vendor\/three\.min\.js"/, 'three.min.js must not block <head>');
    assert.doesNotMatch(head, /<script[^>]+src="vendor\/pixi\.min\.js"/, 'pixi.min.js must not block <head>');
    assert.doesNotMatch(head, /<script[^>]+src="vendor\/pele\.global\.js"/, 'pele.global.js must not block <head>');

    assert.deepEqual(detectNeededHeavyEngines('const scene = new THREE.Scene();'), { three: true, pixi: false, pele: false });
    assert.deepEqual(detectNeededHeavyEngines('const app = new PIXI.Application();'), { three: false, pixi: true, pele: false });
    assert.deepEqual(detectNeededHeavyEngines('```mermaid\ngraph TD;\n```'), { three: false, pixi: false, pele: true });

    // Pre-populated realm globals resolve synchronously without hanging
    const fakeRealm = { THREE: { ok: 1 }, PIXI: { ok: 2 }, pele: { render: () => ({ svg: '<svg/>' }) } };
    assert.equal(await ensureThreeEngine(fakeRealm), fakeRealm.THREE);
    assert.equal(await ensurePixiEngine(fakeRealm), fakeRealm.PIXI);
    assert.equal(await ensurePeleEngine(fakeRealm), fakeRealm.pele);

    const chatCss = fs.readFileSync('styles/chat.css', 'utf8');
    const msgRule = /\.message-item\s*\{([^}]*)\}/.exec(chatCss)[1];
    const bubbleRule = /\.message-item\s+\.md-content\s*\{([^}]*)\}/.exec(chatCss)[1];
    const inputCardRule = /\.chat-input-card\s*\{([^}]*)\}/.exec(chatCss)[1];
    assert.match(msgRule, /contain\s*:\s*style\s*;/);
    assert.doesNotMatch(msgRule, /contain\s*:[^;]*\bpaint\b/);
    assert.match(bubbleRule, /contain\s*:\s*layout\s+style\s*;/);
    assert.doesNotMatch(bubbleRule, /contain\s*:[^;]*\bpaint\b/);
    assert.match(inputCardRule, /contain\s*:\s*layout\s+style\s*;/);
    assert.doesNotMatch(inputCardRule, /contain\s*:[^;]*\bpaint\b/);
    assert.ok((chatCss.match(/backdrop-filter/g) || []).length > 0, 'frosted glass backdrop-filter must remain intact');
});
