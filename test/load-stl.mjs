// Run with: node test/load-stl.mjs
// Covers load-05 (binary STL colors as Float32Array) and load-19 (short buffers & leading-dot X).
import assert from 'node:assert/strict';

const { STL } = await import('../src/load/stl.js');

// 1. Short ASCII STL (< 84 bytes) parses cleanly without RangeError (load-19)
{
    const shortBuf = new TextEncoder().encode('solid a\nendsolid a').buffer;
    const verts = new STL().parse(shortBuf);
    assert.equal(verts.length, 0);
}

// 2. Leading-dot X coordinates in ASCII normal and vertex parse all floats (load-19)
{
    const ascii = [
        'solid t',
        'facet normal .5 0 0',
        '  outer loop',
        '    vertex .5 0 0',
        '    vertex 1. 0 0',
        '    vertex -.25 1e-1 0',
        '  endloop',
        'endfacet',
        'endsolid t'
    ].join('\n');
    const stl = new STL();
    const verts = stl.parseASCII(ascii);
    assert.equal(verts.length, 9);
    assert.equal(stl.normals.length, 3);
    assert.ok(Math.abs(stl.normals[0] - 0.5) < 1e-6);
    assert.ok(Math.abs(verts[0] - 0.5) < 1e-6);
    assert.ok(Math.abs(verts[3] - 1.0) < 1e-6);
    assert.ok(Math.abs(verts[6] - (-0.25)) < 1e-6);
    assert.ok(Math.abs(verts[7] - 0.1) < 1e-6);
}

// 3. Binary STL with COLOR= header preserves Float32Array RGB values (load-05)
function makeBinarySTL(withHeaderColor, attr) {
    const buf = new ArrayBuffer(84 + 50);
    const bytes = new Uint8Array(buf);
    const dv = new DataView(buf);
    if (withHeaderColor) {
        const tag = Buffer.from('COLOR=');
        bytes.set(tag, 0);
        bytes[6] = 128; bytes[7] = 64; bytes[8] = 32; bytes[9] = 255;
    }
    dv.setUint32(80, 1, true);
    // Attr at byte 84 + 48 = 132
    dv.setUint16(132, attr, true);
    return buf;
}

{
    // Per-facet color (bit 15 clear): r=16, g=8, b=4
    const packed = (4 << 10) | (8 << 5) | 16;
    const stl = new STL();
    stl.parse(makeBinarySTL(true, packed));
    assert.ok(stl.colors instanceof Float32Array);
    assert.ok(Math.abs(stl.colors[0] - 16 / 31) < 1e-5);
    assert.ok(Math.abs(stl.colors[1] - 8 / 31) < 1e-5);
    assert.ok(Math.abs(stl.colors[2] - 4 / 31) < 1e-5);

    // Header default color (bit 15 set)
    const stlDef = new STL();
    stlDef.parse(makeBinarySTL(true, 0x8000));
    assert.ok(stlDef.colors instanceof Float32Array);
    assert.ok(Math.abs(stlDef.colors[0] - 128 / 255) < 1e-5);
    assert.ok(Math.abs(stlDef.colors[1] - 64 / 255) < 1e-5);
    assert.ok(Math.abs(stlDef.colors[2] - 32 / 255) < 1e-5);

    // Without COLOR= header: colors stays null
    const stlPlain = new STL();
    stlPlain.parse(makeBinarySTL(false, 0));
    assert.equal(stlPlain.colors, null);
}

console.log('load-stl tests passed');
