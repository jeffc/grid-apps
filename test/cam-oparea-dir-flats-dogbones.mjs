// Run with: node --experimental-vm-modules test/cam-oparea-dir-flats-dogbones.mjs
// Verifies OpArea.prepare cutdir fallback and prepare.js setWinding guard (cam-30),
// multi-flat empty-layer handling, linear clear finish_cut, and GPU raster termination (cam-32),
// plus addDogbones reverse propagation and cache invalidation (cam-74).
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

globalThis.THREE = {
    Box3: class {
        expandByPoint() { return this; }
        expandByVector() { return this; }
        clone() { return this; }
        min = { x: 0, y: 0, z: 0 };
        max = { x: 10, y: 10, z: 10 };
    },
};

async function loadModule(relPath, mocks) {
    const source = await readFile(new URL(relPath, import.meta.url), 'utf8');
    const mod = new vm.SourceTextModule(source);
    await mod.link(specifier => {
        const values = mocks[specifier];
        assert.ok(values, `unexpected import ${specifier} in ${relPath}`);
        return new vm.SyntheticModule(Object.keys(values), function () {
            for (const [key, value] of Object.entries(values)) this.setExport(key, value);
        });
    });
    await mod.evaluate();
    return mod.namespace;
}

// 1. cam-74: addDogbones propagates reverse to inner holes and nested islands via XOR and clears cached metrics
{
    const makePt = (x, y, z = 0) => ({
        x, y, z,
        clone() { return makePt(this.x, this.y, this.z); },
        slopeTo(other) {
            const dx = other.x - this.x;
            const dy = other.y - this.y;
            const angle = Math.atan2(dy, dx) * 180 / Math.PI;
            return {
                angle,
                toUnit() { return this; },
                angleDiff(next) {
                    let d = next.angle - this.angle;
                    while (d > 180) d -= 360;
                    while (d < -180) d += 360;
                    return d;
                },
            };
        },
        projectOnSlope(slope, dist) {
            const rad = slope.angle * Math.PI / 180;
            return makePt(this.x + Math.cos(rad) * dist, this.y + Math.sin(rad) * dist, this.z);
        },
    });
    const { addDogbones } = await loadModule('../src/geo/poly/path.js', {
        '../base.js': { util: {} },
        '../point.js': { newPoint: makePt },
        '../polygon.js': { newPolygon: () => ({}) },
        '../slope.js': { newSlopeFromAngle: (angle) => ({ angle }) },
        '../polygons.js': { polygons: {} },
    });

    function computeSignedArea2(pts) {
        let sum = 0;
        for (let i = 0; i < pts.length; i++) {
            const p0 = pts[i];
            const p1 = pts[(i + 1) % pts.length];
            sum += p0.x * p1.y - p1.x * p0.y;
        }
        return sum;
    }

    function makeSquare(coords, parent) {
        const points = coords.map(([x, y]) => makePt(x, y));
        return {
            open: false,
            parent,
            points,
            _bounds: { max: { x: 15, y: 15 } },
            area2: computeSignedArea2(points),
            perim: 40,
            isClockwise() { return computeSignedArea2(this.points) < 0; },
        };
    }

    function makeHierarchy() {
        const outer = makeSquare([[0, 0], [0, 20], [20, 20], [20, 0]], undefined);
        const hole = makeSquare([[3, 3], [17, 3], [17, 17], [3, 17]], outer);
        const island = makeSquare([[7, 7], [7, 13], [13, 13], [13, 7]], hole);
        hole.inner = [island];
        outer.inner = [hole];
        return { outer, hole, island };
    }

    const runUndef = makeHierarchy();
    addDogbones(runUndef.outer, 1, undefined);
    const runFalse = makeHierarchy();
    addDogbones(runFalse.outer, 1, false);
    const runTrue = makeHierarchy();
    addDogbones(runTrue.outer, 1, true);

    const fmtPts = poly => poly.points.map(p => [p.x.toFixed(2), p.y.toFixed(2)]);
    assert.deepEqual(fmtPts(runUndef.hole), fmtPts(runFalse.hole), 'reverse=undefined matches reverse=false');
    assert.deepEqual(fmtPts(runUndef.island), fmtPts(runFalse.island), 'nested island matches for undefined and false');
    assert.notDeepEqual(fmtPts(runFalse.hole), fmtPts(runTrue.hole), 'inner hole dogbones must flip when reverse toggles');
    assert.notDeepEqual(fmtPts(runFalse.island), fmtPts(runTrue.island), 'nested island dogbones must flip when reverse toggles');
    for (const poly of [runFalse.outer, runFalse.hole, runFalse.island]) {
        assert.equal(poly._bounds, undefined);
        assert.equal(poly.area2, undefined);
        assert.equal(poly.perim, undefined);
    }
}

