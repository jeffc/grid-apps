// Run with: node --experimental-vm-modules test/ui-modal-tween-cancel.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

function makeLinker(context, mocks) {
    return async specifier => {
        const exportsMap = mocks[specifier];
        assert.ok(exportsMap, `unexpected import: ${specifier}`);
        return new vm.SyntheticModule(Object.keys(exportsMap), function () {
            for (const [exportName, exportValue] of Object.entries(exportsMap)) {
                this.setExport(exportName, exportValue);
            }
        }, { context });
    };
}

// modal.js: verify active tween cancellation across show/hide/switch races
{
    const modalSrc = await readFile(new URL('../src/kiri/app/modal.js', import.meta.url), 'utf8');
    const tweens = [];
    const showEvents = [];
    let hideEvents = 0;

    class FakeTween {
        constructor() {
            this.stopped = false;
            tweens.push(this);
        }
        easing() { return this; }
        to() { return this; }
        onUpdate() { return this; }
        onComplete(fn) {
            this._complete = fn;
            return this;
        }
        start() { return this; }
        stop() {
            this.stopped = true;
            return this;
        }
        finish() {
            if (!this.stopped && this._complete) {
                this._complete();
            }
        }
    }

    const modalCtx = vm.createContext({
        console,
        Object,
        document: { body: { classList: { remove() {} } } },
        TWEEN: { Tween: FakeTween, Easing: { Quadratic: { InOut: {} } } },
    });
    const modalMod = new vm.SourceTextModule(modalSrc, { context: modalCtx });
    await modalMod.link(async specifier => {
        throw new Error(`unexpected import: ${specifier}`);
    });
    await modalMod.evaluate();
    const { modal } = modalMod.namespace;

    const modalEl = { style: { display: '', height: '' } };
    modal.init({
        ui: {
            modal: modalEl,
            modals: {
                setup: { style: { display: '' } },
                prefs: { style: { display: '' } },
            },
        },
        onShow(which) { showEvents.push(which); },
        onHide() { hideEvents++; },
    });

    // Case 1: show('setup') -> hide() -> show('setup') cancels hide tween
    modal.show('setup');
    tweens[0].finish();
    assert.equal(modal.visible(), true);
    assert.equal(modal.is('setup'), true);
    assert.deepEqual(showEvents, ['setup']);

    modal.hide();
    const hideTween = tweens[1];
    assert.equal(modal.is('setup'), false);
    modal.show('setup');
    assert.equal(hideTween.stopped, true, 'hide tween must be stopped by show()');
    assert.equal(modalEl.style.height, '100%');
    assert.equal(modalEl.style.display, 'flex');
    const hidesBeforeFinish = hideEvents;
    hideTween.finish();
    assert.equal(hideEvents, hidesBeforeFinish, 'stopped hide tween must not call onHide');
    assert.equal(modal.visible(), true, 'modal stays visible after stopped hide tween finishes');
    assert.equal(modal.is('setup'), true, 'modal.is(setup) stays true');

    // Finish hiding so next test starts from a closed modal
    modal.hide();
    tweens[2].finish();
    assert.equal(modal.visible(), false);
    assert.equal(hideEvents, 1);

    // Case 2: show('setup') -> hide() cancels in-progress show tween
    const showsBeforeCase2 = showEvents.length;
    modal.show('setup');
    const cancelledShowTween = tweens[3];
    assert.equal(cancelledShowTween.stopped, false);
    modal.hide();
    const case2HideTween = tweens[4];
    assert.equal(cancelledShowTween.stopped, true, 'show tween must be stopped by hide()');
    cancelledShowTween.finish();
    assert.equal(showEvents.length, showsBeforeCase2, 'stopped show tween must not call onShow');
    assert.equal(modal.is('setup'), false);
    case2HideTween.finish();
    assert.equal(modal.visible(), false, 'hide after interrupted show closes modal');
    assert.equal(hideEvents, 2);

    // Case 3: show('setup') -> show('prefs') cancels active show tween and switches immediately
    const showsBeforeCase3 = showEvents.length;
    modal.show('setup');
    const firstShowTween = tweens[5];
    modal.show('prefs');
    assert.equal(firstShowTween.stopped, true, 'active show tween must be stopped by subsequent show()');
    assert.equal(modal.is('prefs'), true, 'modal switches to prefs');
    assert.equal(modalEl.style.height, '100%');
    assert.equal(modalEl.style.display, 'flex');
    firstShowTween.finish();
    assert.deepEqual(showEvents.slice(showsBeforeCase3), ['prefs'], 'only prefs onShow fires');
}

