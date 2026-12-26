// Run with: node --experimental-vm-modules test/sla-raster-aa-fallback.mjs
// Covers sla-13 (meta.js and PW/CTB/GOO/RSLA report antiAlias=1 matching binary
// output) and sla-30 (shared raster.normalizePixel rescales JS-fallback 200 -> 255
// and preserves intermediate grayscale across PW, CTB, GOO, and RSLA runtime encoders).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const raster = await import('../src/kiri/mode/sla/work/raster.js');
const meta = await import('../src/kiri/mode/sla/work/meta.js');
const ctbCrypto = await import('../src/kiri/mode/sla/work/x_ctb_crypto.js');

// 1. Direct normalizePixel behavior (sla-30)
assert.equal(raster.normalizePixel(0), 0);
assert.equal(raster.normalizePixel(100), 128);
assert.equal(raster.normalizePixel(200), 255);
assert.equal(raster.normalizePixel(255), 255);
assert.equal(raster.normalizePixel(undefined), 0);

// 2. meta.js reports antiAlias=1 even when process.slaAntiAlias=8 (sla-13)
assert.equal(meta.createProcessMetadata({}, { slaAntiAlias: 8 }).antiAlias, 1);

// Helper creating a mocked raster module that preserves real createRasterContext,
// imageToRowMajor, normalizePixel, and round while injecting a custom rendered image.
function makeRasterMod(buildImage) {
    return new vm.SyntheticModule(
        ['createRasterContext', 'imageToRowMajor', 'normalizePixel', 'renderRasterLayers', 'round'],
        function () {
            this.setExport('createRasterContext', raster.createRasterContext);
            this.setExport('imageToRowMajor', raster.imageToRowMajor);
            this.setExport('normalizePixel', raster.normalizePixel);
            this.setExport('round', raster.round);
            this.setExport('renderRasterLayers', (print, _renderer, onlayer) => {
                const ctx = raster.createRasterContext(print);
                const image = buildImage(ctx.width, ctx.height);
                onlayer({
                    ctx,
                    index: 0,
                    rendered: { image, area: 10 },
                    bottom: true,
                    z: 0.05
                });
                return { ctx, layers: 1, volume: 0.5 };
            });
        }
    );
}

const makePrint = (width, height, extraDevice) => ({
    widgets: [{ track: { ignore: false }, meta: { disabled: false }, slices: [{}] }],
    settings: {
        device: { resolutionX: width, resolutionY: height, bedWidth: width, bedDepth: height, maxHeight: 50, ...extraDevice },
        process: {
            slaSlice: 0.05, slaLayerOn: 2, slaLayerOff: 0.5, slaBaseOn: 20, slaBaseLayers: 1,
            slaPeelDist: 6, slaPeelLiftRate: 1.5, slaPeelDropRate: 3, slaBasePeelDist: 6, slaBasePeelLiftRate: 1.5,
            slaFirstOffset: 0, slaAntiAlias: 8
        }
    }
});

// 3. PW: 1000 fallback pixels (200) encode to 2-byte white run, decode to 255, and header reports antiAlias=1.
const pwMod = new vm.SourceTextModule(await readFile(new URL('../src/kiri/mode/sla/work/x_pw.js', import.meta.url), 'utf8'));
await pwMod.link(() => makeRasterMod((w, h) => new Uint8Array(w * h).fill(200)));
await pwMod.evaluate();
const pwOut = await pwMod.namespace.PW.encode(makePrint(100, 10, { slaFormat: 'pwmo', slaFormatVersion: 516 }), () => {}, {});
const pwParsed = pwMod.namespace.PW.read(pwOut.file);
assert.equal(pwParsed.header.antiAlias, 1, 'PW header antiAlias must be 1');
assert.equal(pwParsed.layers[0].dataLength, 2, '1000 normalized white pixels encode to 2 PW0 bytes');
const pwPixels = pwMod.namespace.PW.decodeLayer(new DataView(pwOut.file), pwParsed.layers[0], 1000);
assert.equal(pwPixels[0], 255, 'PW decoded JS-fallback pixel 200 must rescale to 255');
assert.equal(pwPixels[999], 255, 'PW final decoded pixel must be 255');

