/** Copyright Stewart Allen <sa@grid.space> -- All Rights Reserved */

import { base } from '../../../geo/base.js';
import { Packer } from '../../app/pack.js';
import { newBounds } from '../../../geo/bounds.js';
import { newPoint } from '../../../geo/point.js';
import { newPrint } from '../../core/print.js';
import { polygons as POLY } from '../../../geo/polygons.js';
import { render } from '../../core/render.js';
import { slicer } from '../../../geo/slicer.js';
import { newSlice } from '../../core/slice.js';
import { newPolygon } from '../../../geo/polygon.js';
import { encode as encodeOBJ } from '../../../load/obj.js';

export const TYPE = {
    LASER: 0,
    DRAG: 1,
    WJET: 2,
    WEDM: 3
};

export const FUNC = {};

function init(worker) {
    // console.log({ LASER_INIT: worker });
}

function polyLabel(poly, label) {
    console.log('label', label);
}

function sliceEmitObjects(print, slice, groups, opt = { }) {
    let process = print.settings.process,
        { ctOutMark, ctOutStack, ctOutGroup, ctOutShaper, outputLaserLabel } = process,
        grouped = ctOutMark || ctOutGroup,
        label = false && outputLaserLabel,
        simple = opt.simple || false,
        emit = { in: [], out: [], mark: [] },
        lastEmit = opt.lastEmit,
        zcolor = print.settings.process.ctOutZColor;

    function polyOut(poly, group, type, indexed) {
        if (!poly) {
            return;
        }
        if (Array.isArray(poly)) {
            poly.forEach((pi, index) => {
                polyOut(pi, group, type, indexed ? index : undefined);
            });
        } else {
            let pathOpt = zcolor ? {extrude: slice.z, rate: slice.z} : {extrude: 1, rate: 1};
            if (type === "mark") {
                pathOpt.rate = 0.001;
                pathOpt.extrude = 2;
            } else if (label && type === "out") {
                let lbl = indexed !== undefined ? `${slice.index}-${indexed}` : `${slice.index}`;
                polyLabel(poly, lbl);
            }
            if (simple) {
                pathOpt.simple = true;
            }
            if (poly.open) {
                pathOpt.open = true;
            }
            emit[type].push(poly);
            print.PPP(poly, group, pathOpt);
            // when stacking (top down widget slices), if the last layer is fully contained
            // by the current layer, then it is "marked" onto the current layer in a different color
            if (ctOutMark && type === "out" && lastEmit) {
                for (let out of lastEmit.out) {
                    if (out.isInside(poly)) {
                        polyOut(out.clone().setZ(poly.getZ()), group, "mark");
                    }
                }
            }
        }
    }

    if (grouped) {
        let group = [];
        let outer = opt.offset || slice.offset;
        let inner = outer.map(poly => poly.inner || []).flat();
        // preserve slice thickness in group
        group.thick = slice.thick;
        // cut inside before outside
        polyOut(inner, group, "in", outer.length > 1);
        polyOut(outer, group, "out", outer.length > 1);
        groups.push(group);
    } else {
        for (let top of opt.offset || slice.offset) {
            let group = [];
            group.thick = slice.thick;
            polyOut(top.inner || [], group, "in");
            polyOut([ top ], group, "out");
            groups.push(group);
        }
    }

    return emit;
};

/**
 * DRIVER SLICE CONTRACT
 *
 * @param {Object} settings
 * @param {Widget} Widget
 * @param {Function} onupdate (called with % complete and optional message)
 * @param {Function} ondone (called when complete with an array of Slice objects)
 */
