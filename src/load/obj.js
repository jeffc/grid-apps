/** Copyright Stewart Allen <sa@grid.space> -- All Rights Reserved */

'use strict';

import { util } from '../geo/base.js';

/**
 * Export vertex array(s) to OBJ format string
 * @param {Array} recs - array of {file: string, varr: Float32Array} records
 * @param {String} header - optional header comment
 * @returns {String} OBJ format text
 */
export function encode(recs, header = '# Generated @ https://grid.space') {
    let p = 1;
    let obj = [header];
    for (let rec of recs) {
        let { file, varr } = rec;
        obj.push(`g ${file || 'unnamed'}`);
        for (let i=0; i<varr.length; p += 3) {
            obj.push(`v ${varr[i++]} ${varr[i++]} ${varr[i++]}`);
            obj.push(`v ${varr[i++]} ${varr[i++]} ${varr[i++]}`);
            obj.push(`v ${varr[i++]} ${varr[i++]} ${varr[i++]}`);
            obj.push(`f ${p} ${p+1} ${p+2}`);
        }
    }
    return obj.join('\n');
}

/**
 * @param {String} text
 * @returns {Array} vertex face array
 */
export function parseAsync(text) {
    return new Promise((resolve,reject) => {
        resolve(parse(text));
    });
}

/**
 * Compute the Newell normal for a 3D polygon represented as [[x,y,z], ...].
 * Used to preserve the input face winding after 2D-projected triangulation.
 */
function newellNormal(points) {
    let nx = 0, ny = 0, nz = 0;
    for (let i = 0; i < points.length; i++) {
        let a = points[i];
        let b = points[(i + 1) % points.length];
        nx += (a[1] - b[1]) * (a[2] + b[2]);
        ny += (a[2] - b[2]) * (a[0] + b[0]);
        nz += (a[0] - b[0]) * (a[1] + b[1]);
    }
    return [nx, ny, nz];
}

/**
 * Return the dot product between a triangle's cross-product normal and refNormal.
 */
function triangleNormalDot(p0, p1, p2, refNormal) {
    let ux = p1[0] - p0[0], uy = p1[1] - p0[1], uz = p1[2] - p0[2];
    let vx = p2[0] - p0[0], vy = p2[1] - p0[1], vz = p2[2] - p0[2];
    let nx = uy * vz - uz * vy;
    let ny = uz * vx - ux * vz;
    let nz = ux * vy - uy * vx;
    return nx * refNormal[0] + ny * refNormal[1] + nz * refNormal[2];
}

export function parse(text) {
    // Split lines first so tabs/spaces normalize per line without flattening newlines
    let lines = text.split(/\r?\n/).map(l => l.trim().replace(/\s+/g, ' '));
    let verts = [];
    let faces = [];
    let objs = [ faces ];

    // Polyfill for appendAll if not present
    if (!Array.prototype.appendAll) {
        Object.defineProperty(Array.prototype, 'appendAll', {
            value: function(arr) {
                for (let v of arr) this.push(v);
            },
            enumerable: false
        });
    }

    for (let line of lines) {
        if (!line) continue;
        let toks = line.split(' ');
        switch (toks.shift()) {
            case 'v':
                let v = toks.map(v => parseFloat(v)).slice(0,3);
                if (v.length < 3) {
                    console.log('??',toks,line);
                }
                verts.push(v);
                break;
            case 'f':
                // Resolve both 1-based positive and relative negative OBJ vertex indices
                let tok = toks.map(f => {
                    let idx = parseInt(f.split('/')[0]);
                    return idx < 0 ? verts.length + idx : idx - 1;
                });
                if (tok.length < 3 || tok.some(idx => !Number.isInteger(idx) || idx < 0 || idx >= verts.length)) {
                    break;
                }
                if (tok.length > 3) {
                    const pts = tok.map(idx => verts[idx]);
                    const refNormal = newellNormal(pts);
                    const flat = pts.flat();
                    const tris = util.triangulate(flat, [], 3, true);
                    for (let i = 0; i < tris.length; i += 3) {
                        let i0 = tris[i], i1 = tris[i + 1], i2 = tris[i + 2];
                        let p0 = pts[i0], p1 = pts[i1], p2 = pts[i2];
                        // Flip triangle winding if projected triangulation reversed the face normal
                        if (triangleNormalDot(p0, p1, p2, refNormal) < 0) {
                            faces.appendAll(p0);
                            faces.appendAll(p2);
                            faces.appendAll(p1);
                        } else {
                            faces.appendAll(p0);
                            faces.appendAll(p1);
                            faces.appendAll(p2);
                        }
                    }
                } else {
                    faces.appendAll(verts[tok[0]]);
                    faces.appendAll(verts[tok[1]]);
                    faces.appendAll(verts[tok[2]]);
                }
                break;
            case 'g':
                if (faces.length) {
                    objs.push(faces = []);
                }
                if (toks[0]) {
                    faces.name = toks.join(' ');
                }
                break;
        }
    }
    return objs;
}
