import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';
import { createEmoticonUrlFixer } from '../../renderer/emoticonUrlFixer.js';

const require = createRequire(import.meta.url);
const emoticonHandlers = require('../../ipc/emoticonHandlers.js');

const ONE_PIXEL_PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64',
);

function makeFixtureRoot(t) {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-local-emoji-'));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));

    const root = path.join(base, 'VCPToolBox');
    const listsDir = path.join(root, 'Plugin', 'EmojiListGenerator', 'generated_lists');
    const imageDir = path.join(root, 'image');
    const mingyueDir = path.join(imageDir, '溟月表情包');
    const commonDir = path.join(imageDir, '通用表情包');
    const privateDir = path.join(imageDir, 'gptimagegen');
    const outsideDir = path.join(base, 'outside');

    for (const dir of [listsDir, mingyueDir, commonDir, privateDir, outsideDir]) {
        fs.mkdirSync(dir, { recursive: true });
    }

    fs.writeFileSync(path.join(mingyueDir, '爱心 1.webp'), ONE_PIXEL_PNG);
    fs.writeFileSync(path.join(mingyueDir, '按钮 (拍击).webp'), ONE_PIXEL_PNG);
    fs.writeFileSync(path.join(mingyueDir, 'README.md'), 'not an image');
    fs.writeFileSync(path.join(commonDir, '阿库娅-一脸智障.jpg'), ONE_PIXEL_PNG);
    fs.writeFileSync(path.join(privateDir, 'private.png'), ONE_PIXEL_PNG);
    fs.writeFileSync(path.join(outsideDir, 'secret.png'), ONE_PIXEL_PNG);
    fs.writeFileSync(path.join(base, 'secret.txt'), 'secret');

    fs.writeFileSync(
        path.join(listsDir, '溟月表情包.txt'),
        '\uFEFF爱心 1.webp|按钮 (拍击).webp|missing.png|README.md|../secret.png|爱心 1.webp',
        'utf8',
    );
    fs.writeFileSync(path.join(listsDir, '通用表情包.txt'), '阿库娅-一脸智障.jpg', 'utf8');
    fs.writeFileSync(path.join(listsDir, 'gptimagegen.txt'), 'private.png', 'utf8');

    return { base, root, listsDir, imageDir, mingyueDir, outsideDir };
}

test('resolveLocalEmojiSource honors explicit config and env over defaults', (t) => {
    const { base, root } = makeFixtureRoot(t);
    const otherRoot = path.join(base, 'OtherToolbox');
    fs.mkdirSync(path.join(otherRoot, 'Plugin', 'EmojiListGenerator', 'generated_lists'), { recursive: true });
    fs.mkdirSync(path.join(otherRoot, 'image'), { recursive: true });

    const fromSettings = emoticonHandlers.resolveLocalEmojiSource(
        { vcpToolboxPath: otherRoot },
        { env: { VCP_TOOLBOX_ROOT: root }, homeDir: base, allowDefaults: false },
    );
    assert.equal(fromSettings?.realRoot, fs.realpathSync(otherRoot));

    const fromEnv = emoticonHandlers.resolveLocalEmojiSource(
        {},
        { env: { VCP_TOOLBOX_ROOT: root }, homeDir: base, allowDefaults: false },
    );
    assert.equal(fromEnv?.realRoot, fs.realpathSync(root));

    const sibling = emoticonHandlers.resolveLocalEmojiSource(
        {},
        { env: {}, homeDir: base, projectRoot: path.join(base, 'app'), allowDefaults: true },
    );
    assert.equal(sibling?.realRoot, fs.realpathSync(root));

    const missing = emoticonHandlers.resolveLocalEmojiSource(
        {},
        { env: {}, homeDir: path.join(base, 'empty-home'), projectRoot: path.join(base, 'isolated', 'app'), allowDefaults: true },
    );
    assert.equal(missing, null);
});

