/** Copyright Stewart Allen <sa@grid.space> -- All Rights Reserved */

import { api } from '../../../app/api.js';
import { clearPops, hoverStart } from './init-ui.js';
import { showZTop, showZBottom, updateStock } from './cl-stock.js';

let alert;
let plane;
let ondone;
let lastY;

export function zPlaneStart(which, onselect) {
    plane = which;
    ondone = onselect;
    // Clear stale lastY from any prior pick before attaching hover handlers
    lastY = undefined;
    hoverStart(onHover, onHoverUp);
    alert = api.show.alert("[esc] cancels z plane selection", 1000);
}

export function zPlaneDone() {
    api.hide.alert(alert);
    updateStock();
    alert = undefined;
    lastY = undefined;
}

export function zPlaneSelecting() {
    return alert ? true : false;
}

function onHover(data) {
    const { int, point } = data;
    if (!int) return;
    if (plane === 'top') showZTop(lastY = point.y); else
    if (plane === 'bottom') showZBottom(lastY = point.y);
}

function onHoverUp(int) {
    if (!int) return;
    // Prefer the click intersection Y so clicks without prior hover never write NaN or stale lastY
    const y = int.point?.y ?? lastY;
    if (y === undefined) return;
    ondone(y);
    clearPops();
}
