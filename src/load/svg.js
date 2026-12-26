/** Copyright Stewart Allen <sa@grid.space> -- All Rights Reserved */

import { newPolygon } from '../geo/polygon.js';
import { newPoint } from '../geo/point.js';
import { polygons } from '../geo/polygons.js';
import { THREE } from '../ext/three.js';

export function parseAsync(text, opt) {
    return new Promise((resolve,reject) => {
        resolve(parse(text, opt));
    });
}

function parseLengthToMM(raw, effectiveDpi) {
    if (!raw) return null;
    const match = String(raw).trim().match(/^([+-]?\d*\.?\d+(?:e[+-]?\d+)?)(mm|cm|in|pt|pc|px)?$/i);
    if (!match) return null;
    const value = parseFloat(match[1]);
    const unit = (match[2] || 'px').toLowerCase();
    switch (unit) {
        case 'mm': return value;
        case 'cm': return value * 10;
        case 'in': return value * 25.4;
        case 'pt': return value * (25.4 / 72);
        case 'pc': return value * (25.4 / 6);
        case 'px': return value * (25.4 / effectiveDpi);
    }
    return null;
}

export function parse(text, opt = { }) {
    const justPoly = opt.flat || false;
    const fromSoup = opt.soup !== false || justPoly;
    const rez = (opt.resolution || 1);
    const dpi = (opt.dpi || 0);
    const effectiveDpi = dpi || 96;
    const segmin = Math.max(1, opt.segmin || 10);
    const loader = new THREE.SVGLoader();
    // Match SVGLoader's internal px conversion to effectiveDpi so unit-bearing children are not double-scaled.
    loader.defaultDPI = effectiveDpi;
    loader.defaultUnit = 'px';
    const data = loader.parse(text);
    const paths = data.paths;
    const xmlat = data.xml.attributes;
    const objs = [];
    const polys = [];
    const widthMm = parseLengthToMM(xmlat.width?.value, effectiveDpi);
    const heightMm = parseLengthToMM(xmlat.height?.value, effectiveDpi);
    const vbParts = xmlat.viewBox?.value?.trim().split(/[\s,]+/).map(Number);
    const hasViewBox = Array.isArray(vbParts) && vbParts.length === 4 && vbParts[2] > 0 && vbParts[3] > 0;
    const fallbackScale = dpi ? (25.4 / dpi) : 1;
    let scaleX = fallbackScale;
    let scaleY = fallbackScale;
    if (hasViewBox) {
        const [, , vbWidth, vbHeight] = vbParts;
        if (widthMm !== null && heightMm !== null) {
            scaleX = widthMm / vbWidth;
            scaleY = heightMm / vbHeight;
        } else if (widthMm !== null) {
            scaleX = scaleY = widthMm / vbWidth;
        } else if (heightMm !== null) {
            scaleX = scaleY = heightMm / vbHeight;
        }
    } else if (xmlat.width?.value || xmlat.height?.value) {
        // Without a viewBox, SVGLoader converts all child lengths into px at effectiveDpi.
        scaleX = scaleY = 25.4 / effectiveDpi;
    }
    const depth = parseFloat(opt.depth || xmlat['data-km-extrude']?.value
        || xmlat['extrude']?.value
        || 5);

    for (let i = 0; i < paths.length; i++) {
        let path = paths[i];
        let shapes = path.toShapes(true);
        let type = (path.userData?.node?.nodeName || path.userData?.node?.tagName || '').toLowerCase();
        let width = path.userData?.style?.strokeWidth;
        let miter = path.userData?.style?.strokeMiterLimit;
        for (let sub of path.subPaths) {
            let points = sub.curves.map(curve => {
                let length = curve.getLength();
                let segs = curve.type === 'LineCurve' ?
                    1 : Math.max(Math.ceil(length * rez), segmin);
                return curve.getPoints(segs);
            }).flat();
            if (points.length < 2) {
                continue;
            }
            let poly = newPolygon().addPoints(points.map(p => newPoint(p.x, -p.y, 0)));
            // Scale to millimeters BEFORE cleaning so Clipper tolerances do not erase tiny inch details.
            if (scaleX !== 1 || scaleY !== 1) {
                poly.scale({ x: scaleX, y: scaleY, z: 1 });
            }
            // Mark SVG polylines and lines open before clean() so endpoints are preserved
            if (type === 'polyline' || type === 'line') {
                poly.setOpen(true);
            }
            if (poly.points.length > 2) {
                poly = poly.clean();
            }
            const closed = poly.appearsClosed();
            if (closed) {
                poly.points.pop();
            }
            const isClosedPrimitive = type === 'rect' || type === 'circle' || type === 'ellipse' || type === 'polygon';
            if (type === 'polyline' || type === 'line' || (!isClosedPrimitive && !sub.autoClose && !closed)) {
                poly.setOpen(true);
            }
            poly._svg = { width, miter };
            polys.push(poly);
        }
    }

    // Deduplicate before nesting so duplicate outer frames do not invert enclosed holes.
    const unique = [];
    for (let p of polys) {
        if (!unique.some(pc => pc.isEquivalent(p, true))) {
            unique.push(p);
        }
    }
    const nest = fromSoup ? polygons.nest(unique) : unique;

    if (justPoly) {
        return nest;
    }

    for (let poly of nest) {
        let obj = poly.extrude(depth);
        objs.push(obj);
    }

    return objs;
}
