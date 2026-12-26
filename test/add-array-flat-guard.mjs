// Run with: node --experimental-vm-modules test/add-array-flat-guard.mjs
// Verifies src/add/array.js preserves native Array.prototype.flat(depth) when
// present and installs the fallback polyfill only when Array.prototype.flat is absent.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const originalFlat = Array.prototype.flat;
assert.equal(typeof originalFlat, 'function', 'Node runtime should provide native Array.prototype.flat');

const { arrayPrototype } = await import('../src/add/array.js');

// 1. Native Array.prototype.flat must be preserved verbatim (not overwritten by AP.flat).
assert.equal(Array.prototype.flat, originalFlat, 'importing src/add/array.js must not overwrite native Array.prototype.flat');
assert.equal(arrayPrototype.flat, undefined, 'AP.flat should remain undefined when native flat() exists');
assert.deepEqual([[[1]]].flat(2), [1], 'native depth parameter must flatten nested arrays to depth 2');
assert.deepEqual([[[1, [2]]]].flat(Infinity), [1, 2], 'native Infinity depth must remain intact');

// Large arrays containing strings/primitives must keep native behavior instead of
// triggering the fallback catch path (which would spread strings into characters).
const largeMixed = Array.from({ length: 200000 }, (_, index) => (index % 2 === 0 ? 'ab' : index));
const flattenedMixed = largeMixed.flat(1);
assert.equal(flattenedMixed.length, 200000, 'large mixed array flat(1) must keep element count');
assert.equal(flattenedMixed[0], 'ab', 'strings must not be split into characters');
assert.equal(flattenedMixed[1], 1, 'numbers must pass through flat(1)');

// 2. Fallback polyfill must still install and flatten 1 level when flat() is missing.
const arraySourcePath = new URL('../src/add/array.js', import.meta.url);
const arraySourceText = await readFile(arraySourcePath, 'utf8');
const fallbackContext = vm.createContext({
    Float32Array,
    Uint32Array,
    ArrayBuffer,
    TextDecoder,
    console,
});

// Remove flat() only inside the isolated VM realm so host Array.prototype stays untouched.
vm.runInContext('delete Array.prototype.flat;', fallbackContext);
assert.equal(vm.runInContext('typeof Array.prototype.flat', fallbackContext), 'undefined');

const fallbackModule = new vm.SourceTextModule(arraySourceText, {
    context: fallbackContext,
    identifier: arraySourcePath.href,
});
await fallbackModule.link(() => {
    throw new Error('src/add/array.js should not have imports');
});
await fallbackModule.evaluate();

assert.equal(
    typeof fallbackModule.namespace.arrayPrototype.flat,
    'function',
    'AP.flat polyfill should be defined when Array.prototype.flat is absent'
);
assert.equal(
    vm.runInContext('typeof Array.prototype.flat', fallbackContext),
    'function',
    'polyfill should be copied onto Array.prototype when native flat() is absent'
);
assert.equal(
    vm.runInContext('JSON.stringify([[1, 2], [3], 4].flat())', fallbackContext),
    '[1,2,3,4]',
    'fallback polyfill should flatten one level via concat.apply'
);
assert.equal(
    vm.runInContext('JSON.stringify([[[1]]].flat())', fallbackContext),
    '[[1]]',
    'fallback polyfill performs a single-level flatten'
);

console.log('add-array-flat-guard: PASS');
