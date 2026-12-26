// Run with: node --experimental-vm-modules test/load-file-url.mjs
// Covers load-20 (Content-Disposition in stl.js and url.js), load-26 (file.js), and load-27 (url.js).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

let lastObjText = null;
let lastSvgText = null;
let lastSvgOpts = null;
let lastDxfOpts = null;
let shouldFail3mf = false;
let shouldThrowSvg = false;
let lastFileReaderMethod = null;

// Real browsers strip the UTF-8 BOM and decode UTF-8 in readAsText(),
// whereas readAsBinaryString() preserves raw latin-1 byte values as mojibake.
class FakeFileReader {
    readAsArrayBuffer(file) {
        lastFileReaderMethod = 'readAsArrayBuffer';
        const bytes = file?.bytes || new Uint8Array(0);
        this.onloadend({ target: { result: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) } });
    }
    readAsText(file) {
        lastFileReaderMethod = 'readAsText';
        const bytes = file?.bytes || new Uint8Array(0);
        this.onloadend({ target: { result: new TextDecoder('utf-8').decode(bytes) } });
    }
    readAsBinaryString(file) {
        lastFileReaderMethod = 'readAsBinaryString';
        const bytes = file?.bytes || new Uint8Array(0);
        let raw = '';
        for (const byte of bytes) raw += String.fromCharCode(byte);
        this.onloadend({ target: { result: raw } });
    }
}
globalThis.FileReader = FakeFileReader;

let xhrBehavior = null;
class FakeXHR {
    constructor() {
        this.listeners = {};
        this.mimeOverride = null;
        this.headers = {};
    }
    addEventListener(name, fn) { this.listeners[name] = fn; }
    overrideMimeType(mime) { this.mimeOverride = mime; }
    open() {}
    send() { xhrBehavior(this); }
    getResponseHeader(name) {
        const target = name.toLowerCase();
        for (const [key, value] of Object.entries(this.headers || {})) {
            if (key.toLowerCase() === target) return value;
        }
        return null;
    }
    getAllResponseHeaders() {
        return Object.entries(this.headers || {})
            .map(([key, value]) => `${key}: ${value}\r\n`)
            .join('');
    }
}
globalThis.XMLHttpRequest = FakeXHR;

// Minimal valid binary STL (80-byte header + uint32 triangle count 0).
function makeEmptyBinaryStl() {
    return new ArrayBuffer(84);
}

// Encode a string as UTF-8 with an optional leading BOM (EF BB BF).
function encodeUtf8(text, withBom = false) {
    const encoded = new TextEncoder().encode(text);
    if (!withBom) return encoded;
    const out = new Uint8Array(3 + encoded.length);
    out.set([0xEF, 0xBB, 0xBF], 0);
    out.set(encoded, 3);
    return out;
}

// 1. Load real src/load/stl.js to test STL.load() Content-Disposition parsing.
const stlSrc = await readFile(new URL('../src/load/stl.js', import.meta.url), 'utf8');
const stlMod = new vm.SourceTextModule(stlSrc);
await stlMod.link(specifier => {
    assert.equal(specifier, '../ext/three.js');
    return new vm.SyntheticModule(['THREE'], function () {
        this.setExport('THREE', {
            Vector3: class {},
            computeFaceNormal: () => ({ x: 0, y: 0, z: 1 })
        });
    });
});
await stlMod.evaluate();
const { STL: RealSTL } = stlMod.namespace;

let mockFetchHandler = null;
globalThis.fetch = (...args) => mockFetchHandler(...args);

function loadStlViaFetch(url) {
    return new Promise(resolve => {
        new RealSTL().load(url, (vertices, meta) => resolve({ vertices, meta }));
    });
}

