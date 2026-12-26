// Run with: node --experimental-vm-modules test/fdm-export-macros-fan-speed.mjs
// Verify layer-0 temp macro values (fdm-09), per-segment bridge fan subst and belt fan=0 (fdm-28),
// deviceZMax mm/s-to-mm/min conversion (fdm-33), and ;; ELIF prefix/branching (fdm-36).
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

function point(x, y, z = 0.2) {
    return { x, y, z, distTo2D(o) { return Math.hypot(this.x - o.x, this.y - o.y); } };
}

function constReplace(line, subst, _d, pad) {
    if (pad === 666) {
        const expr = line.replace(/^\{|\}$/g, '').trim();
        // Minimal expression evaluator for the test's ELIF macro lines.
        if (expr === 'layer === 0') return subst.layer === 0;
        if (expr === 'layer === 1') return subst.layer === 1;
        if (expr === 'layer >= 0') return subst.layer >= 0;
        throw new Error(`unexpected ELIF expr: "${line}"`);
    }
    return line.replace(/\{(\w+)\}/g, (_, k) => subst[k]);
}

function runExport({ belt = false, layers, processOverrides = {}, deviceOverrides = {} } = {}) {
    const process = {
        outputSeekrate: 100, outputFeedrate: 40, firstLayerRate: 10, sliceHeight: 0.2,
        outputTemp: 200, firstLayerNozzleTemp: 215,
        outputBedTemp: 60, firstLayerBedTemp: 85,
        outputFanLayer: 1, outputFanSpeed: 255, firstLayerFanSpeed: 0,
        outputRetractDist: 0, outputRetractSpeed: 40,
        ...processOverrides,
    };
    const device = {
        bedBelt: belt, bedWidth: 200, bedDepth: 200, maxHeight: 200, deviceZMax: 20,
        extruders: [{ extOffsetX: 0, extOffsetY: 0, extNozzle: 0.4, extFilament: 1.75 }],
        gcodePre: [], gcodePost: [],
        gcodeFan: ['M106 S{fan_speed}'],
        gcodeLayer: [
            ';; L={layer} temp={temp} bed={temp_bed} bed2={bed_temp}',
            ';; IF { layer === 0 }',
            '; branch A',
            ';; ELIF { layer === 1 }',
            '; branch B',
            ';; ELIF { layer >= 0 }',
            '; branch C',
            ';; END',
        ],
        ...deviceOverrides,
    };
    const print = {
        widgets: [], output: layers, tools: { 0: true }, total_time: 2,
        constReplace,
        settings: { bounds: { min: { x: 0, y: 0 }, max: { x: 10, y: 10 } }, controller: {}, device, process, filter: { FDM: 'test' }, mode: 'FDM' },
    };
    const chunks = [];
    fdm_export(print, chunk => chunks.push(chunk), () => {});
    return chunks.join('\n');
}

// 1. fdm-09, fdm-28 (non-belt bridge fan), fdm-33 (deviceZMax), fdm-36 (ELIF).
const layers = [0, 1].map(idx => {
    const z = 0.2 * (idx + 1);
    const l = idx === 1 ? [
        { point: point(0, 0, z), emit: 0, speed: 40 },
        { point: point(5, 0, z), emit: 1, speed: 40, fan: 85 },
        { point: point(10, 0, z), emit: 1, speed: 40, fan: 255 },
    ] : [
        { point: point(0, 0, z), emit: 0, speed: 10 },
        { point: point(10, 0, z + 0.05), emit: 1, speed: 10 },
    ];
    l.slice = { index: idx }; l.layer = idx; l.height = 0.2; l.z = z; l.print_time = 1;
    return l;
});
const gcode = runExport({ layers, processOverrides: { outputScarfLength: 5 } });
// fdm-09: layer 0 uses first-layer temps; layer 1 uses regular temps.
assert.match(gcode, /^;; L=0 temp=215 bed=85 bed2=85$/m);
assert.match(gcode, /^;; L=1 temp=200 bed=60 bed2=60$/m);
// fdm-28: bridge fan override updates subst.fan_speed to 85 then back to 255.
assert.match(gcode, /^M106 S85$/m);
assert.match(gcode, /^M106 S255$/m);
// fdm-33: deviceZMax=20 mm/s (1200 mm/min) must NOT speed up 10 mm/s (F600) scarf Z cut move;
// PR-FDM-09 keeps the emit=0 travel move at seek speed (1200 mm/min).
assert.match(gcode, /Z0\.3500 E1\.0000 F600/, `expected F600 on slow Z cut move, got:\n${gcode}`);
// fdm-36: layer 0 emits only branch A; layer 1 emits only branch B.
const [sec0, sec1] = gcode.split(';; L=1');
assert.match(sec0, /; branch A/);
assert.doesNotMatch(sec0, /; branch B|; branch C/);
assert.match(sec1, /; branch B/);
assert.doesNotMatch(sec1, /; branch A|; branch C/);

// 2. fdm-28: belt mode explicit fan=0 emits M106 S0 and restores 255 afterward.
const beltLayer = [
    { point: point(0, 0, 0.2), emit: 0, speed: 40 },
    { point: point(5, 0, 0.2), emit: 1, speed: 40, fan: 0 },
    { point: point(10, 0, 0.2), emit: 1, speed: 40 },
];
beltLayer.slice = { index: 0 }; beltLayer.layer = 0; beltLayer.height = 0.2; beltLayer.z = 0.2; beltLayer.print_time = 1;
const beltGcode = runExport({ belt: true, layers: [beltLayer], processOverrides: { outputFanLayer: 0, outputFanSpeed: 255 } });
assert.match(beltGcode, /^M106 S0$/m);
assert.match(beltGcode, /^M106 S255$/m);

console.log('fdm-export-macros-fan-speed: all checks passed');
