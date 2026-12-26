// Run with: node --experimental-vm-modules test/fdm-retract-zhop-scarf.mjs
// Verify z-hop and firmware G10/G11 still pair properly when outputRetractDist === 0 (fdm-08),
// and retracted travel moves preserve Z-hop height and seek speed with scarf seams (fdm-27).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import '../src/add/array.js';

if (!Number.prototype.round) {
    Number.prototype.round = function (digits) {
        const scale = 10 ** (digits || 0);
        return Math.round(this * scale) / scale;
    };
}

globalThis.self = {};
const source = await readFile(new URL('../src/kiri/mode/fdm/work/export.js', import.meta.url), 'utf8');
const module = new vm.SourceTextModule(source);
await module.link(specifier => {
    const mocks = {
        '../../../../geo/base.js': {
            base: { config: {} },
            util: { round: (n, d) => Number(n.toFixed(d)) },
        },
        '../core/params.js': { getRangeParameters: p => p },
        './init-work.js': { FDM: { extrudeMM: (d, perMM, f) => d * perMM * f, extrudePerMM: () => 0.1 } },
        '../../../../moto/license.js': { version: 'test' },
    };
    const values = mocks[specifier];
    assert.ok(values, `unexpected import ${specifier}`);
    return new vm.SyntheticModule(Object.keys(values), function () {
        for (const [k, v] of Object.entries(values)) this.setExport(k, v);
    });
});
await module.evaluate();
const { fdm_export } = module.namespace;

function point(x, y, z) {
    return { x, y, z, distTo2D(o) { return Math.hypot(this.x - o.x, this.y - o.y); } };
}

function runExport({ retDist = 0, zhop = 0, fwRetract = false, scarfLength = 0 } = {}) {
    const layer = [
        { point: point(0, 0, 0.2), emit: 0, speed: 120 },
        { point: point(10, 0, 0.2), emit: 1, speed: 40, retract: true },
        { point: point(30, 0, 0.2), emit: 0, speed: 40 },
        { point: point(40, 0, 0.2), emit: 1, speed: 40 },
    ];
    layer.slice = { index: 0 };
    layer.layer = 0;
    layer.height = 0.2;
    layer.z = 0.2;
    layer.print_time = 1;
    const process = {
        outputSeekrate: 120, outputFeedrate: 40, sliceHeight: 0.2,
        outputRetractDist: retDist, outputRetractSpeed: 40,
        zHopDistance: zhop, outputScarfLength: scarfLength,
    };
    const device = {
        bedBelt: false, bedWidth: 200, bedDepth: 200, maxHeight: 200, fwRetract,
        extruders: [{ extOffsetX: 0, extOffsetY: 0, extNozzle: 0.4, extFilament: 1.75 }],
        gcodePre: [], gcodePost: [],
    };
    const print = {
        widgets: [], output: [layer], tools: { 0: true }, total_time: 1,
        constReplace: line => line,
        settings: { bounds: { min: { x: 0, y: 0 }, max: { x: 40, y: 10 } }, controller: {}, device, process, filter: { FDM: 'test' }, mode: 'FDM' },
    };
    const chunks = [];
    fdm_export(print, chunk => chunks.push(chunk), () => {});
    return chunks.join('\n');
}

// fdm-08 Case A: retDist = 0 with zHopDistance = 0.8 pairs every z-hop start with z-hop end.
const zeroRetZhop = runExport({ retDist: 0, zhop: 0.8 });
assert.equal((zeroRetZhop.match(/; z-hop start/g) || []).length, 1);
assert.equal((zeroRetZhop.match(/; z-hop end/g) || []).length, 1);
assert.doesNotMatch(zeroRetZhop, /e-retract|e-engage/);

// fdm-08 Case B: fwRetract = true with retDist = 0 emits matched G10/G11 counts.
const fwZero = runExport({ retDist: 0, fwRetract: true });
assert.equal((fwZero.match(/^G10$/gm) || []).length, 2, 'startup retract + mid-layer retract');
assert.equal((fwZero.match(/^G11$/gm) || []).length, 2, 'matched G11 for every G10');

// fdm-08 Case C: non-zero retract behaves identically.
const normalRet = runExport({ retDist: 1.2, zhop: 0.4 });
assert.match(normalRet, /; e-retract 1\.2/);
assert.match(normalRet, /; e-engage 1\.2/);
assert.equal((normalRet.match(/; z-hop start/g) || []).length, 1);
assert.equal((normalRet.match(/; z-hop end/g) || []).length, 1);

// fdm-27: scarf seam + z-hop keeps Z lifted during travel and holds modal seek speed (F7200).
const scarfZhop = runExport({ retDist: 1.0, zhop: 0.4, scarfLength: 5 });
const hopStartIdx = scarfZhop.indexOf('; z-hop start');
const hopEndIdx = scarfZhop.indexOf('; z-hop end');
assert.ok(hopStartIdx > 0 && hopEndIdx > hopStartIdx);
const between = scarfZhop.slice(hopStartIdx, hopEndIdx);
assert.doesNotMatch(between, /Z0\.3000/, 'travel move must not cancel z-hop down to scarf Z');
assert.match(scarfZhop, /^G1 Z0\.6000 F7200 ; z-hop start$/m, 'z-hop start must set modal seek speed F7200');
// Modal F7200 is already active from z-hop start, so moveTo suppresses duplicate F and must emit no other F token.
assert.match(between, /^G1 X130\.0000$/m, 'travel move must stay on modal seek speed F7200 without switching feedrate');

// fdm-27: scarf seam without z-hop must switch from retract F2400 back up to explicit seek speed F7200.
const scarfNoZhop = runExport({ retDist: 1.0, zhop: 0, scarfLength: 5 });
assert.match(scarfNoZhop, /^G1 X130\.0000 F7200$/m, 'scarf travel move without z-hop must move at explicit seek speed F7200');

console.log('fdm-retract-zhop-scarf: all checks passed');