function laser_slice(settings, widget, onupdate, ondone) {
    let proc = settings.process;
    let offset = proc.ctSliceKerf || 0;
    let color = settings.controller.dark ? 0xbbbbbb : 0;

    if (proc.ctSliceHeight < 0) {
        return ondone("invalid slice height");
    }

    let { ctSliceSingle, ctSliceHeight, ctSliceHeightMin, ctOmitInner, ctOutStack } = proc;
    // Gate ctOutStack on LASER mode so DRAG/WEDM ignore stale 3D stack flags when applying ctOutFilter.
    ctOutStack = ctOutStack && settings.mode === 'LASER';
    let bounds = widget.getBoundingBox();
    let points = widget.getPoints();
    let indices = [];

    slicer.slice(points, {
        strict: true,
        zMin: bounds.min.z,
        zMax: bounds.max.z,
        zGen(zopt) {
            let { zMin, zMax, zIndexes } = zopt;
            if (ctSliceSingle) {
                indices = [ ctSliceHeight ];
            } else if (ctSliceHeight) {
                for (let z = zMin + ctSliceHeight / 2; z < zMax; z += ctSliceHeight) {
                    indices.push(z);
                }
                indices;
            } else {
                for (let i = 1; i < zIndexes.length; i++) {
                    indices.push((zIndexes[i-1] + zIndexes[i]) / 2);
                }
                // discard layers too
                if (ctSliceHeightMin) {
                    let last;
                    indices = indices.filter(v => {
                        let ok = true;
                        if (last !== undefined && Math.abs(v - last) < ctSliceHeightMin) {
                            ok = false;
                        } else {
                            last = v;
                        }
                        return ok;
                    });
                }
            }
            // Round indices to 3 decimals to match slicer.slice() (v.round(3)) so indexOf(z) succeeds
            indices = indices.map(v => typeof v === 'number' ? v.round(3) : v);
            return indices;
        },
        onupdate(v) {
            onupdate(v);
        }
    }).then(output => {
        // ensure slice order is high Z to low Z for stacking
        widget.slices = output.slices.map(data => {
            let { z, lines, groups } = data;
            let tops = POLY.nest(groups);
            let { ctOutClean, ctOutFilter, ctOutSmooth } = proc;
            // optional cleaning, smoothing, filtering steps
            // if we're going to re-export an stl
            if (ctOutClean) {
                // Reassign cleaned array and skip open paths so clean() actually takes effect safely
                tops = tops.map(top => top.isOpen() ? top : top.clean(true));
                POLY.setZ(tops, z);
            }
            // running this here vs at output time seems to cause manifold issues ?!?
            // if (ctOutSmooth) {
            //     console.log({ ctOutSmooth });
            //     tops = POLY.offset(tops, ctOutSmooth);
            //     tops = POLY.offset(tops, -ctOutSmooth);
            //     POLY.setZ(tops, z);
            // }
            // Only apply ctOutFilter when 3D stack mode exposes the filter control in the UI
            if (ctOutStack && ctOutFilter) {
                tops = tops.filter(top => top.area() > ctOutFilter);
            }
            // for WireEDM, we commonly omit inner polys because we can't
            // navigate to cut them separately unlike laser, water, drag
            if (ctOmitInner) {
                tops.forEach(top => delete top.inner);
            }
            let slice = newSlice(z).addTops(tops);
            slice.index = indices.indexOf(z);
            // Populate layer thickness so {thick} macros and SVG h attributes receive finite numbers
            if (ctSliceHeight) {
                slice.thick = ctSliceHeight;
            } else if (slice.index > 0) {
                slice.thick = (z - indices[slice.index - 1]).round(3);
            } else if (indices.length > 1) {
                slice.thick = (indices[1] - z).round(3);
            } else {
                slice.thick = bounds.max.z - bounds.min.z;
            }
            // create top offsets (even if 0)
            let offsets = slice.offset = offset ?
                POLY.offset(tops, offset, {z: slice.z, miter: 2 / offset}) : tops;
            slice.output().setLayer("object", { line: 0x888800 }).addPolys(tops);
            slice.output().setLayer("cut", { line: color }).addPolys(offsets);
            return slice;
        }).sort((a,b) => b.z - a.z);
        ondone();
    });
};

/**
 * DRIVER PRINT CONTRACT
 *
 * @param {Object} print state object
 * @param {Function} update incremental callback
 */
