// Run with: node --experimental-vm-modules test/cam-tool-z-home-offset.mjs
// Verifies per-tool z_home_offset defaults, unit conversion, Tool.zHomeOffset(),
// cam_export() shifting (including multi-tool, G20/G21, camOriginTop, SCALE,
// shared point cloning, re-export idempotency, and laser exclusion), tools.js
// editor behavior, built-in template defaults, and UI wiring.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import '../src/add/array.js';

// Provide Number.prototype.round matching Kiri:Moto's runtime extension.
const origRound = Number.prototype.round;
if (!origRound) {
    Number.prototype.round = function (digits = 0) {
        const factor = 10 ** digits;
        return Math.round(this * factor) / factor;
    };
}

/**
 * Load an ES module file into a vm.SourceTextModule with synthetic mocks.
 */
async function loadModule(relPath, mocks = {}) {
    const source = await readFile(new URL(relPath, import.meta.url), 'utf8');
    const mod = new vm.SourceTextModule(source);
    await mod.link(specifier => {
        const values = mocks[specifier];
        assert.ok(values, `unexpected import ${specifier} in ${relPath}`);
        return new vm.SyntheticModule(Object.keys(values), function () {
            for (const [key, value] of Object.entries(values)) {
                this.setExport(key, value);
            }
        });
    });
    await mod.evaluate();
    return mod.namespace;
}

