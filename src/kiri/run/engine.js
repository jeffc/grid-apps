/** Copyright Stewart Allen <sa@grid.space> -- All Rights Reserved */

import '../../add/array.js';
import '../../add/class.js';
import '../../add/three.js';
import { api } from '../app/api.js';
import { conf } from '../app/conf/defaults.js';
import { client } from '../app/workers.js';
import { load } from '../../load/file.js';
import { LASER } from '../mode/laser/init-work.js';
import { newWidget } from '../app/widget.js';

class Engine {
    constructor({ workURL, poolURL } = {}) {
        this.widget = newWidget();
        this.settings = {
            mode: "FDM",
            controller: {},
            render: false,
            filter: { FDM: "internal" },
            device: structuredClone(conf.defaults.fdm.d), // isolated copy of device profile
            process: structuredClone(conf.defaults.fdm.p), // isolated copy of slicing settings
            widget: { [this.widget.id]: {} },
            time: Date.now()
        };
        this.listener = () => { };
        try {
            client.setWorkPath(workURL);
            client.setPoolPath(poolURL);
            client.restart();
            client.pool.start();
        } catch (error) {
            console.log({ error });
        }
    }

    load(url) {
        return new Promise((accept, reject) => {
            try {
                new load.STL().load(url, vertices => {
                    this.listener({ loaded: url, vertices });
                    this.widget.loadVertices(vertices).center();
                    this.setTopOffset(0);
                    accept(this);
                });
            } catch (error) {
                reject(error);
            }
        });
    }

    clear() {
        api.platform.clear();
    }

    workspace() {
        return api.settings.export({ engine: this.settings });
    }

    parse(data) {
        return new Promise((accept, reject) => {
            try {
                let vertices = new load.STL().parse(data);
                this.listener({ parsed: data, vertices });
                this.widget.loadVertices(vertices).center();
                accept(this);
            } catch (error) {
                reject(error);
            }
        });
    }

    setThreading(bool) {
        console.log('setThreading() deprecated');
        return this;
    }

    setListener(listener) {
        this.listener = listener;
        return this;
    }

    setRender(bool) {
        this.settings.render = bool;
        return this;
    }

    /**
     * Sets the mode of the engine. Valid modes are:
     * @param {"FDM"|"CAM"|"LASER"|"SLA"} mode - the mode to set
     * @returns {Engine} this
     */
    setMode(mode) {
        let upper = mode.toUpperCase();
        let lmode = mode.toLowerCase();
        let sameMode = upper === this.settings.mode;
        // Preserve caller-configured controller, render, and filter settings
        this.settings.mode = upper;
        if (!this.settings.filter[upper]) {
            this.settings.filter[upper] = "internal";
        }
        // Only swap in fresh cloned defaults when actually changing modes
        if (!sameMode) {
            this.settings.device = structuredClone(conf.defaults[lmode].d);
            this.settings.process = structuredClone(conf.defaults[lmode].p);
        }
        return this;
    }

    setDevice(device) {
        Object.assign(this.settings.device, device);
        return this;
    }

    setProcess(process) {
        Object.assign(this.settings.process, process);
        return this;
    }

    setController(controller) {
        let ctrl = this.settings.controller;
        Object.assign(ctrl, controller);
        if (ctrl.threaded) {
            client.pool.start();
        } else {
            client.pool.stop();
        }
        return this;
    }

    setTools(tools) {
        this.settings.tools = tools;
        return this;
    }

    setStock(stock) {
        let { settings } = this;
        let { process } = settings;
        settings.stock = stock;
        process.camStockX = stock.x;
        process.camStockY = stock.y;
        process.camStockZ = stock.z;
        settings.stock.center = {
            x: stock.x / 2,
            y: stock.y / 2,
            z: stock.z / 2
        };
        return this;
    }

    setTopOffset(offset = 0) {
        this.topOffset = offset;
        let wbb = this.widget.getBoundingBox();
        this.widget.setTopZ(wbb.max.z - offset);
        return this;
    }

    setOrigin(x, y, z) {
        this.origin = { x, y, z };
        this.settings.origin = this.origin;
        return this;
    }

    moveTo(x, y, z) {
        this.widget.move(x, y, z, true);
        return this;
    }

    move(x, y, z) {
        this.widget.move(x, y, z);
        return this;
    }

    scale(x, y, z) {
        this.widget.scale(x, y, z);
        return this;
    }

    rotate(x, y, z) {
        this.widget.rotate(x, y, z);
        return this;
    }

    slice() {
        return new Promise((accept, reject) => {
            let failed = false;
            client.clear();
            client.sync([this.widget]);
            client.rotate(this.settings);
            client.slicePre(this.settings, () => {});
            client.slice(this.settings, this.widget, msg => {
                this.listener({ slice: msg });
                if (msg.error) {
                    failed = true;
                    reject(msg.error);
                    return;
                }
                if (msg.done && !failed) {
                    // Wait for slicePost to finish before resolving so prepare() never races it
                    client.slicePost(this.settings, () => {
                        accept(this);
                    });
                }
            });
        });
    }

    prepare() {
        return new Promise((accept, reject) => {
            client.prepare(this.settings, update => {
                this.listener({ prepare: { update } });
            }, done => {
                if (done && done.error) {
                    return reject(done.error);
                }
                this.listener({ prepare: { done: true } });
                accept(this);
            });
        });
    }

    export() {
        return new Promise((accept, reject) => {
            let output = [];
            client.export(this.settings, segment => {
                if (typeof segment === 'string') {
                    this.listener({ export: { segment } });
                    output.push(segment);
                }
            }, (done, error) => {
                if (error) {
                    return reject(error);
                }
                this.listener({ export: { done } });
                // 2D modes return raw layer arrays via done so the browser modal can export SVG/DXF/OBJ/G-code
                if (!output.length && Array.isArray(done)) {
                    return accept(LASER.exportGCode(this.settings, done));
                }
                accept(output.join('\r\n'));
            });
        });
    }
}

export function newEngine() {
    return new Engine(...arguments);
}

export { Engine };
