// Run with: node --experimental-vm-modules test/remove-dead-do-js.mjs
// Verifies dead src/kiri/app/do.js is removed, api.js neither references nor exports doit,
// and web/kiri/index.css and web/kiri/index.html drop dead #doit/#undo/#redo artifacts.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const repoRoot = new URL('../', import.meta.url);

// 1. Deleted module src/kiri/app/do.js must stay absent.
assert.equal(existsSync(new URL('src/kiri/app/do.js', repoRoot)), false, 'src/kiri/app/do.js must not exist');

// 2. src/kiri/app/api.js must not reference do.js or expose api.doit (check source and runtime export).
const apiSrc = await readFile(new URL('src/kiri/app/api.js', repoRoot), 'utf8');
assert.doesNotMatch(apiSrc, /\bdo\.js\b/, 'src/kiri/app/api.js must not reference do.js');
assert.doesNotMatch(apiSrc, /\bdoit\b/, 'src/kiri/app/api.js must not reference doit');

// Evaluate real api.js in VM to confirm runtime api object does not define doit.
const dummyObj = new Proxy(function () { return dummyObj; }, {
    get: (_target, prop) => {
        if (prop === 'PMODES') return { SPEED: 0 };
        if (prop === 'parseOpt') return () => ({});
        if (prop === 'prefix') return () => dummyObj;
        if (prop === 'inputAction') return () => dummyObj;
        if (prop === 'conf') return { update() {} };
        return dummyObj;
    },
});
const mockLocation = { protocol: 'https:', hostname: 'localhost', host: 'localhost', search: '', hash: '' };
const apiContext = vm.createContext({
    console,
    self: { location: mockLocation, debug: false },
    navigator: { userAgent: 'node' },
    location: mockLocation,
    setTimeout,
    TextEncoder,
    TextDecoder,
    base64js: { fromByteArray: () => '', toByteArray: () => new Uint8Array() },
});
const apiMod = new vm.SourceTextModule(apiSrc, { context: apiContext, identifier: 'api.js' });
await apiMod.link(specifier => {
    if (specifier === '../../ext/base64.js') {
        return new vm.SyntheticModule([], () => {}, { context: apiContext });
    }
    const exportNames = new Set(['default']);
    // Extract all named imports referenced by api.js for this specifier (a file may be imported twice).
    const escaped = specifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const importRegex = new RegExp(`import\\s+\\{([^}]+)\\}\\s+from\\s+['"]${escaped}['"]`, 'g');
    for (const importMatch of apiSrc.matchAll(importRegex)) {
        for (const raw of importMatch[1].split(',')) {
            const name = raw.trim().split(/\s+as\s+/)[0].trim();
            if (name) exportNames.add(name);
        }
    }
    return new vm.SyntheticModule([...exportNames], function () {
        for (const name of exportNames) {
            this.setExport(name, name === 'noop' ? () => {} : dummyObj);
        }
    }, { context: apiContext });
});
await apiMod.evaluate();
assert.equal('doit' in apiMod.namespace.api, false, 'runtime api object must not define doit');

// 3. web/kiri/index.css must not keep dead #doit, #undo, or #redo selectors.
const cssSrc = await readFile(new URL('web/kiri/index.css', repoRoot), 'utf8');
assert.doesNotMatch(cssSrc, /#doit\b/, 'web/kiri/index.css must not contain dead #doit rules');
assert.doesNotMatch(cssSrc, /#undo\b/, 'web/kiri/index.css must not contain dead #undo rules');
assert.doesNotMatch(cssSrc, /#redo\b/, 'web/kiri/index.css must not contain dead #redo rules');

// 4. Confirm the corresponding DOM IDs remain absent in web/kiri/index.html.
const htmlSrc = await readFile(new URL('web/kiri/index.html', repoRoot), 'utf8');
assert.doesNotMatch(htmlSrc, /\bid=["'](doit|undo|redo)["']/, 'index.html must not contain dead doit/undo/redo IDs');

console.log('remove-dead-do-js: PASS');
