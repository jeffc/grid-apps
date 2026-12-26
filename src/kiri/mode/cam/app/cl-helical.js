import { api } from '../../../app/api.js';
import { CAM } from "./dispatch.js";
import { clearPops, env } from "./init-ui.js";

let alert, lastWidget, activeCylinders;

export let helicalOn = false;

export function selectHelical() {
    if (helicalOn) {
        return helicalDone();
    }
    clearPops();
    alert = api.show.alert("analyzing surfaces...", 1000);
    let cylinders = activeCylinders = env.poppedRec.cylinders;

    CAM.surface_prep(false, () => {
        api.hide.alert(alert);
        alert = api.show.alert("[esc] cancels surface selection");
        for (let [wid, arr] of Object.entries(cylinders)) {
            let widget = api.widgets.forid(wid);
            if (widget && arr?.length)
                for (let faceid of arr) {
                    CAM.cylinderToggle(widget, faceid, (faceids) => {
                        // cylinders[widget.id] = faceids;
                    });
                }
        }
    });

    helicalOn = env.hoveredOp;
    helicalOn.classList.add("editing");
    api.feature.on_mouse_up = (obj, ev) => {
        let { face } = obj;
        let min = Math.min(face.a, face.b, face.c);
        let faceid = min / 3;
        let widget = obj.object.widget;
        // Ignore clicks on tab boxes or helper meshes that have no owning widget
        if (!widget) {
            return;
        }
        lastWidget = widget;
        CAM.cylinderToggle(widget, faceid, ({ faces, error }) => {
            if (error) {
                api.show.alert(error, 3000);
                console.log(error);
                return;
            }
            cylinders[widget.id] = faces;
        });
    };
};

export function helicalDone() {
    if (!helicalOn) {
        return;
    }
    // Always complete teardown even if env.poppedRec changed away from the helical op.
    let cylinders = activeCylinders ?? env.poppedRec?.cylinders;
    if (cylinders) {
        for (let wid of Object.keys(cylinders)) {
            let widget = api.widgets.forid(wid);
            if (widget) {
                CAM.cylinderClear(widget);
            } else {
                delete cylinders[wid];
            }
        }
    } else if (lastWidget) {
        CAM.cylinderClear(lastWidget);
    }
    activeCylinders = undefined;
    lastWidget = undefined;
    api.hide.alert(alert);
    api.feature.on_mouse_up = undefined;
    helicalOn.classList.remove("editing");
    helicalOn = false;
};
