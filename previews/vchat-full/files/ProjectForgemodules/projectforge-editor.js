'use strict';
window.loadForgeEditor = (() => {
    const cm = '../node_modules/codemirror/';
    const scripts = new Map();
    const languages = new Set('javascript python css xml htmlmixed markdown rust clike go shell yaml sql toml'.split(' '));
    function load(path) {
        if (scripts.has(path)) return scripts.get(path);
        const request = new Promise((resolve, reject) => {
            const script = document.createElement('script');
            script.src = path;
            script.onload = () => resolve();
            script.onerror = () => {
                scripts.delete(path);
                script.remove();
                reject(new Error('无法加载编辑组件：' + path.split('/').pop() + '，请重试'));
            };
            document.head.append(script);
        });
        scripts.set(path, request);
        return request;
    }
    async function language(name) {
        if (!languages.has(name)) return;
        if (name === 'htmlmixed') await Promise.all(['javascript','css','xml'].map(language));
        if (name === 'markdown') await language('xml');
        if (name === 'rust') await load(cm + 'addon/mode/simple.js');
        await load(cm + `mode/${name}/${name}.js`);
    }
    async function merge() {
        await load('../vendor/diff_match_patch.js');
        await load(cm + 'addon/merge/merge.js');
        if (typeof window.CodeMirror.MergeView !== 'function') throw Error('差异组件未就绪');
    }
    return async function loadForgeEditor(mode, diff = false) {
        const name = typeof mode === 'string' ? mode : mode?.name;
        await load(cm + 'lib/codemirror.js');
        if (typeof window.CodeMirror !== 'function') throw Error('编辑器未就绪');
        await Promise.all([language(name?.startsWith('text/x-') ? 'clike' : name),
            diff ? merge() : load(cm + 'addon/lint/lint.js')]);
    };
})();