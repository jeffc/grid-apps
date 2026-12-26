/** Copyright Stewart Allen <sa@grid.space> -- All Rights Reserved */

import { polygons } from '../geo/polygons.js';
import { CSG } from '../geo/csg.js';
import '../ext/gerber.js';
import { newPolygon } from '../geo/polygon.js';
import { newBounds } from '../geo/bounds.js';

export function toMesh(text, opt = {}) {
    const progress = opt.progress || function(){};
    const debug = opt.debug ? console.log : function(){};

    // for now ignore open trace lines
    // future exports should allow a way to represent them for cnc
    const { open, closed, circs, rects } = parse(text);
    progress(5);

    // for the copper layer:
    // should produce one top level poly which is the board outline
    // next level down should be the remaining copper trace which we
    // subtract from the board to produce paths that can be milled
    const nest = polygons.nest([...closed, ...circs, ...rects], true);
    debug({ nest });

    if (nest.length === 0 && open.length === 0) return [].toFloat32();

    const flat = [];
    for (let n of nest) n.flattenTo(flat, [], true);
    progress(8);
    debug({ flat });

    const z0 = opt.z  || opt.z0 || 1;
    const z1 = opt.z1 || 0.25;

    // encapsulate all polys in one enclosing rect with an offset
    if (nest.length > 1) {
        const offset = (opt.offset || 2) * 2;
        const bounds = newBounds();
        for (let p of nest) {
            bounds.merge(p.bounds);
        }
        const rect = newPolygon().centerRectangle(bounds.center(0), bounds.width() + offset, bounds.height() + offset);
        // Bump every flattened polygon (including nested children), not only top-level roots.
        for (let n of flat) {
            n.depth++;
        }
        flat.push(rect);
        debug({ bounds, flat });
        opt.raise = z1;
    }

    // board outline
    const top = [];
    for (let poly of flat.filter(p => p.depth === 0)) {
        top.push(poly.extrude(z0));
    }
    progress(15);
    debug({ top });

    // copper pads
    const mid = [];
    for (let poly of flat.filter(p => p.depth === 1)) {
        mid.push(poly.extrude(z1, { zadd: z0 - z1 }));
    }
    progress(20);
    debug({ mid });

    // copper traces (expand first since open)
    const open_exp = open.map(poly => {
        const diam = poly.tool?.shape?.diameter;
        return diam ? poly.offset_open(diam / 2, 'round') : null;
    }).filter(p => p).flat();

    // union open trace expansions
    const opn = [];
    for (let poly of polygons.union(open_exp, 0, true)) {
        opn.push(poly.extrude(z0 + (opt.raise || 0)));
    }
    progress(25);
    debug({ opn });

    // trace-only Gerber (no closed board outline or pads)
    if (top.length === 0) {
        if (opn.length === 0) {
            return [].toFloat32();
        }
        const opnMesh = opn.map(v => CSG.fromPositionArray(v));
        progress(90);
        return CSG.toPositionArray(opnMesh.length === 1 ? opnMesh[0] : CSG.union(...opnMesh));
    }

    // if no inner pads or traces, return board
    if (mid.length === 0 && opn.length === 0) {
        return top[0];
    }

    // inner polys for traces which we add back to the top
    // and (optionally) remove from the bottom for making vias
    const low = [];
    for (let poly of flat.filter(p => p.depth === 2)) {
        low.push(poly.extrude(z1, { zadd: z0 - z1 }));
    }
    progress(30);

    // convert vertex arrays to csg mesh definitions
    let meshOut = CSG.fromPositionArray(top[0]);
    progress(35);

    // subtract mid from top when inner cutouts exist
    if (mid.length) {
        const midMesh = mid.map(v => CSG.fromPositionArray(v));
        meshOut = CSG.subtract(meshOut, ...midMesh);
    }
    progress(50);

    if (opn.length) {
        // add back raised traces (before removing vias)
        const opnMesh = opn.map(v => CSG.fromPositionArray(v))
        meshOut = CSG.union(meshOut, ...opnMesh);
    }
    progress(70);

    if (low.length) {
        // subtract low (vias) from remaining
        const lowMesh = low.map(v => CSG.fromPositionArray(v))
        meshOut = CSG.union(meshOut, ...lowMesh);
    }
    progress(90);

    return CSG.toPositionArray(meshOut);
}

function parseCoordinate(raw, format, fact, zeroSuppression) {
    // Explicit decimal coordinates are already scaled in file units.
    if (raw.includes('.')) {
        return parseFloat(raw);
    }
    const sign = raw.startsWith('-') ? -1 : 1;
    const unsigned = raw.replace(/^[+-]/, '');
    const totalDigits = format[0] + format[1];
    // Trailing-zero suppression omits trailing zeros, so pad on the right before parsing.
    const padded = zeroSuppression === 'trailing'
        ? unsigned.padEnd(totalDigits, '0')
        : unsigned;
    return (sign * parseInt(padded, 10)) / fact;
}