async function laser_prepare(widgets, settings, update) {
    let worker = self.kiri_worker.current,
        device = settings.device,
        process = settings.process,
        print = worker.print = newPrint(settings, widgets),
        isWire = worker.mode === 'WEDM',
        isKnife = worker.mode === 'DRAG',
        isLaser = worker.mode === 'LASER',
        output = print.output = [],
        totalSlices = 0,
        slices = 0,
        maxZ = 0,
        { bedWidth, bedDepth } = device,
        { ctOutLayer, ctOutTileSpacing, ctSliceSingle } = process,
        { ctOriginCenter, ctOriginBounds } = process,
        { ctOriginOffX, ctOriginOffY } = process,
        { ctOutStack, ctOutMerged, ctOutKnifeTip, ctOutShaper } = process,
        { generateDragKnifePath } = FUNC;

    ctOutStack = ctOutStack && isLaser;
    print.widgets = widgets;

    // shim to adapt older code -- should be refactored
    // let pppo = [];
    let pppg = [];
    let tile = [];
    let tiles = [];
    print.PPP = function(poly, group, options) {
        if (!pppg.contains(group)){
            pppg.push(group);
            tiles.push(tile = []);
            tile.num = tiles.length;
        }
        // pppo.push({ poly, group, options });
        tile.push({ poly, group, options });
    };

    // filter ignored widgets
    widgets = widgets.filter(w => !w.track.ignore && !w.meta.disabled);

    // find max layers (for updates) and Z (for shaper)
    for (let widget of widgets) {
        totalSlices += widget.slices.length;
        maxZ = Math.max(maxZ, widget.bounds.max.z);
    }

    // emit objects from each slice into output array
    let layers = [];
    for (let widget of widgets) {
        if (ctOutStack) {
            // 3d stack output, no merging or layout
            for (let slice of widget.slices) {
                let group = [];
                let polys = [];
                for (let poly of slice.offset) {
                    if (poly.inner) {
                        polys.push(...poly.inner);
                    }
                    polys.push(poly);
                }
                for (let poly of polys) {
                    print.PPP(poly, group, {
                        extrude: 1,
                        rate: 1,
                    });
                }
            }
        } else if (ctOutMerged) {
            // slice stack merging, no layout
            // there are no inner vs outer polys
            // merged polys "increase" their color / weight
            let merged = [];
            for (let slice of widget.slices) {
                let polys = [];
                slice.offset.clone(true).forEach(p => p.flattenTo(polys));
                for (let poly of polys) {
                    let match = false;
                    for (let i=0; i<merged.length; i++) {
                        let mp = merged[i];
                        if (poly.isEquivalent(mp)) {
                            // increase weight
                            match = true;
                            mp.depth++;
                        }
                    }
                    if (!match) {
                        poly.depth = 1;
                        merged.push(poly);
                    }
                }
                update((slices++ / totalSlices) * 0.5, "prepare");
            }
            let gather = [];
            for (let poly of merged) {
                if (isKnife) {
                    poly = generateDragKnifePath(poly, ctOutKnifeTip);
                    // addKnifeRadii(poly, ctOutKnifeTip);
                }
                print.PPP(poly, gather, {
                    extrude: poly.depth,
                    rate: poly.depth * 10,
                    simple: isKnife
                })
            }
            layers.push(gather);
        } else {
            // output a layer for each slice without mutating slice.offset in DRAG mode
            // Flatten inner contours before their enclosing outer contours so holes cut first
            function flattenInnerFirst(list, out = []) {
                for (let poly of list || []) {
                    if (poly.inner) {
                        flattenInnerFirst(poly.inner, out);
                    }
                    out.push(poly);
                }
                return out;
            }
            let lastEmit;
            // Avoid shadowing outer numeric `slices` progress counter (which caused NaN updates)
            let sliceList = ctOutStack ? widget.slices.reverse() : widget.slices;
            let wpos = widget.track?.pos;
            let hasWPos = wpos && (wpos.x || wpos.y);
            for (let slice of sliceList) {
                let offset;
                if (isKnife) {
                    // Deep clone so points (and any inner holes) stay isolated even when knife tip offset is 0
                    offset = flattenInnerFirst(slice.offset).map(poly => {
                        let copy = poly.clone(true);
                        if (hasWPos) {
                            copy.move({ x: wpos.x, y: wpos.y });
                        }
                        return generateDragKnifePath(copy, ctOutKnifeTip);
                    });
                } else if (hasWPos) {
                    // Apply arrange-view translation on a deep clone so slice.offset and inner holes stay intact
                    offset = (slice.offset || []).map(poly => poly.clone(true).move({ x: wpos.x, y: wpos.y }));
                }
                lastEmit = sliceEmitObjects(print, slice, layers, {simple: isKnife, lastEmit, offset});
                update((slices++ / totalSlices) * 0.5, "prepare");
            }
        }
    }

    // detect manual positioning: any widget moved from origin skips auto-layout
    let hasManualPositions = widgets.some(w => w.track?.pos?.x || w.track?.pos?.y);

    // for tile layout packing
    let dw = device.bedWidth / 2,
        dh = device.bedDepth / 2,
        sort = !ctOutLayer,
        spacing = ctOutTileSpacing;

    // compute tile bounds
    for (let tile of tiles) {
        let bounds = newBounds();
        tile.forEach(rec => bounds.merge(rec.poly.bounds));
        tile.w = bounds.width();
        tile.h = bounds.height();
        tile.bounds = bounds;
        if (ctSliceSingle && isKnife) {
            for (let { poly } of tile) {
                poly.setZ(0);
            }
        }
    }

    // pack tiles
    let tp = new Packer(dw, dh, spacing, { invy:isWire, simple: !sort }).pack(tiles, packer => {
        return packer.rescale(1.1, 1.1);
    });

    // reposition tiles into their packed locations (unless 3d stack or manual positions)
    if (!(ctOutStack || ctSliceSingle || hasManualPositions))
    for (let tile of tiles) {
        let { fit, bounds } = tile;
        for (let { poly } of tile) {
            poly.setZ(0);
            poly.move({
                x: fit.x - (tp.max.w / 2) - bounds.minx,
                y: fit.y - (tp.max.h / 2) - bounds.miny,
                z: 0}, true);
        }
        tile.bounds = newBounds();
        for (let { poly } of tile) {
            tile.bounds.merge(poly.bounds);
        }
    }

    // set starting point based on origin type
    let currentPos =
        ctOriginCenter ? newPoint(0,0,0) :
        ctOriginBounds ? newPoint(
            - tp.max.w/2 - (ctOriginOffX || 0),
            - tp.max.h/2 - (ctOriginOffY || 0), 0
        ) :
        newPoint(-dw, -dh, 0);

    // output tiles starting with closest to origin
    let remain = tiles.slice();
    while (remain.length) {
        let closest = ctOutStack ?
            { dist: 0, tile: remain[0] } :
            { dist: Infinity };
        for (let tile of remain) {
            for (let { poly } of tile) {
                for (let p of poly.points) {
                    let pd = currentPos.distTo2D(p);
                    if (pd < closest.dist) {
                        closest.dist = pd;
                        closest.tile = tile;
                    }
                }
            }
        }
        if (!closest.tile) throw "no closest found";
        for (let { poly, group, options } of closest.tile) {
            currentPos = print.polyPrintPath(poly, currentPos, group, options);
            if (!output.contains(group)) {
                output.push(group);
            }
        }
        remain.remove(closest.tile);
    }

    // clone output points to prevent double offsetting during export
    for (let layer of output) {
        for (let rec of layer) {
            rec.point = rec.point.clone();
        }
    }

    return render.path(output, (progress, layer) => {
        if (ctOutShaper) {
            for (let layer of output) {
                for (let out of layer) {
                    out.point.zi = maxZ - out.point.z;
                }
            }
        }
        update(0.5 + progress * 0.5, "render", layer);
    }, { thin: true, z: ctOutStack ? undefined : 0, action: "cut", moves: isKnife });
};

