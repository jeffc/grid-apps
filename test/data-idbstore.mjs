// Run with: node test/data-idbstore.mjs
// Covers run-04, run-20, run-21, and run-22 in src/data/index.js.
import assert from 'node:assert/strict';

let openMode = 'throw';
let pendingRequests = [];

globalThis.self = {
    indexedDB: {
        open() {
            if (openMode === 'throw') {
                throw new Error('indexedDB blocked');
            }
            const req = { onerror: null, onsuccess: null, onupgradeneeded: null };
            pendingRequests.push(req);
            return req;
        }
    },
    IDBKeyRange: undefined
};

const { Index } = await import('../src/data/index.js');

// 1. Sync-throw fallback: no recursion, per-instance & per-store isolation, keys/iterate/clear
{
    openMode = 'throw';
    const dbA = new Index('dbA', { stores: ['s1', 's2'] });
    const dbB = new Index('dbB', { stores: ['s1'] });

    dbA.put('k1', 'a-s1', null, 's1');
    dbA.put('k1', 'a-s2', null, 's2');
    dbA.put('k2', 'a-s1-2', null, 's1');
    dbA.put('k3', 'a-s1-3', null, 's1');
    dbB.put('k1', 'b-s1', null, 's1');

    let values = [];
    dbA.get('k1', v => values.push(v), 's1');
    dbA.get('k1', v => values.push(v), 's2');
    dbB.get('k1', v => values.push(v), 's1');
    assert.deepEqual(values, ['a-s1', 'a-s2', 'b-s1']);

    let foundKeys = null;
    dbA.keys(keys => { foundKeys = keys; }, undefined, undefined, 's1');
    assert.deepEqual(foundKeys, ['k1', 'k2', 'k3']);

    let bounded = [];
    dbA.iterate((k, v) => bounded.push([k, v]), 'k1', 'k2', true, 's1');
    assert.deepEqual(bounded, [['k1', 'a-s1'], ['k2', 'a-s1-2'], [null, undefined]]);

    dbA.clear(undefined, 's1');
    dbA.keys(keys => { foundKeys = keys; }, undefined, undefined, 's1');
    assert.deepEqual(foundKeys, []);
    let s2Val = null;
    dbA.get('k1', v => { s2Val = v; }, 's2');
    assert.equal(s2Val, 'a-s2');
}

// 2. Async onerror fallback with queued keys/iterate/clear (must terminate and isolate stores)
{
    openMode = 'async';
    pendingRequests = [];
    const db = new Index('async-err', { stores: ['s1', 's2'] });
    db.put('a', 1, null, 's1');
    db.put('a', 2, null, 's2');
    let read1, read2, keys1, iterated = [];
    db.get('a', v => { read1 = v; }, 's1');
    db.get('a', v => { read2 = v; }, 's2');
    db.keys(k => { keys1 = k; }, undefined, undefined, 's1');
    db.iterate((k, v) => iterated.push([k, v]), undefined, undefined, true, 's2');
    db.clear(undefined, 's1');
    let afterClear;
    db.get('a', v => { afterClear = v; }, 's1');

    assert.equal(pendingRequests.length, 1);
    pendingRequests[0].onerror(new Error('denied'));

    assert.equal(read1, 1);
    assert.equal(read2, 2);
    assert.deepEqual(keys1, ['a']);
    assert.deepEqual(iterated, [['a', 2], [null, undefined]]);
    assert.equal(afterClear, undefined);
    assert.equal(db.queue.length, 0);
}

// 3. Queued clear(undefined, 's2') preserves store arg slot (run-20)
{
    const db = new Index('clear-shift', { stores: ['s1', 's2'] });
    db.initCalled = true;
    db.current = 's1';
    db.clear(undefined, 's2');
    assert.deepEqual(db.queue, [['clear', undefined, 's2']]);

    let clearedStore = null;
    db.db = {
        transaction(store) {
            clearedStore = store;
            return { objectStore() { return { clear() {} }; } };
        }
    };
    db.runQueue();
    assert.equal(clearedStore, 's2');
}

// 4. promise().wait() resolves cleanly on idle and after queue drains (run-21)
{
    const idleDb = new Index('wait-idle', { stores: ['s1'] });
    await idleDb.promise('s1').wait();

    const busyDb = new Index('wait-busy', { stores: ['s1'] });
    busyDb.initCalled = true;
    busyDb.queue.push(['clear', undefined, 's1']);
    let waited = false;
    const waitPromise = busyDb.promise('s1').wait().then(() => { waited = true; });
    await Promise.resolve();
    assert.equal(waited, false);
    busyDb.db = { transaction() { return { objectStore() { return { clear() {} }; } }; } };
    busyDb.runQueue();
    await waitPromise;
    assert.equal(waited, true);
}

// 5. promise().iterate({ collect }) waits for key === null sentinel (run-22)
{
    openMode = 'async';
    pendingRequests = [];
    const db = new Index('iter-collect', { stores: ['s1'] });
    db.initCalled = true;
    const seen = [];
    let resolved = false;
    const iterPromise = db.promise('s1').iterate({
        collect: (key, value) => seen.push([key, value])
    }).then(() => { resolved = true; });

    await Promise.resolve();
    assert.equal(resolved, false);
    assert.equal(seen.length, 0);
    assert.equal(db.queue.length, 1);

    db.fallback = new Map([['s1', new Map([['x', 10], ['y', 20]])]]);
    db.runQueue();
    await iterPromise;
    assert.equal(resolved, true);
    assert.deepEqual(seen, [['x', 10], ['y', 20]]);
}

console.log('data-idbstore tests passed');
