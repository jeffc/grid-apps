// Run with: node test/moto-client.mjs
// Covers run-23 (restart rejects in-flight promises) and run-24 (falsy replies,
// error+done not clobbering next job, and throwing postMessage releasing worker).
import assert from 'node:assert/strict';

globalThis.self = globalThis;
await import('../src/add/array.js');

const spawned = [];
let postBehavior = () => {};
class FakeWorker {
    constructor() {
        this.terminated = false;
        this.onmessage = null;
        this.run = null;
        spawned.push(this);
    }
    postMessage(msg) { postBehavior(this, msg); }
    terminate() { this.terminated = true; }
}
globalThis.self.createWorker = () => new FakeWorker();

const { client } = await import('../src/moto/client.js');

// 1. restart() rejects in-flight promises with "cancelled operation" (run-23)
{
    spawned.length = 0;
    postBehavior = () => {};
    client.start('worker.js', 1);
    const pending = client.call('slowTask', {});
    client.restart();
    await assert.rejects(() => pending, err => err === 'cancelled operation');
    assert.equal(spawned[0].terminated, true);
}

// 2. Falsy replies (0, false, "", null) are preserved instead of resolving [] (run-24)
for (const val of [0, false, '', null]) {
    postBehavior = w => queueMicrotask(() => w.onmessage({ data: { done: true, data: val } }));
    const result = await client.call('falsy', {});
    assert.strictEqual(result, val);
}

// 3. { error, done: true } on job 1 does not clobber job 2 (run-24)
{
    let calls = 0;
    let firstWorker = null;
    postBehavior = (w, msg) => {
        calls++;
        if (calls === 1) {
            firstWorker = w;
        } else if (calls === 2) {
            assert.equal(msg.task, 'job2');
        }
    };
    const p1 = client.call('job1', {});
    const p2 = client.call('job2', {});
    firstWorker.onmessage({ data: { error: 'fail1', done: true } });
    await assert.rejects(() => p1, err => err === 'fail1');
    assert.ok(firstWorker.run, 'job2 worker.run must remain intact after job1 error+done');
    firstWorker.onmessage({ data: { done: true, data: 'ok2' } });
    assert.equal(await p2, 'ok2');
}

// 4. Throwing postMessage rejects and frees worker slot (run-24)
{
    postBehavior = () => { throw new Error('DataCloneError'); };
    await assert.rejects(() => client.call('bad', {}), /DataCloneError/);
    assert.equal(client.free(), 1);
    assert.equal(client.running(), 0);
}

console.log('moto-client tests passed');
