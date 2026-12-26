// Run with: node --experimental-vm-modules test/run-startup-sw-guard.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const kiriSource = await readFile(new URL('../src/main/kiri.js', import.meta.url), 'utf8');

function makeClassList(initial = []) {
    const classes = new Set(initial);
    return {
        classes,
        add(name) {
            classes.add(name);
        },
        remove(name) {
            classes.delete(name);
        },
        contains(name) {
            return classes.has(name);
        },
    };
}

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

async function waitForAsyncInit() {
    // Allow checkReady()'s chained async awaits (init_lang, init_input, init_sync) to settle
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
}

async function loadKiriModule({ navigatorObj, electron = false, initialReadyState = 'complete', camAnim = false }) {
    const emittedEvents = [];
    const loggedMessages = [];
    const initOrder = [];
    const locationCalls = [];
    const elements = {
        install: { id: 'install', classList: makeClassList(), onclick: null },
        uninstall: { id: 'uninstall', classList: makeClassList(['hide']), onclick: null },
        'app-quit': { id: 'app-quit', classList: makeClassList(['hide']), onclick: null },
    };
    const classElements = {
        'el-app-hide': [{ classList: makeClassList() }],
        'app-hide': [{ classList: makeClassList() }],
    };
    const documentStub = {
        readyState: initialReadyState,
        onreadystatechange: null,
        title: '',
        documentElement: { classList: makeClassList() },
        getElementById(id) {
            return elements[id] || null;
        },
        getElementsByClassName(className) {
            return classElements[className] || [];
        },
    };
    const locationStub = {
        search: '',
        reload() {
            locationCalls.push('reload');
        },
        replace(url) {
            locationCalls.push(`replace:${url}`);
        },
    };
    const mockApi = {
        const: { SETUP: { cam_anim: camAnim } },
        web: { $: id => documentStub.getElementById(id) },
        client: { start: () => initOrder.push('client.start') },
        event: { emit: (name, payload) => emittedEvents.push([name, payload]) },
        stats: { ok: true, count: 0 },
        electron,
        conf: {},
        platform: {},
    };
    // Simulate a browser global DOM element created for <div id="stats">
    const domStatsTrap = { tagName: 'DIV', id: 'stats' };
    const context = vm.createContext({
        console: { log: (...args) => loggedMessages.push(args.join(' ')) },
        navigator: navigatorObj,
        document: documentStub,
        location: locationStub,
        stats: domStatsTrap,
        Promise,
        Object,
        Array,
        Set,
    });
    // Point self to the VM global object so `self.$ = api.web.$` defines bare `$`
    const vmGlobal = vm.runInContext('this', context);
    vmGlobal.self = vmGlobal;

    const module = new vm.SourceTextModule(kiriSource, { context });
    await module.link(makeLinker(context, {
        '../add/array.js': {},
        '../add/class.js': {},
        '../add/three.js': {},
        '../kiri/app/language.js': {},
        '../kiri/app/lang-en.js': {},
        '../kiri/app/api.js': { api: mockApi },
        '../kiri/app/init/lang.js': { init_lang: async () => initOrder.push('init_lang') },
        '../kiri/app/init/input.js': { init_input: async () => initOrder.push('init_input') },
        '../kiri/app/init/sync.js': { init_sync: async () => initOrder.push('init_sync') },
        '../kiri/app/init/build.js': { surfaces: { build: () => initOrder.push('surfaces.build') } },
    }));
    await module.evaluate();
    await waitForAsyncInit();

    return {
        vmGlobal,
        mockApi,
        domStatsTrap,
        documentStub,
        elements,
        classElements,
        emittedEvents,
        loggedMessages,
        initOrder,
        locationCalls,
    };
}

const unhandledRejections = [];
const onUnhandled = reason => unhandledRejections.push(reason);
process.on('unhandledRejection', onUnhandled);

