/** Copyright Stewart Allen <sa@grid.space> -- All Rights Reserved */

import { CamOp } from '../core/op.js';
import { Tool } from '../core/tool.js';
import { newPolygon } from '../../../../geo/polygon.js';
import { newSlice } from '../../../core/slice.js';
import { newPoint } from '../../../../geo/point.js';

class OpDrill extends CamOp {
    constructor(state, op) {
        super(state, op);
    }

    async slice(progress) {
        let { op, state } = this;
        let { color, settings, addSlices, widget, updateToolDiams, workarea, zBottom, zTop } = state;
        let { drills } = op

        let drillTool = new Tool(settings, op.tool),
            drillToolDiam = drillTool.fluteDiameter(),
            sliceOut = this.sliceOut = [];

        const allDrills = drills[widget.id] ?? []
        if (allDrills.length === 0) return;

        updateToolDiams(drillToolDiam);

        // drill points to use center (average of all points) of the polygon
        allDrills.forEach((drill) => {
            if (!drill.selected) {
                return
            }

            let slice = newSlice(0);
            // Keep persisted drill record fields intact so toggling mark/fromTop
            // and re-slicing always starts from the detected hole geometry.
            const stockTop = workarea?.top_stock ?? zTop ?? drill.z;
            // Stay in widget-local Z (never world widget.track.top or unanchored settings.stock.z)
            // and avoid dropping startZ below the detected hole mouth when fromTop is enabled.
            const startZ = op.fromTop ? Math.max(stockTop, drill.z) : drill.z;
            let depth = op.mark ? op.down : drill.depth;
            if (!op.mark && op.fromTop) {
                depth += startZ - drill.z;
            }
            let drillBottom = startZ - depth;

            // honor zBottom when set
            if (zBottom) drillBottom = Math.max(zBottom, drillBottom);

            // for thru holes, follow z thru when set
            if (op.thru > 0 && !op.mark) {
                drillBottom -= op.thru;
            }

            const poly = newPolygon()
            poly.points.push(newPoint(drill.x, drill.y, startZ))
            poly.points.push(newPoint(drill.x, drill.y, drillBottom))

            slice.camTrace = { tool: op.tool, rate: op.feed, plunge: op.rate };
            slice.camLines = [poly];
            slice.travelBounds = newPolygon().centerCircle(drill, drillToolDiam, 10);
            slice.output()
                .setLayer(state.layername, { face: color, line: color })
                .addPolys(slice.camLines);

            addSlices(slice);
            sliceOut.push(slice);
        });
    }

    prepare(ops, progress) {
        let { op, sliceOut } = this;
        let { setTool, setSpindle, setDrill, emitDrills, setTravelBoundary } = ops;

        if (sliceOut.length === 0) return;

        setTool(op.tool, undefined, op.rate);
        setDrill(op.down, op.lift, op.dwell);
        setTravelBoundary(sliceOut.map(slice => slice.travelBounds));
        emitDrills(sliceOut.map(slice => slice.camLines).flat());
    }
}

export { OpDrill };
