/** Copyright Stewart Allen <sa@grid.space> -- All Rights Reserved */

import { codec } from '../../../core/codec.js';
import { cam_slice_pre, cam_slice, holes, thread_cylinders, traces } from './slice.js';
import { cam_prepare } from './prepare.js';
import { cam_export } from './export.js';
import { tool as mesh_tool } from '../../../../mesh/tool.js';
import { cylinder_poly_find, cylinder_find_matching } from './slice.js';

import { init as init_2d } from './anim-2d.js';
import { init as init_3d } from './anim-3d.js';

function surface_prep(widget, index) {
    // Derive translate from explicit boolean/angle or current widget indexing, and key cache on state
    let translate = index !== undefined ? Boolean(index) : Boolean(widget.track?.indexed);
    let key = `${translate}:${widget.track?.indexRad || 0}:${widget.geomVersion || 0}`;
    if (!widget.tool || widget._toolKey !== key) {
        let tool = widget.tool = new mesh_tool();
        widget._toolKey = key;
        tool.index(widget.getGeoVertices({ unroll: true, translate }));
    }
};

function surface_find(widget, faces, radians, filterZ) {
    surface_prep(widget);
    return widget.tool.findConnectedSurface(faces, radians, filterZ);
};

function init(worker) {

    const { dispatch } = worker;

    init_2d(worker);
    init_3d(worker);

    dispatch.cam_surfaces = function(data, send) {
        const { settings, index } = data;
        // Gate indexing on camStockIndexed rather than truthiness of index so 0 deg stays indexed
        const indexed = Boolean(settings?.process?.camStockIndexed);
        const widgets = Object.values(worker.cache);
        for (let widget of widgets) {
            if (indexed) {
                widget.setIndexed(true);
                widget.setAxisIndex(index ? -index : 0);
            } else {
                widget.setIndexed(false);
                widget.setAxisIndex(0);
            }
            CAM.surface_prep(widget, indexed);
        }
        send.done({});
    };

    dispatch.cam_surface_find = function(data, send) {
        const { id, face, radians } = data;
        const widget = worker.cache[id];
        const faces = surface_find(widget, [face], radians);
        send.done(faces);
    }

    dispatch.cam_traces = async function(data, send) {
        const { settings, single } = data;
        const widgets = Object.values(worker.cache);
        const fresh = [];
        for (let widget of widgets) {
            if (await traces(settings, widget, single)) {
                fresh.push(widget);
            }
        }
        // const fresh = widgets.filter(widget => traces(settings, widget, single));
        send.done(codec.encode(fresh.map(widget => { return {
            id: widget.id,
            traces: widget.traces,
        } } )));
    };

    dispatch.cam_traces_clear = function(data, send) {
        for (let widget of Object.values(worker.cache)) {
            delete widget.traces;
            delete widget.topo;
        }
        send.done({});
    };

    dispatch.cam_holes = async function(data, send) {
        const { settings, indiv, rec } = data;
        const widgets = Object.values(worker.cache);
        const fresh = [];

        for (let [i, widget] of widgets.entries()) {
            let ret = await holes(settings, widget, indiv, rec, (prog, msg) => {
                send.data({ progress: (i/widgets.length)+(prog/widgets.length), msg });
            });
            if (ret) {
                fresh.push(widget);
            }
        }

        // const fresh = widgets.filter(widget => CAM.traces(settings, widget, single));
        send.done(codec.encode(fresh.map(widget => { return {
            id: widget.id,
            holes: widget.drills,
            shadowed: widget.shadowedDrills
        } } )));
    }

    dispatch.cam_cylinder_find = async function(data,send){
        const { id, face, settings } = data;
        const widget = worker.cache[id];
        try{
            send.done(cylinder_poly_find(widget, face));
        }catch(error){
            send.done({error});
        }
    }

    dispatch.cam_thread_cylinders = async function(data, send) {
        const { settings, rec, index } = data;
        const indexed = Boolean(settings?.process?.camStockIndexed);
        const widgets = Object.values(worker.cache);
        const fresh = [];

        for (let [i, widget] of widgets.entries()) {
            // Preserve current indexed orientation when slicing for cylinder detection.
            if (indexed) {
                widget.setIndexed(true);
                if (index !== undefined && index !== false) {
                    widget.setAxisIndex(index ? -index : 0);
                }
            } else {
                widget.setIndexed(false);
                widget.setAxisIndex(0);
            }
            const detected = await thread_cylinders(settings, widget, rec, (prog, msg) => {
                send.data({ progress: (i / widgets.length) + (prog / widgets.length), msg });
            });
            if (detected) {
                fresh.push(widget);
            }
        }

        send.done(codec.encode(fresh.map(widget => ({
            id: widget.id,
            cylinders: widget.threadCylinders,
            shadowed: widget.shadowedThreadCylinders
        }))));
    };

    dispatch.cam_cylinder_match = async function(data, send) {
        const { id, targets, tolerance, settings, rec, index } = data;
        const indexed = Boolean(settings?.process?.camStockIndexed);
        const widget = worker.cache[id];
        if (widget) {
            if (indexed) {
                widget.setIndexed(true);
                if (index !== undefined && index !== false) {
                    widget.setAxisIndex(index ? -index : 0);
                }
            } else {
                widget.setIndexed(false);
                widget.setAxisIndex(0);
            }
        }
        try {
            send.done(await cylinder_find_matching(widget, targets, tolerance, settings, rec));
        } catch (error) {
            send.done({ error });
        }
    };
}

export const CAM = {
    init,
    surface_prep,
    surface_find,
    slicePre: cam_slice_pre,
    slice: cam_slice,
    slicePost: undefined,
    prepare: cam_prepare,
    export: cam_export
};
