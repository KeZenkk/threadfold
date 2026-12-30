// modules/renderer/heavyEnginePreloader.js
// Three.js / Pixi.js (+ CSP unsafe-eval polyfill) / Pele 图表引擎按需加载与流式提前后台预热器
// 17KB anime.min.js 保持首屏 <head> 常驻以确保零漏判；三大重型引擎移出首屏同步阻塞并在流式期无感预热。

const engineTasksByRealm = new WeakMap();

const THREE_HINT_RE = /\bTHREE\b|three(?:\.min|\.module)?\.js/i;
const PIXI_HINT_RE = /\bPIXI\b|pixi(?:-unsafe-eval)?(?:\.min)?\.js/i;
const PELE_HINT_RE = /(?:`{3,}|~{3,})\s*mermaid\b|class\s*=\s*["'][^"']*\bmermaid(?:-placeholder)?\b/i;

function getRealmTaskMap(realm) {
    let map = engineTasksByRealm.get(realm);
    if (!map) {
        map = new Map();
        engineTasksByRealm.set(realm, map);
    }
    return map;
}

function appendLocalVendorScript(realm, src, validateLoaded, timeoutMs = 15000) {
    const doc = realm?.document;
    if (!doc?.createElement || !doc?.head) {
        return Promise.reject(new Error(`Document head unavailable for ${src}`));
    }
    return new Promise((resolve, reject) => {
        const script = doc.createElement('script');
        script.async = true;
        script.src = src;
        let settled = false;
        const finish = (err) => {
            if (settled) return;
            settled = true;
            if (typeof realm.clearTimeout === 'function') realm.clearTimeout(timer);
            script.onload = null;
            script.onerror = null;
            if (err) {
                script.remove?.();
                reject(err);
            } else {
                resolve();
            }
        };
        const timer = typeof realm.setTimeout === 'function'
            ? realm.setTimeout(() => finish(new Error(`Loading ${src} timed out`)), timeoutMs)
            : null;
        script.onload = () => {
            if (!validateLoaded || validateLoaded()) finish(null);
            else finish(new Error(`Loaded ${src} without expected global`));
        };
        script.onerror = () => finish(new Error(`Failed to load ${src}`));
        doc.head.appendChild(script);
    });
}

function runCachedEngineTask(realm, key, loader) {
    if (!realm || (typeof realm !== 'object' && typeof realm !== 'function')) {
        return Promise.resolve(null);
    }
    const tasks = getRealmTaskMap(realm);
    if (tasks.has(key)) return tasks.get(key);
    const task = Promise.resolve().then(loader);
    tasks.set(key, task);
    task.catch(() => {
        if (tasks.get(key) === task) tasks.delete(key);
    });
    return task;
}

export function ensureThreeEngine(realm = typeof window !== 'undefined' ? window : null) {
    if (!realm) return Promise.resolve(null);
    if (realm.THREE) return Promise.resolve(realm.THREE);
    return runCachedEngineTask(realm, 'three', async () => {
        if (realm.THREE) return realm.THREE;
        await appendLocalVendorScript(realm, 'vendor/three.min.js', () => Boolean(realm.THREE));
        return realm.THREE;
    });
}

export function ensurePixiEngine(realm = typeof window !== 'undefined' ? window : null) {
    if (!realm) return Promise.resolve(null);
    // 若宿主或测试已预先注入 PIXI（或已完成懒加载 + CSP 补丁），直接零等待复用
    if (realm.PIXI && (realm.__vcpPixiLazyLoaded !== true || realm.__vcpPixiUnsafeEvalReady === true)) {
        return Promise.resolve(realm.PIXI);
    }
    return runCachedEngineTask(realm, 'pixi', async () => {
        if (!realm.PIXI) {
            realm.__vcpPixiLazyLoaded = true;
            await appendLocalVendorScript(realm, 'vendor/pixi.min.js', () => Boolean(realm.PIXI));
        }
        if (realm.__vcpPixiLazyLoaded && !realm.__vcpPixiUnsafeEvalReady) {
            await appendLocalVendorScript(realm, 'vendor/pixi-unsafe-eval.min.js', () => Boolean(realm.PIXI));
            realm.__vcpPixiUnsafeEvalReady = true;
        }
        return realm.PIXI;
    });
}

export function ensurePeleEngine(realm = typeof window !== 'undefined' ? window : null) {
    if (!realm) return Promise.resolve(null);
    if (typeof realm.pele?.render === 'function') return Promise.resolve(realm.pele);
    return runCachedEngineTask(realm, 'pele', async () => {
        if (typeof realm.pele?.render === 'function') return realm.pele;
        await appendLocalVendorScript(realm, 'vendor/pele.global.js', () => typeof realm.pele?.render === 'function');
        return realm.pele;
    });
}

export function detectNeededHeavyEngines(sourceText) {
    if (typeof sourceText !== 'string' || !sourceText) {
        return { three: false, pixi: false, pele: false };
    }
    return {
        three: THREE_HINT_RE.test(sourceText),
        pixi: PIXI_HINT_RE.test(sourceText),
        pele: PELE_HINT_RE.test(sourceText),
    };
}

export function prewarmHeavyEnginesForText(sourceText, realm = typeof window !== 'undefined' ? window : null) {
    if (!realm || typeof sourceText !== 'string' || !sourceText) return;
    // 在无真实浏览器网络栈的纯 JSDOM 单测中不盲插外部脚本，避免未挂载虚拟资源加载器时挂起
    if (realm.navigator?.userAgent && /jsdom/i.test(realm.navigator.userAgent) && !realm.__vcpEnableLazyScriptInJsdom) {
        return;
    }
    if (!realm.THREE && THREE_HINT_RE.test(sourceText)) {
        void ensureThreeEngine(realm).catch(() => {});
    }
    if (!realm.PIXI && PIXI_HINT_RE.test(sourceText)) {
        void ensurePixiEngine(realm).catch(() => {});
    }
    if (typeof realm.pele?.render !== 'function' && PELE_HINT_RE.test(sourceText)) {
        void ensurePeleEngine(realm).catch(() => {});
    }
}
