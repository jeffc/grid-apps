/** Copyright Stewart Allen <sa@grid.space> -- All Rights Reserved */

import { CamOp } from '../core/op.js';
import { generate as topo4_generate } from './topo4.js';
import { newPoint } from '../../../../geo/point.js';

function parseFilterObject(filterString) {
    try {
        return JSON.parse(filterString);
    } catch {
        // Allow simple unquoted object-literal keys and trailing commas without eval().
        const normalized = filterString
            .replace(/([{,]\s*)([A-Za-z_][A-Za-z0-9_]*)\s*:/g, '$1"$2":')
            .replace(/,\s*([}\]])/g, '$1');
        return JSON.parse(normalized);
    }
}

function createFilter(op) {
    let filter = slices => slices;
    let filterString = op.filter?.map(l => l.trim()).join('\n');
    if (filterString) {
        try {
            const obj = parseFilterObject(filterString);
            if (Array.isArray(obj?.slices)) {
                const allowed = new Set(obj.slices.filter(v => Number.isInteger(v)));
                filter = slices => slices.filter((_slice, index) => allowed.has(index));
            } else {
                console.log('unsupported lathe filter (legacy JS slice callbacks are disabled)', op.filter);
            }
        } catch (e) {
            console.log('filter parse error', e, op.filter);
        }
    }
    return filter;
}

class OpLathe extends CamOp {
    constructor(state, op) {
        super(state, op);
    }

    async slice(progress) {
        let { op, state } = this;
        let { addSlices, color } = state;
        let filter = createFilter(op);
        this.topo = await topo4_generate({
            op,
            state,
            onupdate: (pct, msg) => {
                progress(pct, msg);
            },
            ondone: (slices) => {
                slices = filter(slices);
                this.slices = slices;
                addSlices(slices, false);
            }
        });
    }

    prepare(ops, progress) {
        let { slices, state, topo } = this;
        let { camOut, newLayer, setContouring, setNextIsMove, zSafe } = ops;
        let { gcodeResetA } = state.settings.device;

        // start top center, X = 0, Y = 0 closest to 4th axis chuck
        camOut(newPoint(0, 0, zSafe).setA(0), 0);
        setContouring(true);
        let lastPoint = null;

        for (let slice of slices) {
            // ignore debug slices
            if (!slice.camLines) {
                continue;
            }

            // Rapid before each path so filtered slice gaps and disconnected paths never bridge with G1
            for (let path of slice.camLines) {
                setNextIsMove();
                for (let point of path.points) {
                    camOut(point);
                    lastPoint = point;
                }
            }

            newLayer();
        }

        // Move to safe height through camOut so unit scaling, offsets, and RML transforms apply
        newLayer();
        let retract = lastPoint ? lastPoint.clone().setZ(zSafe) : newPoint(0, 0, zSafe);
        camOut(retract, 0);
        // Emit gcodeResetA lines separately and fall back when missing or empty
        let resetLines = gcodeResetA?.length ?
            gcodeResetA.flatMap(line => String(line).split('\n')) :
            ["G92.4 A0 R0"];
        ops.addGCode(resetLines);
    }
}

export { OpLathe };