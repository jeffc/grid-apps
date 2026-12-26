// Run with: node --experimental-vm-modules test/ui-catalog-file-rename.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

function makeLinker(context, mocks) {
    return async spec => {
        const vals = mocks[spec];
        assert.ok(vals, `unexpected import: ${spec}`);
        return new vm.SyntheticModule(Object.keys(vals), function () {
            for (const [k, v] of Object.entries(vals)) this.setExport(k, v);
        }, { context });
    };
}

// --- Test 1: Files.rename() preserves original on get/put failure and rejects collisions ---
const filesSrc = await readFile(new URL('../src/kiri/app/files.js', import.meta.url), 'utf8');
const filesCtx = vm.createContext({ console, Date, Object, Array, JSON });
const filesMod = new vm.SourceTextModule(filesSrc, { context: filesCtx });
await filesMod.link(makeLinker(filesCtx, {
    '../../geo/base.js': { base: {} },
    '../core/utils.js': { utils: {} },
    '../../data/index.js': { Index: class {} },
}));
await filesMod.evaluate();
const { openFiles } = filesMod.namespace;

const records = new Map([['file-real.stl', new Float32Array([1, 2, 3])]]);
const fileListWrites = [];
let putShouldFail = false;
const mockDb = {
    get(k, cb) {
        cb(records.get(k));
    },
    put(k, v, cb) {
        // Record metadata index writes triggered by saveFileList(store)
        if (k === 'files') {
            fileListWrites.push(Object.keys(v).sort());
            if (cb) cb(true);
            return;
        }
        if (k === 'file-list') return cb && cb(true);
        if (putShouldFail) return cb && cb(false); // IDBStore.put calls callback(false) with no err arg
        records.set(k, v);
        if (cb) cb(true);
    },
    remove(k) { records.delete(k); },
};
const store = openFiles(mockDb);
store.files = { 'deferred.stl': { deferred: true }, 'real.stl': {}, 'taken.stl': {} };

// 1a. Missing raw file (deferred) keeps original and skips saveFileList
const r1 = await new Promise(r => store.rename('deferred.stl', 'renamed.stl', r));
assert.ok(r1.error && r1.error.length > 0);
assert.ok('deferred.stl' in store.files, 'deferred original kept');
assert.ok(!('renamed.stl' in store.files), 'deferred destination not created');
assert.equal(fileListWrites.length, 0, 'saveFileList must not run on missing raw file');

// 1b. db.put returning false (no err arg) keeps original, reports error, and skips saveFileList
putShouldFail = true;
const r2 = await new Promise(r => store.rename('real.stl', 'real2.stl', r));
assert.ok(r2.error && r2.error.length > 0);
assert.ok('real.stl' in store.files, 'original kept on put failure');
assert.ok(!('real2.stl' in store.files), 'destination not created on put failure');
assert.ok(records.has('file-real.stl'), 'raw record kept on put failure');
assert.equal(fileListWrites.length, 0, 'saveFileList must not run on put failure');

// 1c. Collision rejected without touching metadata
putShouldFail = false;
const r3 = await new Promise(r => store.rename('real.stl', 'taken.stl', r));
assert.ok(r3.error);
assert.ok('real.stl' in store.files);
assert.equal(fileListWrites.length, 0, 'saveFileList must not run on collision');

// 1d. Valid rename moves raw record, updates metadata, and calls saveFileList
const r4 = await new Promise(r => store.rename('real.stl', 'part.v2.stl', r));
assert.deepEqual(JSON.parse(JSON.stringify(r4)), {});
assert.ok(!('real.stl' in store.files));
assert.ok('part.v2.stl' in store.files);
assert.ok(records.has('file-part.v2.stl'));
assert.ok(!records.has('file-real.stl'));
assert.equal(fileListWrites.length, 1, 'saveFileList must run once on valid rename');
assert.deepEqual(fileListWrites[0], ['deferred.stl', 'part.v2.stl', 'taken.stl']);