const { Tool, calcTaperAngle, calcTaperBallExtent, calcTaperLength } = await loadModule(
    '../src/kiri/mode/cam/core/tool.js',
);
const { cam_export } = await loadModule('../src/kiri/mode/cam/work/export.js', {
    '../../../../geo/base.js': {
        base: {
            config: { gcode_decimals: 3 },
            util: { round: (value, digits) => Number(value.toFixed(digits)) },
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
});

/**
 * Assert strict numeric +0 (rejecting -0).
 */
function assertPositiveZero(actual, label) {
    assert.equal(actual, 0, `${label}: expected 0, got ${actual}`);
    assert.equal(Object.is(actual, -0), false, `${label}: must normalize -0 to +0`);
}

/**
 * Assert two numbers match within tolerance.
 */
function assertApprox(actual, expected, label, tolerance = 1e-6) {
    assert.ok(
        typeof actual === 'number' && Math.abs(actual - expected) <= tolerance,
        `${label}: expected ${expected}, got ${actual}`,
    );
}

/**
 * Parse a G-code line into command and numeric axis tokens.
 */
function parseGcodeTokens(line) {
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

/**
 * Run cam_export with sensible defaults and return emitted G-code lines and print state.
 */
function runExport({
    process = {},
    device = {},
    origin = { x: 0, y: 0, z: 0 },
    stock = { x: 50, y: 50, z: 20 },
    output = [],
    printOverride,
} = {}) {
    const lines = [];
    const print = printOverride || {
        widgets: [{ id: 'w1' }],
        output,
        constReplace(line, consts) {
            return line.replace(/\{([^}]+)\}/g, (_match, key) => `${consts[key]}`);
        },
        settings: {
            mode: 'CAM',
            filter: { CAM: 'test' },
            origin,
            stock,
            device: {
                bedWidth: 300,
                bedDepth: 200,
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
                camFastFeed: 3000,
                camFastFeedZ: 500,
                camOriginTop: false,
                camFirstZMax: false,
                ...process,
            },
        },
    };
    cam_export(print, (msg) => {
        if (typeof msg === 'string' && msg.length) {
            lines.push(...msg.split(/\r?\n/));
        }
    });
    return { lines, print };
}

/**
 * Construct a real Tool instance for export tests.
 */
function makeTool(record, units = 'mm') {
    const toolRecord = {
        id: record.id ?? 1,
        number: record.number ?? 1,
        name: record.name ?? `tool-${record.number ?? 1}`,
        type: record.type ?? 'endmill',
        metric: record.metric ?? true,
        shaft_diam: record.shaft_diam ?? 6,
        shaft_len: record.shaft_len ?? 20,
        flute_diam: record.flute_diam ?? 6,
        flute_len: record.flute_len ?? 20,
        taper_tip: record.taper_tip ?? 0,
        ...record,
    };
    return new Tool({ tools: [toolRecord], controller: { units } }, toolRecord.id);
}

// =========================================================================
// 1. Tool.zHomeOffset() defaults, sign, unit scaling, and string coercion
// =========================================================================
{
    const unsetValues = [undefined, null, '', NaN, Infinity, -Infinity, 0, -0];
    for (const rawValue of unsetValues) {
        const record = { id: 1, number: 1, metric: true };
        if (rawValue !== undefined) {
            record.z_home_offset = rawValue;
        }
        const tool = makeTool(record);
        assertPositiveZero(tool.zHomeOffset(), `metric z_home_offset=${String(rawValue)}`);
    }

    assertApprox(makeTool({ metric: true, z_home_offset: 2.5 }).zHomeOffset(), 2.5, 'metric +2.5');
    assertApprox(makeTool({ metric: true, z_home_offset: -1.25 }).zHomeOffset(), -1.25, 'metric -1.25');
    assertApprox(makeTool({ metric: false, z_home_offset: 0.1 }).zHomeOffset(), 2.54, 'imperial +0.1 in -> mm');
    assertApprox(makeTool({ metric: false, z_home_offset: -0.25 }).zHomeOffset(), -6.35, 'imperial -0.25 in -> mm');
    assertApprox(makeTool({ metric: true, z_home_offset: '3.75' }).zHomeOffset(), 3.75, 'numeric string metric');
    assertApprox(makeTool({ metric: false, z_home_offset: '0.5' }).zHomeOffset(), 12.7, 'numeric string imperial');
    assertPositiveZero(makeTool({ metric: false, z_home_offset: '-0' }).zHomeOffset(), 'imperial string -0');
}

// =========================================================================
// 2. cam_export() Z shifting, bounds, origin modes, units, and multi-tool
// =========================================================================

// 2a. Unset / zero offset leaves Z unchanged and omits z_home_offset from header.
{
    const toolUnset = makeTool({ id: 1, number: 1, metric: true });
    const toolZero = makeTool({ id: 2, number: 2, metric: true, z_home_offset: 0 });
    const { lines, print } = runExport({
        output: [[
            { point: { x: 0, y: 0, z: 10 }, emit: 0, speed: 1000, tool: toolUnset },
            { point: { x: 10, y: 0, z: -5 }, emit: 1, speed: 500, tool: toolUnset },
            { point: { x: 20, y: 0, z: 12 }, emit: 0, speed: 1000, tool: toolZero },
        ]],
    });
    const motionLines = lines.filter(line => /^G[01]\s/.test(line)).map(parseGcodeTokens);
    assertApprox(motionLines[1].Z, 10, 'unset initial Z');
    assertApprox(motionLines[2].Z, -5, 'unset cut Z');
    assertApprox(motionLines[4].Z, 12, 'zero offset tool2 Z');
    assertApprox(print.bounds.min.z, -5, 'unset min Z bound');
    assertApprox(print.bounds.max.z, 12, 'unset max Z bound');

    const toolComments = lines.filter(line => line.startsWith('; tool#='));
    assert.deepEqual(toolComments, [
        '; tool#=1 flute=6 len=20 unit=metric',
        '; tool#=2 flute=6 len=20 unit=metric',
    ]);
}

// 2b. Positive metric offset (+2 mm) shifts G0/G1 moves & bounds up and annotates header.
{
    const toolPlus = makeTool({ id: 10, number: 3, metric: true, z_home_offset: 2 });
    const { lines, print } = runExport({
        output: [[
            { point: { x: 5, y: 5, z: 10 }, emit: 0, speed: 1000, tool: toolPlus },
            { point: { x: 15, y: 5, z: -5 }, emit: 1, speed: 500, tool: toolPlus },
            { point: { x: 15, y: 5, z: 10 }, emit: 0, speed: 1000, tool: toolPlus },
        ]],
    });
    const motionLines = lines.filter(line => /^G[01]\s/.test(line)).map(parseGcodeTokens);
    assertApprox(motionLines[1].Z, 12, '+2mm initial Z');
    assertApprox(motionLines[2].Z, -3, '+2mm cut Z');
    assertApprox(motionLines[3].Z, 12, '+2mm retract Z');
    assertApprox(print.bounds.min.z, -3, '+2mm min Z bound');
    assertApprox(print.bounds.max.z, 12, '+2mm max Z bound');
    assert.ok(lines.includes('; tool#=3 flute=6 len=20 unit=metric z_home_offset=2'));
}

// 2c. Negative metric offset (-1.5 mm) shifts G0/G1 moves & bounds down.
{
    const toolMinus = makeTool({ id: 11, number: 4, metric: true, z_home_offset: -1.5 });
    const { lines, print } = runExport({
        output: [[
            { point: { x: 0, y: 0, z: 10 }, emit: 0, speed: 1000, tool: toolMinus },
            { point: { x: 10, y: 0, z: 0 }, emit: 1, speed: 500, tool: toolMinus },
        ]],
    });
    const motionLines = lines.filter(line => /^G[01]\s/.test(line)).map(parseGcodeTokens);
    assertApprox(motionLines[1].Z, 8.5, '-1.5mm initial Z');
    assertApprox(motionLines[2].Z, -1.5, '-1.5mm cut Z');
    assertApprox(print.bounds.min.z, -1.5, '-1.5mm min Z bound');
    assertApprox(print.bounds.max.z, 8.5, '-1.5mm max Z bound');
    assert.ok(lines.includes('; tool#=4 flute=6 len=20 unit=metric z_home_offset=-1.5'));
}

// 2d. camOriginTop: true and false with non-zero origin.z.
{
    const tool = makeTool({ id: 12, number: 1, metric: true, z_home_offset: 3 });
    const topRes = runExport({
        origin: { x: 0, y: 0, z: 22 },
        stock: { x: 50, y: 50, z: 20 },
        process: { camOriginTop: true },
        output: [[
            { point: { x: 0, y: 0, z: 20 }, emit: 0, speed: 1000, tool },
            { point: { x: 10, y: 0, z: 15 }, emit: 1, speed: 500, tool },
        ]],
    });
    // offset.z = 22 - 20 = 2; point.z = (z - 2) + 3 - 20 = z - 19
    const topMoves = topRes.lines.filter(line => /^G[01]\s/.test(line)).map(parseGcodeTokens);
    assertApprox(topMoves[1].Z, 1, 'camOriginTop + origin.z initial Z');
    assertApprox(topMoves[2].Z, -4, 'camOriginTop + origin.z cut Z');

    const botRes = runExport({
        origin: { x: 0, y: 0, z: 2 },
        stock: { x: 50, y: 50, z: 20 },
        process: { camOriginTop: false },
        output: [[
            { point: { x: 0, y: 0, z: 20 }, emit: 0, speed: 1000, tool },
            { point: { x: 10, y: 0, z: 15 }, emit: 1, speed: 500, tool },
        ]],
    });
    // offset.z = 2; point.z = (z - 2) + 3 = z + 1
    const botMoves = botRes.lines.filter(line => /^G[01]\s/.test(line)).map(parseGcodeTokens);
    assertApprox(botMoves[1].Z, 21, 'camOriginBottom + origin.z initial Z');
    assertApprox(botMoves[2].Z, 16, 'camOriginBottom + origin.z cut Z');
}

// 2e. Imperial tool (0.1 in) in G21 (mm) and G20 (in); metric tool (25.4 mm) in G20 (in).
{
    const imperialTool = makeTool({ id: 20, number: 5, metric: false, z_home_offset: 0.1 });
    const g21Res = runExport({
        device: { gcodePre: ['G21'] },
        output: [[
            { point: { x: 0, y: 0, z: 10 }, emit: 0, speed: 1000, tool: imperialTool },
            { point: { x: 10, y: 0, z: 0 }, emit: 1, speed: 500, tool: imperialTool },
        ]],
    });
    const g21Moves = g21Res.lines.filter(line => /^G[01]\s/.test(line)).map(parseGcodeTokens);
    assertApprox(g21Moves[1].Z, 12.54, 'imperial tool in G21 initial Z');
    assertApprox(g21Moves[2].Z, 2.54, 'imperial tool in G21 cut Z');

    const g20ImpRes = runExport({
        device: { gcodePre: ['G20'] },
        output: [[
            { point: { x: 0, y: 0, z: 25.4 }, emit: 0, speed: 1000, tool: imperialTool },
            { point: { x: 10, y: 0, z: 0 }, emit: 1, speed: 500, tool: imperialTool },
        ]],
    });
    const g20ImpMoves = g20ImpRes.lines.filter(line => /^G[01]\s/.test(line)).map(parseGcodeTokens);
    assertApprox(g20ImpMoves[1].Z, 1.1, 'imperial tool in G20 initial Z', 1e-3);
    assertApprox(g20ImpMoves[2].Z, 0.1, 'imperial tool in G20 cut Z', 1e-3);

    const metricTool = makeTool({ id: 21, number: 6, metric: true, z_home_offset: 25.4 });
    const g20MetRes = runExport({
        device: { gcodePre: ['G20'] },
        output: [[
            { point: { x: 0, y: 0, z: 50.8 }, emit: 0, speed: 1000, tool: metricTool },
            { point: { x: 10, y: 0, z: 0 }, emit: 1, speed: 500, tool: metricTool },
        ]],
    });
    const g20MetMoves = g20MetRes.lines.filter(line => /^G[01]\s/.test(line)).map(parseGcodeTokens);
    assertApprox(g20MetMoves[1].Z, 3.0, 'metric tool in G20 initial Z', 1e-3);
    assertApprox(g20MetMoves[2].Z, 1.0, 'metric tool in G20 cut Z', 1e-3);
}

// 2f. Multi-tool export applies each tool's offset and lists all distinct tools in header.
{
    const tool1 = makeTool({ id: 101, number: 1, name: 't1', metric: true, z_home_offset: 2 });
    const tool2 = makeTool({ id: 102, number: 2, name: 't2', metric: true });
    const tool3 = makeTool({ id: 103, number: 3, name: 't3', metric: true, z_home_offset: -0.5 });
    const { lines } = runExport({
        output: [[
            { point: { x: 0, y: 0, z: 10 }, emit: 0, speed: 1000, tool: tool1 },
            { point: { x: 5, y: 0, z: -2 }, emit: 1, speed: 500, tool: tool1 },
            { point: { x: 10, y: 0, z: 10 }, emit: 0, speed: 1000, tool: tool2 },
            { point: { x: 15, y: 0, z: -2 }, emit: 1, speed: 500, tool: tool2 },
            { point: { x: 20, y: 0, z: 10 }, emit: 0, speed: 1000, tool: tool3 },
            { point: { x: 25, y: 0, z: -2 }, emit: 1, speed: 500, tool: tool3 },
        ]],
    });
    const motionLines = lines.filter(line => /^G[01]\s/.test(line)).map(parseGcodeTokens);
    assertApprox(motionLines[1].Z, 12, 'multi-tool T1 start Z');
    assertApprox(motionLines[2].Z, 0, 'multi-tool T1 cut Z');
    assertApprox(motionLines[4].Z, 10, 'multi-tool T2 start Z');
    assertApprox(motionLines[5].Z, -2, 'multi-tool T2 cut Z');
    assertApprox(motionLines[7].Z, 9.5, 'multi-tool T3 start Z');
    assertApprox(motionLines[8].Z, -2.5, 'multi-tool T3 cut Z');

    const toolComments = lines.filter(line => line.startsWith('; tool#='));
    assert.deepEqual(toolComments, [
        '; tool#=1 flute=6 len=20 unit=metric z_home_offset=2',
        '; tool#=2 flute=6 len=20 unit=metric',
        '; tool#=3 flute=6 len=20 unit=metric z_home_offset=-0.5',
    ]);
}

// 2g. ;; SCALE directive scales toolZHomeOffset uniformly with Z coordinates.
{
    const tool = makeTool({ id: 30, number: 1, metric: true, z_home_offset: 2 });
    const { lines } = runExport({
        device: { gcodePre: [';; SCALE {"X":2,"Y":2,"Z":2}'] },
        output: [[
            { point: { x: 1, y: 2, z: 5 }, emit: 0, speed: 1000, tool },
            { point: { x: 3, y: 4, z: -1 }, emit: 1, speed: 500, tool },
        ]],
    });
    const motionLines = lines.filter(line => /^G[01]\s/.test(line)).map(parseGcodeTokens);
    assertApprox(motionLines[1].Z, 14, 'scaled initial Z ((5+2)*2)');
    assertApprox(motionLines[2].Z, 2, 'scaled cut Z ((-1+2)*2)');
}

// 2h. Shared point object referenced by records with different tools gets distinct offsets.
{
    const toolA = makeTool({ id: 40, number: 1, metric: true, z_home_offset: 2 });
    const toolB = makeTool({ id: 41, number: 2, metric: true, z_home_offset: -3 });
    const sharedPoint = { x: 10, y: 10, z: 5 };
    const { lines } = runExport({
        output: [[
            { point: sharedPoint, emit: 0, speed: 1000, tool: toolA },
            { point: sharedPoint, emit: 0, speed: 1000, tool: toolB },
        ]],
    });
    const motionLines = lines.filter(line => /^G[01]\s/.test(line)).map(parseGcodeTokens);
    assertApprox(motionLines[1].Z, 7, 'shared point toolA Z');
    assertApprox(motionLines[3].Z, 2, 'shared point toolB Z');
}

// 2i. Calling cam_export twice on the same print object does not double-apply the offset.
{
    const tool = makeTool({ id: 50, number: 1, metric: true, z_home_offset: 4 });
    const print = {
        widgets: [{ id: 'w1' }],
        output: [[
            { point: { x: 0, y: 0, z: 10 }, emit: 0, speed: 1000, tool },
            { point: { x: 10, y: 0, z: -2 }, emit: 1, speed: 500, tool },
        ]],
        constReplace(line, consts) {
            return line.replace(/\{([^}]+)\}/g, (_match, key) => `${consts[key]}`);
        },
        settings: {
            mode: 'CAM',
            filter: { CAM: 'test' },
            origin: { x: 0, y: 0, z: 0 },
            stock: { x: 50, y: 50, z: 20 },
            device: {
                bedWidth: 300,
                bedDepth: 200,
                gcodeSpace: true,
                gcodeStrip: false,
                gcodePre: [],
                gcodePost: [],
                gcodeChange: ['M6 T{tool}'],
                gcodeSpindle: ['M3 S{speed}'],
                gcodeDwell: ['G4 P{time}'],
            },
            process: {
                camFastFeed: 3000,
                camFastFeedZ: 500,
                camOriginTop: false,
                camFirstZMax: false,
            },
        },
    };
    const first = runExport({ printOverride: print });
    const second = runExport({ printOverride: print });
    const firstMoves = first.lines.filter(line => /^G[01]\s/.test(line)).map(parseGcodeTokens);
    const secondMoves = second.lines.filter(line => /^G[01]\s/.test(line)).map(parseGcodeTokens);
    assertApprox(firstMoves[1].Z, 14, 'first export initial Z');
    assertApprox(firstMoves[2].Z, 2, 'first export cut Z');
    assertApprox(secondMoves[1].Z, 14, 'second export initial Z (idempotent)');
    assertApprox(secondMoves[2].Z, 2, 'second export cut Z (idempotent)');
}

// 2j. Laser output records are never shifted by a milling tool's z_home_offset.
{
    const tool = makeTool({ id: 60, number: 1, metric: true, z_home_offset: 5 });
    const laserLayer = [
        { point: { x: 0, y: 0, z: 10 }, emit: 1, speed: 500, tool, type: 'laser' },
        { point: { x: 10, y: 0, z: 10 }, emit: 1, speed: 500, tool, type: 'laser' },
    ];
    laserLayer.mode = { type: 'laser on', on: ['M3'], off: ['M5'] };
    const { lines } = runExport({
        output: [laserLayer],
    });
    const laserMoves = lines.filter(line => /^G[01]\s/.test(line)).map(parseGcodeTokens);
    assertApprox(laserMoves[1].Z, 10, 'laser record Z must ignore tool z_home_offset');
}

// 2k. Fallback for plain tool wrapper objects without Tool.prototype.zHomeOffset.
{
    const plainTool = {
        getID: () => 70,
        getNumber: () => 7,
        getName: () => 'plain',
        tool: { number: 7, flute_diam: 3, flute_len: 12, metric: false, z_home_offset: 0.2 },
    };
    const { lines } = runExport({
        output: [[
            { point: { x: 0, y: 0, z: 10 }, emit: 0, speed: 1000, tool: plainTool },
        ]],
    });
    const moves = lines.filter(line => /^G[01]\s/.test(line)).map(parseGcodeTokens);
    assertApprox(moves[1].Z, 15.08, 'plain imperial tool wrapper z_home_offset');
}

// =========================================================================
// 3. tools.js UI behavior (selectTool, toolAdd, updateTool, toolCopy, save)
// =========================================================================
{
    const origDocument = globalThis.document;
    const origSetTimeout = globalThis.setTimeout;
    const pendingTimers = [];
    let clearProgressCalls = 0;

    const makeOption = () => {
        const option = {
            text: '',
            onclick: null,
            appendChild(node) { option.text = node.text; },
        };
        return option;
    };
    const makeSelect = () => ({
        children: [],
        selectedIndex: -1,
        _html: '',
        set innerHTML(val) { this._html = val; this.children = []; },
        get innerHTML() { return this._html; },
        appendChild(child) { this.children.push(child); },
        focus() {},
    });

    const toolView = { innerHTML: '' };
    const toolSvg = { clientWidth: 200, clientHeight: 200, innerHTML: '' };
    const elements = { 'tool-view': toolView, 'tool-svg': toolSvg };

    const ui = {
        toolSelect: makeSelect(),
        toolName: { value: '' },
        toolType: { value: '' },
        toolNum: { value: 0 },
        toolMetric: { checked: false },
        toolZHomeOffset: { value: 0 },
        toolShaftDiam: { value: 0 },
        toolShaftLen: { value: 0 },
        toolFluteDiam: { value: 0 },
        toolFluteLen: { value: 0 },
        toolTaperAngle: { value: 0 },
        toolTaperTip: { value: 0 },
        toolNeckDiam: { value: 0 },
        toolThreadAngle: { value: 60 },
        toolThreadTeeth: { value: 1 },
        toolThreadPitch: { value: 0 },
        toolsClose: {},
        toolAdd: {},
        toolCopy: {},
        toolDelete: {},
        toolsSave: { disabled: true },
        toolsImport: {},
        toolsExport: {},
    };

    const legacyTool = {
        id: 1,
        number: 1,
        name: 'a-legacy',
        type: 'endmill',
        metric: true,
        flute_diam: 6,
        flute_len: 20,
        shaft_diam: 6,
        shaft_len: 20,
        taper_tip: 0,
        // Intentionally omit z_home_offset to simulate a pre-existing saved tool.
    };
    const conf = {
        controller: { units: 'mm' },
        tools: [legacyTool],
    };

    globalThis.document = {
        createElement: (tag) => (tag === 'option' ? makeOption() : {}),
        createTextNode: (text) => ({ text }),
    };
    globalThis.setTimeout = (fn) => { pendingTimers.push(fn); return 1; };

    try {
        const { tools } = await loadModule('../src/kiri/mode/cam/app/tools.js', {
            '../../../../moto/webui.js': { $: (id) => elements[id] },
            '../../../app/api.js': {
                api: {
                    ui,
                    conf: { get: () => conf, save() {}, update_fields() {} },
                    function: { clear_progress() { clearProgressCalls++; } },
                    mode: { get_id: () => 3 },
                    dialog: { show() {}, hide() {} },
                    modal: { setGuard() {}, hide() {} },
                    event: { settings() {}, import() {} },
                    uc: { prompt: async () => '' },
                    util: {
                        rec2ui(rec, inputs) {
                            for (const key of Object.keys(rec)) {
                                if (key === 'toolMetric') inputs[key].checked = rec[key];
                                else inputs[key].value = rec[key];
                            }
                        },
                        ui2rec(rec, inputs) {
                            for (const key of Object.keys(rec)) {
                                if (key === 'toolMetric') rec[key] = inputs[key].checked;
                                else rec[key] = inputs[key].value;
                            }
                        },
                        download() {},
                        b64enc: (value) => String(value),
                    },
                },
            },
            '../../../app/consts.js': { consts: { MODES: { CAM: 3 } } },
            '../../../app/conf/manager.js': { settings: { sync: { get: async () => {}, put() {} } } },
            '../core/tool.js': { Tool, calcTaperAngle, calcTaperBallExtent, calcTaperLength },
        });

        tools.showTools();
        await Promise.resolve();
        await Promise.resolve();
        pendingTimers.length = 0;

        // Legacy tool with undefined z_home_offset displays 0.
        assertPositiveZero(ui.toolZHomeOffset.value, 'legacy tool UI z_home_offset');

        // Copying legacy tool defaults clone.z_home_offset to 0.
        ui.toolCopy.onclick();
        assertPositiveZero(conf.tools[0].z_home_offset ?? 0, 'legacy tool unchanged');
        ui.toolsSave.onclick();
        assert.equal(clearProgressCalls, 1, 'toolsSave must call api.function.clear_progress()');
        const copiedLegacy = conf.tools.find(tool => tool.name === 'a-legacy 2');
        assert.ok(copiedLegacy, 'copied legacy tool saved');
        assertPositiveZero(copiedLegacy.z_home_offset, 'copied legacy tool defaults to 0');

        // Adding a new tool sets z_home_offset: 0 and displays 0.
        ui.toolAdd.onclick();
        assertPositiveZero(ui.toolZHomeOffset.value, 'new tool UI z_home_offset');
        ui.toolName.value = 'b-new';
        ui.toolZHomeOffset.value = 1.75;
        tools.updateTool();
        assert.equal(ui.toolZHomeOffset.value, 1.75, 'positive updateTool retains 1.75');

        // Negative values are allowed.
        ui.toolZHomeOffset.value = -2.25;
        tools.updateTool();
        assert.equal(ui.toolZHomeOffset.value, -2.25, 'negative updateTool retains -2.25');

        // Copying a tool with a non-zero offset preserves it.
        ui.toolCopy.onclick();
        assert.equal(ui.toolZHomeOffset.value, -2.25, 'copy preserves non-zero z_home_offset');
        ui.toolsSave.onclick();
        assert.equal(clearProgressCalls, 2, 'second toolsSave calls clear_progress()');
        const copiedOffset = conf.tools.find(tool => tool.name === 'b-new 2');
        assert.ok(copiedOffset, 'copied offset tool saved');
        assert.equal(copiedOffset.z_home_offset, -2.25, 'saved copied tool retains -2.25');

        // Cleared, null, invalid, NaN, and -0 inputs normalize back to +0.
        for (const badInput of ['', null, 'abc', NaN, '-0', -0]) {
            ui.toolZHomeOffset.value = badInput;
            tools.updateTool();
            assertPositiveZero(ui.toolZHomeOffset.value, `updateTool normalizes ${String(badInput)}`);
        }
        ui.toolsSave.onclick();
        const savedCopy = conf.tools.find(tool => tool.name === 'b-new 2');
        assertPositiveZero(savedCopy.z_home_offset, 'saved normalized z_home_offset');
    } finally {
        globalThis.document = origDocument;
        globalThis.setTimeout = origSetTimeout;
    }
}

// =========================================================================
// 4. Built-in defaults and UI wiring checks
// =========================================================================
{
    const defaultsSrc = await readFile(new URL('../src/kiri/app/conf/defaults.js', import.meta.url), 'utf8');
    const toolsBlockMatch = defaultsSrc.match(/tools:\s*\[([\s\S]*?)\n\s*\],/);
    assert.ok(toolsBlockMatch, 'tools template array not found in defaults.js');
    const toolEntries = toolsBlockMatch[1].match(/\{[\s\S]*?\}/g) || [];
    assert.equal(toolEntries.length, 9, `expected 9 default tools on jeffs-working-branch, found ${toolEntries.length}`);
    for (const [index, entry] of toolEntries.entries()) {
        assert.match(entry, /z_home_offset:\s*0\b/, `default tool index ${index} missing z_home_offset: 0`);
    }

    const initMenuSrc = await readFile(new URL('../src/kiri/mode/cam/app/init-menu.js', import.meta.url), 'utf8');
    assert.match(initMenuSrc, /toolZHomeOffset:\s*newInput\(/, 'init-menu.js missing toolZHomeOffset');
    assert.match(initMenuSrc, /id:\s*'tool-z-home-offset'/, 'init-menu.js missing input id');
    assert.doesNotMatch(initMenuSrc, /toolZHomeOffset:[^\n]*,\s*units\s*[,}]/, 'toolZHomeOffset must use tool units, not workspace units');
    assert.doesNotMatch(initMenuSrc, /toolZHomeOffset:[^\n]*\bbound\b/, 'toolZHomeOffset must allow negative values');

    const inputSrc = await readFile(new URL('../src/kiri/app/init/input.js', import.meta.url), 'utf8');
    assert.match(inputSrc, /ui\.toolZHomeOffset/, 'init/input.js missing ui.toolZHomeOffset blur binding');

    const selectedSrc = await readFile(new URL('../src/kiri/app/selected.js', import.meta.url), 'utf8');
    assert.match(selectedSrc, /ui\.toolZHomeOffset,\s*updateTool/, 'selected.js missing ui.toolZHomeOffset enter binding');

    const langSrc = await readFile(new URL('../web/kiri/lang/en.js', import.meta.url), 'utf8');
    assert.match(langSrc, /td_zoff_s:\s*"z home offset"/, 'en.js missing td_zoff_s');
    assert.match(langSrc, /td_zoff_l:/, 'en.js missing td_zoff_l');
}

if (!origRound) {
    delete Number.prototype.round;
}

console.log('cam-tool-z-home-offset: PASS');
