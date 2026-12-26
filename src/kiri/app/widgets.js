/** Copyright Stewart Allen <sa@grid.space> -- All Rights Reserved */

import { $ } from '../../moto/webui.js';
import { api } from '../app/api.js';
import { load } from '../../load/file.js';
import { Widget, newWidget } from '../app/widget.js';

let WIDGETS = [];

function map() {
    let map = {};
    for (let widget of WIDGETS) {
        map[widget.id] = widget;
    }
    return map;
}

function annotate(id) {
    let w = WIDGETS.filter(w => w.id === id)[0];
    if (!w) {
        console.trace(`annotate missing widget ${id}`);
        return {};
    }
    return (w.anno = w.anno || {});
}

/** TODO really should be on widget, not widgets */
function rename(sel) {
    let widgets = sel ? [ sel ] : api.selection.widgets(true);
    if (widgets.length !== 1) {
        return;
    }
    let widget = widgets[0];
    api.uc.prompt("new widget name", widget.meta.file || "no name").then(newname => {
        if (newname) {
            widget.meta.file = newname;
            api.platform.changed();
            api.space.save(true);
        }
    });
}

function replace(vertices, sel) {
    let widgets = sel ? [sel] : api.selection.widgets(true);
    if (!widgets.length) {
        return;
    }
    function onload(vertices) {
        for (let w of widgets) {
            let track = Object.clone(w.track);
            let { scale } = track;
            let roto = w.roto.slice();
            // Clone vertices per widget so matrix/scale transforms do not alias across widgets
            w.loadVertices(vertices.slice());
            for (let m of roto) {
                w.mesh.geometry.applyMatrix4(m.clone());
            }
            // Reset scale before re-applying so existing scale is not squared (e.g. 2x -> 4x)
            w.track.scale = { x: 1, y: 1, z: 1 };
            w._scale(scale.x, scale.y, scale.z);
            w.center(false);
        }
        api.platform.update();
        api.platform.update_bounds();
        api.selection.update_info();
        api.space.auto_save();
        api.space.update();
    }
    if (vertices) {
        onload(vertices);
    } else {
        // Use a dedicated one-shot input so global #load-file.onchange is never hijacked
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = $('load-file')?.accept || '';
        input.onchange = function(event) {
            const file = event.target.files?.[0];
            if (!file) {
                return;
            }
            load(file)
                .then(data => onload(data[0].mesh))
                .catch(error => console.log({error}));
        };
        input.click();
    }
}

function meshes() {
    let out = [];
    widgets.each(widget => {
        if (!api.feature.hoverAdds) {
            out.push(widget.mesh);
        }
        out.appendAll(widget.adds.filter(m=>m.visible));
    });
    return out;
}

function setOpacity(value) {
    api.widgets.each(w => w.setOpacity(value));
    api.space.update();
}

function setIndexed(value) {
    api.widgets.each(w => w.setIndexed(value));
}

function setAxisIndex(value) {
    api.widgets.each(w => w.setAxisIndex(value));
}

// extend API (api.widgets)
export const widgets = {
    load:       Widget.loadFromCatalog,
    new:        newWidget,
    map,
    meshes,
    rename,
    replace,
    opacity(o)    { setOpacity(o); console.trace('opacity() deprecated') },
    annotate,
    setAxisIndex,
    setColor(c,s) { api.widgets.each(widget => widget.setColor(c,undefined,s) )},
    setIndexed,
    setOpacity,
    all()         { return WIDGETS.slice() },
    add(w)        { return WIDGETS.push(w) },
    remove(w)     { return WIDGETS.remove(w) },
    filter(fn)    { return WIDGETS = WIDGETS.filter(fn) },
    count()       { return WIDGETS.length },
    each(fn)      { WIDGETS.slice().forEach(widget => fn(widget)) },
    for(fn)       { widgets.each(fn) },
    forid(id)     { return WIDGETS.filter(w => w.id === id)[0] }
};