function scaleToolShape(shape, unitScale) {
    if (!shape || unitScale === 1) {
        return shape;
    }
    const scaled = { ...shape };
    if (scaled.diameter !== undefined) scaled.diameter *= unitScale;
    if (scaled.xSize !== undefined) scaled.xSize *= unitScale;
    if (scaled.ySize !== undefined) scaled.ySize *= unitScale;
    return scaled;
}

export function parse(text) {
    let format = [4, 6];
    let fact = 1000000;
    let zeroSuppression = 'leading';
    let mode = 'absolute';
    let unitScale = 1;
    let modalX = 0;
    let modalY = 0;
    let tools = {};
    let tool;
    let poly;
    let polys = [];
    let circs = [];
    let rects = [];
    let last = {};
    let bounds = newBounds();
    let p = TracespaceParser.createParser();
    p.feed(text);
    let r = p.results();
    let c = r.children
        .filter(c => {
            switch (c.type) {
                case 'coordinateFormat':
                    if (Array.isArray(c.format) && c.format.length === 2) {
                        format = c.format;
                        fact = 10 ** format[1];
                    }
                    zeroSuppression = c.zeroSuppression || 'leading';
                    mode = c.mode || 'absolute';
                    break;
                case 'units':
                    unitScale = c.units === 'in' ? 25.4 : 1;
                    break;
                case 'toolDefinition':
                    tools[c.code] = c.shape;
                    break;
                case 'toolChange':
                    tool = { code: c.code, shape: scaleToolShape(tools[c.code], unitScale) };
                    break;
                case 'graphic':
                    c.tool = tool ? { code: tool.code, shape: scaleToolShape(tools[tool.code], unitScale) } : tool;
                    c.format = format;
                    c.fact = fact;
                    c.zeroSuppression = zeroSuppression;
                    c.mode = mode;
                    c.unitScale = unitScale;
                    return true;
            }
            return false;
        })
        .map(r => {
            // Retain modal X/Y in millimeters when an axis is omitted from a command.
            if (r.coordinates.x !== undefined) {
                const parsedX = parseCoordinate(r.coordinates.x, r.format, r.fact, r.zeroSuppression) * r.unitScale;
                modalX = r.mode === 'incremental' ? modalX + parsedX : parsedX;
            }
            if (r.coordinates.y !== undefined) {
                const parsedY = parseCoordinate(r.coordinates.y, r.format, r.fact, r.zeroSuppression) * r.unitScale;
                modalY = r.mode === 'incremental' ? modalY + parsedY : parsedY;
            }
            return {
                type: r.graphic,
                tool: r.tool,
                x: modalX,
                y: modalY
            };
        })
        .map(r => {
            const { x, y, tool, type } = r;
            const pos = { x, y, z: 0 };
            bounds.update(pos);
            switch (type) {
                case 'move':
                    if (poly && last.x === x && last.y === y && last.tool?.code === tool?.code) {
                        // console.log('continuation');
                    } else {
                        poly = newPolygon().setOpen().add(pos.x, pos.y, 0);
                        poly.tool = tool;
                        polys.push(poly);
                    }
                    break;
                case 'segment':
                    // Anchor a new polyline at the prior modal position if D01 follows D03 or precedes D02.
                    if (!poly) {
                        poly = newPolygon().setOpen().add(last.x ?? x, last.y ?? y, 0);
                        poly.tool = tool;
                        polys.push(poly);
                    }
                    poly.add(pos.x, pos.y, 0);
                    break;
                case 'shape':
                    poly = undefined;
                    let { shape } = tool;
                    switch (shape.type) {
                        case 'obround':
                            if (shape.xSize === shape.ySize) {
                                circs.push(newPolygon().centerCircle(pos, shape.xSize / 2, 20));
                            } else {
                                console.log('TODO', shape);
                            }
                            break;
                        case 'circle':
                            circs.push(newPolygon().centerCircle(pos, shape.diameter / 2, 20));
                            break;
                        case 'rectangle':
                            rects.push(newPolygon().centerRectangle(pos, shape.xSize, shape.ySize));
                            break;
                        default:
                            console.log('TODO', shape);
                            break;
                    }
                    break;
            }
            last = { x, y, tool };
            return r;
        });
    // center board on origin
    const { minx, maxx, miny, maxy } = bounds;
    for (let poly of [...polys, ...circs, ...rects]) {
        poly.move({
            x: -((maxx-minx)/2 + minx),
            y: -((maxy-miny)/2 + miny),
            z: 0
        });
    }
    // separate open and closed polys (traces vs areas)
    const open = [];
    const closed = [];
    for (let poly of polys) {
        if (poly.appearsClosed()) {
            // clean up gnarly overlapping lines
            // make contiguous, simpler enclosed areas
            const simplified = poly.simplify();
            if (simplified) {
                closed.push(...simplified);
            }
        } else {
            open.push(poly);
        }
    }
    return { open, closed, circs, rects };
}