const dispositionCases = [
    ['unquoted', 'attachment; filename=part.stl', 'part.stl'],
    ['quoted with spaces', 'attachment; filename="my part.stl"', 'my part.stl'],
    ['RFC 5987 spaces', "attachment; filename*=UTF-8''my%20part.stl", 'my part.stl'],
    ['RFC 5987 lang + UTF-8', "attachment; filename*=UTF-8'en'caf%C3%A9.stl", 'caf\u00e9.stl'],
    ['RFC 5987 before plain', "attachment; filename*=UTF-8''preferred.stl; filename=\"fallback.stl\"", 'preferred.stl'],
    ['malformed RFC 5987 falls back to plain', "attachment; filename*=UTF-8''bad%ZZ.stl; filename=\"fallback.stl\"", 'fallback.stl'],
    ['malformed RFC 5987 without plain', "attachment; filename*=UTF-8''bad%ZZ.stl", undefined],
    ['header with no filename', 'inline', undefined]
];

for (const [label, headerVal, expected] of dispositionCases) {
    mockFetchHandler = async () => ({
        status: 200,
        statusText: 'OK',
        arrayBuffer: async () => makeEmptyBinaryStl(),
        headers: {
            get: name => (name.toLowerCase() === 'content-disposition' ? headerVal : null)
        }
    });
    const res = await loadStlViaFetch('https://example.com/download');
    assert.equal(res.meta, expected, `STL.load() ${label}: expected ${String(expected)}, got ${String(res.meta)}`);
}

mockFetchHandler = async () => ({
    status: 404,
    statusText: 'Not Found',
    arrayBuffer: async () => makeEmptyBinaryStl(),
    headers: { get: () => null }
});
const stl404 = await loadStlViaFetch('https://example.com/missing.stl');
assert.equal(stl404.vertices, null);
assert.equal(stl404.meta, 'Not Found');

// 2. Load real src/load/file.js and src/load/url.js.
const stubMesh = () => ({ toFloat32: () => new Float32Array([0, 0, 0]) });
const fileSrc = await readFile(new URL('../src/load/file.js', import.meta.url), 'utf8');
const fileMod = new vm.SourceTextModule(fileSrc);
const fileMocks = {
    './stl.js': { STL: class { parse() { return new Float32Array([1, 2, 3]); } } },
    './obj.js': {
        parse: text => {
            lastObjText = text;
            return [stubMesh()];
        }
    },
    './3mf.js': {
        parseAsync: () => shouldFail3mf
            ? Promise.reject(new Error('bad 3mf'))
            : Promise.resolve([{ name: '', faces: stubMesh() }])
    },
    './svg.js': {
        parse: (data, opt) => {
            if (shouldThrowSvg) throw new Error('svg boom');
            lastSvgText = data;
            lastSvgOpts = opt;
            return [stubMesh()];
        }
    },
    './dxf.js': {
        parse: (data, opt) => {
            lastDxfOpts = opt;
            return [stubMesh()];
        }
    },
    './gbr.js': {},
    './png.js': { load: { PNG: {} } }
};
await fileMod.link(specifier => {
    const vals = fileMocks[specifier];
    assert.ok(vals, `unexpected import ${specifier}`);
    return new vm.SyntheticModule(Object.keys(vals), function () {
        for (const [k, v] of Object.entries(vals)) this.setExport(k, v);
    });
});
await fileMod.evaluate();
const { load_data, load_file } = fileMod.namespace;

const urlSrc = await readFile(new URL('../src/load/url.js', import.meta.url), 'utf8');
const urlMod = new vm.SourceTextModule(urlSrc);
await urlMod.link(specifier => {
    assert.equal(specifier, './file.js');
    return new vm.SyntheticModule(['load_file'], function () {
        this.setExport('load_file', load_file);
    });
});
await urlMod.evaluate();
const { load_url } = urlMod.namespace;

// 3. file.js: string filename works without ext (load-26)
const stlRes = await load_data(new ArrayBuffer(0), 'cube.stl');
assert.equal(stlRes[0].file, 'cube.stl');

// 4. file.js: load_data() accepts File objects for .obj and .3mf without TypeError
shouldFail3mf = false;
const objFromFile = await load_data('v 0 0 0', { name: 'widget.obj' });
assert.equal(objFromFile[0].file, 'widget_1');
const tmfFromFile = await load_data(new ArrayBuffer(0), { name: 'assembly.3mf' });
assert.equal(tmfFromFile[0].file, 'assembly_1');

// 5. file.js: corrupt 3MF rejects instead of hanging (load-26)
shouldFail3mf = true;
await assert.rejects(() => load_data(new ArrayBuffer(0), 'bad.3mf', '3mf'), /bad 3mf/);