function laser_export(print, online, ondone) {
    ondone(print.output);
}

/**
 *
 */
function exportElements(settings, output, onpre, onpoly, onpost, onpoint, onlayer) {
    // Clone points so repeated exports never double-shift or toggle inversions
    output = output.map(layer => {
        let copy = layer.map(out => ({
            ...out,
            point: out.point.clone ? out.point.clone() : { ...out.point }
        }));
        copy.thick = layer.thick;
        return copy;
    });
    let { process, device } = settings,
        { bedWidth, bedDepth } = device,
        { ctOriginCenter, ctOriginBounds } = process,
        { outputInvertX, outputInvertY } = process,
        { ctOriginOffX, ctOriginOffY } = process,
        { ctOutPower, ctOutSpeed, maxZ } = process,
        last,
        point,
        poly = [],
        off = ctOriginBounds ? {x:ctOriginOffX||0, y:ctOriginOffY||0} : {x:0, y:0},
        // Seed bounds at +/-Infinity so all-positive and all-negative geometry are not pulled to (0,0)
        min = {x: Infinity, y: Infinity},
        max = {x: -Infinity, y: -Infinity},
        size = {w:0, h:0};

    // compute bounds for entire output
    output.forEach(layer => {
        layer.forEach(out => {
            point = out.point;
            if (outputInvertX) point.x = -point.x;
            if (outputInvertY) point.y = -point.y;
            min.x = Math.min(min.x, point.x);
            max.x = Math.max(max.x, point.x);
            min.y = Math.min(min.y, point.y);
            max.y = Math.max(max.y, point.y);
        });
    });
    if (!isFinite(min.x)) {
        min.x = min.y = max.x = max.y = 0;
    }
    size.w = max.x - min.x;
    size.h = max.y - min.y;

    let bounds = newBounds();
    if (ctOriginCenter) {
        // place origin at geometric center of all points
        // regardless of workspace size
        for (let layer of output) {
            for (let out of layer) {
                point = out.point;
                point.x = point.x - min.x - size.w / 2 + off.x;
                point.y = point.y - min.y - size.h / 2 + off.y;
                bounds.update(point);
            }
        }
        max.x = max.x - min.x + off.x;
        max.y = max.y - min.y + off.y;
        min.x = 0;
        min.y = 0;
    } else if (ctOriginBounds) {
        // place origin at min x,y of all points
        for (let layer of output) {
            for (let out of layer) {
                point = out.point;
                point.x = point.x - min.x + off.x;
                point.y = point.y - min.y + off.y;
                bounds.update(point);
            }
        }
        max.x = max.x - min.x + off.x;
        max.y = max.y - min.y + off.y;
        min.x = 0;
        min.y = 0;
    } else {
        // place origin at min x,y taking into account
        // each layer's relative position
        let w = bedWidth;
        let h = bedDepth;
        for (let layer of output) {
            for (let out of layer) {
                point = out.point;
                point.x += w / 2 + off.x;
                point.y += h / 2 + off.y;
                bounds.update(point);
            }
        }
        max.x = w + off.x;
        max.y = h + off.y;
        min.x = 0;
        min.y = 0;
    }

    // Pass computed bounds as an optional 5th argument so exportSVG frames transformed points inside viewBox
    onpre(min, max, ctOutPower, ctOutSpeed, bounds);

    // output each layer with moves between them
    output.forEach((layer, index) => {
        // Seed from layer.thick because sliceEmitObjects stores thickness on the layer array
        let thick = layer.thick ?? 0;
        let color = 0;
        let rawPoly = [];
        let explicitOpen = undefined;
        layer.forEach((out, li) => {
            thick = out.thick ?? thick;
            point = out.point;
            if (onlayer) {
                onlayer(index, point.z, thick, output.length);
            }
            if (out.emit) {
                color = out.emit;
                if (last && poly.length === 0) {
                    rawPoly.push(last);
                    poly.push(onpoint(last));
                }
                if (out.open !== undefined) {
                    explicitOpen = out.open;
                }
                rawPoly.push(point);
                poly.push(onpoint(point));
            } else if (poly.length > 0) {
                let closed = rawPoly.length >= 3 &&
                    Math.abs(rawPoly[0].x - rawPoly[rawPoly.length - 1].x) < 1e-4 &&
                    Math.abs(rawPoly[0].y - rawPoly[rawPoly.length - 1].y) < 1e-4;
                let open = explicitOpen ?? !closed;
                poly.open = open;
                onpoly(poly, color, thick, open);
                poly = [];
                rawPoly = [];
                explicitOpen = undefined;
            }
            last = point;
        });
        if (poly.length > 0) {
            let closed = rawPoly.length >= 3 &&
                Math.abs(rawPoly[0].x - rawPoly[rawPoly.length - 1].x) < 1e-4 &&
                Math.abs(rawPoly[0].y - rawPoly[rawPoly.length - 1].y) < 1e-4;
            let open = explicitOpen ?? !closed;
            poly.open = open;
            onpoly(poly, color, thick, open);
            poly = [];
            rawPoly = [];
            explicitOpen = undefined;
        }
    });

    onpost();
};

