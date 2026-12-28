// Run with: node --experimental-vm-modules test/frame-api.mjs
// Covers run-03 across both src/kiri/run/frame.js and src/kiri/app/frame.js:
// targetOrigin inference, safe source/origin guards, connect() handshake, and FIFO export(cb).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

// --- Part 1: src/kiri/run/frame.js (host-side Frame API) ---
const posted = [];
const hostListeners = [];
const fakeFrameWindow = {
    get window() { return fakeFrameWindow; },
    postMessage(msg, targetOrigin) {
        posted.push({ msg, targetOrigin });
    }
};
const fakeIframe = {
    src: 'https://iframe.example.org/kiri/',
    contentWindow: fakeFrameWindow
};
const fakeHostWindow = {
    location: { href: 'https://host.example.com/app/', origin: 'https://host.example.com' },
    addEventListener(name, fn) { if (name === 'message') hostListeners.push(fn); },
    removeEventListener(name, fn) {
        if (name === 'message') {
            const idx = hostListeners.indexOf(fn);
            if (idx >= 0) hostListeners.splice(idx, 1);
        }
    }
};
globalThis.self = globalThis;
globalThis.window = fakeHostWindow;
globalThis.document = { getElementById: () => fakeIframe };

await import('../src/kiri/run/frame.js');
const frame = globalThis.kiri.frame;

// 1. Default targetOrigin inferred from absolute iframe.src when omitted.
frame.setFrame('kiri-iframe');
frame.setMode('CAM');
assert.equal(posted.at(-1).targetOrigin, 'https://iframe.example.org');

// 2. Relative iframe.src resolves against window.location.href.
frame.setFrame({ src: '/embed/kiri/', contentWindow: fakeFrameWindow });
frame.setMode('SLA');
assert.equal(posted.at(-1).targetOrigin, 'https://host.example.com');

// 3. Falls back to '*' when iframe has no src.
frame.setFrame({ contentWindow: fakeFrameWindow });
frame.setMode('FDM');
assert.equal(posted.at(-1).targetOrigin, '*');

// 4. setFrame(null) clears cwin so send() becomes a safe no-op.
const beforeNullSend = posted.length;
assert.doesNotThrow(() => frame.setFrame(null));
assert.doesNotThrow(() => frame.setMode('LASER'));
assert.equal(posted.length, beforeNullSend);

// 5. connect() sends origin handshake.
frame.setFrame(fakeIframe, 'https://iframe.example.org');
frame.connect();
assert.deepEqual(posted.at(-1), {
    msg: { connect: 'https://host.example.com' },
    targetOrigin: 'https://iframe.example.org'
});

// 6. Null source, throwing cross-origin source.window, wrong source, wrong origin,
//    and non-object payloads are ignored without throwing.
const throwingCrossOriginSource = {
    get window() {
        throw new Error('SecurityError: blocked cross-origin frame access');
    }
};
const wrongSourceWindow = {
    get window() { return wrongSourceWindow; }
};
let received = 0;
frame.onmessage = () => { received++; };
for (const ev of [
    { source: null, origin: 'https://iframe.example.org', data: { event: 'x' } },
    { source: throwingCrossOriginSource, origin: 'https://iframe.example.org', data: { event: 'x' } },
    { source: wrongSourceWindow, origin: 'https://iframe.example.org', data: { event: 'x' } },
    { source: fakeFrameWindow, origin: 'https://evil.example.net', data: { event: 'x' } },
    { source: fakeFrameWindow, origin: 'https://iframe.example.org', data: null },
    { source: fakeFrameWindow, origin: 'https://iframe.example.org', data: 'not-an-object' }
]) {
    assert.doesNotThrow(() => hostListeners[0](ev));
}
assert.equal(received, 0);

// 7. Multi-call FIFO exportQueue ordering and export() without callback.
const exportOrder = [];
frame.export(data => exportOrder.push(['first', data]));
assert.deepEqual(posted.at(-1).msg, { function: 'export', callback: true });
frame.export();
assert.deepEqual(posted.at(-1).msg, { function: 'export', callback: false });
frame.export(data => exportOrder.push(['second', data]));
assert.deepEqual(posted.at(-1).msg, { function: 'export', callback: true });

hostListeners[0]({ source: fakeFrameWindow, origin: 'https://iframe.example.org', data: { event: 'export.done', data: 'G1 X1' } });
hostListeners[0]({ source: fakeFrameWindow, origin: 'https://iframe.example.org', data: { event: 'export.done', data: 'G1 X2' } });
hostListeners[0]({ source: fakeFrameWindow, origin: 'https://iframe.example.org', data: { event: 'export.done', data: 'G1 X3' } });
assert.deepEqual(exportOrder, [['first', 'G1 X1'], ['second', 'G1 X2']]);