try {
    // Case 1: navigator.serviceWorker is undefined (non-HTTPS or restricted context)
    const noSw = await loadKiriModule({ navigatorObj: {} });
    assert.equal(unhandledRejections.length, 0, 'startup must not throw when serviceWorker is undefined');
    assert.ok(noSw.loggedMessages.includes('kiri | boot ctrl | false'));
    assert.equal(noSw.vmGlobal.kiri.api, noSw.mockApi);
    assert.equal(noSw.vmGlobal.$, noSw.mockApi.web.$, 'self.$ binds to api.web.$');
    assert.deepEqual(noSw.initOrder, [
        'client.start',
        'init_lang',
        'surfaces.build',
        'init_input',
        'init_sync',
    ]);
    const noSwLoadDone = noSw.emittedEvents.find(([name]) => name === 'load-done');
    assert.ok(noSwLoadDone, 'load-done emitted without serviceWorker');
    assert.equal(noSwLoadDone[1], noSw.mockApi.stats, 'load-done emits api.stats');
    assert.notEqual(noSwLoadDone[1], noSw.domStatsTrap, 'load-done must not emit bare DOM #stats element');
    assert.ok(noSw.emittedEvents.some(([name]) => name === 'resize'));
    assert.equal(noSw.classElements['app-hide'][0].classList.contains('hide'), true);
    noSw.elements.install.onclick();
    assert.deepEqual(noSw.locationCalls, ['replace:/boot']);

    // Case 2: navigator.serviceWorker.controller defined (non-electron browser)
    const controllerMessages = [];
    const controller = {
        postMessage(message) {
            controllerMessages.push(message);
        },
    };
    const withSw = await loadKiriModule({ navigatorObj: { serviceWorker: { controller } } });
    assert.equal(unhandledRejections.length, 0);
    assert.ok(withSw.loggedMessages.includes('kiri | boot ctrl | true'));
    const withSwLoadDone = withSw.emittedEvents.find(([name]) => name === 'load-done');
    assert.ok(withSwLoadDone);
    assert.equal(withSwLoadDone[1], withSw.mockApi.stats);
    assert.equal(withSw.elements.install.classList.contains('hide'), true);
    assert.equal(withSw.elements.uninstall.classList.contains('hide'), false);
    withSw.elements.uninstall.onclick();
    assert.equal(controllerMessages.length, 1);
    assert.equal(controllerMessages[0].clear, true);
    assert.equal(controllerMessages[0].disable, true);
    assert.deepEqual(withSw.locationCalls, ['reload']);

    // Case 3: electron === true takes precedence even when serviceWorker.controller exists
    const electronRun = await loadKiriModule({
        navigatorObj: { serviceWorker: { controller } },
        electron: true,
        camAnim: true,
    });
    assert.equal(electronRun.elements.install.classList.contains('hide'), true);
    assert.equal(electronRun.elements['app-quit'].classList.contains('hide'), false);
    assert.equal(electronRun.elements.uninstall.classList.contains('hide'), true);
    assert.equal(electronRun.classElements['el-app-hide'][0].classList.contains('hide'), true);
    assert.equal(electronRun.documentStub.documentElement.classList.contains('cam-anim-view'), true);
    assert.equal(electronRun.documentStub.title, 'KM Animation');

    // Case 4: deferred readyState waits for onreadystatechange and executes queued kiri.load callbacks
    const deferred = await loadKiriModule({ navigatorObj: {}, initialReadyState: 'loading' });
    assert.equal(deferred.emittedEvents.length, 0, 'checkReady waits until document.readyState is complete');
    let queuedApi = null;
    deferred.vmGlobal.kiri.load(apiArg => {
        queuedApi = apiArg;
    }, 'queued-mod');
    deferred.documentStub.readyState = 'complete';
    await deferred.documentStub.onreadystatechange();
    await waitForAsyncInit();
    assert.equal(queuedApi, deferred.mockApi, 'queued kiri.load callback receives kiri.api');
    const deferredLoadDone = deferred.emittedEvents.find(([name]) => name === 'load-done');
    assert.ok(deferredLoadDone);
    assert.equal(deferredLoadDone[1], deferred.mockApi.stats);
    assert.equal(unhandledRejections.length, 0);
} finally {
    process.off('unhandledRejection', onUnhandled);
}

console.log('run-startup-sw-guard: PASS');
