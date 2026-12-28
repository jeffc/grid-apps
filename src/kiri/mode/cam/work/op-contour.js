/** Copyright Stewart Allen <sa@grid.space> -- All Rights Reserved */

import { CamOp } from '../core/op.js';
import { Tool } from '../core/tool.js';
import { generate as Topo } from './topo3.js';
import { newPoint } from '../../../../geo/point.js';
import { newPolygon } from '../../../../geo/polygon.js';
import { newSlice } from '../../../core/slice.js';
import { tip2tipEmit } from '../../../../geo/paths.js';
import { cleanupContourSlices } from './contour-holes.js';

// Fill missing or non-finite box range endpoints with +/-Infinity so partial bounds work safely.
function normalizeRange(range) {
    if (!Array.isArray(range)) {
        return [ -Infinity, Infinity ];
    }
    const lowerBound = typeof range[0] === 'number' && Number.isFinite(range[0]) ? range[0] : -Infinity;
    const upperBound = typeof range[1] === 'number' && Number.isFinite(range[1]) ? range[1] : Infinity;
    return [ lowerBound, upperBound ];
}

// Split a polyline into separate open segments wherever points fail the box predicate
// so excluded gaps are never bridged by a straight connecting cut.
function splitByPredicate(points, predicate) {
    const segments = [];
    let currentRun = [];
    for (let point of points) {
        if (predicate(point)) {
            currentRun.push(point);
        } else if (currentRun.length) {
            if (currentRun.length > 1) {
                segments.push(newPolygon(currentRun).setOpen(true));
            }
            currentRun = [];
        }
    }
    if (currentRun.length > 1) {
        segments.push(newPolygon(currentRun).setOpen(true));
    }
    return segments;
}

function createFilter(op, origin, axis) {
    // Default missing or partial origin axes to 0 to avoid TypeError and NaN comparisons.
    const safeOrigin = {
        x: origin?.x ?? 0,
        y: origin?.y ?? 0,
        z: origin?.z ?? 0,
    };
    let ok = () => true;
    let filter = slices => slices;
    let filterString = op.filter?.map(l => l.trim()).join('\n');
    if (filterString) {
        try {
            // Intentionally use eval() so the filter box supports JavaScript slice callback functions.
            const obj = eval(`( ${filterString} )`);
            let box = obj?.box;
            let slice_fn = obj?.slices;
            let index = 0;
            const accept = [];
            filter = function (slices) {
                for (let slice of slices.filter(s => s.camLines)) {
                    if (slice_fn && slice_fn(slice, index++)) {
                        accept.push(slice);
                    } else if (box) {
                        // slice.z = x when axis = y
                        // slice.z = y when axis = x
                        let x = normalizeRange(box.x);
                        let y = normalizeRange(box.y);
                        let z = normalizeRange(box.z);
                        let nextLines = [];
                        if (axis === 'x') {
                            let sy = slice.z + safeOrigin.y;
                            if (sy >= y[0] && sy <= y[1]) {
                                for (let p of slice.camLines) {
                                    // Split into contiguous runs so excluded gaps are never bridged.
                                    nextLines.push(...splitByPredicate(p.points, pt =>
                                        pt.x - safeOrigin.x >= x[0] && pt.x - safeOrigin.x <= x[1] &&
                                        pt.z - safeOrigin.z >= z[0] && pt.z - safeOrigin.z <= z[1]
                                    ));
                                }
                            }
                        } else if (axis === 'y') {
                            let sx = slice.z - safeOrigin.x;
                            if (sx >= x[0] && sx <= x[1]) {
                                for (let p of slice.camLines) {
                                    nextLines.push(...splitByPredicate(p.points, pt =>
                                        pt.y + safeOrigin.y >= y[0] && pt.y + safeOrigin.y <= y[1] &&
                                        pt.z - safeOrigin.z >= z[0] && pt.z - safeOrigin.z <= z[1]
                                    ));
                                }
                            }
                        } else if (axis === 'radial') {
                            // Radial contour slices filter in XY/Z directly against the box bounds.
                            for (let p of slice.camLines) {
                                nextLines.push(...splitByPredicate(p.points, pt =>
                                    pt.x - safeOrigin.x >= x[0] && pt.x - safeOrigin.x <= x[1] &&
                                    pt.y - safeOrigin.y >= y[0] && pt.y - safeOrigin.y <= y[1] &&
                                    pt.z - safeOrigin.z >= z[0] && pt.z - safeOrigin.z <= z[1]
                                ));
                            }
                        }
                        if (nextLines.length) {
                            slice.camLines = nextLines;
                            accept.push(slice);
                        }
                    }
                }
                return accept;
            };
        } catch (e) {
            console.log('filter parse error', e, op.filter);
        }
    }
    return filter;
}

class OpContour extends CamOp {
    constructor(state, op) {
        super(state, op);
    }

