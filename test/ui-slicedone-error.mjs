// Run with: node --experimental-vm-modules test/ui-slicedone-error.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const functionSrc = await readFile(new URL('../src/kiri/app/function.js', import.meta.url), 'utf8');

function makeLinker(context, mocks) {
    return async specifier => {
        const exportsMap = mocks[specifier];
        assert.ok(exportsMap, `unexpected import: ${specifier}`);
        return new vm.SyntheticModule(Object.keys(exportsMap), function () {
            for (const [exportName, exportValue] of Object.entries(exportsMap)) {
                this.setExport(exportName, exportValue);
            }
        }, { context });
    };
}

async function runSliceScenario(reply, { triggerPrepareOnPrintProbe = false } = {}) {
    const storage = new Map();
    const emitted = [];
    const alerts = [];
    const progressCalls = [];
    const widgetCalls = {
        setWireframe: [],
        setOpacity: [],
        setColor: [],
    };
    const counts = {
        rendered: 0,
        refreshed: 0,
        restarted: 0,
        callback: 0,
        slicePre: 0,
        slice: 0,
        slicePost: 0,
        prepare: 0,
        sliderMax: 0,
        stackLabels: 0,
        updateStats: 0,
        arrange: 0,
    };

    const widget = {
        id: 'w1',
        track: { ignore: false, zcut: 0 },
        meta: { disabled: false },
        stats: { progress: 0 },
        anno: {},
        mesh: {},
        belt: null,
        getVertices: () => ({ count: 100 }),
        clearSlices() {},
        setColor(color) { widgetCalls.setColor.push(color); },
        _setWireframe(enabled, color, opacity) {
            widgetCalls.setWireframe.push([enabled, color, opacity]);
        },
        setOpacity(opacity) { widgetCalls.setOpacity.push(opacity); },
        render() {
            counts.rendered++;
            return 5;
        },
    };

    const settings = {
        mode: 'FDM',
        device: { bedBelt: false, bedDepth: 200 },
        process: {},
        controller: {},
    };

    const localStorageStub = {
        getItem: key => (storage.has(key) ? storage.get(key) : null),
        setItem: (key, value) => storage.set(key, String(value)),
        removeItem: key => storage.delete(key),
    };

    const ctx = vm.createContext({
        console: { log() {}, warn() {} },
        self: { localStorage: localStorageStub },
        Date,
        Object,
        Math,
        JSON,
        setTimeout: () => 0,
    });

    let deliverSliceReply = true;
    const mod = new vm.SourceTextModule(functionSrc, { context: ctx });
    await mod.link(makeLinker(ctx, {
        './api.js': {
            api: {
                conf: { get: () => settings, save() {} },
                event: { emit: name => emitted.push(name) },
                feature: { work_alerts: false, pmode: 1 },
                hide: { slider() {}, alert() {} },
                mode: {
                    get_id: () => 'FDM',
                    is_sla: () => false,
                    is_cam: () => false,
                    is_laser: () => false,
                },
                view: {
                    is_arrange: () => false,
                    set_slice() {},
                    set_arrange() { counts.arrange++; },
                    set_preview() {},
                    update_slider_max() { counts.sliderMax++; },
                    update_stack_labels() { counts.stackLabels++; },
                    update_speeds() {},
                },
                platform: { deselect() {}, layout() {}, update_top_z() {} },
                selection: { count: () => 0, widgets: () => [] },
                widgets: { all: () => [widget], setOpacity() {}, setColor() {} },
                show: {
                    alert: msg => { alerts.push(msg); return msg; },
                    layer() {},
                    progress: (value, msg) => progressCalls.push({ value, msg }),
                },
                stacks: {
                    clear() {},
                    create: () => ({ obj: { view: { position: { z: 0 } }, rotate() {} }, add() {}, compact() {} }),
                },
                space: { is_dark: () => false },
                visuals: { update_stats() { counts.updateStats++; } },
            },
        },
        './workers.js': {
            client: {
                clear() {},
                sync() {},
                snap() {},
                rotate() {},
                isBusy: () => false,
                restart() { counts.restarted++; },
                slicePre(_settings, next) {
                    counts.slicePre++;
                    next();
                },
                slice(_settings, _widget, onReply) {
                    counts.slice++;
                    if (deliverSliceReply) {
                        onReply(reply);
                    }
                },
                slicePost(_settings, done) {
                    counts.slicePost++;
                    done();
                },
                prepare() {
                    counts.prepare++;
                },
            },
        },
        '../core/codec.js': { codec: { decode: value => value } },
        '../../moto/space.js': {
            space: {
                world: {},
                refresh() { counts.refreshed++; },
                update() {},
            },
        },
        './consts.js': { PMODES: { SPEED: 1, TOOLS: 2 } },
        './color/schemes.js': {
            colorSchemeRegistry: {
                getScheme: () => ({
                    wireframe: { color: 0, opacity: 0.5 },
                    views: {
                        SLICE: { slicing_opacity: 0.5, sliced_opacity: 0.2 },
                        PREVIEW: { sliced_opacity: 0.0, preview_opacity: 0.2, preview: 0xcccccc },
                    },
                    widget: { deselected: 0x888888 },
                }),
            },
        },
        './export.js': { exportFile() {} },
        '../mode/cam/core/vars.js': {
            resolveOpsForRun: () => ({ ok: true, resolvedOps: [], errors: [], warnings: [] }),
        },
    }));
    await mod.evaluate();

    const { functions } = mod.namespace;
    functions.slice(() => { counts.callback++; });

    const snapshot = {
        emitted: [...emitted],
        alerts: [...alerts],
        progressCalls: [...progressCalls],
        widgetCalls: {
            setWireframe: [...widgetCalls.setWireframe],
            setOpacity: [...widgetCalls.setOpacity],
            setColor: [...widgetCalls.setColor],
        },
        counts: { ...counts },
        hasCrashProgress: storage.has('kiri-slice-progress'),
    };

    // Probe internal complete.slice state via preparePreview() without recursing on slice replies
    if (triggerPrepareOnPrintProbe) {
        deliverSliceReply = false;
        const slicePreBeforeProbe = counts.slicePre;
        const prepareBeforeProbe = counts.prepare;
        functions.print();
        snapshot.probe = {
            reenteredSlice: counts.slicePre > slicePreBeforeProbe,
            calledPrepare: counts.prepare > prepareBeforeProbe,
        };
    }

    return snapshot;
}