function exportOBJ(settings, data) {
    let { ctSliceHeight, ctOutSmooth } = settings.process;
    let polys = [];
    for (let array of data) {
        let poly;
        for (let el of array) {
            let { emit, point } = el;
            if (emit === 0) {
                poly = newPolygon().addObj(point);
                polys.push(poly);
            } else {
                poly.addObj(point);
            }
        }
    }
    if (ctOutSmooth) {
        polys = polys.map(poly => {
            let pump = POLY.offset([ poly ], ctOutSmooth);
            pump = POLY.offset(pump, -ctOutSmooth);
            return POLY.setZ(pump, poly.getZ());
        }).flat().filter(v => v);
    }
    let layers = {};
    let obj = [];
    for (let poly of polys) {
        let z = poly.getZ();
        let layer = layers[z];
        if (!layer) {
            layer = layers[z] = [];
        }
        layer.push(poly);
    }
    for (let rec of Object.entries(layers)) {
        let [ z, polys ] = rec;
        let layer = [];
        polys = POLY.nest(polys);
        for (let poly of polys) {
            let ext = poly.setZ(0).extrude(ctSliceHeight, { zadd: parseFloat(z) });
            layer = layer.concat(ext);
        }
        obj.push({ file:`z-${z}`, varr: layer });
    }
    return encodeOBJ(obj);
}