// devices.js: execute renderDevices() save handler and verify no async reopen before hide()
{
    const devSrc = await readFile(new URL('../src/kiri/app/devices.js', import.meta.url), 'utf8');
    const callLog = [];
    let syncGetCalls = 0;
    let syncPutCalls = 0;
    let confSaveCalls = 0;
    let modalHideCalls = 0;
    let modalShowCalls = 0;
    let clearCalls = 0;

    const confState = {
        filter: { FDM: 'Stock Printer' },
        devices: {},
        sproc: { FDM: { Default: { processName: 'Default' } } },
    };

    const makeSelect = () => ({ options: [], selectedIndex: -1, value: 'Default', onchange: null });
    const devListSelect = makeSelect();
    const devUi = {
        devices: {
            save: {},
            add: {},
            delete: {},
            rename: {},
            export: {},
        },
        modeDevice: makeSelect(),
        modeProfile: makeSelect(),
    };

    const hStub = {
        option(arg) {
            const label = typeof arg === 'string' ? arg : arg._;
            return { innerText: label, disabled: typeof arg === 'object' ? Boolean(arg.disabled) : false };
        },
        bind(target, items) {
            target.options = items;
        },
    };

    const devCtx = vm.createContext({
        console,
        Object,
        Date,
        Promise,
    });
    const devMod = new vm.SourceTextModule(devSrc, { context: devCtx });
    await devMod.link(makeLinker(devCtx, {
        '../../moto/webui.js': {
            $: id => (id === 'dev-list' ? devListSelect : { style: {} }),
            h: hStub,
        },
        './api.js': {
            api: {
                device: { get: () => 'Stock Printer' },
                mode: { get: () => 'FDM', get_lower: () => 'fdm' },
                event: {
                    emit(name) { callLog.push(`emit:${name}`); },
                },
                function: {
                    clear() {
                        clearCalls++;
                        callLog.push('function.clear');
                    },
                },
                modal: {
                    hide() {
                        modalHideCalls++;
                        callLog.push('modal.hide');
                    },
                    show(name) {
                        modalShowCalls++;
                        callLog.push(`modal.show:${name}`);
                    },
                },
                feature: {},
                ui: devUi,
            },
        },
        './conf/defaults.js': { conf: {} },
        '../core/utils.js': { js2o: s => JSON.parse(s) },
        '../mode/sla/core/formats.js': { canEditSLAMachine: () => false },
        '../../moto/space.js': { space: {} },
        '../../pack/kiri-devs.js': { devices: { fdm: { 'Stock Printer': {} } } },
        './conf/manager.js': {
            settings: {
                get: () => confState,
                mode: () => 'FDM',
                proc: () => ({ processName: 'Default' }),
                sync: {
                    get() {
                        syncGetCalls++;
                        callLog.push('sync.get');
                        // Stay pending so an unintended showDevices() call does not run full setDeviceCode()
                        return new Promise(() => {});
                    },
                    put() {
                        syncPutCalls++;
                        callLog.push('sync.put');
                    },
                },
            },
            conf: {
                get: () => confState,
                save() {
                    confSaveCalls++;
                    callLog.push('setconf.save');
                },
            },
        },
    }));
    await devMod.evaluate();

    // Passing preserveDevice=true invokes renderDevices() without re-selecting the device
    devMod.namespace.devices.refresh(true);
    assert.equal(typeof devUi.devices.save.onclick, 'function', 'renderDevices binds save handler');

    callLog.length = 0;
    devUi.devices.save.onclick();
    // Flush microtasks in case showDevices() queued settings.sync.get().then(_showDevices)
    await Promise.resolve();
    await Promise.resolve();

    assert.equal(clearCalls, 1, 'save handler clears active function');
    assert.equal(confSaveCalls, 1, 'save handler calls setconf.save()');
    assert.equal(syncPutCalls, 1, 'save handler calls settings.sync.put()');
    assert.equal(modalHideCalls, 1, 'save handler calls api.modal.hide()');
    assert.equal(syncGetCalls, 0, 'save handler must not call settings.sync.get() via showDevices()');
    assert.equal(modalShowCalls, 0, 'save handler must not reopen modal via showDevices()');
    assert.deepEqual(callLog, [
        'emit:device.save',
        'function.clear',
        'setconf.save',
        'sync.put',
        'modal.hide',
    ]);
}

console.log('ui-modal-tween-cancel: PASS');
