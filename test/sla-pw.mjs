// Run with: node --experimental-vm-modules test/sla-pw.mjs
// Covers sla-06 (EXTRA table length == 56 matching payload bytes) and
// sla-35 (default/sentinel slaFormatVersion fallback to rec.version 516/517/518,
// explicit valid overrides, and rejection of out-of-range versions).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const { createRasterContext, imageToRowMajor, normalizePixel, round } = await import('../src/kiri/mode/sla/work/raster.js');
const pwSrc = await readFile(new URL('../src/kiri/mode/sla/work/x_pw.js', import.meta.url), 'utf8');
const pwMod = new vm.SourceTextModule(pwSrc);
await pwMod.link(() => new vm.SyntheticModule(
    ['createRasterContext', 'imageToRowMajor', 'normalizePixel', 'renderRasterLayers', 'round'],
    function () {
        this.setExport('createRasterContext', createRasterContext);
        this.setExport('imageToRowMajor', imageToRowMajor);
        this.setExport('normalizePixel', normalizePixel);
        this.setExport('round', round);
        this.setExport('renderRasterLayers', (print, _renderer, onlayer) => {
            const ctx = createRasterContext(print);
            for (let index = 0; index < 3; index++) {
                onlayer({
                    ctx,
                    index,
                    rendered: { image: new Uint8Array(ctx.width * ctx.height).fill(255), area: 10 },
                    bottom: index < ctx.process.slaBaseLayers,
                    z: (index + 1) * ctx.process.slaSlice
                });
            }
            return { ctx, layers: 3, volume: 1.5 };
        });
    }
));
await pwMod.evaluate();
const { PW } = pwMod.namespace;

function findTable(buf, name) {
    const bytes = new Uint8Array(buf);
    const dv = new DataView(buf);
    const target = Buffer.from(name, 'ascii');
    for (let i = 0; i <= bytes.length - 16; i++) {
        let match = true;
        for (let j = 0; j < target.length; j++) {
            if (bytes[i + j] !== target[j]) { match = false; break; }
        }
        if (match && bytes[i + target.length] === 0) {
            return { offset: i, length: dv.getUint32(i + 12, true) };
        }
    }
    return null;
}

function makePrint(slaFormat, slaFormatVersion) {
    return {
        widgets: [{ track: { ignore: false }, meta: { disabled: false }, slices: [{}, {}, {}] }],
        settings: {
            device: { slaFormat, slaFormatVersion, resolutionX: 4, resolutionY: 4, bedWidth: 4, bedDepth: 4 },
            process: {
                slaSlice: 0.05, slaLayerOn: 2, slaLayerOff: 0.5, slaBaseOn: 20, slaBaseLayers: 1,
                slaPeelDist: 6, slaPeelLiftRate: 1.5, slaPeelDropRate: 3, slaBasePeelDist: 8, slaBasePeelLiftRate: 2.5,
                slaFirstOffset: 0, slaAntiAlias: 1
            }
        }
    };
}

// 1. EXTRA table declares 56 payload bytes and matches offset distance to MACHINE across v516/517/518 (sla-06),
// while sentinel version 1 falls back to each format's exact rec.version (sla-35).
for (const [fmt, expectedVersion] of [['pwmo', 516], ['pm4n', 517], ['pm5s', 518]]) {
    const out = await PW.encode(makePrint(fmt, 1), () => {}, {});
    const extra = findTable(out.file, 'EXTRA');
    const machine = findTable(out.file, 'MACHINE');
    assert.ok(extra && machine, `${fmt} must contain EXTRA and MACHINE tables`);
    assert.equal(extra.length, 56, `${fmt} EXTRA length must be 56`);
    assert.equal(machine.offset - (extra.offset + 16), 56, `${fmt} actual EXTRA payload must be 56 bytes`);

    const dv = new DataView(out.file, extra.offset + 16, 56);
    assert.equal(dv.getUint32(0, true), 2, `${fmt} base lift stage count`);
    assert.equal(dv.getFloat32(4, true), 8, `${fmt} base lift distance`);
    assert.equal(dv.getFloat32(8, true), 2.5, `${fmt} base lift speed`);
    assert.equal(dv.getUint32(28, true), 2, `${fmt} normal lift stage count`);
    assert.equal(dv.getFloat32(32, true), 6, `${fmt} normal lift distance`);
    assert.equal(dv.getFloat32(36, true), 1.5, `${fmt} normal lift speed`);

    const parsed = PW.read(out.file);
    assert.equal(parsed.layers.length, 3);
    assert.equal(parsed.file.version, expectedVersion, `${fmt} default version must resolve to ${expectedVersion}`);
}

// 2. Unset/empty/null/zero slaFormatVersion values fall back to rec.version (sla-35).
for (const fallbackInput of [undefined, 0, null, '']) {
    const pwmoOut = await PW.encode(makePrint('pwmo', fallbackInput), () => {}, {});
    assert.equal(PW.read(pwmoOut.file).file.version, 516, `pwmo with slaFormatVersion=${String(fallbackInput)} must fall back to 516`);
    const pm5sOut = await PW.encode(makePrint('pm5s', fallbackInput), () => {}, {});
    assert.equal(PW.read(pm5sOut.file).file.version, 518, `pm5s with slaFormatVersion=${String(fallbackInput)} must fall back to 518`);
}

// 3. Explicit valid version override is preserved; explicit invalid versions still throw.
const overrideOut = await PW.encode(makePrint('pwmo', 517), () => {}, {});
assert.equal(PW.read(overrideOut.file).file.version, 517, 'explicit valid version override must be written');

assert.throws(() => PW.encode(makePrint('pwmo', 515), () => {}, {}), /516-518/);
assert.throws(() => PW.encode(makePrint('pwmo', 519), () => {}, {}), /516-518/);
assert.throws(() => PW.encode(makePrint('pwmo', 999), () => {}, {}), /516-518/);

console.log('sla-pw tests passed');
