// Run with: node --experimental-vm-modules test/cam-tool-profile-and-editor.mjs
// Verifies drill profile resolution invariance (cam-28), Tool.drillTipLength() 118 deg math,
// imperial preview resolution without double unitScale division (cam-59), and real execution of
// tools.js selectTool, updateTool, renderTool, toolCopy, and toolDelete (cam-72).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

async function loadModule(relPath, mocks = {}) {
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

const toolMod = await loadModule('../src/kiri/mode/cam/core/tool.js');
const { Tool, calcTaperAngle, calcTaperBallExtent, calcTaperLength } = toolMod;

// 1. cam-28: 6 mm drill produces matching ~-1.803 mm tip offset at resolution 0.05 and 0.01
{
    const drill = new Tool({
        controller: { units: 'mm' },
        tools: [{
            id: 1, number: 1, name: 'drill', type: 'drill', metric: true,
            flute_diam: 6, flute_len: 20, shaft_diam: 6, shaft_len: 20, taper_tip: 0,
        }],
    }, 1);
    const minZ = (res) => {
        const prof = drill.generateProfile(res).profile;
        let mz = Infinity;
        for (let i = 2; i < prof.length; i += 3) mz = Math.min(mz, prof[i]);
        return mz;
    };
    const mz05 = minZ(0.05);
    const mz01 = minZ(0.01);
    assert.ok(Math.abs(mz05 - mz01) < 1e-4, `drill minZ must be resolution-invariant: ${mz05} vs ${mz01}`);
    const expected = -3 / Math.tan((118 / 2) * (Math.PI / 180));
    assert.ok(Math.abs(mz05 - expected) < 0.01, `expected ${expected}, got ${mz05}`);

    // Tool.drillTipLength() must match the documented 118 deg included point angle (~0.3004 * diam).
    const tipLen = drill.drillTipLength();
    const expectedTipLen = (0.5 * 6) / Math.tan((118 / 2) * (Math.PI / 180));
    assert.ok(Math.abs(tipLen - expectedTipLen) < 1e-9, `expected drillTipLength ${expectedTipLen}, got ${tipLen}`);
}

// 2. cam-59: imperial 0.25 in tool has exact same resolution and profile length as 6.35 mm metric tool
{
    const metricTool = new Tool({
        controller: { units: 'mm' },
        tools: [{ id: 1, type: 'endmill', metric: true, flute_diam: 6.35, flute_len: 10, shaft_diam: 6.35, shaft_len: 10, taper_tip: 0 }],
    }, 1);
    const imperialTool = new Tool({
        controller: { units: 'mm' },
        tools: [{ id: 2, type: 'endmill', metric: false, flute_diam: 0.25, flute_len: 0.5, shaft_diam: 0.25, shaft_len: 0.5, taper_tip: 0 }],
    }, 2);
    const mRes = metricTool.maxDiameter() / 100;
    const iRes = imperialTool.maxDiameter() / 100;
    assert.ok(Math.abs(mRes - iRes) < 1e-9);
    assert.equal(metricTool.generateProfile(mRes).profile.length, imperialTool.generateProfile(iRes).profile.length);
}

// 3. cam-72: Tool.getTaperAngle matches 11.3 deg for taperball (flute_diam=6, taper_tip=2, flute_len=10)
{
    const tb = new Tool({
        controller: { units: 'mm' },
        tools: [{ id: 3, type: 'taperball', metric: true, flute_diam: 6, taper_tip: 2, flute_len: 10, shaft_diam: 6, shaft_len: 10 }],
    }, 3);
    assert.equal(Number(tb.getTaperAngle().toFixed(1)), 11.3);
}

// 4. Execute real tools.js handlers (selectTool, updateTool, renderTool, toolCopy, toolDelete)
{
    const origRound = Number.prototype.round;
    const origDocument = globalThis.document;
    const origSetTimeout = globalThis.setTimeout;
    if (!origRound) {
        Number.prototype.round = function (digits = 0) {
            const factor = 10 ** digits;
            return Math.round(this * factor) / factor;
        };
    }

    const pendingTimers = [];
    const renderCalls = [];
    class SpyTool extends Tool {
        constructor(settings, id) {
            super(settings, id);
            this._passedSettings = settings;
            this._passedId = id;
        }
        generateProfile(resolution) {
            renderCalls.push({
                id: this._passedId,
                tools: this._passedSettings.tools,
                resolution,
            });
            return super.generateProfile(resolution);
        }
    }

    const makeOption = () => {
        const opt = {
            text: '',
            onclick: null,
            appendChild(node) { opt.text = node.text; },
        };
        return opt;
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
        toolShaftDiam: { value: 0 },
        toolShaftLen: { value: 0 },
        toolFluteDiam: { value: 0 },
        toolFluteLen: { value: 0 },
        toolTaperAngle: { value: 0 },
        toolTaperTip: { value: 0 },
        toolsClose: {},
        toolAdd: {},
        toolCopy: {},
        toolDelete: {},
        toolsSave: { disabled: true },
        toolsImport: {},
        toolsExport: {},
    };

    const keyMap = {
        toolName: 'toolName',
        toolType: 'toolType',
        toolNum: 'toolNum',
        toolMetric: 'toolMetric',
        toolShaftDiam: 'toolShaftDiam',
        toolShaftLen: 'toolShaftLen',
        toolFluteDiam: 'toolFluteDiam',
        toolFluteLen: 'toolFluteLen',
        toolTaperAngle: 'toolTaperAngle',
        toolTaperTip: 'toolTaperTip',
    };

    const drillTool = {
        id: 1, number: 1, name: 'a-drill', type: 'drill', metric: true,
        flute_diam: 6, flute_len: 20, shaft_diam: 6, shaft_len: 20, taper_tip: 0, taper_angle: 0,
    };
    const taperBall = {
        id: 2, number: 2, name: 'b-taperball', type: 'taperball', metric: true,
        flute_diam: 6, flute_len: 10, shaft_diam: 6, shaft_len: 10, taper_tip: 2, taper_angle: 0,
    };
    const imperialMill = {
        id: 3, number: 3, name: 'c-imperial', type: 'endmill', metric: false,
        flute_diam: 0.25, flute_len: 0.5, shaft_diam: 0.25, shaft_len: 0.5, taper_tip: 0, taper_angle: 0,
    };
    const conf = {
        controller: { units: 'mm' },
        tools: [drillTool, taperBall, imperialMill],
    };

    const flushTimers = () => {
        while (pendingTimers.length) {
            const fn = pendingTimers.shift();
            fn();
        }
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
                    mode: { get_id: () => 3 },
                    dialog: { show() {}, hide() {} },
                    modal: { setGuard() {}, hide() {} },
                    event: { settings() {}, import() {} },
                    uc: { prompt: async () => '' },
                    util: {
                        rec2ui(rec, inputs) {
                            for (const key of Object.keys(keyMap)) {
                                if (key === 'toolMetric') inputs[key].checked = rec[key];
                                else inputs[key].value = rec[key];
                            }
                        },
                        ui2rec(rec, inputs) {
                            for (const key of Object.keys(keyMap)) {
                                if (key === 'toolMetric') rec[key] = inputs[key].checked;
                                else rec[key] = inputs[key].value;
                            }
                        },
                        download() {},
                        b64enc: (v) => String(v),
                    },
                },
            },
            '../../../app/consts.js': { consts: { MODES: { CAM: 3 } } },
            '../../../app/conf/manager.js': { settings: { sync: { get: async () => {}, put() {} } } },
            '../core/tool.js': { Tool: SpyTool, calcTaperAngle, calcTaperBallExtent, calcTaperLength },
        });

        tools.showTools();
        await Promise.resolve();
        await Promise.resolve();
        flushTimers();

        // selectTool picks sorted index 0 ('a-drill') and must set taper angle UI to 90
        // without mutating the original settings().tools record prior to save (PR-UI-03).
        assert.equal(ui.toolSelect.selectedIndex, 0);
        assert.equal(ui.toolTaperAngle.value, 90, 'selectTool must set taper angle 90 for drill');
        assert.equal(drillTool.taper_angle, 0, 'original drillTool must remain unmutated before save');

        // updateTool keeps taper angle at 90 for drill without mutating original record.
        tools.updateTool();
        flushTimers();
        assert.equal(ui.toolTaperAngle.value, 90, 'updateTool must keep taper angle 90 for drill');
        assert.equal(drillTool.taper_angle, 0, 'original drillTool must remain unmutated before save');

        // Select taperball (index 1) and verify updateTool uses full flute_len in both branches.
        ui.toolSelect.children[1].onclick();
        flushTimers();
        assert.equal(ui.toolTaperAngle.value, 11.3, 'selectTool must compute taperball angle from full flute_len');

        ui.toolFluteLen.value = 10;
        tools.updateTool();
        flushTimers();
        assert.equal(ui.toolTaperAngle.value, 11.3, 'updateTool must compute taperball angle from full flute_len');

        const expectedLen = calcTaperLength((6 - 2) / 2, 15 * (Math.PI / 180));
        ui.toolTaperAngle.value = 15;
        tools.updateTool({ target: ui.toolTaperAngle });
        flushTimers();
        // PR-UI-03 deep-clones settings().tools into editTools, so the UI reflects the new full flute_len
        // while the original taperBall record remains unmutated prior to save.
        assert.ok(
            Math.abs(ui.toolFluteLen.value - expectedLen) < 1e-4,
            `taperball angle edit must set UI flute_len ${expectedLen}, got ${ui.toolFluteLen.value}`,
        );
        assert.equal(taperBall.flute_len, 10, 'original taperBall must remain unmutated before save');

        // Copy imperial endmill (index 2) to create an unsaved tool absent from conf.tools.
        ui.toolSelect.children[2].onclick();
        flushTimers();
        renderCalls.length = 0;
        ui.toolCopy.onclick();
        flushTimers();
        assert.equal(renderCalls.length, 1, 'copying imperial tool must render preview');
        const copiedCall = renderCalls[0];
        assert.equal(copiedCall.tools.length, 1, 'renderTool must pass active tool directly');
        assert.equal(copiedCall.tools[0].id, copiedCall.id, 'renderTool must preview unsaved copied tool');
        assert.equal(
            conf.tools.some(entry => entry.id === copiedCall.id),
            false,
            'copied tool should not yet exist in saved conf.tools',
        );
        assert.ok(
            Math.abs(copiedCall.resolution - 6.35 / 100) < 1e-9,
            `imperial 0.25 in preview resolution must be 0.0635, got ${copiedCall.resolution}`,
        );
        assert.ok(toolSvg.innerHTML.includes('<line '), 'renderTool must draw SVG preview lines');

        // Deleting a middle tool selects the neighbor at nextIdx.
        ui.toolSelect.children[1].onclick();
        flushTimers();
        ui.toolDelete.onclick();
        flushTimers();
        assert.equal(ui.toolSelect.children.length, 3, 'delete must remove one tool');
        assert.equal(ui.toolSelect.selectedIndex, 1, 'delete must select nextIdx neighbor');
        assert.equal(ui.toolName.value, 'c-imperial', 'delete must select the next tool');

        // Deleting all remaining tools clears selectedTool, selectedIndex, and tool-view.
        ui.toolDelete.onclick();
        ui.toolDelete.onclick();
        ui.toolDelete.onclick();
        flushTimers();
        assert.equal(ui.toolSelect.children.length, 0);
        assert.equal(ui.toolSelect.selectedIndex, -1, 'deleting last tool must reset selectedIndex to -1');
        assert.equal(toolView.innerHTML, '', 'deleting last tool must clear tool-view');

        // Guarded handlers must not throw TypeError after deleting the last tool.
        assert.doesNotThrow(() => ui.toolCopy.onclick(), 'toolCopy must no-op when selectedTool is undefined');
        assert.doesNotThrow(() => tools.updateTool(), 'updateTool must no-op when selectedTool is undefined');
        assert.equal(ui.toolSelect.children.length, 0, 'guarded toolCopy must not add a phantom tool');
    } finally {
        if (!origRound) delete Number.prototype.round;
        globalThis.document = origDocument;
        globalThis.setTimeout = origSetTimeout;
    }
}

console.log('cam-tool-profile-and-editor: PASS');
