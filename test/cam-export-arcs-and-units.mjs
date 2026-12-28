// Run with: node --experimental-vm-modules test/cam-export-arcs-and-units.mjs
// Verifies cam_export arc invert/SCALE/G1-IJ fixes (cam-04) and G20/G21 +
// camOriginCenter bed-bound/stock_z macro handling (cam-26).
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

function runExport({ process = {}, device = {}, output = [], stock = { x: 40, y: 40, z: 20 } } = {}) {
    const lines = [];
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
            stock,
            device: {
                bedWidth: 678.18,
                bedDepth: 1524,
                gcodeSpace: true,
                gcodePre: [],
                gcodePost: [],
                gcodeChange: ['M6 T{tool}'],
                gcodeSpindle: ['M3 S{speed}'],
                gcodeDwell: ['G4 P{time}'],
                ...device,
            },
            process: {
                camFastFeed: 3000,
                camFastFeedZ: 500,
                ...process,
            },
        },
    };
    cam_export(print, (msg) => {
        if (typeof msg === 'string' && msg.length) {
            lines.push(...msg.split(/\r?\n/));
        }
    });
    return lines;
}

function parseGcodeTokens(line) {
    // Split on whitespace so assertions match whole tokens (e.g. I-10 never matches I-100).
    const parts = line.trim().split(/\s+/);
    const parsed = { cmd: parts[0] };
    for (const token of parts.slice(1)) {
        const axis = token[0];
        const value = Number(token.slice(1));
        if (Number.isFinite(value)) {
            parsed[axis] = value;
        }
    }
    return parsed;
}

function assertApprox(actual, expected, label) {
    assert.ok(
        typeof actual === 'number' && Math.abs(actual - expected) < 1e-6,
        `${label}: expected ${expected}, got ${actual}`,
    );
}

function parseBedBounds(lines) {
    const bedLine = lines.find(l => l.startsWith('; Bed '));
    assert.ok(bedLine, 'missing ; Bed header');
    const match = bedLine.match(/left:([-\d.]+)\s+right:([-\d.]+)\s+top:([-\d.]+)\s+bottom:([-\d.]+)/);
    assert.ok(match, `unexpected bed line: ${bedLine}`);
    return {
        left: Number(match[1]),
        right: Number(match[2]),
        top: Number(match[3]),
        bottom: Number(match[4]),
    };
}

function makeArcOutput({ dz = 0 } = {}) {
    const tool = {
        getID: () => 1,
        getNumber: () => 1,
        getName: () => 't1',
        tool: { number: 1, flute_diam: 3, flute_len: 10, metric: true },
    };
    // Semicircle from (0, 0) to (20, 10) with non-zero center offset (10, 5)
    // so both I and J scaling and sign inversions are verified.
    return [[
        { point: { x: 0, y: 0, z: 10 }, emit: 0, speed: 0, tool },
        {
            point: { x: 20, y: 10, z: 10 + dz },
            emit: 2,
            speed: 500,
            center: { x: 10, y: 5 },
            tool,
        },
    ]];
}

// cam-04: outputInvertX negates X and I, preserves Y and J, and swaps G2 -> G3
{
    const lines = runExport({ process: { outputInvertX: true }, output: makeArcOutput() });
    const arcLine = lines.find(l => l.startsWith('G3 '));
    assert.ok(arcLine, `expected G3 line after invertX, got:\n${lines.join('\n')}`);
    const tok = parseGcodeTokens(arcLine);
    assertApprox(tok.X, -20, 'invertX X');
    assertApprox(tok.Y, 10, 'invertX Y');
    assertApprox(tok.I, -10, 'invertX I');
    assertApprox(tok.J, 5, 'invertX J');
}

// cam-04: outputInvertY alone negates Y and J, preserves X and I, and swaps G2 -> G3
{
    const lines = runExport({ process: { outputInvertY: true }, output: makeArcOutput() });
    const arcLine = lines.find(l => l.startsWith('G3 '));
    assert.ok(arcLine, `expected G3 line after invertY, got:\n${lines.join('\n')}`);
    const tok = parseGcodeTokens(arcLine);
    assertApprox(tok.X, 20, 'invertY X');
    assertApprox(tok.Y, -10, 'invertY Y');
    assertApprox(tok.I, 10, 'invertY I');
    assertApprox(tok.J, -5, 'invertY J');
}