// --- Part 2: src/kiri/app/frame.js (iframe-side listener) ---
const iframeSource = await readFile(new URL('../src/kiri/app/frame.js', import.meta.url), 'utf8');
const iframeListeners = [];
const iframeWindow = {
    addEventListener(name, fn) {
        if (name === 'message') iframeListeners.push(fn);
    }
};
const modeCalls = [];
const exportCallbacks = [];
const iframeEventHandlers = new Map();
const mockApi = {
    conf: { save() {} },
    event: {
        on(topic, handler) {
            if (!iframeEventHandlers.has(topic)) {
                iframeEventHandlers.set(topic, []);
            }
            iframeEventHandlers.get(topic).push(handler);
        },
        emit(topic, payload) {
            for (const handler of iframeEventHandlers.get(topic) || []) {
                handler(payload);
            }
        }
    },
    feature: { frame: true, controls: true },
    platform: { add() {}, load() {}, clear() {} },
    settings: { mode: () => 'FDM', dev: () => ({}), proc: () => ({}), ctrl: () => ({}) },
    show: { alert() {}, progress() {}, controls() {} },
    mode: { set(mode) { modeCalls.push(mode); } },
    view: { set() {} },
    function: {
        export(cb) { exportCallbacks.push(cb); }
    }
};
const iframeMocks = {
    './api.js': { api: mockApi },
    '../../load/file.js': { load: { STL: class {}, SVG: { parse: () => [] } } },
    './widget.js': { newWidget: () => ({ loadVertices: () => ({ id: 'w1' }) }) },
    './consts.js': { VIEWS: { ARRANGE: 1 } },
    './widgets.js': { widgets: { all: () => [] } }
};
const iframeCtx = vm.createContext({
    window: iframeWindow,
    Object,
    Float32Array,
    queueMicrotask
});
const iframeMod = new vm.SourceTextModule(iframeSource, { context: iframeCtx, identifier: 'src/kiri/app/frame.js' });
await iframeMod.link(specifier => {
    const exportsObj = iframeMocks[specifier];
    assert.ok(exportsObj !== undefined, `unexpected import ${specifier}`);
    return new vm.SyntheticModule(Object.keys(exportsObj), function () {
        for (const [key, value] of Object.entries(exportsObj)) {
            this.setExport(key, value);
        }
    }, { context: iframeCtx });
});
await iframeMod.evaluate();
// Mark startup complete so iframe commands execute synchronously in tests 8-12.
mockApi.event.emit('load-done');
assert.equal(iframeListeners.length, 1);
const iframeOnMessage = iframeListeners[0];

const parentPosts = [];
// Cross-origin parent stub whose .window getter throws SecurityError if accessed.
const crossOriginParent = {
    get window() {
        throw new Error('SecurityError: must not read source.window');
    },
    postMessage(message, targetOrigin) {
        parentPosts.push({ message, targetOrigin });
    }
};

// 8. Guards before connect: null source, self-target, non-object data, and non-string connect.
for (const ev of [
    { source: null, target: iframeWindow, origin: 'https://host.example.com', data: { connect: 'https://host.example.com' } },
    { source: iframeWindow, target: iframeWindow, origin: 'https://host.example.com', data: { connect: 'https://host.example.com' } },
    { source: crossOriginParent, target: iframeWindow, origin: 'https://host.example.com', data: null },
    { source: crossOriginParent, target: iframeWindow, origin: 'https://host.example.com', data: 'bad' },
    { source: crossOriginParent, target: iframeWindow, origin: 'https://host.example.com', data: { connect: 12345 } }
]) {
    assert.doesNotThrow(() => iframeOnMessage(ev));
}
assert.equal(parentPosts.length, 0);

// 9. Calling export before connect does not attempt postMessage with null targetOrigin.
iframeOnMessage({
    source: crossOriginParent,
    target: iframeWindow,
    origin: 'https://host.example.com',
    data: { function: 'export', callback: true }
});
assert.equal(exportCallbacks.length, 1);
assert.equal(typeof exportCallbacks[0], 'function');
exportCallbacks.shift()('G1 Z0');
assert.equal(parentPosts.length, 0, 'send must not call postMessage before targetOrigin is set');

// 10. Valid connect handshake sets targetOrigin and replies via source.postMessage (not source.window).
iframeOnMessage({
    source: crossOriginParent,
    target: iframeWindow,
    origin: 'https://host.example.com',
    data: { connect: 'https://host.example.com' }
});
assert.equal(parentPosts.length, 1);
assert.equal(parentPosts[0].targetOrigin, 'https://host.example.com');
assert.equal(parentPosts[0].message.event, 'connected');
assert.equal(parentPosts[0].message.data, 'OK');

// 11. Origin mismatch is dropped after connect.
iframeOnMessage({
    source: crossOriginParent,
    target: iframeWindow,
    origin: 'https://evil.example.net',
    data: { mode: 'CAM' }
});
assert.equal(modeCalls.length, 0, 'mismatched origin must be ignored after connect');

// 12. Matching origin triggers export callback and posts export.done back to parent.
iframeOnMessage({
    source: crossOriginParent,
    target: iframeWindow,
    origin: 'https://host.example.com',
    data: { function: 'export', callback: true }
});
assert.equal(exportCallbacks.length, 1);
exportCallbacks.shift()('G1 Z5');
assert.equal(parentPosts.length, 2);
assert.equal(parentPosts[1].targetOrigin, 'https://host.example.com');
assert.equal(parentPosts[1].message.event, 'export.done');
assert.equal(parentPosts[1].message.data, 'G1 Z5');

console.log('frame-api tests passed');
