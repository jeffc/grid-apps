// Run with: node --experimental-vm-modules test/data-local-storage.mjs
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

// --- Test 1: src/data/local.js in-memory fallback removeItem() and clear() ---
const dataLocalSrc = await readFile(new URL('../src/data/local.js', import.meta.url), 'utf8');
const dataCtx = vm.createContext({ console, Object });
const dataMod = new vm.SourceTextModule(dataLocalSrc, { context: dataCtx });
await dataMod.link(makeLinker(dataCtx, {}));
await dataMod.evaluate();
const { local: sdb } = dataMod.namespace;

sdb.setItem('k1', 'v1');
assert.equal(sdb.getItem('k1'), 'v1');
sdb.removeItem('k1');
assert.equal(sdb.getItem('k1'), undefined);
assert.equal(sdb.k1, undefined);

sdb.setItem('k2', 'v2');
sdb.setItem('k3', 'v3');
sdb.clear();
assert.equal(sdb.getItem('k2'), undefined);
assert.equal(sdb.getItem('k3'), undefined);
assert.equal(sdb.k2, undefined);
assert.equal(typeof sdb.getItem, 'function');
assert.equal(typeof sdb.setItem, 'function');
assert.equal(typeof sdb.removeItem, 'function');
assert.equal(typeof sdb.clear, 'function');

// --- Test 2: src/kiri/app/local.js getBoolean(), nullish get, removeItem ---
const appLocalSrc = await readFile(new URL('../src/kiri/app/local.js', import.meta.url), 'utf8');
const confLocal = {};
const appCtx = vm.createContext({
    console,
    self: {
        kiri_api: {
            conf: { get: () => ({ local: confLocal }) },
            sdb
        }
    }
});
const appMod = new vm.SourceTextModule(appLocalSrc, { context: appCtx });
await appMod.link(makeLinker(appCtx, {}));
await appMod.evaluate();
const { local } = appMod.namespace;

// Unset defaults (1-arg calls must default to false to match prior callers)
assert.equal(local.getBoolean('unset.key'), false);
assert.equal(local.getBoolean('unset.key', true), true);
assert.equal(local.getBoolean('unset.key', false), false);
assert.equal(local.toggle('unset.toggle'), true);
assert.equal(local.getBoolean('unset.toggle'), true);

// Explicit def=true on toggle flips unset key from true -> false -> true
assert.equal(local.toggle('unset.toggle.true', undefined, true), false);
assert.equal(local.getBoolean('unset.toggle.true', true), false);
assert.equal(local.toggle('unset.toggle.true', undefined, true), true);
assert.equal(local.getBoolean('unset.toggle.true', true), true);

// Raw boolean false and string 'false' override both defaults and stale sdb values
sdb.setItem('flag.raw', true);
confLocal['flag.raw'] = false;
assert.equal(local.get('flag.raw'), false);
assert.equal(local.getBoolean('flag.raw', true), false);
assert.equal(local.getBoolean('flag.raw', false), false);

confLocal['flag.str'] = 'false';
sdb.setItem('flag.str', 'true');
assert.equal(local.getBoolean('flag.str', true), false);
assert.equal(local.getBoolean('flag.str', false), false);

confLocal['flag.true'] = 'true';
assert.equal(local.getBoolean('flag.true', false), true);
confLocal['num.zero'] = 0;
sdb.setItem('num.zero', 42);
assert.equal(local.get('num.zero'), 0);

// Empty string in conf.local must not fall through to stale api.sdb value
confLocal['str.empty'] = '';
sdb.setItem('str.empty', 'fallback');
assert.equal(local.get('str.empty'), '');

// removeItem clears both conf.local and api.sdb
local.set('test.key', 'hello');
assert.equal(local.get('test.key'), 'hello');
local.removeItem('test.key');
assert.equal(local.get('test.key'), undefined);
assert.equal(sdb.getItem('test.key'), undefined);
assert.equal(local.getBoolean('test.key', true), true);

// Test string-backed Storage implementation too
const backing = new Map();
const storage = {
    getItem: k => backing.get(k) ?? null,
    setItem: (k, v) => { backing.set(k, String(v)); storage[k] = String(v); },
    removeItem: k => { backing.delete(k); delete storage[k]; },
};
appCtx.self.kiri_api.sdb = storage;
storage.setItem('storage.false', 'false');
assert.equal(local.getBoolean('storage.false', true), false);
storage.setItem('storage.true', 'true');
assert.equal(local.getBoolean('storage.true', false), true);
local.set('browser.key', 'hello');
local.removeItem('browser.key');
assert.equal(local.get('browser.key'), undefined);
assert.equal(backing.has('browser.key'), false);

console.log('data-local-storage: PASS');
