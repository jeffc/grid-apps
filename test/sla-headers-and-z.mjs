// Run with: node --experimental-vm-modules test/sla-headers-and-z.mjs
// Covers sla-31 (mL volumes in CTB/GOO/PW and CTB total height at 0x1c),
// sla-32 (CTB readLayerRecord bounds), and sla-34 (RSLA uses params.z).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const raster = await import('../src/kiri/mode/sla/work/raster.js');
const meta = await import('../src/kiri/mode/sla/work/meta.js');
const ctbCrypto = await import('../src/kiri/mode/sla/work/x_ctb_crypto.js');

function makeFakeRasterMod() {
    return new vm.SyntheticModule(
        ['createRasterContext', 'imageToRowMajor', 'normalizePixel', 'renderRasterLayers', 'round'],
        function () {
            this.setExport('createRasterContext', raster.createRasterContext);
            this.setExport('imageToRowMajor', raster.imageToRowMajor);
            this.setExport('normalizePixel', raster.normalizePixel);
            this.setExport('round', raster.round);
            this.setExport('renderRasterLayers', (print, _renderer, onlayer) => {
                const ctx = raster.createRasterContext(print);
                let volume = 0;
                for (let index = 0; index < 3; index++) {
                    const area = 100;
                    volume += area * ctx.process.slaSlice;
                    onlayer({
                        ctx,
                        index,
                        rendered: { image: new Uint8Array(ctx.width * ctx.height).fill(255), area },
                        bottom: index < ctx.process.slaBaseLayers,
                        z: ctx.process.slaFirstOffset + ctx.process.slaSlice * (index + 1)
                    });
                }
                return { ctx, layers: 3, volume };
            });
        }
    );
}

const makePrint = extraDevice => ({
    widgets: [{ track: { ignore: false }, meta: { disabled: false }, slices: [{}, {}, {}] }],
    settings: {
        device: { resolutionX: 4, resolutionY: 4, bedWidth: 4, bedDepth: 4, maxHeight: 50, ...extraDevice },
        process: {
            slaSlice: 0.05, slaLayerOn: 2, slaLayerOff: 0.5, slaBaseOn: 20, slaBaseLayers: 1,
            slaPeelDist: 6, slaPeelLiftRate: 1.5, slaPeelDropRate: 3, slaBasePeelDist: 6, slaBasePeelLiftRate: 1.5,
            slaFirstOffset: 0.02, slaAntiAlias: 1
        }
    }
});

// 1. CTB volume in mL (0.015), total height at 0x1c (0.15), and readLayerRecord tableEnd guard (sla-31, sla-32)
const ctbMod = new vm.SourceTextModule(await readFile(new URL('../src/kiri/mode/sla/work/x_ctb.js', import.meta.url), 'utf8'));
await ctbMod.link(specifier => {
    if (specifier === './raster.js') return makeFakeRasterMod();
    if (specifier === './x_ctb_crypto.js') return new vm.SyntheticModule(['ctbLayerCrypt'], function () { this.setExport('ctbLayerCrypt', ctbCrypto.ctbLayerCrypt); });
    if (specifier === '../../../../ext/jszip-esm.js') return new vm.SyntheticModule(['JSZip'], function () { this.setExport('JSZip', class {}); });
    return new vm.SyntheticModule(['PNG'], function () { this.setExport('PNG', {}); });
});
await ctbMod.evaluate();
const ctbOut = await ctbMod.namespace.CTB.encode(makePrint({ slaFormat: 'ctb' }), () => {}, {});
const ctbDv = new DataView(ctbOut.file);
assert.ok(Math.abs(ctbDv.getFloat32(0x1c, true) - 0.15) < 1e-5, 'CTB total height at 0x1c must be 0.15 mm');
const ctbParsed = ctbMod.namespace.CTB.read(ctbOut.file);
assert.ok(Math.abs(ctbParsed.print.volume - 0.015) < 1e-6, `CTB volume expected 0.015 mL, got ${ctbParsed.print.volume}`);
assert.ok(ctbParsed.layers[0].full, 'CTB with valid full records after tableEnd keeps record.full');

