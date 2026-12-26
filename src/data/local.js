/** Copyright Stewart Allen <sa@grid.space> -- All Rights Reserved */

class Local {
    __data__ = {};
    __mem__ = true;

    getItem(key) {
        return this[key];
    }

    setItem(key, val) {
        this.__data__[key] = val;
        this[key] = val;
    }

    removeItem(key) {
        delete this.__data__[key];
        delete this[key];
    }

    clear() {
        // Remove mirrored own properties while preserving class fields and prototype methods
        for (const key of Object.keys(this.__data__)) {
            delete this[key];
        }
        this.__data__ = {};
    }
}

let setLocal;

try {
    if (typeof window === 'undefined') {
        setLocal = new Local();
    } else {
        // deprecate 'Local' at some point
        setLocal = self.localStorage;
    }
    let testkey = '__test';
    setLocal.setItem(testkey, 1);
    setLocal.getItem(testkey);
    setLocal.removeItem(testkey);
} catch (e) {
    setLocal = new Local();
    let msg = "localStorage disabled: application may not function properly";
    // alert(msg);
}

export const local = setLocal;
