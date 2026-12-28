// Run with: node --experimental-vm-modules test/cam-oplathe.mjs
// Verify OpLathe.prepare scales safe-Z retract via camOut, fixes gcodeResetA fallback,
// avoids embedded newlines, and calls setNextIsMove() across filtered slice gaps (cam-41).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import '../src/add/array.js';
import { evaluateFilter } from '../src/kiri/mode/cam/core/vars.js';

function makePoint(x = 0, y = 0, z = 0, a = undefined) {
    return {
        x, y, z, a,
        setA(v) { this.a = v; return this; },
        setZ(v) { this.z = v; return this; },
        clone() { return makePoint(this.x, this.y, this.z, this.a); },
    };
}

const source = await readFile(new URL('../src/kiri/mode/cam/work/op-lathe.js', import.meta.url), 'utf8');
const mod = new vm.SourceTextModule(source);
const mocks = {
    '../core/op.js': { CamOp: class { constructor(state, op) { this.state = state; this.op = op; } } },
    './topo4.js': { generate: async () => ({}) },
    '../../../../geo/point.js': { newPoint: makePoint },
    // Link real evaluateFilter so lathe filter handling uses merged vars.js semantics.
    '../core/vars.js': { evaluateFilter },
};
await mod.link(specifier => {
    const values = mocks[specifier];
    assert.ok(values, `unexpected import ${specifier}`);
    return new vm.SyntheticModule(Object.keys(values), function () {
        for (const [k, v] of Object.entries(values)) this.setExport(k, v);
    });
});
await mod.evaluate();
const { OpLathe } = mod.namespace;

function runPrepare(gcodeResetA) {
    const op = new OpLathe({ settings: { device: { gcodeResetA } } }, {});
    op.slices = [
        { camLines: [{ points: [makePoint(0, 0, 5, 0), makePoint(1, 0, 5, 90)] }] },
        { camLines: [{ points: [makePoint(10, 0, 5, 0), makePoint(11, 0, 5, 90)] }] },
    ];
    const events = [];
    let nextIsMove = false;
    op.prepare({
        zSafe: 25,
        camOut(pt, emit = 1) {
            events.push({ kind: 'move', x: pt.x, z: pt.z, a: pt.a, emit: nextIsMove ? 0 : emit });
            nextIsMove = false;
        },
        newLayer() { events.push({ kind: 'layer' }); },
        setContouring() {},
        setNextIsMove() { nextIsMove = true; },
        addGCode(lines) { events.push({ kind: 'gcode', lines }); },
    }, () => {});
    return events;
}

// 1. Empty gcodeResetA falls back to ["G92.4 A0 R0"], retract uses camOut (not raw G0 Z)
const eventsEmpty = runPrepare([]);
const gcodeBlocks = eventsEmpty.filter(e => e.kind === 'gcode');
assert.deepEqual(gcodeBlocks, [{ kind: 'gcode', lines: ['G92.4 A0 R0'] }]);
const moves = eventsEmpty.filter(e => e.kind === 'move');
// Last move is safe-Z retract at z=25 via camOut with emit=0 and preserved A angle
assert.deepEqual(moves.at(-1), { kind: 'move', x: 11, z: 25, a: 90, emit: 0 });
// First point of second (filtered-gap) slice must be a rapid (emit=0)
const secondSliceFirst = moves.find(m => m.x === 10);
assert.equal(secondSliceFirst.emit, 0, 'transition into second slice must be a rapid move');

// 2. undefined gcodeResetA does not throw and falls back to ["G92.4 A0 R0"]
const eventsUndef = runPrepare(undefined);
assert.deepEqual(eventsUndef.filter(e => e.kind === 'gcode'), [{ kind: 'gcode', lines: ['G92.4 A0 R0'] }]);

// 3. Multi-line custom gcodeResetA emits separate entries with no embedded newline
const eventsCustom = runPrepare(['G92 A0 ; reset', 'G0 A0']);
assert.deepEqual(eventsCustom.filter(e => e.kind === 'gcode'), [
    { kind: 'gcode', lines: ['G92 A0 ; reset', 'G0 A0'] },
]);

console.log('cam-oplathe: all assertions passed');
