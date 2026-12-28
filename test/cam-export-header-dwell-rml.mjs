// Run with: node --experimental-vm-modules test/cam-export-header-dwell-rml.mjs
// Verifies Roland RML rapid/cut classification by out.emit (cam-20), header toolz
// keying by tool ID (cam-24), and dwell time accumulation in seconds (cam-25).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import '../src/add/array.js';
if (!Number.prototype.round) {
    Number.prototype.round = function (digits = 0) {
        const factor = 10 ** digits;
        return Math.round(this * factor) / factor;
    };
}

const source = await readFile(new URL('../src/kiri/mode/cam/work/export.js', import.meta.url), 'utf8');
const mod = new vm.SourceTextModule(source);
const mocks = {
    '../../../../geo/base.js': {
        base: {
            config: { gcode_decimals: 3 },
            util: { round: (n, d) => Number(n.toFixed(d)) },
        },
    },
    '../../../../moto/license.js': { version: 'test' },
    '../core/vars.js': {
        evalExportVarsForOp: () => ({}),
        formatGlobalVarsComment: () => '',
        formatOpVarsComment: () => '',
        getToolProps: () => null,
        getUnitScale: () => 1,
    },
};
await mod.link(specifier => {
    const values = mocks[specifier];
    assert.ok(values, `unexpected import ${specifier}`);
    return new vm.SyntheticModule(Object.keys(values), function () {
        for (const [key, value] of Object.entries(values)) this.setExport(key, value);
    });
});
await mod.evaluate();
const { cam_export } = mod.namespace;

function makeTool(id, number, flute_diam = 6, flute_len = 20, metric = true) {
    return {
        tool: { number, flute_diam, flute_len, metric },
        getID: () => id,
        getNumber: () => number,
        getName: () => `T${number}`,
    };
}

function runExport({ process = {}, device = {}, output = [] } = {}) {
    const chunks = [];
    const print = {
        widgets: [{ id: 'w1' }],
        output,
        constReplace(line, consts) {
            return line.replace(/\{([^}]+)\}/g, (_m, key) => `${consts[key]}`);
        },
        settings: {
            mode: 'CAM',
            filter: { CAM: 'test' },
            origin: { x: 0, y: 0, z: 0 },
            stock: { x: 20, y: 20, z: 10 },
            device: {
                bedWidth: 100,
                bedDepth: 100,
                gcodeSpace: true,
                gcodeStrip: false,
                gcodePre: [],
                gcodePost: [],
                gcodeChange: ['M6 T{tool}'],
                gcodeSpindle: ['M3 S{speed}'],
                gcodeDwell: ['G4 P{time}'],
                ...device,
            },
            process: {
                camFastFeed: 1000,
                camFastFeedZ: 500,
                camStockX: 20,
                camStockY: 20,
                camStockZ: 10,
                camOriginTop: false,
                outputInvertX: false,
                outputInvertY: false,
                ...process,
            },
        },
    };
    cam_export(print, chunk => chunks.push(chunk), {});
    const lines = chunks.join('\r\n').split(/\r?\n/);
    return { lines, print };
}

// cam-20: RML1 emits PU for rapids (emit=0, speed>0) and Z for cuts (emit=1, speed=0).
{
    const t1 = makeTool(1, 1);
    const { lines } = runExport({
        device: { gcodeFExt: 'rml' },
        output: [[
            { point: { x: 10, y: 20, z: 10 }, emit: 0, speed: 1000, tool: t1 },
            { point: { x: 15, y: 25, z: 0 }, emit: 1, speed: 0, tool: t1 },
        ]],
    });
    assert.ok(lines.some(line => line === 'PU10.0,20.0;'), `expected rapid PU move, got:\n${lines.join('\n')}`);
    assert.ok(lines.some(line => line === 'Z15.0,25.0,0.0;'), `expected coastline Z cut, got:\n${lines.join('\n')}`);
    assert.equal(lines.some(line => line.startsWith('Z10.0,20.0')), false, 'rapid must not emit Z cut');
    assert.equal(lines.some(line => line.startsWith('PU15.0,25.0')), false, 'cut must not emit PU rapid');
}

// cam-24: header "; --- tools ---" records every distinct tool once even when reused.
{
    const t1 = makeTool(101, 1, 6, 20, true);
    const t2 = makeTool(102, 2, 3, 12, false);
    const { lines } = runExport({
        device: { gcodeStrip: false },
        output: [[
            { point: { x: 0, y: 0, z: 10 }, emit: 0, speed: 1000, tool: t1 },
            { point: { x: 5, y: 0, z: 0 }, emit: 1, speed: 500, tool: t2 },
            { point: { x: 10, y: 0, z: 0 }, emit: 1, speed: 500, tool: t1 },
        ]],
    });
    const toolLines = lines.filter(line => line.startsWith('; tool#='));
    assert.deepEqual(toolLines, [
        '; tool#=1 flute=6 len=20 unit=metric',
        '; tool#=2 flute=3 len=12 unit=imperial',
    ]);
}

// cam-25: 40 dwells of 250 ms emit G4 P0.25 and add 10 s (not 166.67 s) to print.time.
{
    const t1 = makeTool(1, 1);
    const dwells = Array.from({ length: 40 }, () => ({ speed: 250, tool: t1 }));
    const { lines, print } = runExport({
        output: [[
            { point: { x: 0, y: 0, z: 0 }, emit: 0, speed: 1000, tool: t1 },
            ...dwells,
        ]],
    });
    const g4Lines = lines.filter(line => line === 'G4 P0.25');
    assert.equal(g4Lines.length, 40);
    assert.ok(Math.abs(print.time - 10) < 1e-6, `expected print.time == 10s, got ${print.time}`);
}

console.log('cam-export-header-dwell-rml: PASS');
