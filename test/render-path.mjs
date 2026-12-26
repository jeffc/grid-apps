// Run with: node --experimental-vm-modules test/render-path.mjs
// Verify render.path null-point guard, cross-level currentLaser boundary split,
// laser power-change split, and CAM light-mode blue scaling in rate_to_color (cam-77).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import * as THREE from 'three';
import '../src/add/array.js';

globalThis.THREE = THREE;
globalThis.self = {
    kiri_worker: {
        current: {
            print: {
                settings: {
                    mode: 'CAM',
                    controller: { dark: false, showSpeeds: true },
                    process: { outputLayer: 0 },
                },
            },
        },
    },
};

const mkPoly = () => ({
    points: [],
    setOpen() { return this; },
    push(point) { this.points.push(point); },
    addPoints(pts) { this.points.push(...pts); return this; },
    centerCircle(point) {
        if (!point) {
            throw new TypeError('centerCircle received null point');
        }
        this.points.push(point);
        return this;
    },
    setZ() { return this; },
    isOpen() { return true; },
    get length() { return this.points.length; },
});

const pt = (x, y, z) => ({
    x,
    y,
    z,
    clone() { return pt(this.x, this.y, this.z); },
    slopeTo(other) {
        return { angle: Math.atan2(other.y - this.y, other.x - this.x) * (180 / Math.PI) };
    },
    projectOnSlope(slope, dist) {
        const rad = slope.angle * (Math.PI / 180);
        return pt(this.x + Math.cos(rad) * dist, this.y + Math.sin(rad) * dist, this.z);
    },
});

class MockLayers {
    constructor() {
        this._layer = null;
        this.byLayer = {};
    }
    _bucket(name = this._layer) {
        if (!this.byLayer[name]) {
            this.byLayer[name] = { polys: [], areas: [], lines: [] };
        }
        return this.byLayer[name];
    }
    setLayer(name) {
        this._layer = name;
        this._bucket(name);
        return this;
    }
    addPolys(polys, opts) {
        const bucket = this._bucket();
        for (const poly of polys) {
            bucket.polys.push({ poly, opts });
        }
        return this;
    }
    addAreas(areas, opts) {
        const bucket = this._bucket();
        for (const area of areas) {
            bucket.areas.push({ area, opts });
        }
        return this;
    }
    addLines(lines, opts) {
        this._bucket().lines.push({ lines, opts });
        return this;
    }
    addPoints() { return this; }
    addText() { return this; }
    addPath() { return this; }
}

const source = await readFile(new URL('../src/kiri/core/render.js', import.meta.url), 'utf8');
const mod = new vm.SourceTextModule(source);
const mocks = {
    '../app/layers.js': { Layers: MockLayers },
    '../../geo/point.js': { newPoint: pt },
    '../../geo/polygon.js': { newPolygon: mkPoly },
    '../../geo/slope.js': { newSlopeFromAngle: angle => ({ angle }) },
};
await mod.link(specifier => {
    const values = mocks[specifier];
    assert.ok(values, `unexpected import ${specifier}`);
    return new vm.SyntheticModule(Object.keys(values), function () {
        for (const [key, value] of Object.entries(values)) {
            this.setExport(key, value);
        }
    });
});
await mod.evaluate();
const { render, rate_to_color } = mod.namespace;

// 1. Null-point dwell/retract records must be skipped before updating tool changes or retracts.
const nullOnlyLayers = await render.path([
    [
        { point: null, emit: 0, speed: 100, tool: 1, retract: true },
    ],
], () => {}, { thin: true });
assert.equal(nullOnlyLayers.length, 1, 'returns layer array for single null-point level');
assert.equal((nullOnlyLayers[0].byLayer.tool?.areas || []).length, 0, 'null point must not emit tool change marker');
assert.equal((nullOnlyLayers[0].byLayer.retract?.areas || []).length, 0, 'null point must not emit retract marker');

const mixedLayers = await render.path([
    [
        { point: null, emit: 0, speed: 100, tool: 1, retract: true },
        { point: pt(0, 0, 1), emit: 1, speed: 100, tool: 1 },
    ],
], () => {}, { thin: true });
assert.equal((mixedLayers[0].byLayer.retract?.areas || []).length, 0, 'null-point retract must stay empty');
const toolAreas = mixedLayers[0].byLayer.tool?.areas || [];
assert.equal(toolAreas.length, 1, 'only the valid point emits a tool change marker');
assert.deepEqual(
    [toolAreas[0].area.points[0].x, toolAreas[0].area.points[0].y, toolAreas[0].area.points[0].z],
    [0, 0, 1],
    'tool change marker uses valid endpoint coordinates'
);

// 2. Two laser levels with emit=1 across the boundary plus a power change must emit split 'power' polygons.
const laserLayers = await render.path([
    [
        { type: 'laser', point: pt(0, 0, 0), emit: 0, speed: 100, tool: 1 },
        { type: 'laser', point: pt(10, 0, 0), emit: 1, speed: 100, tool: 1 },
    ],
    [
        { type: 'laser', point: pt(20, 0, 0), emit: 1, speed: 100, tool: 1 },
        { type: 'laser', point: pt(30, 0, 0), emit: 0.5, speed: 100, tool: 1 },
    ],
], () => {}, { thin: true });
assert.equal(laserLayers.length, 2, 'renders both laser levels');

const level0Power = laserLayers[0].byLayer.power?.polys || [];
const level1Power = laserLayers[1].byLayer.power?.polys || [];
assert.equal(level0Power.length, 1, 'level 0 emits one power polygon');
assert.deepEqual(
    level0Power[0].poly.points.map(point => [point.x, point.y, point.z]),
    [[0, 0, 0], [10, 0, 0]],
    'level 0 laser polygon must not absorb level 1 points'
);
assert.equal(level1Power.length, 2, 'level 1 splits polygon at boundary and at laser power change');
assert.deepEqual(
    level1Power[0].poly.points.map(point => [point.x, point.y, point.z]),
    [[10, 0, 0], [20, 0, 0]],
    'level 1 first power polygon spans boundary at emit=1'
);
assert.deepEqual(
    level1Power[1].poly.points.map(point => [point.x, point.y, point.z]),
    [[20, 0, 0], [30, 0, 0]],
    'level 1 second power polygon captures power change to emit=0.5'
);

// 3. Exported rate_to_color in CAM light mode scales rgb.b *= 0.8 instead of hardcoding 0.4.
const lowColor = rate_to_color(0, 100);
const lowR = (lowColor >> 16) & 0xff;
const lowG = (lowColor >> 8) & 0xff;
const lowB = lowColor & 0xff;
assert.equal(lowR, (0.8 * 0.8 * 255 * 0.9) & 0xff, 'CAM light mode rate=0 red channel scaled');
assert.equal(lowG, 0, 'CAM light mode rate=0 green channel stays 0');
assert.equal(lowB, 0, 'CAM light mode rate=0 blue channel stays 0 (not hardcoded 0.4)');

const midColor = rate_to_color(50, 100);
assert.equal(midColor & 0xff, 0, 'CAM light mode rate=50 blue channel stays 0');

console.log('render-path: all assertions passed');
