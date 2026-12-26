// Run with: node --experimental-vm-modules test/cam-oparea-shadow-smooth.mjs
// Verifies OpArea with shadow: true and smooth > 0 derives finite aminz instead
// of stamping Infinity onto smoothed polygons and hanging base_util.lerp (cam-09).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import '../src/add/array.js';

globalThis.self = {
    ClipperLib: {
        ClipType: {},
        PolyType: {},
        PolyFillType: {},
        JoinType: { jtRound: 2 },
    },
};

const baseSource = await readFile(new URL('../src/geo/base.js', import.meta.url), 'utf8');
const baseMod = new vm.SourceTextModule(baseSource);
await baseMod.link(specifier => {
    if (specifier === './point.js') {
        return new vm.SyntheticModule(['newPoint'], function () {
            this.setExport('newPoint', (x, y, z) => ({ x, y, z }));
        });
    }
    if (specifier === '../ext/earcut.js') {
        return new vm.SyntheticModule(['default'], function () {
            this.setExport('default', () => []);
        });
    }
    throw new Error(`unexpected import ${specifier} in base.js`);
});
await baseMod.evaluate();
const realBaseUtil = baseMod.namespace.util;

function makePolygon(z, areaVal = 100) {
    const poly = {
        z,
        open: false,
        length: 4,
        points: [{ x: 0, y: 0, z }, { x: 10, y: 0, z }, { x: 10, y: 10, z }, { x: 0, y: 10, z }],
        isOpen() { return this.open; },
        isClosed() { return !this.open; },
        minZ() { return this.points.reduce((min, pt) => Math.min(min, pt.z), Infinity); },
        maxZ() { return this.points.reduce((max, pt) => Math.max(max, pt.z), -Infinity); },
        avgZ() { return this.points.reduce((sum, pt) => sum + pt.z, 0) / this.points.length; },
        onZ(targetZ, tol = 1e-4) { return this.points.every(pt => Math.abs(pt.z - targetZ) <= tol); },
        getBounds3D() {
            const minZ = this.minZ();
            const maxZ = this.maxZ();
            return { min: { x: 0, y: 0, z: minZ }, max: { x: 10, y: 10, z: maxZ } };
        },
        setZ(nextZ) {
            this.z = nextZ;
            this.points = this.points.map(pt => ({ ...pt, z: nextZ }));
            return this;
        },
        clone() { return makePolygon(this.points[0].z, areaVal); },
        bounds: { min: { x: 0, y: 0, z }, max: { x: 10, y: 10, z } },
        area() { return areaVal; },
        fromArray(arr) { return makePolygon(arr.z ?? z, areaVal); },
        applyRotations() {},
    };
    return poly;
}

function makeSlice(z) {
    const layers = [];
    const output = {
        setLayer(name, opts, clear) {
            layers.push({ name, opts, clear });
            return output;
        },
        addPolys() { return output; },
    };
    return {
        z,
        output() { return output; },
        camLines: [],
    };
}

const source = await readFile(new URL('../src/kiri/mode/cam/work/op-area.js', import.meta.url), 'utf8');
const mod = new vm.SourceTextModule(source);
const mocks = {
    '../core/op.js': { CamOp: class { constructor(state, op) { this.state = state; this.op = op; } } },
    '../core/tool.js': {
        Tool: class {
            fluteDiameter() { return 3; }
            getStepSize() { return 1.5; }
            getDiameter() { return 3; }
        },
    },
    '../../../core/slice.js': { newSlice: makeSlice },
    '../../../../geo/point.js': { newPoint: (x, y, z) => ({ x, y, z }) },
    '../../../../geo/polygon.js': { newPolygon: () => makePolygon(0) },
    '../../../../geo/polygons.js': {
        polygons: {
            reconnect: polys => polys,
            nest: polys => polys,
            union: polys => polys,
            expand: polys => polys,
            offset(polys, dist, opts) {
                if (opts?.outs) {
                    opts.outs.push(...polys.map(poly => poly.clone()));
                    return opts.outs;
                }
                return polys.map(poly => poly.clone());
            },
            setZ(polys, z) {
                for (const poly of polys) poly.setZ(z);
                return polys;
            },
            subtract(a, _b, out) {
                if (out) {
                    out.push(...a.map(poly => poly.clone()));
                    return out;
                }
                return a;
            },
            trimTo: polys => polys,
            inside: polys => polys,
            flatten: polys => polys,
            clean: polys => polys,
            inner: () => [],
            outer: polys => polys,
            setWinding: () => {},
        },
    },
    '../../../../geo/base.js': {
        base: { config: { precision_merge_sq: 1e-8 } },
        util: {
            lerp(from, to, maxInc, incFrom) {
                assert.ok(Number.isFinite(from) && Number.isFinite(to), `non-finite lerp bounds: ${from}, ${to}`);
                return realBaseUtil.lerp(from, to, maxInc, incFrom);
            },
        },
    },
    '../../../../geo/paths.js': { tip2tipJoin: polys => polys },
    './fillet.js': { DropCutter: class {}, generateFilletPaths: () => [] },
    './spiral.js': { spiralizeLoops: loops => loops },
    './contour-holes.js': { prunePolysInHoles: polys => polys },
    './init-work.js': { CAM: { surface_find: () => [] } },
};
await mod.link(specifier => {
    const values = mocks[specifier];
    assert.ok(values, `unexpected import ${specifier}`);
    return new vm.SyntheticModule(Object.keys(values), function () {
        for (const [key, value] of Object.entries(values)) this.setExport(key, value);
    });
});
await mod.evaluate();
const { OpArea } = mod.namespace;

