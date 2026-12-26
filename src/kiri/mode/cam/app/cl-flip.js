/** Copyright Stewart Allen <sa@grid.space> -- All Rights Reserved */

import { api } from '../../../app/api.js';
import { env, opAdd, opRender } from './init-ui.js';
import { CAM } from './dispatch.js';
import { clearTabs, restoreTabs } from './cl-tab.js';
import { updateStock } from './cl-stock.js';

function toQuaternion(rot) {
    if (Array.isArray(rot)) {
        const [x = 0, y = 0, z = 0, w = 1] = rot;
        return new THREE.Quaternion(x, y, z, w);
    }
    if (rot && typeof rot === 'object') {
        const x = rot.x ?? rot._x ?? 0;
        const y = rot.y ?? rot._y ?? 0;
        const z = rot.z ?? rot._z ?? 0;
        const w = rot.w ?? rot._w ?? 1;
        return new THREE.Quaternion(x, y, z, w);
    }
    return new THREE.Quaternion();
}

export function opFlip() {
    let axis = env.poppedRec.axis;
    // Only X and Y are valid part-flip axes; reject legacy regaxis values like '-' or '='.
    if (axis !== 'X' && axis !== 'Y') {
        return;
    }
    api.view.set_arrange();
    let widgets = api.widgets.all();
    let { process, stock } = env.current;
    let { ops, op2 } = process;
    // add flip singleton to b-side
    let add2 = op2.length === 0;
    env.flipping = true;
    process.camZAnchor = {
        top: "bottom",
        bottom: "top",
        middle: "middle"
    }[process.camZAnchor];
    // flip tabs
    for (let widget of widgets) {
        let anno = api.widgets.annotate(widget.id).tab || [];
        let wbm = widget.getBoundingBox().max.z;
        for (let tab of anno) {
            let box = widget.tabs?.[tab.id]?.box;
            let bpo = box?.position;
            let flz = wbm - (bpo ? bpo.z : tab.pos.z);
            if (axis === 'X') {
                tab.pos.y = -tab.pos.y;
                if (bpo) bpo.y = -bpo.y;
            }
            if (axis === 'Y') {
                tab.pos.x = -tab.pos.x;
                if (bpo) bpo.x = -bpo.x;
            }
            tab.pos.z = flz;
            if (bpo) bpo.z = flz;
            let qat = toQuaternion(tab.rot);
            let eul = new THREE.Euler().setFromQuaternion(qat);
            eul.z = axis === 'Y' ? Math.PI - eul.z : -eul.z;
            tab.rot = new THREE.Quaternion().setFromEuler(eul);
        }
        clearTabs(widget, true);
        restoreTabs([widget]);
    }
    // Rotate every flipped widget (not just selected ones) while avoiding double-rotating groups.
    let rotated = new Set();
    let rx = axis === 'X' ? Math.PI : 0;
    let ry = axis === 'Y' ? Math.PI : 0;
    for (let widget of widgets) {
        if (rotated.has(widget)) {
            continue;
        }
        widget.rotate(rx, ry, 0);
        for (let member of widget.group ?? [widget]) {
            rotated.add(member);
        }
    }
    api.selection.update_bounds();
    api.platform.update_bounds();
    api.event.emit('selection.rotate', { x: rx, y: ry, z: 0 });
    api.space.auto_save();
    api.selection.update_info();
    api.space.update();
    // clear traces cache
    CAM.traces_clear();
    api.client.clear();
    env.flipping = false;
    process.ops = op2;
    process.op2 = ops;
    // flip camZBottom
    if (env.poppedRec.invert && process.camZBottom !== 0) {
        process.camZBottom = stock.z - process.camZBottom;
        updateStock();
    }
    // Sync UI controls (including swapped camZAnchor) on every flip.
    api.util.rec2ui(process);
    // Keep flip operations in sync across both the active and opposite op lists.
    for (let list of [process.ops, process.op2]) {
        for (let op of list) {
            if (op.type === 'flip') {
                op.axis = env.poppedRec.axis;
                op.invert = env.poppedRec.invert;
            }
        }
    }
    if (add2) {
        opAdd(env.poppedRec);
    } else {
        opRender();
    }
}