// 4. CTB: decoded layer value is 255 and header reports antiAliasLevel=1.
const ctbMod = new vm.SourceTextModule(await readFile(new URL('../src/kiri/mode/sla/work/x_ctb.js', import.meta.url), 'utf8'));
await ctbMod.link(specifier => {
    if (specifier === './raster.js') return makeRasterMod((w, h) => new Uint8Array(w * h).fill(200));
    if (specifier === './x_ctb_crypto.js') return new vm.SyntheticModule(['ctbLayerCrypt'], function () { this.setExport('ctbLayerCrypt', ctbCrypto.ctbLayerCrypt); });
    if (specifier === '../../../../ext/jszip-esm.js') return new vm.SyntheticModule(['JSZip'], function () { this.setExport('JSZip', class {}); });
    return new vm.SyntheticModule(['PNG'], function () { this.setExport('PNG', {}); });
});
await ctbMod.evaluate();
const ctbOut = await ctbMod.namespace.CTB.encode(makePrint(100, 10, { slaFormat: 'ctb' }), () => {}, {});
const ctbParsed = ctbMod.namespace.CTB.read(ctbOut.file);
assert.equal(ctbParsed.header.antiAliasLevel, 1, 'CTB header antiAliasLevel must be 1');
const ctbPixels = ctbMod.namespace.CTB.decodeLayer(new DataView(ctbOut.file), ctbParsed.header, ctbParsed.layers[0]);
assert.equal(ctbPixels[0], 255, 'CTB JS fallback pixel 200 must rescale to 255');

// 5. GOO: header antiAliasingLevel=1 and decoded layer pixels rescale [0, 100, 200, 255] -> [0, 128, 255, 255].
const gooMod = new vm.SourceTextModule(await readFile(new URL('../src/kiri/mode/sla/work/x_goo.js', import.meta.url), 'utf8'));
await gooMod.link(specifier => {
    if (specifier === './raster.js') return makeRasterMod(() => new Uint8Array([0, 100, 200, 255]));
    return new vm.SyntheticModule(Object.keys(meta), function () {
        for (const [k, v] of Object.entries(meta)) this.setExport(k, v);
    });
});
await gooMod.evaluate();
const gooOut = await gooMod.namespace.GOO.encode(makePrint(4, 1, { slaFormat: 'goo' }), () => {}, {});
const gooParsed = gooMod.namespace.GOO.read(gooOut.file);
assert.equal(gooParsed.header.antiAliasingLevel, 1, 'GOO header antiAliasingLevel must be 1');
const gooPixels = gooMod.namespace.GOO.decodeLayer(new DataView(gooOut.file), gooParsed.layers[0], 4);
assert.deepEqual(Array.from(gooPixels), [0, 128, 255, 255], 'GOO decoded pixels must normalize 200 -> 255 and preserve grayscale');

// 6. RSLA: execute RSLA.encode() with mocked JSZip/PNG capturing the grayscale buffer and manifest.
const capturedFiles = new Map();
let capturedPngData = null;
let capturedPngOptions = null;

class FakeJSZip {
    file(name, data) {
        capturedFiles.set(name, data);
    }
    generateAsync() {
        return Promise.resolve(new ArrayBuffer(0));
    }
}

const fakePNG = {
    sync: {
        write({ width, height, data }, options) {
            assert.equal(width, 4);
            assert.equal(height, 1);
            capturedPngData = Array.from(data);
            capturedPngOptions = options;
            return new Uint8Array(data);
        }
    }
};

const rslaMod = new vm.SourceTextModule(await readFile(new URL('../src/kiri/mode/sla/work/x_rsla.js', import.meta.url), 'utf8'));
await rslaMod.link(specifier => {
    if (specifier === './raster.js') return makeRasterMod(() => new Uint8Array([0, 100, 200, 255]));
    if (specifier === './meta.js') {
        return new vm.SyntheticModule(Object.keys(meta), function () {
            for (const [k, v] of Object.entries(meta)) this.setExport(k, v);
        });
    }
    if (specifier === './x_photon.js') return new vm.SyntheticModule(['photon'], function () { this.setExport('photon', {}); });
    if (specifier === '../../../../ext/jszip-esm.js') return new vm.SyntheticModule(['JSZip'], function () { this.setExport('JSZip', FakeJSZip); });
    if (specifier === '../../../../ext/pngjs.esm.js') return new vm.SyntheticModule(['PNG'], function () { this.setExport('PNG', fakePNG); });
    assert.fail(`unexpected import ${specifier}`);
});
await rslaMod.evaluate();
await rslaMod.namespace.RSLA.encode(makePrint(4, 1, { slaFormat: 'rsla' }), () => {});
assert.deepEqual(capturedPngData, [0, 128, 255, 255], 'RSLA PNG buffer must normalize 200 -> 255 and preserve grayscale 100 -> 128');
assert.deepEqual(capturedPngOptions, { colorType: 0, inputColorType: 0, inputHasAlpha: false });
const manifest = JSON.parse(capturedFiles.get('manifest.json'));
assert.equal(manifest.process.antiAlias, 1, 'RSLA manifest antiAlias must report 1');

console.log('sla-raster-aa-fallback tests passed');
