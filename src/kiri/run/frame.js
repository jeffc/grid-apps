/** Copyright Stewart Allen <sa@grid.space> -- All Rights Reserved */

(function() {
    let KIRI = self.kiri = self.kiri || {};
    let frame, cwin, onevent = {}, exportQueue = [], targetOrigin;

    function $(id) { return document.getElementById(id) }

    function resolveTargetOrigin(fo, target) {
        if (target) return target;
        try {
            if (fo && fo.src) {
                let origin = new URL(fo.src, window.location.href).origin;
                if (origin && origin !== 'null') return origin;
            }
        } catch (e) {
            // Fall back to wildcard if iframe src is unset or unparseable
        }
        return '*';
    }

    function setFrame(fo, target) {
        frame = fo;
        cwin = fo ? fo.contentWindow : null;
        targetOrigin = resolveTargetOrigin(fo, target);
    }

    function send(msg) {
        if (!cwin) return;
        cwin.postMessage(msg, targetOrigin || '*');
    }

    function recv(msg) {
        let { data } = msg;
        if (!data || typeof data !== 'object') return;
        if (data.event === 'export.done' && exportQueue.length) {
            let cb = exportQueue.shift();
            cb(data.data, data.event);
        }
        let efn = onevent[data.event];
        if (efn) {
            efn(data.data, data.event);
        }
        if (API.onmessage) {
            API.onmessage(data, msg);
        }
    }

    function onMessage(msg) {
        let { origin, source, data } = msg;
        // Compare Window references directly to avoid TypeError on null or SecurityError cross-origin
        if (!cwin || source !== cwin) return;
        if (targetOrigin && targetOrigin !== '*' && origin !== targetOrigin) return;
        if (!data || typeof data !== 'object') return;
        console.log({ msg });
        recv(msg);
    }

    let API = KIRI.frame = {
        setFrame: (io, target) => {
            let type = typeof(io);
            switch (type) {
                case 'string': setFrame($(io), target); break;
                case 'object': setFrame(io, target); break;
                default: throw `invalid frame type ${type}`;
            }
            window.removeEventListener('message', onMessage);
            window.addEventListener('message', onMessage);
        },

        connect: (origin) => {
            send({ connect: origin || window.location.origin });
        },

        send,

        load: (load) => { send({ load }) },

        clear: () => { send({ clear: true }) },

        parse: (data, type) => { send({ parse: data, type }) },

        get: (scope) => { send({ get: scope }) },

        set: (scope, data) => { send({ set: scope, data })},

        setMode: (mode) => { send({ mode }) },

        setDevice: (device) => { send({ device })},

        setProcess: (process) => { send({ process })},

        setFeatures: (features) => { send({ features })},

        setController: (controller) => { send({ controller })},

        slice: () => { send({ function: "slice", callback: true }) },

        prepare: () => { send({ function: "prepare", callback: true }) },

        export: (cb) => {
            if (typeof cb === 'function') {
                exportQueue.push(cb);
            }
            send({ function: "export", callback: Boolean(cb) });
        },

        onmessage: () => { },

        progress: (progress, message) => { send({ progress, message }) },

        alert: (alert, time) => { send({ alert, time }) },

        emit: (emit, message) => { send({ emit, message }) },

        onevent: (event, fn) => {
            onevent[event] = fn;
            send({ event });
        }
    };

    API.on = API.onevent;
})();
