// Run with: node test/load-obj.mjs
// Covers load-04 (negative indices, tabs, CRLF) and load-18 (quad/ngon winding).
import assert from 'node:assert/strict';

globalThis.self = globalThis;
globalThis.THREE = { Vector3: class {} };
await import('../src/add/array.js');
await import('../src/add/three.js');
const OBJ = await import('../src/load/obj.js');

function triNormal(faces, offset = 0) {
    const p0 = faces.slice(offset, offset + 3);
    const p1 = faces.slice(offset + 3, offset + 6);
    const p2 = faces.slice(offset + 6, offset + 9);
    const ux = p1[0] - p0[0], uy = p1[1] - p0[1], uz = p1[2] - p0[2];
    const vx = p2[0] - p0[0], vy = p2[1] - p0[1], vz = p2[2] - p0[2];
    return [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
}

// 1. Negative indices on quad and triangle (load-04)
const negQuad = OBJ.parse('v 0 0 0\nv 1 0 0\nv 1 1 0\nv 0 1 0\nf -4 -3 -2 -1');
assert.equal(negQuad[0].length, 18);

const negTri = OBJ.parse('v 0 0 0\nv 1 0 0\nv 0 1 0\nf -3 -2 -1');
assert.equal(negTri[0].length, 9);

// 2. Tab-delimited lines and CRLF endings (load-04)
const tabTri = OBJ.parse('v\t0\t0\t0\r\nv\t1\t0\t0\r\nv\t0\t1\t0\r\nf\t1\t2\t3\r\n');
assert.equal(tabTri[0].length, 9);

// 3. Quad winding on XY, XZ, YZ planes (tall and wide, CCW and CW) (load-18)
const cases = [
    {
        name: 'XY tall CCW',
        obj: 'v 0 0 0\nv 1 0 0\nv 1 2 0\nv 0 2 0\nf 1 2 3 4',
        axis: 2,
        sign: 1
    },
    {
        name: 'XY wide CW',
        obj: 'v 0 0 0\nv 0 1 0\nv 2 1 0\nv 2 0 0\nf 1 2 3 4',
        axis: 2,
        sign: -1
    },
    {
        name: 'XZ tall CCW (+Y)',
        obj: 'v 0 0 0\nv 0 0 2\nv 1 0 2\nv 1 0 0\nf 1 2 3 4',
        axis: 1,
        sign: 1
    },
    {
        name: 'XZ wide CW (-Y)',
        obj: 'v 0 0 0\nv 2 0 0\nv 2 0 1\nv 0 0 1\nf 1 2 3 4',
        axis: 1,
        sign: -1
    },
    {
        name: 'YZ tall CCW (+X)',
        obj: 'v 0 0 0\nv 0 1 0\nv 0 1 2\nv 0 0 2\nf 1 2 3 4',
        axis: 0,
        sign: 1
    },
    {
        name: 'YZ wide CW (-X)',
        obj: 'v 0 0 0\nv 0 0 1\nv 0 2 1\nv 0 2 0\nf 1 2 3 4',
        axis: 0,
        sign: -1
    }
];

for (const tc of cases) {
    const faces = OBJ.parse(tc.obj)[0];
    assert.equal(faces.length, 18, tc.name);
    for (let off = 0; off < faces.length; off += 9) {
        const n = triNormal(faces, off);
        assert.ok(n[tc.axis] * tc.sign > 0, `${tc.name} tri@${off} normal=${n} expected sign=${tc.sign}`);
    }
}

console.log('load-obj tests passed');