test('loadLocalEmoticonLibrary loads only safe existing image files from generated_lists', async (t) => {
    const { root } = makeFixtureRoot(t);
    const source = emoticonHandlers.resolveLocalEmojiSource({ vcpEmojiRoot: root }, { env: {}, allowDefaults: false });
    const library = await emoticonHandlers.loadLocalEmoticonLibrary(source);

    assert.equal(library.length, 3);
    assert.deepEqual(
        library.map((item) => [item.category, item.filename]),
        [
            ['溟月表情包', '爱心 1.webp'],
            ['溟月表情包', '按钮 (拍击).webp'],
            ['通用表情包', '阿库娅-一脸智障.jpg'],
        ],
    );
    for (const item of library) {
        assert.match(item.url, /^vcp-emoji:\/\/local\//);
    }
});

test('resolveEmoticonFilePath serves valid images and blocks traversal, non-pack dirs, non-images, and symlinks', async (t) => {
    const { imageDir, mingyueDir, outsideDir } = makeFixtureRoot(t);

    const valid = await emoticonHandlers.resolveEmoticonFilePath(
        emoticonHandlers.buildLocalEmoticonUrl('溟月表情包', '爱心 1.webp'),
        imageDir,
    );
    assert.equal(valid?.mimeType, 'image/webp');
    assert.equal(valid?.size, ONE_PIXEL_PNG.length);

    const withParens = await emoticonHandlers.resolveEmoticonFilePath(
        emoticonHandlers.buildLocalEmoticonUrl('溟月表情包', '按钮 (拍击).webp'),
        imageDir,
    );
    assert.equal(withParens?.mimeType, 'image/webp');

    const badUrls = [
        'vcp-emoji://other/%E6%BA%9F%E6%9C%88%E8%A1%A8%E6%83%85%E5%8C%85/%E7%88%B1%E5%BF%83%201.webp',
        'vcp-emoji://u:p@local/%E6%BA%9F%E6%9C%88%E8%A1%A8%E6%83%85%E5%8C%85/%E7%88%B1%E5%BF%83%201.webp',
        'vcp-emoji://local/%E6%BA%9F%E6%9C%88%E8%A1%A8%E6%83%85%E5%8C%85/%E7%88%B1%E5%BF%83%201.webp?v=1',
        'vcp-emoji://local/%E6%BA%9F%E6%9C%88%E8%A1%A8%E6%83%85%E5%8C%85/%E7%88%B1%E5%BF%83%201.webp#x',
        'vcp-emoji://local/gptimagegen/private.png',
        'vcp-emoji://local/%E6%BA%9F%E6%9C%88%E8%A1%A8%E6%83%85%E5%8C%85/README.md',
        'vcp-emoji://local/%E6%BA%9F%E6%9C%88%E8%A1%A8%E6%83%85%E5%8C%85/%2e%2e%2fgptimagegen%2fprivate.png',
        'vcp-emoji://local/%E6%BA%9F%E6%9C%88%E8%A1%A8%E6%83%85%E5%8C%85/..%5Csecret.png',
        'vcp-emoji://local/%E6%BA%9F%E6%9C%88%E8%A1%A8%E6%83%85%E5%8C%85/%00.png',
        'vcp-emoji://local/../../outside/secret.png',
        'vcp-emoji://local/a/b/c.png',
    ];
    for (const url of badUrls) {
        assert.equal(await emoticonHandlers.resolveEmoticonFilePath(url, imageDir), null, `expected reject: ${url}`);
    }

    // Intra-directory symlink pointing to README.md must be rejected by resolved extension check.
    const intraLink = path.join(mingyueDir, 'disguised.png');
    try {
        fs.symlinkSync(path.join(mingyueDir, 'README.md'), intraLink, 'file');
        assert.equal(
            await emoticonHandlers.resolveEmoticonFilePath(
                emoticonHandlers.buildLocalEmoticonUrl('溟月表情包', 'disguised.png'),
                imageDir,
            ),
            null,
        );
    } catch (err) {
        if (err.code !== 'EPERM' && err.code !== 'EACCES') throw err;
    }

    // Escape symlink pointing outside pack dir must be rejected.
    const escapeLink = path.join(mingyueDir, 'escape.png');
    try {
        fs.symlinkSync(path.join(outsideDir, 'secret.png'), escapeLink, 'file');
        assert.equal(
            await emoticonHandlers.resolveEmoticonFilePath(
                emoticonHandlers.buildLocalEmoticonUrl('溟月表情包', 'escape.png'),
                imageDir,
            ),
            null,
        );
    } catch (err) {
        if (err.code !== 'EPERM' && err.code !== 'EACCES') throw err;
    }
});

test('protocol handler enforces GET/HEAD, MIME headers, nosniff, 404, and 413', async (t) => {
    const { imageDir, mingyueDir } = makeFixtureRoot(t);
    const handler = emoticonHandlers.createEmoticonProtocolHandler({
        getImageRoot: async () => imageDir,
    });

    const url = emoticonHandlers.buildLocalEmoticonUrl('溟月表情包', '爱心 1.webp');
    const ok = await handler(new Request(url, { method: 'GET' }));
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('content-type'), 'image/webp');
    assert.equal(ok.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(Buffer.from(await ok.arrayBuffer()).equals(ONE_PIXEL_PNG), true);

    const head = await handler(new Request(url, { method: 'HEAD' }));
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('content-type'), 'image/webp');
    assert.equal((await head.arrayBuffer()).byteLength, 0);

    const post = await handler(new Request(url, { method: 'POST' }));
    assert.equal(post.status, 405);

    const notFound = await handler(new Request('vcp-emoji://local/gptimagegen/private.png', { method: 'GET' }));
    assert.equal(notFound.status, 404);

    const bigFile = path.join(mingyueDir, 'huge.png');
    const fd = fs.openSync(bigFile, 'w');
    fs.ftruncateSync(fd, emoticonHandlers.MAX_EMOJI_BYTES + 1);
    fs.closeSync(fd);
    const tooLarge = await handler(new Request(emoticonHandlers.buildLocalEmoticonUrl('溟月表情包', 'huge.png')));
    assert.equal(tooLarge.status, 413);
});