// --- Test 2: file-ops.js updateCatalog() splits on last dot and surfaces rename errors ---
const fileOpsSrc = await readFile(new URL('../src/kiri/app/file-ops.js', import.meta.url), 'utf8');
const renameCalls = [];
const alertCalls = [];
const modalShowCalls = [];
let nextRenameResult = () => ({});
function makeEl(tag) {
    return {
        tag, attrs: {}, children: [],
        setAttribute(k, v) { this.attrs[k] = v; },
        appendChild(c) { this.children.push(c); },
        style: {},
    };
}
const fileListDiv = { innerHTML: '', children: [], appendChild(c) { this.children.push(c); } };
const opsCtx = vm.createContext({
    console,
    Date,
    Object,
    Array,
    Promise,
    self: {
        document: {
            createElement: makeEl,
            createTextNode: text => ({ text }),
        },
    },
});
const opsMod = new vm.SourceTextModule(fileOpsSrc, { context: opsCtx });
await opsMod.link(makeLinker(opsCtx, {
    './api.js': {
        api: {
            catalog: {
                rename: (oldName, newName, cb) => {
                    renameCalls.push([oldName, newName]);
                    cb(nextRenameResult(oldName, newName));
                },
                deleteFile: () => {},
            },
            uc: { prompt: (_msg, def) => Promise.resolve(def + '_final') },
            modal: { show: name => modalShowCalls.push(name), visible: () => false },
            show: { alert: msg => alertCalls.push(msg) },
            ui: { catalog: { list: fileListDiv } },
        }
    },
    '../../geo/base.js': { base: { util: { comma: v => String(v) } } },
    '../../moto/space.js': { space: {} },
}));
await opsMod.evaluate();
const { fileOps: { updateCatalog } } = opsMod.namespace;
updateCatalog({
    'bracket.v2.stl': { vertices: 12, updated: 1 },
    'cube.stl': { vertices: 12, updated: 2 },
    'README': { vertices: 0, updated: 3 },
    '.hidden': { vertices: 6, updated: 4 },
});
const renameBtns = fileListDiv.children.map(row => row.children.find(c => c.attrs.class === 'rename'));
const labels = fileListDiv.children.map(row => row.children.find(c => c.attrs.load).children[0].text);
assert.ok(labels.includes('bracket.v2'), `expected bracket.v2 label, got ${labels}`);
assert.ok(labels.includes('cube'));
assert.ok(labels.includes('README'));
assert.ok(labels.includes('.hidden'), `expected .hidden dotfile label intact, got ${labels}`);

// 2a. Successful renames refresh the modal without alerting
for (const btn of renameBtns) btn.onclick();
await Promise.resolve();
await Promise.resolve();
assert.ok(renameCalls.some(([o, n]) => o === 'bracket.v2.stl' && n === 'bracket.v2_final.stl'), `renameCalls: ${JSON.stringify(renameCalls)}`);
assert.ok(renameCalls.some(([o, n]) => o === 'cube.stl' && n === 'cube_final.stl'));
assert.ok(renameCalls.some(([o, n]) => o === 'README' && n === 'README_final'));
assert.ok(renameCalls.some(([o, n]) => o === '.hidden' && n === '.hidden_final'), `expected dotfile rename to keep name intact, got ${JSON.stringify(renameCalls)}`);
assert.equal(alertCalls.length, 0, 'successful renames must not trigger alerts');
assert.deepEqual(modalShowCalls, ['files', 'files', 'files', 'files']);

// 2b. Array error from Files.rename() alerts the user and still refreshes the modal
modalShowCalls.length = 0;
nextRenameResult = () => ({ error: ['rename failed'] });
renameBtns[0].onclick();
await Promise.resolve();
await Promise.resolve();
assert.deepEqual(alertCalls, ['rename failed']);
assert.deepEqual(modalShowCalls, ['files']);

// 2c. String error from Files.rename() alerts the user and still refreshes the modal
modalShowCalls.length = 0;
nextRenameResult = () => ({ error: 'file already exists' });
renameBtns[1].onclick();
await Promise.resolve();
await Promise.resolve();
assert.deepEqual(alertCalls, ['rename failed', 'file already exists']);
assert.deepEqual(modalShowCalls, ['files']);

console.log('ui-catalog-file-rename: PASS');