async function runArea(opOverrides, shadowZ = 2.5, areaEntries = []) {
    const addedSlices = [];
    const shadowAtZs = [];
    const shadowPoly = makePolygon(shadowZ);
    const state = {
        addSlices(slices) { addedSlices.push(...(Array.isArray(slices) ? slices : [slices])); },
        axisIndex: 0,
        color: 0,
        cutTabs: () => {},
        settings: { controller: { devel: false, edgeangle: 5 }, process: { camRoundCorners: false } },
        shadow: { base: [shadowPoly], holes: [] },
        shadowAt: async (z) => { shadowAtZs.push(z); return [shadowPoly.clone()]; },
        setToolDiam: () => {},
        tabs: [],
        widget: {
            id: 'w1',
            getGeoVertices: () => [],
        },
        workarea: { top_z: 10, bottom_z: 0 },
    };
    const op = new OpArea(state, {
        mode: 'trace',
        shadow: true,
        smooth: 1,
        down: 1,
        thru: false,
        expand: 0,
        over: 0.5,
        tr_type: 'none',
        tool: 1,
        areas: { w1: areaEntries },
        surfaces: { w1: [] },
        ...opOverrides,
    });
    await op.slice(() => {});
    return { addedSlices, areas: op.areas, shadowAtZs };
}

// 1. trace + shadow + smooth=1 + down=1 + thru=false terminates with finite Zs
{
    const { areas } = await runArea({ mode: 'trace', shadow: true, smooth: 1, down: 1, thru: false }, 2.5);
    const zs = areas.flat().map(s => s.z).filter(z => z !== undefined);
    assert.ok(zs.length > 0, 'expected trace Z slices');
    for (const z of zs) {
        assert.ok(Number.isFinite(z), `expected finite trace Z, got ${z}`);
    }
    assert.ok(Math.abs(zs.at(-1) - 2.5) < 1e-9, `expected final trace Z to reach shadow Z 2.5, got ${zs.at(-1)}`);
}

// 2. clear + shadow + smooth=1 + down=0 produces finite Z instead of [Infinity]
{
    const { areas, shadowAtZs } = await runArea({ mode: 'clear', shadow: true, smooth: 1, down: 0 }, 3.25);
    assert.deepEqual(shadowAtZs, [3.26]);
    const zs = areas.flat().map(s => s.z).filter(z => z !== undefined);
    assert.deepEqual(zs, [3.25]);
}

// 3. smooth=0 and non-shadow area ops keep expected Z values
{
    const { areas, shadowAtZs } = await runArea({ mode: 'clear', shadow: true, smooth: 0, down: 0 }, 4);
    assert.deepEqual(shadowAtZs, [4.01]);
    assert.deepEqual(areas.flat().map(s => s.z).filter(z => z !== undefined), [4]);
}
{
    const { areas } = await runArea({ mode: 'trace', shadow: false, smooth: 1, down: 0 }, 4, [{ z: 6 }]);
    assert.deepEqual(areas.flat().map(s => s.z).filter(z => z !== undefined), [6]);
}

console.log('cam-oparea-shadow-smooth: PASS');
