// Run with: node --experimental-vm-modules test/export-moonraker.mjs
// Covers run-05: Moonraker print start uses `headers` instead of undeclared `hdr`.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const elements = new Map();
function getEl(id) {
    if (!elements.has(id)) {
        elements.set(id, {
            id,
            value: '',
            style: {},
            classList: { add() {}, remove() {} },
            onclick: null,
            onblur: null,
            onchange: null,
            onkeyup: null
        });
    }
    return elements.get(id);
}

const localStore = {};
let lastXhr = null;
let fetchCalls = [];
let mockIsSecure = () => true;
let mockProxyEnabled = false;
let mockSiteSecure = false;

const conf = {
    device: { gcodeFExt: 'gcode', gcodeProc: '', extruders: [{ extFilament: 1.75, extNozzle: 0.4 }] },
    controller: { exportOcto: true, exportPreview: false, devel: false }
};

const apiMock = {
    local: {
        get: key => localStore[key],
        set: (key, val) => { localStore[key] = val; }
    },
    mode: {
        get: () => 'FDM',
        get_id: () => 1,
        get_lower: () => 'fdm'
    },
    widgets: {
        all: () => [{ meta: { file: 'widget.stl' } }]
    },
    event: { emit() {} },
    feature: {
        work_alerts: false,
        get proxy() { return mockProxyEnabled; }
    },
    show: { alert() {}, progress() {} },
    hide: { alert() {} },
    conf: { get: () => conf },
    modal: { show() {}, hide() {} },
    stats: { add() {} },
    const: {
        get SECURE() { return mockSiteSecure; },
        OCTO: false
    },
    util: {
        download() {},
        isSecure: host => mockIsSecure(host)
    },
    bambu: null,
    view: { bambu: { s128: { png: '' }, s512: { png: '' } } }
};

const clientMock = {
    export(_settings, onLine, onDone) {
        onLine('G28');
        onDone({ bytes: 100, distance: 10, time: 60, settings: conf }, null);
    },
    zip() {}
};

class FakeFormData {
    constructor() { this.entries = []; }
    append(name, value, filename) { this.entries.push({ name, value, filename }); }
}

class FakeBlob {
    constructor(parts, opts) { this.parts = parts; this.opts = opts; }
}

class FakeXHR {
    constructor() {
        this.method = null;
        this.url = null;
        this.requestHeaders = {};
        this.readyState = 0;
        this.status = 0;
        this.responseText = '';
        this.onreadystatechange = null;
        this.upload = { addEventListener() {} };
        lastXhr = this;
    }
    open(method, url) {
        this.method = method;
        this.url = url;
    }
    setRequestHeader(name, value) {
        this.requestHeaders[name] = value;
    }
    send(form) {
        this.sentForm = form;
        this.readyState = 4;
        this.status = 200;
        this.responseText = '{"ok":true}';
        if (this.onreadystatechange) this.onreadystatechange();
    }
}

globalThis.FormData = FakeFormData;
globalThis.Blob = FakeBlob;
globalThis.XMLHttpRequest = FakeXHR;
globalThis.self = globalThis;
globalThis.fetch = (url, opts) => {
    fetchCalls.push({ url, opts });
    return Promise.resolve({ json: () => Promise.resolve({ result: 'ok' }) });
};

const moduleMocks = {
    '../../moto/webui.js': { $: getEl },
    './api.js': { api: apiMock },
    './workers.js': { client: clientMock },
    '../../data/local.js': { local: {} },
    '../../geo/base.js': {
        util: {
            comma: n => String(n),
            sqr: n => n * n
        }
    },
    './consts.js': { MODES: { FDM: 1, CAM: 2 } },
    '../mode/laser/init-work.js': { LASER: {} },
    '../mode/sla/app/init-ui.js': { SLA: {} },
    '../../ext/md5.js': { hash: () => 'deadbeef' }
};

const source = await readFile(new URL('../src/kiri/app/export.js', import.meta.url), 'utf8');
const mod = new vm.SourceTextModule(source);
await mod.link(specifier => {
    const exports = moduleMocks[specifier];
    assert.ok(exports, `unexpected import ${specifier}`);
    return new vm.SyntheticModule(Object.keys(exports), function () {
        for (const [key, value] of Object.entries(exports)) {
            this.setExport(key, value);
        }
    });
});
await mod.evaluate();
const { exportFile } = mod.namespace;

function runMoonrakerPrintStart({ host, apik, isSecure, proxyEnabled, siteSecure }) {
    elements.clear();
    fetchCalls = [];
    lastXhr = null;
    mockIsSecure = () => isSecure;
    mockProxyEnabled = proxyEnabled;
    mockSiteSecure = siteSecure;
    localStore['octo-host'] = host;
    localStore['octo-apik'] = apik;
    localStore['octo-type'] = 'moonraker';

    exportFile();
    const printBtn = getEl('print-remote');
    assert.equal(typeof printBtn.onclick, 'function', 'print-remote onclick handler must be installed');
    printBtn.onclick();
    assert.equal(fetchCalls.length, 1, 'Moonraker print start must invoke fetch once');
    return { call: fetchCalls[0], xhr: lastXhr, filename: getEl('print-filename').value + '.gcode' };
}

// 1. Proxy + API key both present: must not throw ReferenceError and must send both headers.
const withBoth = runMoonrakerPrintStart({
    host: 'http://printer.local',
    apik: 'secret-key',
    isSecure: false,
    proxyEnabled: true,
    siteSecure: true
});
assert.equal(withBoth.xhr.url, 'http://127.0.0.1:5309/server/files/upload');
assert.equal(withBoth.call.url, 'http://127.0.0.1:5309/printer/print/start');
assert.equal(withBoth.call.opts.method, 'POST');
assert.deepEqual(withBoth.call.opts.headers, {
    'Content-Type': 'application/json',
    'X-Host': 'http://printer.local',
    'X-Api-Key': 'secret-key'
});
assert.deepEqual(JSON.parse(withBoth.call.opts.body), { filename: withBoth.filename });

// 2. Neither proxy nor API key: sends only Content-Type header.
const withNone = runMoonrakerPrintStart({
    host: 'https://printer.example',
    apik: '',
    isSecure: true,
    proxyEnabled: false,
    siteSecure: false
});
assert.equal(withNone.xhr.url, 'https://printer.example/server/files/upload');
assert.equal(withNone.call.url, 'https://printer.example/printer/print/start');
assert.deepEqual(withNone.call.opts.headers, {
    'Content-Type': 'application/json'
});
assert.deepEqual(JSON.parse(withNone.call.opts.body), { filename: withNone.filename });

// 3. API key only (no proxy): sends Content-Type and X-Api-Key without X-Host.
const withKeyOnly = runMoonrakerPrintStart({
    host: 'https://printer.example',
    apik: 'only-key',
    isSecure: true,
    proxyEnabled: false,
    siteSecure: false
});
assert.deepEqual(withKeyOnly.call.opts.headers, {
    'Content-Type': 'application/json',
    'X-Api-Key': 'only-key'
});

console.log('export-moonraker tests passed');
