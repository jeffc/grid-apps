// Run with: node --experimental-vm-modules test/laser-packer.mjs
// Verify Packer.#splitNode spacing bounds (laser-06) and #fit_simple row/height/invert fixes (laser-17).
import assert from 'node:assert/strict';
import { Packer } from '../src/kiri/app/pack.js';

function assertNoOverlap(blocks) {
    for (let i = 0; i < blocks.length; i++) {
        for (let j = i + 1; j < blocks.length; j++) {
            const first = blocks[i];
            const second = blocks[j];
            const overlapX = first.fit.x < second.fit.x + second.w && first.fit.x + first.w > second.fit.x;
            const overlapY = first.fit.y < second.fit.y + second.h && first.fit.y + first.h > second.fit.y;
            assert.equal(overlapX && overlapY, false, `blocks ${i} and ${j} overlap`);
        }
    }
}

// --- laser-06: #splitNode subtracts spacing from down.h and right.w ---
{
    const blocks = [{ w: 40, h: 40 }, { w: 60, h: 40 }];
    const packer = new Packer(100, 100, 15).fit(blocks);
    assert.equal(packer.packed, true);
    assert.deepEqual({ x: blocks[0].fit.x, y: blocks[0].fit.y }, { x: 0, y: 0 });
    assert.deepEqual({ x: blocks[1].fit.x, y: blocks[1].fit.y }, { x: 0, y: 55 });
    assert.ok(packer.max.w <= 100 && packer.max.h <= 100, `split pack overflowed: ${JSON.stringify(packer.max)}`);
    assertNoOverlap(blocks);
}
{
    const blocks = Array.from({ length: 5 }, () => ({ w: 20, h: 20 }));
    const packer = new Packer(100, 100, 10).fit(blocks);
    assert.equal(packer.packed, true);
    assert.ok(packer.max.w <= 100 && packer.max.h <= 100, `five 20x20 blocks overflowed: ${JSON.stringify(packer.max)}`);
    assertNoOverlap(blocks);
}

// --- laser-17: #fit_simple row wrap, height checks, and exact invy/invx mirroring ---
{
    const blocks = [{ w: 60, h: 10 }, { w: 60, h: 10 }, { w: 60, h: 50 }];
    const packer = new Packer(100, 100, 5, { simple: true, invy: true }).pack(blocks);
    assert.equal(packer.packed, true);
    assert.deepEqual(packer.max, { w: 60, h: 80 });
    assert.deepEqual(blocks.map(block => block.fit), [
        { x: 0, y: 70 },
        { x: 0, y: 55 },
        { x: 0, y: 0 },
    ]);
    assertNoOverlap(blocks);
}
{
    // Asymmetric widths verify invx mirrors against max.w - (fit.x + w) without overlap.
    const blocks = [{ w: 30, h: 20 }, { w: 50, h: 20 }, { w: 40, h: 25 }];
    const packer = new Packer(100, 100, 5, { simple: true, invx: true }).pack(blocks);
    assert.equal(packer.packed, true);
    assert.deepEqual(packer.max, { w: 85, h: 50 });
    assert.deepEqual(blocks.map(block => block.fit), [
        { x: 55, y: 0 },
        { x: 0, y: 0 },
        { x: 45, y: 25 },
    ]);
    assertNoOverlap(blocks);
}
{
    const blocks = [{ w: 60, h: 20 }, { w: 60, h: 20 }];
    const packer = new Packer(100, 100, 5, { simple: true }).pack(blocks);
    assert.equal(packer.packed, true);
    assert.deepEqual(blocks[0].fit, { x: 0, y: 0 });
    assert.deepEqual(blocks[1].fit, { x: 0, y: 25 });
    assert.ok(packer.max.w <= 100 && packer.max.h <= 100);
    assertNoOverlap(blocks);
}
{
    // Single block fitting both root.w and root.h must succeed.
    const blocks = [{ w: 90, h: 55 }];
    const packer = new Packer(100, 60, 10, { simple: true }).pack(blocks);
    assert.equal(packer.packed, true, 'w=90, h=55 in 100x60 root must succeed');
    assert.deepEqual(blocks[0].fit, { x: 0, y: 0 });
}
{
    // Second wrapped row whose bottom edge exceeds root.h must fail packing.
    const blocks = [{ w: 60, h: 40 }, { w: 60, h: 40 }];
    const packer = new Packer(100, 70, 5, { simple: true }).pack(blocks);
    assert.equal(packer.packed, false, 'second row extending to y=85 must not pack in root.h=70');
}

console.log('laser-packer: all assertions passed');
