/** Copyright Stewart Allen <sa@grid.space> -- All Rights Reserved */

// Lazily access api to avoid circular dependency at module load time
let _api;

function getAPI() {
    if (!_api) {
        _api = self.kiri_api;
    }
    return _api;
}

function localGet(key) {
    const api = getAPI();
    let sloc = api.conf.get().local;
    // Use nullish coalescing so stored falsy values (false, 0, '') do not fall through to sdb
    return sloc[key] ?? api.sdb[key];
}

function localSet(key, val) {
    const api = getAPI();
    let sloc = api.conf.get().local;
    sloc[key] = api.sdb[key] = val;
    return val;
}

function localRemove(key) {
    const api = getAPI();
    let sloc = api.conf.get().local;
    api.sdb.removeItem(key);
    return delete sloc[key];
}

// Default to false so 1-argument callers (e.g. cam.anim.xfer.test, model.wireframe, model.edges)
// stay false when unset; callers wanting true when unset pass it explicitly.
function localGetBoolean(key, def = false) {
    let val = localGet(key);
    // Avoid `|| val === def`, which forced saved `false` values back to `true` when def === false
    if (val === undefined || val === null) {
        return def;
    }
    return val === true || val === 'true';
}

export const local = {
    get: (key) => localGet(key),
    getItem: (key) => localGet(key),
    getInt: (key) => parseInt(localGet(key)),
    getFloat: (key) => {
        const val = localGet(key);
        if (val === undefined || val === null) return null;
        const parsed = parseFloat(val);
        return isNaN(parsed) ? null : parsed;
    },
    getBoolean: localGetBoolean,
    toggle: (key, val, def) => {
        return localSet(key, val ?? !localGetBoolean(key, def));
    },
    put: (key, val) => localSet(key, val),
    set: (key, val) => localSet(key, val),
    setItem: (key, val) => localSet(key, val),
    removeItem: (key) => localRemove(key)
};