// Synthetic 3-layer CTB v3 without full records: offset 136 inside layer table must NOT be parsed
{
    const buf = new ArrayBuffer(240);
    const dv = new DataView(buf);
    dv.setUint32(0, 0x12fd0086, true); // CTB_V3_MAGIC
    dv.setUint32(4, 3, true);          // version 3
    dv.setUint32(0x40, 112, true);     // layerTableOffset = 0x70
    dv.setUint32(0x44, 3, true);       // layerCount = 3 -> tableEnd = 220
    dv.setUint32(0x54, 0, true);       // printParamsOffset
    dv.setUint32(0x58, 0, true);       // printParamsSize
    dv.setUint32(0x68, 0, true);       // machineInfoOffset
    dv.setUint32(0x6c, 0, true);       // machineInfoSize
    dv.setUint32(112 + 12, 220, true); // layer 0 imageOffset = tableEnd (220)
    dv.setUint32(112 + 24, 0, true);   // fullRecordLength = 0
    dv.setFloat32(136, 42.5, true);    // sentinel inside layer table
    const parsedNoFull = ctbMod.namespace.CTB.read(buf);
    assert.equal(parsedNoFull.layers[0].full, undefined, 'must not read full record inside layer table');
}

// 2. GOO volume in mL (0.015) (sla-31)
const gooMod = new vm.SourceTextModule(await readFile(new URL('../src/kiri/mode/sla/work/x_goo.js', import.meta.url), 'utf8'));
await gooMod.link(specifier => {
    if (specifier === './raster.js') return makeFakeRasterMod();
    return new vm.SyntheticModule(Object.keys(meta), function () {
        for (const [k, v] of Object.entries(meta)) this.setExport(k, v);
    });
});
await gooMod.evaluate();
const gooOut = await gooMod.namespace.GOO.encode(makePrint({ slaFormat: 'goo' }), () => {}, {});
const gooParsed = gooMod.namespace.GOO.read(gooOut.file);
assert.ok(Math.abs(gooParsed.header.volume - 0.015) < 1e-6, `GOO volume expected 0.015 mL, got ${gooParsed.header.volume}`);

// 3. PW volume in mL (0.015) (sla-31)
const pwMod = new vm.SourceTextModule(await readFile(new URL('../src/kiri/mode/sla/work/x_pw.js', import.meta.url), 'utf8'));
await pwMod.link(() => makeFakeRasterMod());
await pwMod.evaluate();
const pwOut = await pwMod.namespace.PW.encode(makePrint({ slaFormat: 'pwmo', slaFormatVersion: 516 }), () => {}, {});
const pwParsed = pwMod.namespace.PW.read(pwOut.file);
assert.ok(Math.abs(pwParsed.header.volume - 0.015) < 1e-6, `PW volume expected 0.015 mL, got ${pwParsed.header.volume}`);

// 4. RSLA uses params.z (slaFirstOffset + slaSlice * (index + 1)) (sla-34)
const files = {};
const rslaMod = new vm.SourceTextModule(await readFile(new URL('../src/kiri/mode/sla/work/x_rsla.js', import.meta.url), 'utf8'));
await rslaMod.link(specifier => {
    if (specifier === './raster.js') return makeFakeRasterMod();
    if (specifier === './meta.js') return new vm.SyntheticModule(Object.keys(meta), function () { for (const [k, v] of Object.entries(meta)) this.setExport(k, v); });
    if (specifier === './x_photon.js') return new vm.SyntheticModule(['photon'], function () { this.setExport('photon', {}); });
    if (specifier === '../../../../ext/pngjs.esm.js') return new vm.SyntheticModule(['PNG'], function () { this.setExport('PNG', { sync: { write: () => new Uint8Array(0) } }); });
    return new vm.SyntheticModule(['JSZip'], function () {
        this.setExport('JSZip', class {
            file(name, data) { files[name] = data; }
            generateAsync() { return Promise.resolve(new ArrayBuffer(0)); }
        });
    });
});
await rslaMod.evaluate();
await rslaMod.namespace.RSLA.encode(makePrint({ slaFormat: 'rsla' }), () => {});
const manifest = JSON.parse(files['manifest.json']);
assert.deepEqual(manifest.layers.map(l => l.z), [0.07, 0.12, 0.17]);

console.log('sla-headers-and-z tests passed');