test('emoticonUrlFixer rewrites placeholder, legacy HTTP, query-bearing, and HTML img URLs to vcp-emoji', async (t) => {
    const { root } = makeFixtureRoot(t);
    const source = emoticonHandlers.resolveLocalEmojiSource({ vcpEmojiRoot: root }, { env: {}, allowDefaults: false });
    const library = await emoticonHandlers.loadLocalEmoticonLibrary(source);

    const fixer = createEmoticonUrlFixer();
    await fixer.initialize({ getEmoticonLibrary: async () => library });

    const expectedHeart = emoticonHandlers.buildLocalEmoticonUrl('溟月表情包', '爱心 1.webp');
    const expectedCommon = emoticonHandlers.buildLocalEmoticonUrl('通用表情包', '阿库娅-一脸智障.jpg');

    assert.equal(
        fixer.fixEmoticonUrl('http://localhost:{{Port}}/pw={{Image_Key}}/images/溟月表情包/爱心 1.webp'),
        expectedHeart,
    );
    assert.equal(
        fixer.fixEmoticonUrl('http://localhost:{{Port}}/pw={{Image_Key}}/images/溟月表情包/爱心 1.png?v=2#frag'),
        expectedHeart,
    );
    assert.equal(
        fixer.fixEmoticonUrl('http://127.0.0.1:6005/pw=secret/images/%E9%80%9A%E7%94%A8%E8%A1%A8%E6%83%85%E5%8C%85/%E9%98%BF%E5%BA%93%E5%A8%85-%E4%B8%80%E8%84%B8%E6%99%BA%E9%9A%9C.jpg'),
        expectedCommon,
    );
    assert.equal(
        fixer.fixEmoticonUrl('https://example.com/photo.png'),
        'https://example.com/photo.png',
    );

    const html = `<img src="http://localhost:{{Port}}/pw={{Image_Key}}/images/溟月表情包/爱心 1.webp" width="150"><img src='https://example.com/a.png'>`;
    const fixedHtml = fixer.fixEmoticonUrlsInHtml(html);
    assert.equal(
        fixedHtml,
        `<img src="${expectedHeart}" width="150"><img src='https://example.com/a.png'>`,
    );

    // Worker snapshot reconstruction must preserve package-aware lookup.
    const workerFixer = createEmoticonUrlFixer();
    await workerFixer.initialize({ getEmoticonLibrary: async () => fixer.snapshot() });
    assert.equal(
        workerFixer.fixEmoticonUrl('http://localhost:{{Port}}/pw={{Image_Key}}/images/通用表情包/阿库娅-一脸智障.jpg'),
        expectedCommon,
    );
});
