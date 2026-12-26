// Run with: node --experimental-vm-modules test/print-constreplace.mjs
// Covers run-11: no host eval() fallback in Print.constReplace, QuickJS sandbox isolation,
// pre-init and error paths returning undefined, range()/round() helpers, pad=666, and null/undefined pad=true.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const { createVM } = await import('../src/moto/quickjs.js');

const printSrc = await readFile(new URL('../src/kiri/core/print.js', import.meta.url), 'utf8');
const printCtx = vm.createContext({
    console,
    Date,
    Object,
    String,
    Math,
    Number,
    hostOnlyMarker: 'HOST_SCOPE_VALUE',
    __kiri_eval_escape: undefined
});
const printMod = new vm.SourceTextModule(printSrc, { context: printCtx, identifier: 'src/kiri/core/print.js' });
const mocks = {
    '../../geo/paths.js': { arcToPath: () => [] },
    '../../moto/quickjs.js': { createVM },
    '../../geo/point.js': { newPoint: () => ({}) },
    '../../geo/polygon.js': { newPolygon: () => ({}) },
    '../../geo/base.js': { util: { numOrDefault: (v, d) => v ?? d } }
};
await printMod.link(specifier => {
    const vals = mocks[specifier];
    assert.ok(vals, `unexpected import ${specifier}`);
    return new vm.SyntheticModule(Object.keys(vals), function () {
        for (const [k, v] of Object.entries(vals)) this.setExport(k, v);
    }, { context: printCtx });
});
await printMod.evaluate();
const { newPrint } = printMod.namespace;

// Constructor starts initializing QuickJS via this._ready; await print.ready() rather than calling createSafeEval() twice.
const print = newPrint({ controller: {}, device: {}, process: {} }, []);

try {
    // 1. Before safeEval initializes, constReplace must return undefined (pad=666)
    //    and '' (pad=true) without falling back to host eval().
    assert.equal(print.safeEval, undefined, 'safeEval should not be ready synchronously after construction');
    assert.equal(print.constReplace('{hostOnlyMarker}', {}, 0, 666), undefined);
    assert.equal(print.constReplace('{(__kiri_eval_escape = true, 7)}', {}, 0, 666), undefined);
    assert.equal(printCtx.__kiri_eval_escape, undefined, 'pre-init constReplace must not execute host eval()');
    assert.equal(print.constReplace('{1 + 1}', {}, 0, true), '');

    await print.ready();

    // 2. Standard expression, .round(), and rounded range() helper run inside QuickJS.
    assert.equal(print.constReplace('G1 Z{layer * 0.2}', { layer: 5 }), 'G1 Z1');
    assert.equal(print.constReplace('; {range(0, 1)}', { layer: 1, layers: 3 }), '; 0.3333');
    assert.equal(print.constReplace('; {(1.23456).round(2)}', {}), '; 1.23');

    // 3. Backslashes/newlines in string context work natively via QuickJS jsToVm.
    assert.equal(print.constReplace('; {note}', { note: 'a\\b\n"c"' }), '; a\\b\n"c"');

    // 4. pad === 666 returns raw evaluated value without string conversion.
    assert.equal(print.constReplace('{layer + 40}', { layer: 2 }, 0, 666), 42);
    assert.equal(print.constReplace('{null}', {}, 0, 666), null);

    // 5. QuickJS syntax and runtime errors return undefined and never fall back to host eval().
    assert.equal(print.constReplace('{1 +}', {}, 0, 666), undefined);
    assert.equal(print.constReplace('{hostOnlyMarker}', {}, 0, 666), undefined);
    assert.equal(
        print.constReplace('{(__kiri_eval_escape = true, hostOnlyMarker)}', {}, 0, 666),
        undefined
    );
    assert.equal(printCtx.__kiri_eval_escape, undefined, 'error fallback must not execute host eval()');
    assert.equal(print.constReplace('{throw new Error("boom")}', {}, 0, 666), undefined);

    // 6. Host globals cannot be mutated or accessed from macro expressions.
    delete globalThis.__kiri_eval_escape;
    const out = print.constReplace('; {(globalThis.__kiri_eval_escape = true, 42)}', {});
    assert.equal(globalThis.__kiri_eval_escape, undefined, 'host global must stay untouched');
    assert.equal(out, '; 42');
    assert.equal(print.constReplace('; {typeof process}', {}), '; undefined');
    assert.equal(print.constReplace('; {self.postMessage("x")}', {}), '; undefined');

    // 7. pad=true with null/undefined produces '' instead of throwing TypeError.
    assert.equal(print.constReplace('{null}', {}, 0, true), '');
    assert.equal(print.constReplace('{undefined}', {}, 0, true), '');
    assert.equal(print.constReplace('{null} ;c', {}, 0, true), '       ;c');
} finally {
    await print.ready();
    print.disposeSafeEval();
}

console.log('print-constreplace tests passed');