/**
 *
 */
function exportGCode(settings, data) {
    let lines = [], dx = 0, dy = 0, z = 0, feedrate;
    let dev = settings.device;
    let proc = settings.process;
    let space = dev.gcodeSpace ? ' ' : '';
    let max_power = dev.laserMaxPower || 255;
    let power = max_power;
    let mode = (settings.mode || dev.mode || '').toUpperCase();
    let nonEmpty = arr => Array.isArray(arr) && arr.length > 0 ? arr : null;
    // Select cut macros for the active 2D mode instead of chaining || on truthy empty arrays
    let cut_on, cut_off;
    if (mode === 'DRAG') {
        cut_on = dev.gcodeKnifeDn || [];
        cut_off = dev.gcodeKnifeUp || [];
    } else if (mode === 'WJET') {
        cut_on = dev.gcodeWaterOn || [];
        cut_off = dev.gcodeWaterOff || [];
    } else if (mode === 'LASER') {
        cut_on = dev.gcodeLaserOn || [];
        cut_off = dev.gcodeLaserOff || [];
    } else {
        // Fallback for mode-agnostic callers and WEDM: skip empty arrays so later keys remain reachable
        cut_on = nonEmpty(dev.gcodeLaserOn) || nonEmpty(dev.gcodeWaterOn) || nonEmpty(dev.gcodeKnifeDn) || [];
        cut_off = nonEmpty(dev.gcodeLaserOff) || nonEmpty(dev.gcodeWaterOff) || nonEmpty(dev.gcodeKnifeUp) || [];
    }
    // Derive drag-knife behavior from mode since process.isKnife is never populated
    let isKnife = settings.mode === 'DRAG';
    let knifeDepth = proc.ctOutKnifeDepth;
    let passes = isKnife ? proc.ctOutKnifePasses : 1;
    let polyIndex = 0;

    exportElements(
        settings,
        data,
        function(min, max, pct, speed) {
            let width = (max.x - min.x),
                height = (max.y - min.y);

            dx = min.x;
            dy = min.y;
            feedrate = `${space}F${speed}`;
            power = (max_power * (pct / 100)).toFixed(3);

            (dev.gcodePre || []).forEach(line => {
                // Expand {power} in header macros (e.g., Snapmaker A250T/A350T M3 P{power} S255)
                lines.push(line.replaceAll('{power}', power));
            });
        },
        function(poly, color, thick) {
            if (isKnife) {
                lines.push(`; start new poly id=${polyIndex++} len=${poly.length}`);
            }
            for (let i=1; i<passes + 1; i++) {
                poly.forEach(function(point, index) {
                    if (index === 0) {
                        if (isKnife) {
                            // lift
                            lines.appendAll(['; drag-knife lift', `G0${space}Z5`]);
                        }
                        lines.push(`G0${space}${point}`);
                        if (isKnife) {
                            // drop
                            lines.appendAll(['; drag-knife down', `G0${space}Z${-i * knifeDepth}`]);
                        }
                    } else if (index === 1) {
                        cut_on.forEach(line => {
                            line = line.replace('{power}', power);
                            line = line.replace('{color}', color);
                            line = line.replace('{thick}', thick ?? 0);
                            line = line.replace('{z}', z);
                            lines.push(line);
                        });
                        lines.push(`G1${space}${point}${feedrate}`);
                    } else {
                        lines.push(`G1${space}${point}`);
                    }
                });
                cut_off.forEach(line => {
                    lines.push(line);
                });
            }
            if (isKnife) {
                lines.appendAll([`G0${space}Z5`]);
            }
        },
        function() {
            (dev.gcodePost || []).forEach(line => {
                lines.push(line);
            });
        },
        function(point) {
            z = point.z;
            return `X${(point.x - dx).toFixed(3)}${space}Y${(point.y - dy).toFixed(3)}`;
        },
        function(layer, z, thick, layers) {
            // ununsed
        }
    );

    return lines.join('\n');
};

