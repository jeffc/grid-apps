/** Copyright Stewart Allen <sa@grid.space> -- All Rights Reserved */

import { CamOp } from '../core/op.js';

export class OpIndex extends CamOp {
    constructor(state, op) {
        super(state, op);
    }

    async slice(progress) {
        let { op, state } = this;

        if (!state.isIndexed) {
            throw 'index op requires indexed stock';
        }

        let { lastAxisIndex, widget, updateSlicer, computeShadows, setAxisIndex } = state;
        let { degrees, absolute } = op;

        if (absolute && lastAxisIndex === degrees) {
            return console.log('skip redundant absolute index');
        } else if (!absolute && degrees === 0) {
            return console.log('skip redundant relative index');
        }

        this.degrees = await setAxisIndex(degrees, absolute);
        // Track the un-negated logical angle so future absolute comparisons
        // match op.degrees (setAxisIndex returns the negated A-axis command).
        state.lastAxisIndex = state.axisIndex;

        // force recompute of topo
        widget.topo = undefined;

        // update slicer for new widget geometry
        updateSlicer();

        // recompute shadow from new widget geometry
        await computeShadows(progress);
    }

    prepare(ops, progress) {
        if (this.degrees === undefined) {
            return;
        }
        let { camOut, printPoint, zSafe } = ops;
        // max point of stock corner radius when rotating (safe z when indexing)
        // move above rotating stock
        camOut(printPoint = printPoint.clone().setZ(zSafe), 0);
        // issue rotation command
        camOut(printPoint = printPoint.clone().setZ(zSafe).setA(this.degrees), 0);
    }
}