// 2. cam-30 + cam-32: OpArea flats, linear finish_cut, GPU raster cleanup, and cutdir fallback
{
    let terminated = 0;
    let offsetCalls = [];
    let cutdirSeen = [];
    let allowSurfaceOffsetPaths = false;
    let rasterBehavior = {
        loadTool: async () => {},
        loadTerrain: async () => {},
        generateToolpaths: async () => ({ paths: [] }),
    };
    globalThis.self.get_raster_gpu = async () => ({
        loadTool: (...args) => rasterBehavior.loadTool(...args),
        loadTerrain: (...args) => rasterBehavior.loadTerrain(...args),
        generateToolpaths: (...args) => rasterBehavior.generateToolpaths(...args),
        terminate() { terminated++; },
    });

    class Poly {
        constructor(z = 5, tag = 'base') {
            this.z = z;
            this.tag = tag;
            this.open = false;
            this.length = 4;
            this.points = [{ x: 0, y: 0, z }, { x: 10, y: 0, z }, { x: 10, y: 10, z }, { x: 0, y: 10, z }];
        }
        isOpen() { return false; }
        isClosed() { return true; }
        minZ() { return this.z; }
        maxZ() { return this.z; }
        getBounds3D() { return { min: { x: 0, y: 0, z: 0 }, max: { x: 10, y: 10, z: 10 }, clone() { return this; }, expandByVector() { return this; } }; }
        setZ(z) { this.z = z; return this; }
        clone() { return new Poly(this.z, this.tag); }
        fromArray(arr) { return new Poly(arr.z ?? 5, arr.tag ?? 'base'); }
        applyRotations() {}
        first() { return this.points[0]; }
        push(p) { this.points.push(p); return this; }
        area() { return 100; }
        findClosestPointTo() { return { distance: 1, point: this.points[0] }; }
    }

    const { OpArea } = await loadModule('../src/kiri/mode/cam/work/op-area.js', {
        '../core/op.js': { CamOp: class { constructor(state, op) { this.state = state; this.op = op; } } },
        '../core/tool.js': { Tool: class { fluteDiameter() { return 3; } getStepSize() { return 1.5; } generateProfile() { return { profile: [] }; } } },
        './spiral.js': { spiralizeLoops: loops => loops },
        '../../../core/slice.js': { newSlice: (z) => ({ z, output() { return { setLayer() { return this; }, addPolys() { return this; } }; } }) },
        '../../../../geo/point.js': { newPoint: (x, y, z) => ({ x, y, z }) },
        '../../../../geo/polygon.js': { newPolygon: () => new Poly() },
        '../../../../geo/polygons.js': {
            polygons: {
                reconnect: p => p,
                nest: p => p,
                union: p => p,
                expand: p => p,
                flatten: p => p,
                fillArea() {},
                subtract(a, _b, out) { if (out) out.push(...a.map(p => p.clone())); },
                offset(polys, dist, opts) {
                    const inputTags = polys.map(p => p.tag);
                    offsetCalls.push({ dist, z: opts?.z, inputTags });
                    // For the multi-flat test, make z=8 return empty outs while z=5 succeeds (including calls without opts.outs)
                    if (opts?.z === 8) return opts?.outs ?? [];
                    if (opts?.outs && opts?.z === 0 && dist[0] < 0 && !allowSurfaceOffsetPaths) return opts.outs; // empty offset surface
                    const nextTag = Array.isArray(dist) && dist[0] === -0.5
                        ? 'finish'
                        : (inputTags.includes('finish') ? 'fillArea' : 'perimeter');
                    const produced = polys.map(p => new Poly(opts?.z ?? p.z, nextTag));
                    if (opts?.outs) opts.outs.push(...produced);
                    return produced;
                },
                setZ(polys, z) { for (const p of polys) p.setZ(z); return polys; },
                setWinding() {},
            },
        },
        '../../../../geo/base.js': { base: { config: { precision_merge_sq: 1e-8 } }, util: { lerp: (a, b) => [a, b] } },
        '../../../../geo/paths.js': { tip2tipJoin: p => p },
        './init-work.js': { CAM: { surface_find: () => [] } },
        './fillet.js': { DropCutter: class {}, generateFilletPaths: () => [] },
        './contour-holes.js': { prunePolysInHoles: p => p },
    });

    function makeState() {
        return {
            addSlices() {},
            axisIndex: 0,
            color: 0,
            cutTabs: (_t, o) => o,
            settings: { controller: { devel: false, edgeangle: 5 }, process: { camRoundCorners: false, camDepthFirst: false } },
            shadow: { base: [new Poly(5)], holes: [] },
            shadowAt: async () => [],
            setToolDiam() {},
            tabs: [],
            widget: { id: 'w1', getGeoVertices: () => [] },
            workarea: { top_z: 10, bottom_z: 0 },
        };
    }

    // Multi-flat: z=8 returns empty outs, z=5 must still slice; linear finish_cut=0.5 emits -0.5 offset
    offsetCalls = [];
    const clearOp = new OpArea(makeState(), {
        mode: 'clear',
        shadow: true,
        smooth: 0,
        flats: [8, 5],
        clearing: 'linear',
        finish_cut: 0.5,
        direction: 'climb',
        expand: 0,
        over: 0.5,
        tool: 1,
        areas: { w1: [] },
        surfaces: { w1: [] },
    });
    await clearOp.slice(() => {});
    const slicedZs = clearOp.areas.flat().map(s => s.z);
    assert.deepEqual(slicedZs, [5], 'lower flat z=5 must still slice after empty flat z=8');
    const finishCall = offsetCalls.find(c => Array.isArray(c.dist) && c.dist[0] === -0.5 && c.z === 5);
    assert.ok(finishCall, 'linear clear must apply finish_cut');
    const fillAreaCall = offsetCalls.find(c => c.z === 5 && c.inputTags.includes('finish'));
    assert.ok(fillAreaCall, 'fillArea must be offset from fillSource rather than perimeter');
    const flatSlice = clearOp.areas.flat()[0];
    const finishOut = flatSlice.camLines.find(p => p.tag === 'finish');
    assert.ok(finishOut, 'fillSource must be emitted into outs');
    assert.ok(finishOut.linearClearRoute, 'fillSource must receive linearClearRoute');

    // OpArea.prepare resolves undefined ov_conv from op.direction and respects explicit ov_conv
    const runPrepareDir = (direction, ov_conv) => {
        cutdirSeen = [];
        const dirOp = new OpArea(makeState(), { ...clearOp.op, direction, ov_conv });
        dirOp.areas = clearOp.areas.map(group => {
            group.used = false;
            return group;
        });
        dirOp.surfaces = clearOp.surfaces;
        dirOp.prepare({
            newLayer() {},
            pocket(cfg) { cutdirSeen.push(cfg.cutdir); },
            polyEmit() {},
            printPoint: { x: 0, y: 0, z: 0 },
            tip2tipEmit() {},
            setContouring() {},
            setNextIsMove() {},
        }, () => {});
        return cutdirSeen;
    };
    assert.deepEqual(runPrepareDir('climb', undefined), [true], 'climb without ov_conv must pass cutdir=true');
    assert.deepEqual(runPrepareDir('conventional', undefined), [false], 'conventional without ov_conv must pass cutdir=false');
    assert.deepEqual(runPrepareDir('climb', false), [false], 'explicit ov_conv=false must override climb');

    // Surface offset with empty paths must still call raster.terminate()
    terminated = 0;
    const surfOp = new OpArea(makeState(), {
        mode: 'surface',
        sr_type: 'offset',
        shadow: true,
        smooth: 0,
        expand: 0,
        over: 0.5,
        tool: 1,
        areas: { w1: [] },
        surfaces: { w1: [] },
    });
    await surfOp.slice(() => {});
    assert.equal(terminated, 1, 'raster.terminate() must run even when paths.length === 0');

    // Surface offset must also call raster.terminate() when GPU stages throw
    for (const stage of ['loadTool', 'loadTerrain', 'generateToolpaths']) {
        terminated = 0;
        allowSurfaceOffsetPaths = stage === 'generateToolpaths';
        rasterBehavior = {
            loadTool: async () => {},
            loadTerrain: async () => {},
            generateToolpaths: async () => ({ paths: [] }),
        };
        rasterBehavior[stage] = async () => { throw new Error(`${stage} boom`); };
        const failOp = new OpArea(makeState(), {
            mode: 'surface',
            sr_type: 'offset',
            shadow: true,
            smooth: 0,
            expand: 0,
            over: 0.5,
            tool: 1,
            areas: { w1: [] },
            surfaces: { w1: [] },
        });
        await assert.rejects(() => failOp.slice(() => {}), new RegExp(`${stage} boom`));
        assert.equal(terminated, 1, `raster.terminate() must run when ${stage} throws`);
    }
}