// Error path: prepareSlices() -> client.slice({ error }) -> ondone(false, error) -> sliceDone()
{
    const errResult = await runSliceScenario({ error: 'slice failed' }, { triggerPrepareOnPrintProbe: true });
    assert.equal(errResult.counts.restarted, 1, 'errored slice restarts worker');
    assert.equal(errResult.counts.rendered, 0, 'errored slice must not render');
    assert.equal(errResult.counts.slicePost, 0, 'errored slice must not call slicePost');
    assert.equal(errResult.counts.sliderMax, 0, 'errored slice must not update slider max');
    assert.equal(errResult.counts.updateStats, 0, 'errored slice must not update stats');
    assert.equal(errResult.counts.callback, 0, 'errored slice must not invoke chained callback');
    assert.equal(errResult.counts.refreshed, 1, 'errored slice refreshes view');
    assert.equal(errResult.hasCrashProgress, false, 'errored slice clears crash progress record');
    assert.equal(errResult.emitted.includes('slice.error'), true, 'emits slice.error');
    assert.equal(errResult.emitted.includes('slice'), false, 'must not emit slice');
    assert.equal(errResult.emitted.includes('slice.end'), false, 'must not emit slice.end');
    assert.equal(errResult.probe.reenteredSlice, true, 'complete.slice stays false so print re-slices');
    assert.equal(errResult.probe.calledPrepare, false, 'complete.slice stays false so print does not prepare');
}

// Happy path: prepareSlices() -> client.slice({ done: true }) -> slicePost() -> sliceDone()
{
    const okResult = await runSliceScenario({ done: true }, { triggerPrepareOnPrintProbe: true });
    assert.equal(okResult.counts.restarted, 0, 'successful slice does not restart worker');
    assert.equal(okResult.counts.slicePost, 1, 'successful slice runs slicePost');
    assert.equal(okResult.counts.rendered, 1, 'successful slice renders widget');
    assert.deepEqual(okResult.widgetCalls.setWireframe, [[false, 0, 0.5]], 'clears widget wireframe');
    assert.deepEqual(okResult.widgetCalls.setOpacity, [0.0], 'sets preview sliced opacity');
    assert.deepEqual(okResult.widgetCalls.setColor, [0xffaaaa, 0x888888], 'restores deselected color');
    assert.equal(okResult.counts.sliderMax, 1, 'updates slider max');
    assert.equal(okResult.counts.stackLabels, 1, 'updates stack labels');
    assert.equal(okResult.counts.updateStats, 1, 'updates stats');
    assert.equal(okResult.counts.callback, 1, 'invokes chained callback');
    assert.equal(okResult.counts.refreshed, 1, 'refreshes view');
    assert.equal(okResult.hasCrashProgress, false, 'clears crash progress record');
    assert.deepEqual(okResult.emitted, ['slice.begin', 'slice', 'slice.end']);
    assert.equal(okResult.probe.reenteredSlice, false, 'complete.slice is true so print skips re-slice');
    assert.equal(okResult.probe.calledPrepare, true, 'complete.slice is true so print calls client.prepare');
}

console.log('ui-slicedone-error: PASS');