/**
 *
 */
function exportSVG(settings, data, cut_color) {
    let { process } = settings;
    let isLaser = settings.mode === 'LASER';
    let { ctOutInches, ctOutShaper } = process;
    // Match laser_prepare(): 3D stack output only applies in LASER mode
    let ctOutStack = process.ctOutStack && isLaser;
    let swidth = "0.1mm";
    let zcolor = process.ctOutZColor ? 1 : 0;
    let lines = [], dx = 0, dy = 0, my, z = 0;
    let colors = [
        "black",
        "purple",
        "blue",
        "red",
        "orange",
        "yellow",
        "green",
        "brown",
        "gray"
    ];

    exportElements(
        settings,
        data,
        function(min, max, pct, speed, bounds) {
            // Frame SVG viewBox around actual transformed point bounds so centered geometry is not clipped
            let hasBounds = bounds &&
                isFinite(bounds.minx) && isFinite(bounds.maxx) &&
                isFinite(bounds.miny) && isFinite(bounds.maxy);
            let bx0 = hasBounds ? bounds.minx : min.x;
            let bx1 = hasBounds ? bounds.maxx : max.x;
            let by0 = hasBounds ? bounds.miny : min.y;
            let by1 = hasBounds ? bounds.maxy : max.y;
            let width = bx1 - bx0,
                height = by1 - by0;
            dx = bx0;
            dy = by0;
            my = by1;
            lines.push('<?xml version="1.0" standalone="no"?>');
            lines.push('<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">');
            let svg = ['<svg xmlns="http://www.w3.org/2000/svg"'];
            if (ctOutShaper) {
                svg.push('xmlns:shaper="http://www.shapertools.com/namespaces/shaper"');
            }
            if (ctOutInches) {
                width = (width / 25.4).round(2);
                height = (height / 25.4).round(2);
                svg.push(`width="${width}in" height="${height}in" viewBox="0 0 ${width} ${height}"`);
            } else {
                svg.push(`width="${width}mm" height="${height}mm" viewBox="0 0 ${width} ${height}"`);
            }
            lines.push(svg.join(' ') + ' version="1.1">');
        },
        function(poly, color, thick) {
            let cout = zcolor || colors[((color-1) % colors.length)];
            if (ctOutStack) {
                let def = ["path"];
                if (z !== undefined && ctOutShaper) {
                    if (ctOutInches) {
                        def.push(`shaper:cutDepth="${(z / 25.4).toFixed(2)}in"`);
                    } else {
                        def.push(`shaper:cutDepth="${(z).toFixed(2)}mm"`);
                    }
                    def.push(`shaper:cutType="online"`);
                    // def.push(`shaper:cutOffset="0in"`);
                    // def.push(`shaper:toolDia="0in"`);
                } else if (z !== undefined) {
                    def.push(`z="${z}"`);
                }
                let path = poly.map((xy, i) => i > 0 ? `L${xy}` : `M${xy}`);
                let std = ctOutShaper ? '' : `fill="none" stroke="${cout}" stroke-width="${swidth}" `;
                lines.push(`<${def.join(' ')} d="${path.join(' ')}" ${std}/>`);
            } else {
                let def = ["polyline"];
                if (z !== undefined) def.push(`z="${z}"`);
                if (thick !== undefined) def.push(`h="${thick}"`);
                lines.push(`<${def.join(' ')} points="${poly.join(' ')}" fill="none" stroke="${cout}" stroke-width="${swidth}" />`);
            }
        },
        function() {
            lines.push("</svg>");
        },
        function(point) {
            z = ctOutStack ? (point.zi ?? point.z) : undefined;
            let px = point.x - dx;
            // Flip Y relative to max.y without subtracting min.y a second time
            let py = my - point.y;
            // convert to imperial for stacked
            if (ctOutInches) {
                px /= 25.4;
                py /= 25.4;
            }
            return base.util.round(px, 3) + "," + base.util.round(py, 3);
        },
        function(layer, z, thick, layers) {
            if (zcolor) {
                // Keep layer stroke colors in #000000..#aaaaaa so the final/single layer is never invisible #ffffff
                let ratio = layers > 1 ? layer / (layers - 1) : 0;
                let hex = Math.round(ratio * 0xaa).toString(16).padStart(2, '0');
                zcolor = `#${hex}${hex}${hex}`;
            }
        }
    );

    return lines.join('\n');
};

