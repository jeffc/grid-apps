// Run with: node --experimental-vm-modules test/cam-topo4-lathe.mjs
// Verifies Topo.latheWorker skips 360 deg closing cut on linear passes (cam-14)
// and Topo.generate/lathePath handle zero-tip taperball and non-positive step safely (cam-51).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import '../src/add/array.js';

globalThis.THREE = {
    Vector3: class {
        constructor(x = 0, y = 0, z = 0) { this.x = x; this.y = y; this.z = z; }
    },
    Matrix4: class {
        makeRotationAxis() { return this; }
        get elements() { return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]; }
    },
    BufferAttribute: class {
        applyMatrix4() { return this; }
    },
};

class Point {
    constructor(x = 0, y = 0, z = 0, a = 0) {
        this.x = x; this.y = y; this.z = z; this.a = a;
    }
    clone() { return new Point(this.x, this.y, this.z, this.a); }
    setA(a) { this.a = a; return this; }
}

class Poly {
    constructor() { this.points = []; }
    get length() { return this.points.length; }
    setOpen() { return this; }
    push(pt) { this.points.push(pt); return this; }
    reverse() { this.points.reverse(); return this; }
    clone() {
        const copy = new Poly();
        copy.points = this.points.map(p => p.clone());
        return copy;
    }
    applyRotations() { return this; }
    move() { return this; }
}

class MockTool {
    constructor(_settings, _id) {}
    hasTaper() { return true; }
    isTaperMill() { return false; }
    traceOffset() { return 0; }
    unitScale() { return 1; }
    generateProfile() {
        this.profile = [0, 0, 0];
        this.profileDim = { maxo: 1 };
        return this;
    }
    fluteDiameter() { return 6; }
}

async function loadModule(relPath, mocks) {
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

const { Topo } = await loadModule('../src/kiri/mode/cam/work/topo4.js', {
    '../../../core/codec.js': { codec: {} },
    '../../../../geo/point.js': { newPoint: (x, y, z) => new Point(x, y, z) },
    '../../../../geo/polygon.js': { newPolygon: () => new Poly() },
    '../../../../geo/slicer.js': { sliceConnect: () => {} },
    '../../../core/slice.js': {
        newSlice: (z) => ({
            z,
            output() { return { setLayer() { return this; }, addPoly() { return this; } }; },
        }),
    },
    '../core/tool.js': { Tool: MockTool },
    './slicer-topo.js': { Slicer: class {} },
});

// cam-14: verify latheWorker omits closing A-360 point for linear: true and keeps it for linear: false
for (const linear of [true, false]) {
    const topo = new Topo();
    topo.sliced = [{ z: 0, shared: new Float32Array([0, -1, 5, 0, 1, 5]) }];
    topo.tool = [0, 0, 0];
    topo.zoff = 0;
    topo.leave = 0;
    topo.maxo = 5;
    topo.zBottom = 0;
    topo.step = 1;
    topo.resolution = 1;
    topo.linear = linear;
    topo.angle = 90;
    topo.lineColor = 0;
    topo.lathePath = () => [0, 0, 5, 1, 0, 5];

    const paths = await topo.latheWorker(() => {});
    assert.ok(paths.length > 0);
    const pts = paths[0].camLines[0].points;
    if (linear) {
        assert.equal(pts.length, 2, 'linear pass should not append closing point');
        assert.equal(pts[1].a, 0, 'linear pass should keep pass A angle');
        assert.equal(pts[1].x, 1, 'linear pass should end at scanline end');
    } else {
        assert.equal(pts.length, 5, 'rotary pass should append closing point');
        assert.equal(pts.at(-1).a, pts[0].a - 360, 'rotary pass should close at A - 360');
    }
}

// cam-51: verify lathePath returns [] cleanly for step = 0, -0.5, and NaN
for (const badStep of [0, -0.5, NaN]) {
    const topo = new Topo();
    topo.resolution = 1;
    topo.step = badStep;
    topo.zBottom = 0;
    topo.maxo = 5;
    const heights = topo.lathePath([{ z: 0, lines: [0, -1, 5, 0, 1, 5] }], [0, 0, 0]);
    assert.deepEqual(heights, [], `step=${badStep} should exit immediately`);
}

// cam-51: verify Topo.generate falls back to positive step for taperball with taper_tip=0
{
    const topo = new Topo();
    // Intercept slice/lathe stages so generate() resolves without spinning up full worker pipeline
    topo.slice = async () => [];
    topo.lathe = async () => [];
    const widget = {
        id: 'w1',
        track: { top: 0 },
        getBoundingBox: () => ({
            clone() { return { min: { x: 0, y: 0, z: 0 }, max: { x: 10, y: 10, z: 10 } }; },
        }),
        getGeoVertices: () => new Float32Array(),
        getTabVertices: () => [],
    };
    await topo.generate({
        state: {
            widget,
            settings: { controller: { animesh: 100, webGPU: false }, process: {} },
            tabs: [],
            color: 0,
            zBottom: 0,
        },
        op: { axis: 'x', tool: 1, tolerance: 0.5, step: 0.5, angle: 90, down: 1, expand: 0, type: 'lathe' },
        onupdate: () => {},
        ondone: () => {},
    });
    assert.equal(topo.step, 0.5, 'taperball with zero traceOffset should fall back to op.step * unitScale()');
}

console.log('cam-topo4-lathe: PASS');
