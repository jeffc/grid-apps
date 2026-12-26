// Run with: node --experimental-vm-modules test/load-3mf.mjs
// Verify 3MF unit scaling (load-01), transform translation scaling/whitespace/mirror winding (load-07),
// and recursive component resolution with clean promise rejection (load-08).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import JSZip from 'jszip';
import '../src/add/array.js';

// Minimal XML DOMParser covering the nodes/attributes used by loadModel().
function parseMiniXml(xml) {
    const stack = [{ childNodes: [] }];
    const tagRe = /<\/?([A-Za-z0-9:_-]+)([^>]*?)(\/?)>/g;
    let match;
    while ((match = tagRe.exec(xml))) {
        const full = match[0];
        const tagName = match[1];
        const attrStr = match[2];
        const selfClose = match[3] === '/';
        if (full.startsWith('<?')) continue;
        if (full.startsWith('</')) {
            stack.pop();
            continue;
        }
        const attrs = {};
        const attrList = [];
        attrStr.replace(/([A-Za-z0-9:_-]+)="([^"]*)"/g, (_, name, value) => {
            attrs[name] = value;
            attrList.push({ name, localName: name.split(':').pop(), value });
        });
        const node = {
            tagName,
            attributes: attrList,
            childNodes: [],
            getAttribute: name => attrs[name] ?? null,
        };
        stack[stack.length - 1].childNodes.push(node);
        if (!selfClose) stack.push(node);
    }
    return stack[0];
}
globalThis.DOMParser = class { parseFromString(xml) { return parseMiniXml(xml); } };

class MockBufferAttribute {
    constructor(array) { this.array = array; }
    applyMatrix4(mat) {
        const m = mat.elements;
        for (let i = 0; i < this.array.length; i += 3) {
            const x = this.array[i], y = this.array[i + 1], z = this.array[i + 2];
            this.array[i] = m[0] * x + m[4] * y + m[8] * z + m[12];
            this.array[i + 1] = m[1] * x + m[5] * y + m[9] * z + m[13];
            this.array[i + 2] = m[2] * x + m[6] * y + m[10] * z + m[14];
        }
        return this;
    }
}
class MockMatrix4 {
    fromArray(e) { this.elements = e; return this; }
}

const source = await readFile(new URL('../src/load/3mf.js', import.meta.url), 'utf8');
const module = new vm.SourceTextModule(source);
await module.link(specifier => {
    const mocks = {
        '../ext/three.js': { THREE: { BufferAttribute: MockBufferAttribute, Matrix4: MockMatrix4 } },
        '../ext/jszip-esm.js': { JSZip },
    };
    const values = mocks[specifier];
    assert.ok(values, `unexpected import ${specifier}`);
    return new vm.SyntheticModule(Object.keys(values), function () {
        for (const [k, v] of Object.entries(values)) this.setExport(k, v);
    });
});
await module.evaluate();
const { parseAsync } = module.namespace;

const unitCubeMesh = `
<mesh>
  <vertices>
    <vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="1" y="1" z="0"/><vertex x="0" y="1" z="0"/>
    <vertex x="0" y="0" z="1"/><vertex x="1" y="0" z="1"/><vertex x="1" y="1" z="1"/><vertex x="0" y="1" z="1"/>
  </vertices>
  <triangles>
    <triangle v1="0" v2="2" v3="1"/><triangle v1="0" v2="3" v3="2"/>
    <triangle v1="4" v2="5" v3="6"/><triangle v1="4" v2="6" v3="7"/>
    <triangle v1="0" v2="1" v3="5"/><triangle v1="0" v2="5" v3="4"/>
    <triangle v1="1" v2="2" v3="6"/><triangle v1="1" v2="6" v3="5"/>
    <triangle v1="2" v2="3" v3="7"/><triangle v1="2" v2="7" v3="6"/>
    <triangle v1="3" v2="0" v3="4"/><triangle v1="3" v2="4" v3="7"/>
  </triangles>
</mesh>`;

async function build3mf(files) {
    const zip = new JSZip();
    for (const [path, xml] of Object.entries(files)) zip.file(path, xml);
    return zip.generateAsync({ type: 'uint8array' });
}

function boundsX(arr) {
    let min = Infinity, max = -Infinity;
    for (let i = 0; i < arr.length; i += 3) {
        min = Math.min(min, arr[i]);
        max = Math.max(max, arr[i]);
    }
    return [min, max];
}

function signedVolume(arr) {
    let vol = 0;
    for (let i = 0; i < arr.length; i += 9) {
        const ax = arr[i], ay = arr[i + 1], az = arr[i + 2];
        const bx = arr[i + 3], by = arr[i + 4], bz = arr[i + 5];
        const cx = arr[i + 6], cy = arr[i + 7], cz = arr[i + 8];
        vol += (ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx)) / 6;
    }
    return vol;
}

