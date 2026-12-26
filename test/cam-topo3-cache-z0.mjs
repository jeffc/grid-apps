// Run with: node --experimental-vm-modules test/cam-topo3-cache-z0.mjs
// Verifies topo3 heightmap cache invalidates on resolution/stepsX/stepsY/zMin/flatness (cam-47)
// and preserves Z=0 cells across Probe and raster_slice when zBottom < 0 (cam-48).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import '../src/add/array.js';

const previousThree = globalThis.THREE;
const previousSelf = globalThis.self;

globalThis.THREE = {
    Box2: class {
        constructor() {
            this.min = { x: Infinity, y: Infinity };
            this.max = { x: -Infinity, y: -Infinity };
        }
        clone() {
            const copy = new globalThis.THREE.Box2();
            copy.min = { ...this.min };
            copy.max = { ...this.max };
            return copy;
        }
        expandByPoint(point) {
            this.min.x = Math.min(this.min.x, point.x);
            this.min.y = Math.min(this.min.y, point.y);
            this.max.x = Math.max(this.max.x, point.x);
            this.max.y = Math.max(this.max.y, point.y);
            return this;
        }
        expandByVector(vector) {
            this.min.x -= vector.x;
            this.min.y -= vector.y;
            this.max.x += vector.x;
            this.max.y += vector.y;
            return this;
        }
    },
    Box3: class {
        constructor() {
            this.min = { x: 0, y: 0, z: -5 };
            this.max = { x: 10, y: 10, z: 10 };
        }
        clone() {
            const copy = new globalThis.THREE.Box3();
            copy.min = { ...this.min };
            copy.max = { ...this.max };
            return copy;
        }
        expandByPoint() { return this; }
        expandByVector() { return this; }
    },
    Vector3: class {
        constructor(x = 0, y = 0, z = 0) {
            this.x = x;
            this.y = y;
            this.z = z;
        }
    },
};

globalThis.self = {
    kiri_worker: {
        minions: { running: 0 },
        dispatch: {},
    },
};