/**
 *
 */
function exportDXF(settings, data) {
    let lines = [];
    let { ctOutInches, ctOutStack } = settings.process;
    // Only emit stacked Z coordinates in LASER mode so DRAG/WEDM exports stay 2D.
    let isLaser = settings.mode === 'LASER';
    ctOutStack = ctOutStack && isLaser;
    let scale = ctOutInches ? 1 / 25.4 : 1;

    exportElements(
        settings,
        data,
        function(min, max) {
            lines.appendAll([
                "  0",
                "SECTION",
                "  2",
                "HEADER",
                "  9",
                "$INSUNITS",
                " 70",
                ctOutInches ? "1" : "4",
                "  0",
                "ENDSEC",
                "  0",
                "SECTION",
                "  2",
                "TABLES",
                "  0",
                "ENDSEC",
                "  0",
                "SECTION",
                "  2",
                "BLOCKS",
                "  0",
                "ENDSEC",
                "  0",
                "SECTION",
                "  2",
                "ENTITIES",
            ]);
        },
        function(poly, color, thick, open) {
            lines.appendAll([
                "  0",
                "POLYLINE",
                "  8",
                "0",
                "  66",
                "1",
                "  70",
                open ? "0" : "1",
            ]);

            poly.forEach(point => {
                lines.appendAll([
                    '  0',
                    'VERTEX',
                    '  8',
                    '0',
                    ' 10',
                    point.x,
                    ' 20',
                    point.y
                ]);
                if (point.z !== undefined) {
                    lines.appendAll([
                        ' 30',
                        point.z
                    ]);
                }
            });

            lines.appendAll([
                '  0',
                'SEQEND',
            ]);
        },
        function() {
            lines.appendAll([
                '  0',
                'ENDSEC',
                '  0',
                'SECTION',
                '  2',
                'OBJECTS',
                '  0',
                'ENDSEC',
                '  0',
                'EOF',
            ]);
        },
        function(point) {
            let zval = ctOutStack ? (point.zi ?? point.z) * scale : undefined;
            return {
                x: base.util.round(point.x * scale, 4),
                y: base.util.round(point.y * scale, 4),
                z: zval !== undefined ? base.util.round(zval, 4) : undefined
            };
        }
    );

    return lines.join('\n');
};

export const LASER = {
    TYPE,
    type: TYPE.LASER,
    name: 'Laser',
    init,
    slice: laser_slice,
    prepare: laser_prepare,
    export: laser_export,
    exportGCode,
    exportDXF,
    exportSVG,
    exportOBJ
};