// cam-04: outputInvertX + outputInvertY negates X, Y, I, J and keeps G2
{
    const lines = runExport({ process: { outputInvertX: true, outputInvertY: true }, output: makeArcOutput() });
    const arcLine = lines.find(l => l.startsWith('G2 '));
    assert.ok(arcLine, `expected G2 line after invertX+invertY, got:\n${lines.join('\n')}`);
    const tok = parseGcodeTokens(arcLine);
    assertApprox(tok.X, -20, 'invertXY X');
    assertApprox(tok.Y, -10, 'invertXY Y');
    assertApprox(tok.I, -10, 'invertXY I');
    assertApprox(tok.J, -5, 'invertXY J');
}

// cam-04: SCALE {"X":-1} mirrors X/I and flips G2 -> G3; double reflection keeps G2; uniform scale scales X/Y/I/J
{
    const mirrored = runExport({ device: { gcodePre: [';; SCALE {"X":-1}'] }, output: makeArcOutput() });
    const arcMirror = mirrored.find(l => l.startsWith('G3 '));
    assert.ok(arcMirror, `expected mirrored G3, got:\n${mirrored.join('\n')}`);
    const mirrorTok = parseGcodeTokens(arcMirror);
    assertApprox(mirrorTok.X, -20, 'mirror X');
    assertApprox(mirrorTok.Y, 10, 'mirror Y');
    assertApprox(mirrorTok.I, -10, 'mirror I');
    assertApprox(mirrorTok.J, 5, 'mirror J');

    const doubleReflected = runExport({
        process: { outputInvertX: true },
        device: { gcodePre: [';; SCALE {"X":-1}'] },
        output: makeArcOutput(),
    });
    const arcDouble = doubleReflected.find(l => l.startsWith('G2 '));
    assert.ok(arcDouble, `expected double-reflected G2, got:\n${doubleReflected.join('\n')}`);
    const doubleTok = parseGcodeTokens(arcDouble);
    assertApprox(doubleTok.X, 20, 'double reflection X');
    assertApprox(doubleTok.Y, 10, 'double reflection Y');
    assertApprox(doubleTok.I, 10, 'double reflection I');
    assertApprox(doubleTok.J, 5, 'double reflection J');

    const scaled = runExport({ device: { gcodePre: [';; SCALE {"X":2,"Y":2}'] }, output: makeArcOutput() });
    const arcScale = scaled.find(l => l.startsWith('G2 '));
    assert.ok(arcScale, `expected scaled G2, got:\n${scaled.join('\n')}`);
    const scaleTok = parseGcodeTokens(arcScale);
    assertApprox(scaleTok.X, 40, 'uniform scale X');
    assertApprox(scaleTok.Y, 20, 'uniform scale Y');
    assertApprox(scaleTok.I, 20, 'uniform scale I');
    assertApprox(scaleTok.J, 10, 'uniform scale J');
}

// cam-04: non-uniform XY SCALE downgrades arc to G1 without I/J
{
    const lines = runExport({ device: { gcodePre: [';; SCALE {"X":2,"Y":1}'] }, output: makeArcOutput() });
    assert.equal(lines.some(l => l.startsWith('G2 ') || l.startsWith('G3 ')), false);
    const g1Line = lines.find(l => l.startsWith('G1 '));
    assert.ok(g1Line, 'expected downgraded G1 line for non-uniform scale');
    const tok = parseGcodeTokens(g1Line);
    assertApprox(tok.X, 40, 'non-uniform scale X');
    assertApprox(tok.Y, 10, 'non-uniform scale Y');
    assert.equal(tok.I, undefined, `G1 must not carry I: ${g1Line}`);
    assert.equal(tok.J, undefined, `G1 must not carry J: ${g1Line}`);
}

// cam-04: dz < 0 downgrades arc to G1 without emitting I or J tokens
{
    const lines = runExport({ output: makeArcOutput({ dz: -1 }) });
    const g1Line = lines.find(l => l.startsWith('G1 '));
    assert.ok(g1Line, 'expected downgraded G1 line');
    const tok = parseGcodeTokens(g1Line);
    assert.equal(tok.I, undefined, `G1 must not carry I: ${g1Line}`);
    assert.equal(tok.J, undefined, `G1 must not carry J: ${g1Line}`);
}