let topoNamespace;
try {
    const topoSource = await readFile(new URL('../src/kiri/mode/cam/work/topo3.js', import.meta.url), 'utf8');
    const topoModule = new vm.SourceTextModule(topoSource);
    await topoModule.link(specifier => {
        const mocks = {
            '../../../core/codec.js': { codec: {} },
            '../../../../geo/point.js': { newPoint: (x, y, z) => ({ x, y, z }) },
            '../../../../geo/polygon.js': { newPolygon: () => ({}) },
            '../../../../geo/polygons.js': { polygons: { expand: p => p, flatten: p => p } },
            '../../../../geo/slicer.js': { sliceConnect: () => {} },
            '../../../core/slice.js': {
                newSlice: (z) => ({
                    z,
                    output() {
                        return {
                            setLayer() { return this; },
                            addPolys() { return this; },
                            addLine() { return this; },
                        };
                    },
                }),
            },
            '../core/tool.js': {
                Tool: class {
                    hasTaper() { return false; }
                    fluteDiameter() { return 2; }
                    traceOffset() { return 1; }
                    unitScale() { return 1; }
                    generateProfile() {
                        this.profile = [0, 0, 0];
                        return { profile: this.profile };
                    }
                    get profileDim() { return { maxo: 1 }; }
                },
            },
            './slicer-topo.js': {
                Slicer: class {
                    constructor() { this.zList = {}; }
                    setFromArray() { return this; }
                    slice() { return []; }
                },
            },
            './contour-radial.js': { generateRadialCPU: () => [], generateRadialGPU: async () => ({ slices: [], coastline: [] }) },
            './contour-holes.js': { capThroughHolesInGrid() {}, filterCurvesWithJoinDist: s => s, omitMatchingHoles: p => p },
            '../../../../geo/base.js': { util: { round: n => n } },
        };
        const exportsByName = mocks[specifier];
        assert.ok(exportsByName, `unexpected import ${specifier}`);
        return new vm.SyntheticModule(Object.keys(exportsByName), function () {
            for (const [name, value] of Object.entries(exportsByName)) {
                this.setExport(name, value);
            }
        });
    });
    await topoModule.evaluate();
    topoNamespace = topoModule.namespace;

    const { Probe, raster_slice, generate } = topoNamespace;

    // cam-48: Probe.zAtXY and Probe.toolAtXY return 0 (not zMin=-4.9999) when cell stores 0
    {
        const data = new Float32Array(4).fill(-Infinity);
        data[0] = 0; // valid Z=0 surface
        const probe = new Probe({
            minX: 0,
            minY: 0,
            boundsX: 2,
            boundsY: 2,
            stepsX: 2,
            stepsY: 2,
            data,
            profile: [0, 0, 0],
            zMin: -4.9999,
        });
        assert.equal(probe.zAtXY(0, 0), 0, 'zAtXY must preserve Z=0 cell');
        assert.equal(probe.toolAtXY(0, 0), 0, 'toolAtXY must preserve Z=0 cell');
        assert.equal(probe.zAtXY(1, 0), -4.9999, 'empty -Infinity cell must fall back to zMin');
    }

    // cam-48: second raster_slice call must re-read existing Z=0 cell without falling back to zMin=-4.9999
    {
        const data = new Float32Array(2).fill(-Infinity);
        const makeLine = (y1, z1, y2, z2) => ({ p1: { x: 0, y: y1, z: z1 }, p2: { x: 0, y: y2, z: z2 } });
        // First pass populates data[0] and data[1] with Z=0 from -Infinity sentinels.
        raster_slice({
            lines: [makeLine(0, 0, 2, 0)],
            data,
            box: new THREE.Box3(),
            resolution: 1,
            curvesOnly: false,
            flatness: 0.001,
            zMin: -4.9999,
            minY: 0,
            maxY: 2,
            stepsY: 2,
            gridx: 0,
        });
        assert.equal(data[0], 0, 'first raster_slice must store Z=0');
        assert.equal(data[1], 0, 'first raster_slice must store Z=0');

        // Second pass reads data[gridi] directly; a || zMin lookup would turn 0 into -4.9999 and let Z=-3 overwrite it.
        raster_slice({
            lines: [makeLine(0, -3, 2, -3)],
            data,
            box: new THREE.Box3(),
            resolution: 1,
            curvesOnly: false,
            flatness: 0.001,
            zMin: -4.9999,
            minY: 0,
            maxY: 2,
            stepsY: 2,
            gridx: 0,
        });
        assert.equal(data[0], 0, 'second raster_slice must not overwrite existing Z=0 with Z=-3');
        assert.equal(data[1], 0, 'second raster_slice must not overwrite existing Z=0 with Z=-3');
    }

    // cam-47: exercise generate() cleanly for cache hit and each individual invalidation key
    function makeCachedTopo(overrides = {}) {
        return {
            tolerance: 1,
            diameter: 2,
            omitthru: false,
            resolution: 1,
            stepsX: 10,
            stepsY: 10,
            zMin: 0.0001,
            flatness: 0.01,
            data: new Float32Array(100),
            raster: false,
            box: new THREE.Box2(),
            slices: null,
            ...overrides,
        };
    }

    async function runGenerate(cachedTopo) {
        const widget = {
            id: 'w1',
            topo: cachedTopo,
            getBoundingBox: () => new THREE.Box3(),
            getGeoVertices: () => new Float32Array(),
            getTabVertices: () => [],
        };
        let doneSlices = null;
        await generate({
            state: {
                widget,
                settings: { controller: { webGPU: false, animesh: 100 }, process: {} },
                shadow: { base: [] },
                tabs: [],
                color: 0,
                workarea: { bottom_z: 0, top_z: 10 },
            },
            contour: { axis: 'x', tool: 1, tolerance: 1, step: 0.5, bottom: false, flatness: 0.01 },
            onupdate() {},
            ondone(slices) { doneSlices = slices; },
        });
        assert.ok(Array.isArray(doneSlices), 'generate() must complete and call ondone');
        return widget.topo;
    }

    // Matching cache-hit control preserves widget.topo identity.
    const matchingTopo = makeCachedTopo();
    assert.equal(await runGenerate(matchingTopo), matchingTopo, 'matching cached topo must be reused');

    // Each added cache key field must force replacement with a fresh -Infinity-initialized buffer.
    const invalidationCases = [
        { label: 'resolution', overrides: { resolution: 2 } },
        { label: 'stepsX', overrides: { stepsX: 9 } },
        { label: 'stepsY', overrides: { stepsY: 9 } },
        { label: 'zMin', overrides: { zMin: 10.0001 } },
        { label: 'flatness', overrides: { flatness: 0.05 } },
    ];
    for (const { label, overrides } of invalidationCases) {
        const staleTopo = makeCachedTopo(overrides);
        const nextTopo = await runGenerate(staleTopo);
        assert.notEqual(nextTopo, staleTopo, `stale widtopo with mismatched ${label} must be replaced`);
        assert.equal(nextTopo.resolution, 1);
        assert.equal(nextTopo.stepsX, 10);
        assert.equal(nextTopo.stepsY, 10);
        assert.equal(nextTopo.zMin, 0.0001);
        assert.equal(nextTopo.flatness, 0.01);
        assert.equal(nextTopo.data[0], -Infinity, `fresh topo buffer after ${label} miss must start at -Infinity`);
    }
} finally {
    if (previousThree === undefined) {
        delete globalThis.THREE;
    } else {
        globalThis.THREE = previousThree;
    }
    if (previousSelf === undefined) {
        delete globalThis.self;
    } else {
        globalThis.self = previousSelf;
    }
}

console.log('cam-topo3-cache-z0: PASS');