// load-01: verify inch, foot, centimeter, meter, micron, millimeter unit scales.
for (const [unit, expected] of [['inch', 25.4], ['foot', 304.8], ['centimeter', 10], ['meter', 1000], ['millimeter', 1], ['micron', 0.001]]) {
    const buf = await build3mf({
        '3D/3dmodel.model': `<model unit="${unit}"><resources><object id="1">${unitCubeMesh}</object></resources><build><item objectid="1"/></build></model>`,
    });
    const [item] = await parseAsync(buf);
    const [minX, maxX] = boundsX(item.faces);
    assert.ok(Math.abs((maxX - minX) - expected) < 1e-4, `unit=${unit} expected ${expected}, got ${maxX - minX}`);
}

// load-07: meter translation scaling, repeated/leading/trailing whitespace with newlines, and mirrored winding flip.
const xformBuf = await build3mf({
    '3D/3dmodel.model': `<model unit="meter">
      <resources><object id="1">${unitCubeMesh}</object></resources>
      <build>
        <item objectid="1" transform="1 0 0 0 1 0 0 0 1 2 0 0"/>
        <item objectid="1" transform="
  1  0\t0
  0 1 0  0 0 1  0 0 0  "/>
        <item objectid="1" transform="-1 0 0 0 1 0 0 0 1 0 0 0"/>
      </build>
    </model>`,
});
const xformItems = await parseAsync(xformBuf);
assert.deepEqual(boundsX(xformItems[0].faces), [2000, 3000]);
assert.deepEqual(boundsX(xformItems[1].faces), [0, 1000]);
assert.ok(signedVolume(xformItems[2].faces) > 0, `mirrored mesh must keep positive signed volume, got ${signedVolume(xformItems[2].faces)}`);

// load-08: multi-level nested components (1 -> 2 -> 3) under unit="meter" scale component translations.
const nestedBuf = await build3mf({
    '3D/3dmodel.model': `<model unit="meter">
      <resources>
        <object id="1"><components><component objectid="2" transform="1 0 0 0 1 0 0 0 1 5 0 0"/></components></object>
        <object id="2"><components><component objectid="3"/></components></object>
        <object id="3">${unitCubeMesh}</object>
      </resources>
      <build><item objectid="1"/></build>
    </model>`,
});
const [nested] = await parseAsync(nestedBuf);
assert.deepEqual(boundsX(nested.faces), [5000, 6000]);

// load-08: cross-model component paths accept both leading-slash and relative paths, and reject missing paths.
const crossModelBuf = await build3mf({
    '3D/3dmodel.model': `<model unit="millimeter">
      <resources>
        <object id="1"><components><component objectid="10" p:path="/3D/sub.model"/></components></object>
        <object id="2"><components><component objectid="10" p:path="3D/sub.model" transform="1 0 0 0 1 0 0 0 1 3 0 0"/></components></object>
      </resources>
      <build><item objectid="1"/><item objectid="2"/></build>
    </model>`,
    '3D/sub.model': `<model unit="millimeter"><resources><object id="10">${unitCubeMesh}</object></resources><build/></model>`,
});
const crossItems = await parseAsync(crossModelBuf);
assert.deepEqual(boundsX(crossItems[0].faces), [0, 1]);
assert.deepEqual(boundsX(crossItems[1].faces), [3, 4]);

const missingPathBuf = await build3mf({
    '3D/3dmodel.model': `<model unit="millimeter"><resources><object id="1"><components><component objectid="10" p:path="/3D/missing.model"/></components></object></resources><build><item objectid="1"/></build></model>`,
});
await assert.rejects(() => parseAsync(missingPathBuf), /missing component model path/);

// load-08: cyclic component reference (1 -> 2 -> 1) rejects cleanly.
const cyclicBuf = await build3mf({
    '3D/3dmodel.model': `<model unit="millimeter">
      <resources>
        <object id="1"><components><component objectid="2"/></components></object>
        <object id="2"><components><component objectid="1"/></components></object>
      </resources>
      <build><item objectid="1"/></build>
    </model>`,
});
await assert.rejects(() => parseAsync(cyclicBuf), /cyclic component reference/);

const badRefBuf = await build3mf({
    '3D/3dmodel.model': `<model unit="millimeter"><resources><object id="1"><components><component objectid="99"/></components></object></resources><build><item objectid="1"/></build></model>`,
});
await assert.rejects(() => parseAsync(badRefBuf), /missing object reference/);

console.log('load-3mf: all checks passed');