// cam-26: G20 + camOriginCenter emits centered inch bounds while pre-G20 lines keep mm
{
    const lines = runExport({
        process: { camOriginCenter: true },
        device: { gcodePre: ['; pre_r={right}', '; pre_sz={stock_z}', 'G20', '; sz={stock_z}'] },
        stock: { x: 40, y: 40, z: 25.4 },
    });
    const bed = parseBedBounds(lines);
    assertApprox(bed.left, -13.35, 'centered G20 left');
    assertApprox(bed.right, 13.35, 'centered G20 right');
    assertApprox(bed.top, 30, 'centered G20 top');
    assertApprox(bed.bottom, -30, 'centered G20 bottom');

    const preRight = lines.find(l => l.startsWith('; pre_r='));
    assert.ok(preRight, 'missing pre-G20 right line');
    assertApprox(Number(preRight.slice(8)), 339.09, 'pre-G20 right (mm)');
    const preSz = lines.find(l => l.startsWith('; pre_sz='));
    assert.ok(preSz, 'missing pre-G20 stock_z line');
    assertApprox(Number(preSz.slice(9)), 25.4, 'pre-G20 stock_z (mm)');

    const szLine = lines.find(l => l.startsWith('; sz='));
    assert.ok(szLine, 'missing post-G20 stock_z line');
    assertApprox(Number(szLine.slice(5)), 1, 'post-G20 stock_z (in)');
}

// cam-26: G20 + camOriginCenter:false emits corner-origin inch bounds (left/bottom = 0)
{
    const lines = runExport({
        process: { camOriginCenter: false },
        device: { gcodePre: ['G20', '; sz={stock_z}'] },
        stock: { x: 40, y: 40, z: 25.4 },
    });
    const bed = parseBedBounds(lines);
    assertApprox(bed.left, 0, 'corner G20 left');
    assertApprox(bed.right, 26.7, 'corner G20 right');
    assertApprox(bed.top, 60, 'corner G20 top');
    assertApprox(bed.bottom, 0, 'corner G20 bottom');

    const szLine = lines.find(l => l.startsWith('; sz='));
    assert.ok(szLine, 'missing corner G20 stock_z line');
    assertApprox(Number(szLine.slice(5)), 1, 'corner G20 stock_z (in)');
}

// cam-26: G21 after G20 restores bed bounds and stock_z to millimeters
{
    const lines = runExport({
        process: { camOriginCenter: true },
        device: { gcodePre: ['G20', '; sz={stock_z}', 'G21', '; r={right}', '; t={top}', '; b={bottom}', '; szmm={stock_z}'] },
        stock: { x: 40, y: 40, z: 25.4 },
    });
    const bed = parseBedBounds(lines);
    assertApprox(bed.left, -339.09, 'G21 header left (mm)');
    assertApprox(bed.right, 339.09, 'G21 header right (mm)');
    assertApprox(bed.top, 762, 'G21 header top (mm)');
    assertApprox(bed.bottom, -762, 'G21 header bottom (mm)');

    const szLine = lines.find(l => l.startsWith('; sz='));
    assert.ok(szLine, 'missing G20 stock_z line');
    assertApprox(Number(szLine.slice(5)), 1, 'G20 stock_z (in)');
    const rLine = lines.find(l => l.startsWith('; r='));
    assert.ok(rLine, 'missing G21 right line');
    assertApprox(Number(rLine.slice(4)), 339.09, 'G21 right (mm)');
    const tLine = lines.find(l => l.startsWith('; t='));
    assert.ok(tLine, 'missing G21 top line');
    assertApprox(Number(tLine.slice(4)), 762, 'G21 top (mm)');
    const bLine = lines.find(l => l.startsWith('; b='));
    assert.ok(bLine, 'missing G21 bottom line');
    assertApprox(Number(bLine.slice(4)), -762, 'G21 bottom (mm)');
    const szMmLine = lines.find(l => l.startsWith('; szmm='));
    assert.ok(szMmLine, 'missing G21 stock_z line');
    assertApprox(Number(szMmLine.slice(7)), 25.4, 'G21 stock_z (mm)');
}

console.log('cam-export-arcs-and-units: PASS');
