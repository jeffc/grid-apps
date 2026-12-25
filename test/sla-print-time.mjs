// Run with: node --experimental-vm-modules test/sla-print-time.mjs
// Covers sla-15 (export dialog time formula, short prints, no :60 seconds)
// and sla-16 (meta.js estimatePrintTime includes non-tilt lift/retract travel).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const meta = await import('../src/kiri/mode/sla/work/meta.js');

const defaultProcess = {
    slaSlice: 0.05,
    slaLayerOn: 7,
    slaLayerOff: 0.1,
    slaPeelDist: 6,
    slaPeelLiftRate: 1.5,
    slaPeelDropRate: 3,
    slaBaseLayers: 5,
    slaBaseOff: 0.1,
    slaBaseOn: 30,
    slaBasePeelDist: 6,
    slaBasePeelLiftRate: 1.5
};

// 1. Non-tilt 1000-layer print includes 6000 s of Z travel (sla-16)
const t1000 = meta.estimatePrintTime({ slaMotion: '' }, defaultProcess, 1000);
assert.equal(t1000, 13216);

// 2. Slower speeds increase estimated duration (sla-15)
const tSlower = meta.estimatePrintTime({ slaMotion: '' }, { ...defaultProcess, slaPeelLiftRate: 0.75 }, 1000);
assert.ok(tSlower > t1000, 'slower lift rate must increase print time');

// 3. Tilt printer uses TILT_MOTION.motorTime (4s/layer) without double counting Z travel (sla-16)
const tTilt = meta.estimatePrintTime({ slaMotion: 'tilt' }, defaultProcess, 1000);
assert.equal(tTilt, 11216);

// 4. Short print (2 layers < 5 base layers) charges only 2 base layers (sla-15)
const t2 = meta.estimatePrintTime({ slaMotion: '' }, defaultProcess, 2);
// 2 * (30 + 0.1 + 6/1.5 + 6/3) = 72.2 -> ceil 73
assert.equal(t2, 73);

// 5. init-ui.js printDownload formats 119.6s as 00:02:00 (no :60) and matches meta.js
const els = {};
const uiSrc = await readFile(new URL('../src/kiri/mode/sla/app/init-ui.js', import.meta.url), 'utf8');
const uiMod = new vm.SourceTextModule(uiSrc);
const mocks = {
    '../../../../moto/webui.js': { $: id => (els[id] = els[id] || { value: '', innerText: '' }) },
    '../../../app/api.js': { api: {} },
    '../core/formats.js': { getSLAFileExt: () => '.goo' },
    '../work/meta.js': { estimatePrintTime: meta.estimatePrintTime }
};
await uiMod.link(specifier => {
    const vals = mocks[specifier];
    return new vm.SyntheticModule(Object.keys(vals), function () {
        for (const [k, v] of Object.entries(vals)) this.setExport(k, v);
    });
});
await uiMod.evaluate();

Number.prototype.round = function (d) { return Number(this.toFixed(d)); };
const mockApi = {
    modal: { show() {} },
    conf: { get: () => ({ device: { slaMotion: '' }, process: { ...defaultProcess, slaBaseLayers: 0, slaLayerOn: 113.5, slaLayerOff: 0.1 } }) },
    language: { current: { ex_dwnl: 'download' } }
};
// 1 * (113.5 + 0.1 + 4 + 2) = 119.6 -> 00:02:00 (never 00:01:60)
uiMod.namespace.printDownload({ file: new ArrayBuffer(0), width: 1, height: 1, layers: 1, volume: 1000 }, mockApi, ['test']);
assert.equal(els['print-time'].value, '00:02:00');

console.log('sla-print-time tests passed');