// 6. file.js: text format uses readAsText, strips UTF-8 BOM, and preserves UTF-8 chars (load-26)
lastFileReaderMethod = null;
lastObjText = null;
const bomObjBytes = encodeUtf8('o caf\u00e9', true);
await load_file({ name: 'part.obj', bytes: bomObjBytes });
assert.equal(lastFileReaderMethod, 'readAsText');
assert.equal(lastObjText, 'o caf\u00e9');

// 7. url.js: Content-Disposition cases including first-line lowercase and RFC 5987 (load-20)
for (const [label, headerVal, expected] of dispositionCases) {
    xhrBehavior = xhr => {
        xhr.headers = { 'content-disposition': headerVal };
        xhr.listeners.load({ target: { status: 200, response: new ArrayBuffer(0) } });
    };
    if (expected) {
        const res = await load_url('https://example.com/download');
        assert.equal(res[0].file, expected, `load_url() ${label}: expected ${expected}, got ${res[0].file}`);
    } else {
        await assert.rejects(() => load_url('https://example.com/download'), /unknown file type/);
    }
}

// 8. url.js: text format skips x-user-defined override, preserves UTF-8, and forwards options (load-27)
let seenMime = 'unset';
lastSvgText = null;
lastSvgOpts = null;
xhrBehavior = xhr => {
    seenMime = xhr.mimeOverride;
    xhr.headers = {};
    xhr.listeners.load({ target: { status: 200, response: '<svg>caf\u00e9</svg>' } });
};
await load_url('https://example.com/shape.svg', { depth: 15, dpi: 96 });
assert.equal(seenMime, null);
assert.equal(lastSvgText, '<svg>caf\u00e9</svg>');
assert.deepEqual(lastSvgOpts, { depth: 15, dpi: 96 });

// 9. url.js: ArrayBuffer decoded via TextDecoder('utf-8') when Content-Disposition selects a text format
lastSvgText = null;
const svgBytes = encodeUtf8('<svg>caf\u00e9</svg>', true);
xhrBehavior = xhr => {
    xhr.headers = { 'content-disposition': 'attachment; filename="shape.svg"' };
    xhr.listeners.load({
        target: {
            status: 200,
            response: svgBytes.buffer.slice(svgBytes.byteOffset, svgBytes.byteOffset + svgBytes.byteLength)
        }
    });
};
await load_url('https://example.com/download');
assert.equal(lastSvgText, '<svg>caf\u00e9</svg>');

xhrBehavior = xhr => {
    xhr.headers = {};
    xhr.listeners.load({ target: { status: 200, response: '0\nSECTION' } });
};
await load_url('https://example.com/shape.dxf', { units: 'in' });
assert.deepEqual(lastDxfOpts, { units: 'in' });

// 10. url.js: non-200 HTTP status rejects with statusText (load-27)
xhrBehavior = xhr => {
    xhr.headers = {};
    xhr.listeners.load({ target: { status: 404, statusText: 'Not Found' } });
};
await assert.rejects(() => load_url('https://example.com/missing.stl'), /Not Found/);

// 11. url.js: synchronous parser exception rejects cleanly via try/catch (load-27)
shouldThrowSvg = true;
xhrBehavior = xhr => {
    xhr.headers = {};
    xhr.listeners.load({ target: { status: 200, response: '<svg/>' } });
};
await assert.rejects(() => load_url('https://example.com/bad.svg'), /svg boom/);
shouldThrowSvg = false;

// 12. url.js: network/abort/timeout errors and corrupt 3MF reject cleanly (load-27)
for (const ev of ['error', 'abort', 'timeout']) {
    xhrBehavior = xhr => xhr.listeners[ev]({});
    await assert.rejects(() => load_url('https://example.com/part.stl'));
}
shouldFail3mf = true;
xhrBehavior = xhr => {
    xhr.headers = {};
    xhr.listeners.load({ target: { status: 200, response: new ArrayBuffer(0) } });
};
await assert.rejects(() => load_url('https://example.com/bad.3mf'), /bad 3mf/);

console.log('load-file-url tests passed');
