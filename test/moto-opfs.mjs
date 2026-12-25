// Run with: node --experimental-vm-modules test/moto-opfs.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const src = await readFile(new URL('../src/moto/opfs.js', import.meta.url), 'utf8');
const calls = [];
function makeDir(name, exists = false) {
    return {
        name,
        async getDirectoryHandle(tok, opts) {
            calls.push({ op: 'getDirectoryHandle', tok, create: Boolean(opts?.create) });
            if (!opts?.create && !exists) {
                throw new Error('NotFoundError');
            }
            return makeDir(tok, exists || Boolean(opts?.create));
        },
        async getFileHandle(tok, opts) {
            calls.push({ op: 'getFileHandle', tok, create: Boolean(opts?.create) });
            return {
                getFile: async () => ({ text: async () => 'hello' }),
                createWritable: async () => ({ write: async () => {}, close: async () => {} }),
            };
        },
        async removeEntry(tok) { calls.push({ op: 'removeEntry', tok }); },
        async *entries() {},
        async *values() {},
        async *keys() {},
    };
}
const ctx = vm.createContext({
    console: { log() {} },
    navigator: { storage: { getDirectory: async () => makeDir('root', false) } },
    Array,
});
const mod = new vm.SourceTextModule(src, { context: ctx });
await mod.link(async () => { throw new Error('unexpected import'); });
await mod.evaluate();
const { OPFS } = mod.namespace;

// Read missing nested path: caller array unchanged, no { create: true } passed
const readPath = ['missing', 'dir', 'file.txt'];
assert.equal(await OPFS.fileHandle(readPath), undefined);
assert.deepEqual(readPath, ['missing', 'dir', 'file.txt'], 'read path array not mutated');
assert.ok(calls.every(c => !c.create), 'read must not create parent dirs');

// Remove missing nested path: caller array unchanged, no { create: true } passed
calls.length = 0;
const rmPath = ['missing2', 'dir2', 'file.txt'];
await OPFS.remove(rmPath);
assert.deepEqual(rmPath, ['missing2', 'dir2', 'file.txt'], 'remove path array not mutated');
assert.ok(calls.every(c => !c.create), 'remove must not create parent dirs');

// Read-only listing methods must not create dirs
calls.length = 0;
assert.equal(await OPFS.entries(['no', 'such']), undefined);
assert.equal(await OPFS.values(['no', 'such']), undefined);
assert.equal(await OPFS.keys(['no', 'such']), undefined);
assert.deepEqual(JSON.parse(JSON.stringify(await OPFS.tree(['no', 'such']))), []);
assert.ok(calls.every(c => !c.create), 'listing methods must not create parent dirs');

// Write with putText still creates parent dirs when requested
calls.length = 0;
const writePath = ['new', 'dir', 'out.txt'];
await OPFS.putText(writePath, 'hi');
assert.deepEqual(writePath, ['new', 'dir', 'out.txt'], 'write path array not mutated');
assert.ok(calls.some(c => c.op === 'getDirectoryHandle' && c.create === true), 'putText creates parent dirs');

console.log('moto-opfs: PASS');