    async slice(progress) {
        let { op, state } = this;
        let { color, addSlices, settings, updateToolDiams } = state;

        let conTool = new Tool(settings, op.tool);
        const origin = settings.origin ?? { x: 0, y: 0, z: 0 };
        let filter = createFilter(op, origin, op.axis.toLowerCase());
        let toolDiam = this.toolDiam = conTool.fluteDiameter();
        this.toolStep = conTool.getStepSize(op.step);

        updateToolDiams(toolDiam);

        // we need topo for safe travel moves when roughing and outlining
        // not generated when drilling-only. then all z moves use bounds max.
        // also generates x and y contouring when selected
        let topo = this.topo = await Topo({
            // onupdate: (update, msg) => {
            onupdate: (index, total, msg) => {
                progress(index / total, msg);
            },
            ondone: (slices) => {
                // When 'omit through' is active, prune points inside through-holes and split
                // toolpaths wherever bridging across a hole would graze solid material.
                if (op.omitthru && state.shadow?.holes?.length) {
                    slices = cleanupContourSlices(slices, state.shadow.holes, toolDiam);
                }
                slices = filter(slices);
                this.sliceOut = slices;
                addSlices(slices);
                for (let slice of slices) {
                    slice.output()
                        .setLayer(`contour ${op.axis}`, { face: color, line: color })
                        .addPolys(slice.camLines);
                }
            },
            contour: op,
            state
        });

        if (this.debug && topo.coastline) {
            console.log('coastline', topo.coastline);
            const dbs = newSlice(-1);
            const dbo = dbs.output();
            dbo.setLayer("coastline", { line: 0x0000dd }).addPolys(topo.coastline);
            addSlices([ dbs ])
        }

        // computed if set to 0
        this.tolerance = topo.tolerance;
    }

    prepare(ops, progress) {
        let { op, sliceOut, state, toolStep, topo } = this;
        let { settings } = state;
        let { process } = settings;

        let { polyEmit, setContouring, setTolerance, setTool } = ops;
        // prepare_one provides zSafe on ops (not zmax).
        let { widget, newLayer, zSafe } = ops;

        let bounds = widget.getBoundingBox();
        let depthData = [];

        let isRadial = (op.axis || '').toLowerCase() === 'radial';
        let normalizedShape = (op.shape || 'concentric').toLowerCase();
        let isSpiral = isRadial && normalizedShape === 'spiral';

        setTool(op.tool, op.rate, process.camFastFeedZ);
        // Radial contouring benefits from allowing contouring step-moves up to tool diameter locally
        setContouring(true, isRadial ? Math.max(toolStep * 1.5, this.toolDiam) : toolStep * 1.5, topo.coastline);
        setTolerance(this.tolerance);

        let printPoint = newPoint(bounds.min.x, bounds.min.y, zSafe);

        const sliceToPolys = (slice) => {
            let polys = [];
            slice.camLines.forEach((poly) => {
                poly = poly.clone(true).annotate({ slice: slice.index + 1 });
                polys.push({ first: poly.first(), last: poly.last(), poly: poly });
            });
            return polys;
        };

        const emitSegment = (el, point) => {
            let poly = el.poly;
            if (isRadial && poly.isClosed()) {
                // Close concentric loops explicitly as open polylines so prepare.js needs no changes
                poly.setCounterClockwise();
                let closest = poly.findClosestPointTo(printPoint);
                let startIdx = closest?.index ?? 0;
                let closedPts = [
                    ...poly.points.slice(startIdx),
                    ...poly.points.slice(0, startIdx),
                    poly.points[startIdx].clone()
                ];
                let loopPoly = newPolygon(closedPts).setOpen();
                printPoint = polyEmit(loopPoly) || printPoint;
            } else {
                if (poly.last() === point) {
                    poly.reverse();
                }
                printPoint = polyEmit(poly) || printPoint;
            }
            newLayer();
        };

        if (isSpiral) {
            // Stitch per-revolution spiral preview slices sharing `spiralId` back into continuous paths
            let groups = new Map();
            for (let slice of sliceOut) {
                if (!slice.camLines) continue;
                for (let poly of slice.camLines) {
                    let id = poly.spiralId ?? 0;
                    if (!groups.has(id)) groups.set(id, []);
                    groups.get(id).push(poly);
                }
            }
            let mergedPolys = [];
            for (let [ id, polys ] of groups.entries()) {
                let mergedPoints = [];
                for (let poly of polys) {
                    for (let pt of poly.points) {
                        if (mergedPoints.length > 0 && mergedPoints[mergedPoints.length - 1].distTo2D(pt) < 0.0001) {
                            continue;
                        }
                        mergedPoints.push(pt);
                    }
                }
                if (mergedPoints.length > 1) {
                    let mergedPoly = newPolygon(mergedPoints).setOpen();
                    mergedPoly.spiralId = id;
                    mergedPolys.push({ first: mergedPoly.first(), last: mergedPoly.last(), poly: mergedPoly });
                }
            }
            tip2tipEmit(mergedPolys, printPoint, emitSegment);
        } else if (isRadial) {
            // Emit concentric radial rings slice-by-slice (inside-to-outside)
            for (let slice of sliceOut) {
                if (!slice.camLines) continue;
                printPoint = tip2tipEmit(sliceToPolys(slice), printPoint, emitSegment);
            }
        } else {
            for (let slice of sliceOut) {
                // ignore debug slices
                if (!slice.camLines) {
                    continue;
                }
                depthData.appendAll(sliceToPolys(slice));
            }
            tip2tipEmit(depthData, printPoint, emitSegment);
        }
    }
}

export { OpContour };