/** Copyright Stewart Allen <sa@grid.space> -- All Rights Reserved */

import { base } from '../../../../geo/base.js';
import { version } from '../../../../moto/license.js';
import {
    evalExportVarsForOp,
    formatGlobalVarsComment,
    formatOpVarsComment,
    getToolProps,
    getUnitScale,
} from '../core/vars.js';

const { util } = base;

/**
 * Resolve a tool's Z home offset in internal millimeters (defaults to 0 when unset).
 * Uses Tool.zHomeOffset() when available, with a fallback for plain tool wrapper objects.
 */
function getToolZHomeOffset(tool) {
    if (!tool) {
        return 0;
    }
    if (typeof tool.zHomeOffset === 'function') {
        const offsetMm = tool.zHomeOffset();
        return Number.isFinite(offsetMm) ? offsetMm : 0;
    }
    const rawTool = tool.tool;
    if (!rawTool) {
        return 0;
    }
    const rawOffset = Number(rawTool.z_home_offset);
    if (!Number.isFinite(rawOffset) || rawOffset === 0) {
        return 0;
    }
    return (rawTool.metric ? 1 : 25.4) * rawOffset;
}

/**
 * @returns {Array} gcode lines
 */
export function cam_export(print, online) {
    const widget = print.widgets[0];
    if (!widget) return;

    const { settings } = print;
    const { device } = settings;

    let i,
        time = 0,
        lines = 0,
        bytes = 0,
        opnum = 0,
        factor = 1,
        output = [],
        spindle = 0,
        newSpindle = 0,
        toolChanges = 0,
        spindleMax = device.spindleMax,
        origin = settings.origin || { x: 0, y: 0, z: 0 },
        space = device.gcodeSpace ? ' ' : '',
        isRML = device.gcodeFExt?.toLowerCase() === 'rml',
        stripComments = device.gcodeStrip || false,
        cmdToolChange = device.gcodeChange || ["M6 T{tool}"],
        cmdSpindle = device.gcodeSpindle || ["M3 S{speed}"],
        cmdDwell = device.gcodeDwell || ["G4 P{time}"],
        cmdOp = device.gcodeOp !== undefined ? device.gcodeOp : (isRML ? [] : ["; starting {op_type} op", "{op_vars}"]),
        axis = { X: 'X', Y: 'Y', Z: 'Z', A: 'A', F: 'F', R: 'R', I: 'I', J: 'J' },
        dev = settings.device,
        spro = settings.process,
        maxZd = spro.camFastFeedZ,
        maxXYd = spro.camFastFeed,
        decimals = base.config.gcode_decimals || 3,
        outDecimals = decimals,
        pos = { x: null, y: null, z: null, a: undefined, f: null, t: null, emit: null },
        line,
        cidx,
        mode,
        point,
        points = 0,
        lastGn = '',
        rewrite_comments = false,
        compact_output = false,
        lasering = false,
        laserOp,
        stock = settings.stock || {},
        stockZMm = stock.z,
        zmax = stock.z,
        runbox = {
            max: { x: -Infinity, y: -Infinity, z: -Infinity },
            min: { x: Infinity, y: Infinity, z: Infinity }
        },
        offset = {
            x: -origin.x,
            y: origin.y,
            z: spro.camOriginTop ? origin.z - zmax : origin.z
        },
        scale = {
            x: 1,
            y: 1,
            z: 1
        },
        consts = {
            box: runbox,
            tool: 0,
            tool_name: "unknown",
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            time_sec: 0,
            time_ms: 0,
            time: 0,
            stock_z: stockZMm,
            vars: formatGlobalVarsComment(spro.camVars),
            op_vars: "",
            op_type: "",
            op_name: "",
            ...evalExportVarsForOp(settings, null, null),
        },
        opExtraConsts = { last_tool: undefined },
        unitScale = getUnitScale(settings);

    // Keep bed bounds, stock_z, and coordinate precision synchronized with origin mode and modal G20/G21 units.
    function updateUnitBounds(nextFactor) {
        factor = nextFactor;
        // Inch output needs at least 5 decimal places (0.00001 in ≈ 0.000254 mm) so
        // rounded helical arc X/Y/I/J stay well inside GRBL's 0.005 mm radius tolerance.
        outDecimals = factor < 1 ? Math.max(decimals, 5) : decimals;
        const isCorner = !spro.camOriginCenter;
        consts.top = (isCorner ? dev.bedDepth : dev.bedDepth / 2) * factor;
        consts.left = (isCorner ? 0 : -dev.bedWidth / 2) * factor;
        consts.right = (isCorner ? dev.bedWidth : dev.bedWidth / 2) * factor;
        consts.bottom = (isCorner ? 0 : -dev.bedDepth / 2) * factor;
        consts.stock_z = stockZMm !== undefined ? stockZMm * factor : undefined;
    }

    updateUnitBounds(1);

    // console.log({ offset, origin, stock });

    function section(section) {
        append();
        online({ section });
    }

    function safeFilename(value) {
        return String(value || '')
            .trim()
            .replace(/[\\/:*?"<>|]+/g, '-')
            .replace(/\s+/g, '-')
            .replace(/-+/g, '-')
            .substring(0, 80);
    }

    function sectionName(index, mode, layerout) {
        const type = safeFilename(mode.type);
        const out = layerout.find(out => out?.tool);
        const tool = out?.tool;

        if (!tool) {
            return `op-${index}-${type}`;
        }

        const number = safeFilename(tool.getNumber());
        const name = safeFilename(tool.getName());

        return name ?
            `op-${index}-${type}_T${number}-${name}` :
            `op-${index}-${type}_T${number}`;
    }

    function append(line) {
        if (line) {
            lines++;
            bytes += line.length;
            if (rewrite_comments) {
                const spos = line.indexOf(';');
                if (spos >= 0) {
                    const left = line.substring(0, spos);
                    const right = '(' + line.substring(spos)
                        .replace(/; /g, '')
                        .replace(/;/g, '') + ')';
                    line = [left, right].join('');
                }
            }
            output.append(line);
        }
        if (!line || output.length > 1000) {
            online(output.join("\r\n"));
            output = [];
        }
    }

    /**
     * Take an array of lines and emit them after:
     * - splitting a string into an array
     * - stripping comments if !isRML and stripComments
     * - applying constant replacements
     * - applying Inch/Millimeter conversions if G20 or G21 are found
     * 
     * @param {string|Array} array - an array of lines or a single string
     * @param {Object} consts - a dictionary of constants to replace
     */
    function filterEmit(array, consts) {
        if (!array) {
            return;
        }
        if (typeof (array) === 'string') {
            array = array.split('\n');
        }
        for (let idx = 0; idx < array.length; idx++) {
            const expanded = print.constReplace(array[idx], consts);
            // Split multi-line macro expansions (such as {vars} and {op_vars}) so
            // gcodeStrip and ;; REWRITE-COMMENTS-PARENS apply cleanly to every line.
            const subLines = String(expanded ?? '').split('\n');
            for (let subLine of subLines) {
                if (subLine.length === 0) {
                    continue;
                }
                if (!isRML && stripComments && (cidx = subLine.indexOf(";")) >= 0) {
                    subLine = subLine.substring(0, cidx).trim();
                    if (subLine.length === 0) continue;
                }
                if (subLine.indexOf('G20') === 0) {
                    updateUnitBounds(1 / 25.4);
                } else if (subLine.indexOf('G21') === 0) {
                    updateUnitBounds(1);
                }
                append(subLine);
            }
        }
    }

    function add0(val, opt, dec = outDecimals) {
        let s = val.toString(),
            d = s.indexOf(".");
        if (d < 0 && dec > 0) {
            return opt ? s : s + '.0';
        } else {
            return val.toFixed(dec);
        }
    }

    /**
     * Move to a point, applies post-processing including for laser/RML, and appends to output
     * @param {Point} out.point - the point to move to
     * @param {Tool} [out.tool] - the tool to move with
     * @param {number} [out.speed] - the speed to move at (in mm/min)
     * @param {number} [out.emit] - the emission state (0=off, 1=on)
     * @param {boolean} [opt.newOp] - whether to force a new operation
     * @param {number} [opt.dx] - the delta X change (if not given, uses out.point.x - pos.x)
     * @param {number} [opt.dy] - the delta Y change (if not given, uses out.point.y - pos.y)
     * @param {number} [opt.dz] - the delta Z change (if not given, uses out.point.z - pos.z)
     * @param {number} [opt.time] - the time to move (in ms) (if not given, calculate from speed)
     */
    function moveTo(out, opt = {}) {
        let laser = out.type === 'laser';
        let newpos = out.point;

        // no point == dwell
        // out.speed = time to dwell in ms
        if (!newpos) {
            // out.speed is dwell duration in ms; accumulate total time in seconds.
            consts.time_sec = out.speed / 1000;
            time += consts.time_sec;
            consts.time_ms = out.speed;
            consts.time = consts.time_sec;
            filterEmit(cmdDwell, consts);
            return;
        }

        const roundDigits = Math.max(decimals, outDecimals);
        newpos.x = util.round(newpos.x, roundDigits);
        newpos.y = util.round(newpos.y, roundDigits);
        newpos.z = util.round(newpos.z, roundDigits);

        // on tool change
        let changeTool = !(out.tool && pos.t) || out.tool.getID() !== pos.t.getID();
        if (changeTool) {
            pos.t = out.tool;
            consts.tool = pos.t.getNumber();
            consts.tool_name = pos.t.getName();
            if (!laserOp && (spro.camToolInit || toolChanges > 0)) {
                filterEmit(cmdToolChange, { ...consts, spindle: newSpindle });
            }
            toolChanges++;
        }

        // on spindle change (deferred from layer transition so it's post-toolchange)
        if (spindleMax && newSpindle && (changeTool || newSpindle !== spindle || opt.newOp)) {
            spindle = newSpindle;
            if (!laserOp) {
                if (spindle > 0) {
                    let speed = Math.abs(spindle);
                    filterEmit(cmdSpindle, { speed, spindle: speed, rpm: speed });
                } else {
                    append("M4");
                }
            }
        }

        // enforce XY origin at start of print
        if (points === 0 || changeTool) {
            pos.x = pos.y = pos.z = 0;
        }

        // split first move to X,Y then Z for that new location
        // safety to prevent tool crashing
        if (points === 0 || changeTool) {
            points++;
            if (spro.camFirstZMax) {
                moveTo({
                    // speed: Infinity,
                    tool: out.tool,
                    point: { x: pos.x, y: pos.y, z: newpos.z, a: newpos.a },
                    emit: 0,
                }, {
                    dx: 0, dy: 0, dz: 1, time: 0
                });
                moveTo({
                    // speed: Infinity,
                    tool: out.tool,
                    point: { x: newpos.x, y: newpos.y, z: newpos.z, a: pos.a },
                    emit: out.emit,
                }, {
                    dx: 1, dy: 1, dz: 0, time: 0
                });
            } else {
                moveTo({
                    // speed: Infinity,
                    tool: out.tool,
                    point: { x: newpos.x, y: newpos.y, z: pos.z, a: pos.a },
                    emit: 0
                }, {
                    dx: 1, dy: 1, dz: 0, time: 0
                });
                moveTo({
                    // speed: Infinity,
                    tool: out.tool,
                    point: { x: newpos.x, y: newpos.y, z: newpos.z, a: newpos.a },
                    emit: out.emit
                }, {
                    dx: 0, dy: 0, dz: 1, time: 0
                });
            }
            points--;
            return;
        }

        // skip arc points for display only
        if (out.emit === -1) {
            return;
        }

        let dx = opt.dx || newpos.x - pos.x,
            dy = opt.dy || newpos.y - pos.y,
            dz = opt.dz || newpos.z - pos.z,
            da = newpos.a != pos.a,
            allowArc = (out.emit === 2 || out.emit === 3) && (dz >= 0 || out.helical),
            gv = allowArc ? out.emit : ((dz >= 0 && out.emit >= 0 && out.emit <= 1) ? out.emit : 1),
            // Arc handedness and center scaling/inversion are already applied once in the pre-pass loop.
            gn = `G${gv}`,
            speed = out.speed,
            // Derive arc flag from the emitted command gv so G1 downgrades never append I/J.
            arc = gv === 2 || gv === 3,
            center = out.center,
            nl = (compact_output && lastGn === gn) ? [] : [gn],
            linearDist = Math.sqrt(dx * dx + dy * dy + dz * dz),
            dist = linearDist;

        // Compute true swept arc / helical distance from start-to-center and end-to-center angles
        // so time estimates and Z-feed throttling are accurate for any arc sweep angle.
        if (arc && center) {
            // center.x/y and dx/dy are already scaled and inverted once in the pre-pass loop.
            const effI = center.x;
            const effJ = center.y;
            const arcRadius = Math.hypot(effI, effJ);
            if (arcRadius > 1e-9) {
                const startAngle = Math.atan2(-effJ, -effI);
                const endAngle = Math.atan2(dy - effJ, dx - effI);
                let sweep = gv === 2 ? (startAngle - endAngle) : (endAngle - startAngle);
                if (sweep < -1e-9) {
                    sweep += Math.PI * 2;
                }
                if (sweep <= 1e-9 && Math.hypot(dx, dy) < 1e-6) {
                    sweep = Math.PI * 2;
                }
                const arcXY = arcRadius * sweep;
                dist = Math.hypot(arcXY, dz);
            }
        }

        // Enforce camFastFeedZ on all downward moves including steep helical arcs; normal thread
        // helices have dist >> |dz|, so maxZd * dist / |dz| leaves their compensated feed intact.
        let zDown = dz < 0 && dist > 0,
            zMaxFeed = zDown && maxZd ? maxZd * dist / Math.abs(dz) : undefined,
            maxf = zDown && zMaxFeed ? Math.min(maxXYd || zMaxFeed, zMaxFeed) : maxXYd || speed,
            feed = Math.min(speed || maxf, maxf),
            newFeed = feed && feed !== pos.f;

        // catch NaN in debugging
        // if (nl.length === 0 || nl[0] === undefined)
        // console.log(out, nl.length, ...nl);

        // drop dup points (all deltas are 0)
        if (!arc && !(dx || dy || dz || da)) {
            return;
        }

        lastGn = gn;

        if (dx || newpos.x !== pos.x || arc) {
            pos.x = newpos.x;
            runbox.min.x = Math.min(runbox.min.x, pos.x);
            runbox.max.x = Math.max(runbox.max.x, pos.x);
            nl.append(space).append(axis.X).append(add0(consts.pos_x = pos.x * factor));
        }
        if (dy || newpos.y !== pos.y || arc) {
            pos.y = newpos.y;
            runbox.min.y = Math.min(runbox.min.y, pos.y);
            runbox.max.y = Math.max(runbox.max.y, pos.y);
            nl.append(space).append(axis.Y).append(add0(consts.pos_y = pos.y * factor));
        }
        if (dz || newpos.z !== pos.z || arc) {
            pos.z = newpos.z;
            runbox.min.z = Math.min(runbox.min.z, pos.z);
            runbox.max.z = Math.max(runbox.max.z, pos.z);
            nl.append(space).append(axis.Z).append(add0(consts.pos_z = pos.z * factor));
        }
        if (da) {
            pos.a = newpos.a;
            nl.append(space).append(axis.A).append(add0(consts.pos_a = pos.a, false, decimals));
        }
        if (newFeed) {
            pos.f = feed;
            nl.append(space).append(axis.F).append(add0(consts.feed = feed * factor, true, decimals));
        }
        if (arc && center) {
            // center.x/y are already scaled and inverted once in the pre-pass loop.
            nl.append(space).append(axis.I).append(add0(center.x * factor, true))
                .append(space).append(axis.J).append(add0(center.y * factor, true));
        }

        // temp hack to support RML1 dialect from a file extensions trigger
        if (isRML) {
            // Check out.emit (0 = rapid, >0 = cut) rather than speed, since rapids carry feedRate and coastline cuts pass 0.
            if (out.emit) {
                if (newFeed) {
                    append(`VS${feed};`);
                }
                nl = [axis.Z, add0(pos.x * factor), ",", add0(pos.y * factor), ",", add0(pos.z * factor), ";"];
            } else {
                nl = ["PU", add0(pos.x * factor), ",", add0(pos.y * factor), ";"];
            }
        }

        if (!lasering && laser) {
            // enable laser
            filterEmit(laserOp.on, consts);
        }

        // if (laser && pos.emit !== out.emit) {
        if (laser) {
            nl.append(space).append(`S${add0(out.emit)}`);
        }

        if (laser) {
            pos.emit = out.emit;
        }

        if (lasering && !laser) {
            // disable laser
            filterEmit(laserOp.off, consts);
        }

        // update lasering state
        lasering = laser;

        // update time calculation
        time += opt.time >= 0 ? opt.time : (dist / (pos.f || 1000)) * 60;
        consts.time = Math.round(time);
        // if (comment && !stripComments) {
        //     nl.append(" ; ").append(comment);
        //     nl.append(" ; ").append(points);
        // }
        append(nl.join(''));
        points++;
    }

    // look for SCALE header directive
    let gcodePre = [];
    for (let line of device.gcodePre) {
        if (line.indexOf(';; SCALE ') === 0) {
            try {
                let map = JSON.parse(line.substring(9));
                if (map.X) scale.x = map.X;
                if (map.Y) scale.y = map.Y;
                if (map.Z) scale.z = map.Z;
                if (map.A) scale.a = map.A;
                if (map.DEC !== undefined) {
                    decimals = parseInt(map.DEC);
                    outDecimals = factor < 1 ? Math.max(decimals, 5) : decimals;
                }
                console.log('export scaling applied', map);
            } catch (e) {
                console.log('malformed scale directive', line);
            }
        } else if (line.indexOf(';; REWRITE-COMMENTS-PARENS') === 0) {
            rewrite_comments = true;
        } else if (line.indexOf(';; DECIMALS') === 0) {
            decimals = parseInt(line.split('=')[1].trim() || 3) || 3;
            outDecimals = factor < 1 ? Math.max(decimals, 5) : decimals;
        } else if (line.indexOf(';; COMPACT-OUTPUT') === 0) {
            compact_output = true;
            stripComments = true;
            space = '';
        } else if (line.indexOf(";; AXISMAP ") === 0) {
            let axmap = JSON.parse(line.substring(11).trim());
            for (let key in axmap) {
                axis[key] = axmap[key];
            }
        } else {
            gcodePre.push(line);
        }
    }

    section('header');
    // Match header bed bounds to the modal unit set by gcodePre before emitting comments.
    let headerFactor = 1;
    for (let preLine of gcodePre) {
        const trimmed = preLine.trim();
        if (trimmed.indexOf('G20') === 0) {
            headerFactor = 1 / 25.4;
        } else if (trimmed.indexOf('G21') === 0) {
            headerFactor = 1;
        }
    }
    updateUnitBounds(headerFactor);
    if (!stripComments) {
        append(`; Generated by Kiri:Moto ${version}`);
        append(`; ${new Date().toString()}`);
        filterEmit(["; Bed left:{left} right:{right} top:{top} bottom:{bottom}"], consts);
        append(`; Stock X:${stock.x?.round(2)} Y:${stock.y?.round(2)} Z:${stock.z?.round(2)}`);
        append(`; Target: ${settings.filter[settings.mode]}`);
        append("; --- process ---");
        for (let pk in spro) {
            if (pk !== "ops" && pk !== "op2" && pk !== "camVars") {
                append("; " + pk + " = " + spro[pk]);
            }
        }
    }
    // Reset to metric before replaying gcodePre so pre-G20 lines keep millimeter values.
    updateUnitBounds(1);

    // collect tool info to add to header
    let toolz = {}, ctool;
    const isOffset = offset && (offset.x || offset.y || offset.z);
    const flipArc = (Boolean(spro.outputInvertX) !== Boolean(spro.outputInvertY)) !== ((scale.x * scale.y) < 0);
    const nonUniformXY = Math.abs(scale.x) !== Math.abs(scale.y);
    const rawPoints = new WeakMap();
    // remap points as necessary for origins, offsets, inversions
    print.output.forEach(layer => {
        // console.log(layer);
        if (!Array.isArray(layer)) {
            return;
        }
        layer.forEach(out => {
            if (out.gcode || out.type === 'lerp') {
                return;
            }
            if (out.tool && out.tool !== ctool) {
                ctool = out.tool;
                // Key by unique scalar tool ID so Tool instances do not all coerce to "[object Object]".
                toolz[out.tool.getID ? out.tool.getID() : out.tool] = ctool;
            }
            point = out.point;
            if (!point) {
                return;
            }
            // Mechanical tool Z home offsets must not shift laser passes.
            const toolZHomeOffset = out.type === 'laser' ? 0 : getToolZHomeOffset(out.tool);
            if (point.mod) {
                // If two records in the same export pass share a point object but use tools
                // with different Z home offsets, clone from the saved pre-transform coordinates.
                const savedRaw = rawPoints.get(point);
                if (!savedRaw || savedRaw.zHomeOffset === toolZHomeOffset) {
                    return;
                }
                point = out.point = Object.assign({}, savedRaw.point);
            } else {
                rawPoints.set(point, {
                    point: { x: point.x, y: point.y, z: point.z, a: point.a },
                    zHomeOffset: toolZHomeOffset,
                });
            }
            // ensure no point is modified twice
            point.mod = 1;
            if (isOffset) {
                point.x += offset.x ?? 0;
                point.y += offset.y ?? 0;
                point.z -= offset.z ?? 0;
            }
            // Shift Z up (positive) or down (negative) by the tool's Z home offset in mm
            // before applying device axis scaling so ;; SCALE Z directives scale uniformly.
            if (toolZHomeOffset) {
                point.z += toolZHomeOffset;
            }
            if (scale) {
                point.x *= scale.x;
                point.y *= scale.y;
                point.z *= scale.z;
            }
            if (point.a && scale.a) {
                point.a *= scale.a;
            }
            if (spro.outputInvertX) point.x = -point.x;
            if (spro.outputInvertY) point.y = -point.y;
            if (spro.camOriginTop) point.z = point.z - zmax;
            if (out.center && (out.emit === 2 || out.emit === 3)) {
                if (nonUniformXY) {
                    // Non-uniform XY scaling turns circular arcs into ellipses; fall back to linear.
                    out.emit = 1;
                    out.center = undefined;
                } else {
                    if (!out.center.mod) {
                        out.center.mod = 1;
                        if (scale) {
                            out.center.x *= scale.x;
                            out.center.y *= scale.y;
                        }
                        if (spro.outputInvertX) out.center.x = -out.center.x;
                        if (spro.outputInvertY) out.center.y = -out.center.y;
                    }
                    if (flipArc) {
                        out.emit = out.emit === 2 ? 3 : 2;
                    }
                }
            }
        });
    });

    if (!stripComments) {
        // emit tools used in comments
        append("; --- tools ---");
        Object.keys(toolz).sort().forEach(tn => {
            let { number, flute_diam, flute_len, metric, z_home_offset } = toolz[tn].tool;
            const numericOffset = Number(z_home_offset);
            const offsetComment = Number.isFinite(numericOffset) && numericOffset !== 0
                ? ` z_home_offset=${numericOffset}`
                : '';
            append(`; tool#=${number} flute=${flute_diam} len=${flute_len} unit=${metric ? 'metric' : 'imperial'}${offsetComment}`);
        });
    }
    // emit gcode preamble
    filterEmit(gcodePre, consts);

    // emit all points in layer/point order
    for (let layerout of print.output) {
        const newmode = layerout.mode;
        if (newmode) {
            if (newmode.type === 'laser on') {
                laserOp = newmode;
            } else if (newmode.type === 'laser off') {
                laserOp = undefined;
                // force tool change in case laser tool matches next tool
                pos.t = undefined;
            }
        }
        const firstOut = layerout[0];
        const newOp = newmode && !newmode.silent && mode !== newmode;
        if (newOp) {
            if (mode && !stripComments) {
                append("; ending " + mode.type + " op after " + Math.round(time) + " seconds");
            }
            mode = newmode;
            if (mode) {
                const isGCodeOp = mode.type === 'gcode' || mode.type === 'laser on' || mode.type === 'laser off';
                const activeToolId = isGCodeOp
                    ? (mode._gcodeLastToolId ?? pos.t?.getID() ?? null)
                    : (mode.tool ?? pos.t?.getID() ?? null);
                opExtraConsts = {
                    op_type: mode.type,
                    op_name: mode.rename || mode.type,
                    op_vars: formatOpVarsComment(mode._opVarValues),
                    ...evalExportVarsForOp(settings, mode, activeToolId),
                    // Explicitly clear last_tool on non-gcode ops so QuickJS does not retain stale globals.
                    last_tool: isGCodeOp && activeToolId != null
                        ? (getToolProps(settings, activeToolId, unitScale) || undefined)
                        : undefined,
                };
                section(sectionName(opnum++, mode, layerout));
                if (cmdOp && cmdOp.length) {
                    filterEmit(cmdOp, { ...consts, ...opExtraConsts });
                }
            }
        }
        newSpindle = layerout.spindle;
        // iterate over layer output records
        layerout.forEach((out, ind) => {
            if (out.type === 'lerp') {
                // suppress display only lerp points
                return;
            }
            if (out.gcode && Array.isArray(out.gcode)) {
                filterEmit(out.gcode, { ...consts, ...opExtraConsts });
            } else {
                moveTo(out, { newOp: ind === 0 ? newOp : false });
            }
        });
        if (lasering && laserOp) {
            // disable laser
            filterEmit(laserOp.off, consts);
            lasering = false;
        }
    }

    if (mode && !stripComments) {
        append("; ending " + mode.type + " op after " + Math.round(time) + " seconds");
    }

    // emit gcode post
    section('footer');
    filterEmit(device.gcodePost, consts);

    // flush buffered gcode
    append();

    print.time = time;
    print.lines = lines;
    print.bytes = bytes + lines - 1;
    print.bounds = runbox;
};