// 3. cam-30: prepare.js pocket() skips POLY.setWinding when cutdir === undefined
{
    const setWindingCalls = [];
    const pt = (x, y, z = 0) => ({
        x, y, z,
        clone() { return pt(this.x, this.y, this.z); },
        move(d) { this.x += d.x; this.y += d.y; this.z += d.z; return this; },
        setZ(nz) { this.z = nz; return this; },
        distTo2D(o) { return Math.hypot(this.x - o.x, this.y - o.y); },
    });
    const makePoly = (parent = undefined) => ({
        parent,
        open: false,
        points: [pt(0, 0, 5), pt(10, 0, 5), pt(10, 10, 5), pt(0, 10, 5)],
        clone() { return makePoly(this.parent); },
    });
    const { prepare_one } = await loadModule('../src/kiri/mode/cam/work/prepare.js', {
        '../../../../geo/paths.js': { tip2tipEmit() {}, poly2polyEmit() {} },
        '../../../../geo/point.js': { newPoint: pt },
        '../../../../geo/polygons.js': {
            polygons: {
                flatten: arr => arr,
                setWinding(polys, dir) { setWindingCalls.push({ count: polys.length, dir }); },
                nest: arr => arr,
            },
        },
        '../../../core/render.js': { render: { path: () => [] } },
        '../../../core/print.js': { newPrint: () => ({ addOutput() {} }) },
        '../core/tool.js': { Tool: class { getID() { return 1; } getNumber() { return 1; } getType() { return 'endmill'; } hasTaper() { return false; } fluteDiameter() { return 3; } } },
        '../../../../geo/polygon.js': { newPolygon: () => makePoly() },
    });

    async function runPocketWithCutdir(cutdir) {
        setWindingCalls.length = 0;
        const outerPoly = makePoly(undefined);
        const innerPoly = makePoly(outerPoly);
        const slice = {
            camLines: [outerPoly, innerPoly],
            tool_shadow: { clone: () => [] },
        };
        const widget = {
            getBoundingBox: () => ({ dim: { x: 20, y: 20, z: 10 }, max: { x: 10, y: 10, z: 10 } }),
            track: { top: 10, pos: { x: 0, y: 0, z: 0 } },
            camops: [{
                op: { type: 'area', tool: 1 },
                weight: () => 1,
                type: () => 'area',
                prepare(ops) {
                    ops.pocket({ slices: [slice], cutdir, depthFirst: false, outline: false, progress() {} });
                },
            }],
        };
        const settings = {
            device: {},
            controller: { alignTop: false },
            stock: { center: { x: 0, y: 0, z: 5 } },
            process: {
                camDepthFirst: false, camEaseAngle: 0, camEaseDown: false,
                camFastFeed: 1000, camFastFeedZ: 500, camZTop: 15,
                camStockX: 20, camStockY: 20, camStockZ: 10, camStockIndexed: false, camStockOffset: false,
                camForceZMax: false, camFullEngage: 0.8, camInnerFirst: false, camOriginCenter: true,
                camOriginOffX: 0, camOriginOffY: 0, camOriginOffZ: 0, camZClearance: 2,
                camArcEnabled: false, camArcResolution: 1, camArcTolerance: 0.01,
            },
        };
        await prepare_one(widget, settings, { addOutput() {}, set() {} }, pt(0, 0, 15), () => {});
        return setWindingCalls.slice();
    }

    assert.deepEqual(await runPocketWithCutdir(undefined), [], 'cutdir=undefined must preserve slice-time winding');
    assert.deepEqual(await runPocketWithCutdir(true), [{ count: 1, dir: true }, { count: 1, dir: false }]);
    assert.deepEqual(await runPocketWithCutdir(false), [{ count: 1, dir: false }, { count: 1, dir: true }]);
}

console.log('cam-oparea-dir-flats-dogbones: PASS');
