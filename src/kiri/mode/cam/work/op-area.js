/** Copyright Stewart Allen <sa@grid.space> -- All Rights Reserved */

// todo: surface offset pattern
// todo: trace dogbones, merge overlap

import { CamOp } from '../core/op.js';
import { Tool } from '../core/tool.js';
import { newSlice } from '../../../core/slice.js';
import { newPoint } from '../../../../geo/point.js';
import { newPolygon } from '../../../../geo/polygon.js';
import { polygons as POLY } from '../../../../geo/polygons.js';
import { base, util as base_util } from "../../../../geo/base.js";
import { tip2tipJoin } from '../../../../geo/paths.js';
import { CAM } from './init-work.js';
import { DropCutter, generateFilletPaths } from './fillet.js';
import { spiralizeLoops } from './spiral.js';
import { prunePolysInHoles } from './contour-holes.js';

const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;
const clib = self.ClipperLib;
const ctyp = clib.ClipType;
const ptyp = clib.PolyType;
const cfil = clib.PolyFillType;
const ts_eps = 0.01;
const linearClearWallGap = 0.05;
const linearClearWallGapToolFactor = 0.05;
// TODO: bound accumulated 3D deviation before merging; slope comparisons can flatten curves.
const surfaceSlopeMerge = false;
const surfaceSlopeMergeEps = 0.01;
const surfaceSlopeMergeFlatEps = 0.05;
const surfaceSlopeMergeColinearEps = 0.01;
const surfaceSlopeMergePointEps = 0.00001;

class OpArea extends CamOp {
    constructor(state, op) {
        super(state, op);
        // Default to empty array so prepare() is safe even when invoked without slice().
        this.fillets = [];
    }

    async slice(progress) {
        let { op, state } = this;
        let { direction, down, expand, flats, flatOff, follow } = op;
        let {
          // clipToBottomProfile: when true (set by OpPocket), restricts higher
          // Z slices to the footprint of the pocket bottom profile
          clipToBottomProfile,
          // limitPart: when true, restricts tool motion to stay within outer part footprint
          limitPart,
          // limitPocket: when true, restricts tool motion to stay within selected pocket bounds
          limitPocket,
          // mode: clearing mode ('clear', 'trace', 'fillet', or 'surface')
          mode,
          // outline: when true, ignores interior voids and processes perimeter outline only
          outline,
          // over: tool stepover distance override or fraction of tool diameter
          over,
          // rename: custom layer label or operation name override
          rename,
          // smooth: smoothing factor for polygon contour jaggies
          smooth,
          // tool: tool configuration ID or object
          tool
        } = op;
        let { addSlices, axisIndex, color, cutTabs, settings } = state;
        let { shadowAt, setToolDiam, tabs, widget, workarea } = state;

        let areaTool = new Tool(settings, tool);
        let smoothVal = (smooth ?? 0) / 10;
        let toolDiam = this.toolDiam = areaTool.fluteDiameter();
        let toolOver = this.toolOver = areaTool.getStepSize(over);
        let zTop = workarea.top_z;
        let zBottom = workarea.bottom_z;
        let shadowBase = state.shadow.base;
        // Outer part shadow profiles (ignoring any interior holes) for part bounds limiting
        let shadowBaseOuter = shadowBase ? shadowBase.map(p => {
            let outer = p.clone(true);
            outer.inner = undefined;
            return outer;
        }) : [];
        let thruHoles = state.shadow.holes;
        let roundSharps = settings.process.camRoundCorners;

        // get these once and re-use for each area
        let vertices = (mode === 'surface' || mode === 'fillet') ?
            widget.getGeoVertices({ unroll: true, translate: true }) :
            undefined;

        // Only append tab tops for surface terrain; fillet mode handles tabs directly via queryWithTabs.
        if (mode === 'surface' && vertices && tabs?.length) {
            // Include tab tops in terrain so tool collision protects the full footprint.
            let tabVertices = [];
            for (let tab of tabs) {
                for (let triangle of tab.poly.earcut()) {
                    triangle.setCounterClockwise();
                    for (let point of triangle.points) {
                        tabVertices.push(point.x, point.y, tab.top);
                    }
                }
            }
            let terrain = new Float32Array(vertices.length + tabVertices.length);
            terrain.set(vertices);
            terrain.set(tabVertices, vertices.length);
            vertices = terrain;
        }

        // also updates tab offsets
        setToolDiam(toolDiam);

        // selected area polygons: surfaces and edges
        let { devel, edgeangle } = settings.controller;
        let polys = [];
        let stack = [];
        let surfaces = this.surfaces = [];
        let fillets = this.fillets = [];
        let areas = this.areas = [ stack ];
        let aminz = Infinity;

        function newArea() {
            if (stack.length) {
                stack = [];
                areas.push(stack);
            }
        }

        function newLayer(z) {
            stack.push(newSlice(z));
            return stack.peek();
        }

        // gather area selections
        if (!op.shadow)
        for (let arr of (op.areas[widget.id] ?? [])) {
            let poly = newPolygon().fromArray(arr);
            aminz = Math.min(aminz, poly.minZ());
            polys.push(poly);
            // user-selected traces are not rotated
            // those based on shadow (outline, rough) are
            if (!op.rotated && axisIndex) {
                // traces come from unrotatead widget edges
                poly.applyRotations(axisIndex);
            }
        }

        // connect open poly edge segments into closed loops (when possible)
        // surface and edge selections produce open polygons by default
        polys = POLY.reconnect(polys, false);
        polys = [ ...polys.filter(p => p.isOpen()), ...POLY.nest(polys.filter(p => p.isClosed())) ];

        // Align open polylines with the winding direction relative to the slice
        // shadow.  We calculate a test point slightly offset along the
        // perpendicular right-hand normal of the first non-trivial segment of the
        // polyline (or, more accurately, the projection of that segment onto the xy
        // plane).
        //
        // If this test point lies inside the slice shadow (solid body), it means
        // the right side of the path points inside, so we reverse the polyline to
        // ensure that the right side (positive offset / "outside") always points
        // outward into the air.
        //
        // There are a few corner cases (pun intended) that require this check
        // to be slightly more complex. An open polyline that separates
        // a flat face from a taller feature lies completely within the shadow
        // at its z height, and so both the left and right normals will test as
        // "inside" the part. As a simple example, consider a model of stairs. The
        // line that separates the tread on the bottom step from the riser of
        // the next step up demonstrates this issue: the shadow at that height
        // contains the face of the bottom step and the cross-section of the top
        // step. To avoid this issue, we instead test against the shadow from a
        // small epsilon (0.01) above the z height of the segment.
        //
        // However, this workaround introduces another edge case: if the
        // selected polyline is on a local top edge (in the stair example,
        // imagine any edge around the perimeter of the top step), the shadow
        // above that layer will either be empty (if this is the tallest feature
        // in the model) or locally empty but with irrelevant other
        // cross-sections from taller features. In either of these cases, both
        // points will test as "outside" the part. If this happens, we fall back
        // to the testing with the shadow at the given z height.
        //
        // This check runs once per unconnected group of merged segments in a trace.
        // It uses the cached 2D slice shadows, which fully handles sloped and
        // Z-varying curves.
        //
        // This test is only performed for open polygons, since closed shapes are
        // handled by Clipper's offset functionality which automatically fixes
        // winding order issues.
        if (shadowAt) {
          for (let poly of polys) {
            // Only open paths of length > 1 need winding orientation alignment
            if (poly.open && poly.points.length > 1) {
              let p1 = null,
                p2 = null;

              // Find the first segment with an XY projection length greater than
              // precision_merge to avoid division-by-zero or precision issues on
              // vertical/micro segments.
              for (let i = 0; i < poly.points.length - 1; i++) {
                let pt1 = poly.points[i];
                let pt2 = poly.points[i + 1];
                let dx = pt2.x - pt1.x;
                let dy = pt2.y - pt1.y;
                let distSq = dx * dx + dy * dy;
                if (distSq > base.config.precision_merge_sq) {
                  p1 = pt1;
                  p2 = pt2;
                  break;
                }
              }

              // If a valid non-vertical segment was found, perform the containment check
              if (p1 && p2) {
                let dx = p2.x - p1.x;
                let dy = p2.y - p1.y;
                let len = Math.sqrt(dx * dx + dy * dy);

                // Perpendicular right normal in the XY plane (z-component is zeroed out)
                let nx = dy / len;
                let ny = -dx / len;

                // Midpoint of the segment
                let mid = newPoint(
                  (p1.x + p2.x) / 2,
                  (p1.y + p2.y) / 2,
                  (p1.z + p2.z) / 2
                );

                // Test points offset along the right and left normal vectors using local epsilon
                let testRight = newPoint(
                  mid.x + nx * ts_eps,
                  mid.y + ny * ts_eps,
                  mid.z
                );
                let testLeft = newPoint(
                  mid.x - nx * ts_eps,
                  mid.y - ny * ts_eps,
                  mid.z
                );

                // Retrieve the cumulative slice shadow above mid.z (+0.01) to probe
                // 2D cross-sections of feature walls and pockets rising above a floor or step.
                let shadowAbove = await shadowAt(mid.z + 0.01);
                let inRight = shadowAbove ? testRight.isInPolygon(shadowAbove) : false;
                let inLeft = shadowAbove ? testLeft.isInPolygon(shadowAbove) : false;

                let shadow = null;
                // If exactly one side is inside shadowAbove, a local feature wall/step rises above mid.z.
                // If both sides are outside (e.g. local top rim, even if taller features exist elsewhere)
                // or both sides are inside (only possible if the model has
                // overhangs), fall back to shadowAt(mid.z).
                if (inRight !== inLeft) {
                  shadow = shadowAbove;
                } else {
                  shadow = await shadowAt(mid.z);
                }

                if (shadow) {
                  // If the right side points inside the part shadow (material),
                  // reverse the path so the right side points outward into the air.
                  if (testRight.isInPolygon(shadow)) {
                    poly.reverse();
                  }
                }
              }
            }
          }
        }

        // gather surface selections per connected seed so pockets at different Z heights stay separate
        if (!op.shadow) {
            let seedFaces = op.surfaces?.[widget.id] ?? [];
            if (seedFaces.length) {
                let vert = widget.getGeoVertices({ unroll: true, translate: true }).map(v => v.round(4));
                let followRadians = (follow ?? edgeangle ?? 5) * DEG2RAD;
                let visitedFaces = new Set();
                let surfacePolys = [];
                for (let seedFace of seedFaces) {
                    // Skip seeds already absorbed by an earlier connected surface flood-fill
                    if (visitedFaces.has(seedFace)) {
                        continue;
                    }
                    let groupFaces = CAM.surface_find(widget, [ seedFace ], followRadians);
                    let uniqueFaces = [];
                    for (let face of groupFaces) {
                        if (!visitedFaces.has(face)) {
                            visitedFaces.add(face);
                            uniqueFaces.push(face);
                        }
                    }
                    let facePolys = [];
                    for (let face of uniqueFaces) {
                        let i = face * 9;
                        facePolys.push(newPolygon()
                            .add(vert[i++], vert[i++], vert[i++])
                            .add(vert[i++], vert[i++], vert[i++])
                            .add(vert[i++], vert[i++], vert[i++])
                        );
                    }
                    // Reject only degenerate zero-area triangles (e.g. vertical wall slivers) before unioning
                    // and before computing group Z bounds so tiny valid corner facets stay intact to bridge
                    // adjacent faces without vertical slivers pulling the pocket floor Z downward.
                    facePolys = facePolys.filter(facePoly => facePoly.area() > 1e-6);
                    if (!facePolys.length) {
                        continue;
                    }
                    let groupMinZ = Infinity;
                    let groupMaxZ = -Infinity;
                    for (let facePoly of facePolys) {
                        for (let pt of facePoly.points) {
                            if (pt.z < groupMinZ) groupMinZ = pt.z;
                            if (pt.z > groupMaxZ) groupMaxZ = pt.z;
                        }
                    }
                    if (Number.isFinite(groupMinZ)) {
                        aminz = Math.min(aminz, groupMinZ);
                    }
                    // Union triangles belonging to this connected surface and stamp its own floor/ceiling Z bounds
                    let groupPolys = POLY.union(facePolys, 0.001, true);
                    if (Number.isFinite(groupMinZ)) {
                        POLY.setZ(groupPolys, groupMinZ);
                    }
                    for (let groupPoly of groupPolys) {
                        groupPoly._fromSurface = true;
                        if (Number.isFinite(groupMaxZ)) {
                            groupPoly._surfaceMaxZ = groupMaxZ;
                        }
                    }
                    surfacePolys.push(...groupPolys);
                }
                if (surfacePolys.length) {
                    if (mode === 'surface') {
                        // Keep 3D contour mode unioned in XY so drop-cutting spans seamlessly across adjacent patches
                        let mergedSurfaces = POLY.union(surfacePolys, 0.001, true);
                        if (Number.isFinite(aminz)) {
                            POLY.setZ(mergedSurfaces, aminz);
                        }
                        for (let surfacePoly of mergedSurfaces) {
                            surfacePoly._fromSurface = true;
                        }
                        polys.push(...mergedSurfaces);
                    } else {
                        // Merge only coplanar/matching-Z surface regions so pockets at different heights remain separate
                        polys.push(...unionPolysByZ(surfacePolys, 0.001));
                    }
                }
            }
        }

        // use part shadow instead of areas or surfaces
        if (op.shadow) {
            let cloned = shadowBase.clone(true);
            for (let poly of cloned) {
                aminz = Math.min(aminz, poly.minZ());
            }
            polys.push(...cloned);
        }

        // smoothing for jaggies usually caused by vertical walls
        if (smoothVal) {
            let open = polys.filter(p => p.isOpen());
            let closed = polys.filter(p => p.isClosed())
                .map(poly => {
                    let polyMinZ = poly.minZ();
                    let smoothed = POLY.offset(POLY.offset([ poly ], smoothVal), -smoothVal);
                    // Preserve each polygon's own finite Z (avoiding Infinity on empty/invalid polys).
                    if (Number.isFinite(polyMinZ)) {
                        POLY.setZ(smoothed, polyMinZ);
                    }
                    if (poly._fromSurface) {
                        for (let smoothedPoly of smoothed) {
                            smoothedPoly._fromSurface = true;
                            smoothedPoly._surfaceMaxZ = poly._surfaceMaxZ;
                        }
                    }
                    return smoothed;
                }).flat();
            polys = [ ...open, ...closed ];
        }

        // expand selections (flattens z variable polys)
        if (Math.abs(expand) > 0) {
            let open = polys.filter(p => p.isOpen());
            let expandedPolys = [];
            for (let poly of polys.filter(p => !p.open)) {
                let polyMinZ = poly.minZ();
                let expanded = POLY.expand([ poly ], expand);
                if (expanded) {
                    let flatExpanded = expanded.flat().filter(Boolean);
                    if (Number.isFinite(polyMinZ)) {
                        POLY.setZ(flatExpanded, polyMinZ);
                    }
                    if (poly._fromSurface) {
                        for (let expandedPoly of flatExpanded) {
                            expandedPoly._fromSurface = true;
                            expandedPoly._surfaceMaxZ = poly._surfaceMaxZ;
                        }
                    }
                    expandedPolys.push(...flatExpanded);
                }
            }
            // re-merge after expansion in case it produces overlap, keeping distinct surface Z heights separate outside contour mode
            let mergedExpanded = mode === 'surface'
                ? POLY.union(expandedPolys, 0.00001, true)
                : unionPolysByZ(expandedPolys, 0.00001);
            polys = [ ...open, ...mergedExpanded ];
        }

        // filter out invalid polys (including degenerate 2-point segments for offset traces)
        polys = polys.filter(p => {
            if (!p) return false;
            if (p.isOpen() && (mode === 'trace' || mode === 'fillet')) {
                if (p.length < 2) return false;
                if (mode === 'trace' && p.length === 2 && op.tr_type !== 'none' && p.points) {
                    const [p0, p1] = p.points;
                    return Math.hypot(p1.x - p0.x, p1.y - p0.y) > 0;
                }
                return true;
            }
            return p.length >= 3;
        });

        // Pre-build a single shared DropCutter across all selected fillet trace bounds
        let filletDropCutter;
        if (mode === 'fillet' && polys.length) {
            let roi = { minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity };
            for (let tracePoly of polys) {
                let traceBounds = tracePoly.getBounds3D();
                roi.minX = Math.min(roi.minX, traceBounds.min.x);
                roi.maxX = Math.max(roi.maxX, traceBounds.max.x);
                roi.minY = Math.min(roi.minY, traceBounds.min.y);
                roi.maxY = Math.max(roi.maxY, traceBounds.max.y);
            }
            let roiPadding = (op.fillet_len ?? 5) + Math.max(toolDiam, areaTool.shaftDiameter()) / 2;
            roi.minX -= roiPadding;
            roi.maxX += roiPadding;
            roi.minY -= roiPadding;
            roi.maxY += roiPadding;
            filletDropCutter = new DropCutter({
                vertices,
                tool: areaTool,
                zBottom,
                roi
            });
        }

        // process each area separately
        let proc = 0;
        let pinc = 1 / polys.length;
        for (let area of polys) {
            let bounds = area.getBounds3D();
            let ts_off = toolDiam / 2 + (op.leave_xy ?? 0) + ts_eps;
            let offopt = {
                arc: 250,
                join: roundSharps ? ClipperLib.JoinType.jtRound : undefined,
                clean: true,
                simple: false,
                cleanDist: 10,
                minArea: 0.01,
            };

            if (outline) {
                // remove inner voids when processing outline only
                area.inner = undefined;
            }

            newLayer().output()
                .setLayer("area", { line: 0xff8800 }, false)
                .addPolys([ area ]);

            newArea();

            if (mode === 'clear') {
                /**
                 * Area Clearing Algorithm Overview:
                 * Generates 2D toolpaths for area, pocket, rough, and flat clearing operations
                 * across a series of Z slice depths.
                 *
                 * The algorithm for this isn't complicated, but there are a few non-obvious bits so
                 * I've done my best to explain it here. The goal is to compute the "allowed" area for
                 * the tool to go, then clear as much of the selected area as we can without leaving
                 * that safe area. What "allowed" means is modified based on the input flags
                 * (limitPocket, limitPart, clipToBottomProfile, ignore, omitthru). This may seem a
                 * little overcomplicated at first: a simpler approach would just be to take the
                 * input pocket, clip it to the walls, then inset it by the tool radius. However,
                 * that approach misses a few important cases: by taking the approach detailed
                 * below, we allow the center of the tool to move outside of the input pocket when
                 * it's safe to do so, which can clear sections narrower than the tool which are
                 * adjacent to empty space.
                 *
                 * This is what happens at each z-slice:
                 *
                 * We start with the area to be cleared. This might just be the selected pocket, or
                 * it might be one profile from a rough operation. It may also have been modified by
                 * a setting like "leave stock xy" by the time we get here.
                 *
                 * First, we offset the area by the tool radius. In most cases, we offset *out*
                 * (expand the area). If we could move the center of the tool around the outer
                 * perimeter of that offset shape, the edge of the tool would trace around the
                 * outside of the desired clearing area. 
                 *
                 * The one exception is when the `limitPocket` flag is set to true. This means that
                 * we should restrict the tool's movement so that it never leaves the input area, so
                 * we *shrink* the area by the tool radius.  If we move the center of the tool
                 * around the perimeter of this inset area, the edge of the tool traces along the
                 * *inside* edge of the desired clearing area. This is effectively a "shortcut" to
                 * limiting the movement of the tool to stay within the pocket. Note that if the
                 * area has sections narrower than the tool diameter, this can result in multiple
                 * disjoint regions to be cleared. For simplicity, I've explained the rest of this
                 * algorithm as if we're left with one contiguous region, but the logic (and code)
                 * work just as well for multiple regions.
                 *
                 * If the `ignore` flag is set, we're done, and move on to generating the clearing
                 * toolpath to clear this entire area. Otherwise, we continue.
                 *
                 * Next, we slice the part at the current working z-height plus a small positive
                 * epsilon. This gives us the boundaries that the tool must stay within. (The
                 * upward shift is to account for any plane surfaces at exactly our current Z; we
                 * can safely move over those). If the `limitPart` flag is set, we also include the
                 * base shadow (the global part outline, shifted up to our current height) as a
                 * "wall" in this computation. We take those walls and *inset* them by the tool
                 * radius, which gives us the safe region that the tool center can occupy without
                 * colliding with any walls (or, if `limitPart` was set, moving outside of the part
                 * boundary). The `omitthru` flag drops any interior contours from the base shadow
                 * (which represent the outlines of holes that extend all the way through the part),
                 * which we can do safely because they don't represent "walls" like the part outline
                 * does.
                 *
                 * Finally, we clip the "desired" region from the first step so that it stays within
                 * the "walls" region from the second step. The result is the region which is both
                 * desired to be cleared and can be safely cleared. If `clipToBottomProfile` is set,
                 * we make one last modification: we look ahead to see what gets cleared at the
                 * lowest level of our cut, then clip the resulting path to that. This is set
                 * implicitly by the `pocket` operation, so that we don't waste time clearing an
                 * expanded version of the profile above what we're ultimately going to want to cut.
                 *
                 * Finally, we pass the generated contour(s) on to toolpath generation, where the
                 * `walls` and `clearing` flags dictate what toolpath is generated.
                 *
                 * All Flags:
                 * - limitPocket: Restricts tool center to remain strictly within selected pocket boundary (insets by tool radius).
                 * - limitPart: Clips toolpath area to stay inside outer part footprint (shadowBaseOuter inset by tool radius).
                 * - clipToBottomProfile: Constrains upper Z slices to the bottom pocket footprint (set by OpPocket).
                 * - ignore: Bypasses shadow wall obstacle subtraction, cutting through interior model walls.
                 * - omitthru: Filters thru-hole shadows so tool motion ignores thru-holes and cuts continuously.
                 * - clearing: 'pocket' for concentric stepover offsets; 'linear' for parallel scanline clearing; 'spiral' for continuous spiralized offsets.
                 * - walls: Restricts output to boundary perimeter passes without inward stepover fill.
                 */
                let zMov = flatOff ?? 0;
                const fromSurface = Boolean(area._fromSurface);
                const areaMinZ = bounds.min.z;
                const areaMaxZ = area._surfaceMaxZ ?? area.maxZ();
                let zs;
                if (flats) {
                    zs = flats.filter(z => z <= zTop && z >= zBottom).map(v => v + zMov);
                } else if (fromSurface) {
                    // For surface-selected pockets, stop at this pocket's own floor Z clamped to [zBottom, zTop]
                    // and skip pockets sitting strictly above zTop (e.g. excluded by ov_topz).
                    if (!Number.isFinite(areaMinZ) || areaMinZ > zTop + 1e-5) {
                        zs = [];
                    } else {
                        let zTarget = Math.max(zBottom, Math.min(zTop, areaMinZ));
                        if (down) {
                            if (zTop - zTarget > 1e-5) {
                                zs = base_util.lerp(zTop, zTarget, down);
                                // Snap final pass to exact zTarget to eliminate floating-point drift from lerp
                                if (zs.length) {
                                    zs[zs.length - 1] = zTarget;
                                }
                            } else {
                                // Emit a single facing pass when the pocket floor coincides with zTop
                                zs = [ zTarget ];
                            }
                        } else {
                            zs = [ zTarget ];
                        }
                    }
                } else {
                    zs = down ? base_util.lerp(zTop, zBottom, down) : [ bounds.min.z ];
                }
                let zroc = 0;
                let zinc = 1 / zs.length;
                let lzo;

                let toolRadius = toolDiam / 2 + (op.leave_xy ?? 0);

                if (!zs.length) {
                    proc += pinc;
                    progress(proc, 'clear');
                    continue;
                }

                /**
                 * Helper function to compute the clipped area-to-be-machined for a given target Z height.
                 * Applied uniformly across clearing operations (pocket, rough, flats).
                 *
                 * @param {Polygon} targetArea - 2D/3D polygon representing the target boundary selection
                 * @param {number} targetZ - target Z plane height for slicing and clipping
                 * @param {Polygon[]} [prefetchedShadow] - optional already-fetched and omitthru-filtered shadow at targetZ + 0.01
                 * @returns {Promise<Polygon[]>} clipped clearable toolpath boundary polygons at targetZ
                 */
                async function computeAreaToBeMachined(targetArea, targetZ, prefetchedShadow) {
                    let expandedArea;
                    if (op.limitPocket) {
                        // Limit the whole tool to stay within selected pocket bounds: inset pocket boundary by tool radius
                        expandedArea = POLY.offset([ targetArea ], -toolRadius, { z: targetZ, ...offopt });
                    } else {
                        // Expand selected area by tool radius to allow tool center to extend into open air boundaries
                        expandedArea = POLY.offset([ targetArea ], toolRadius, { z: targetZ, ...offopt });

                        if (op.limitPart && shadowBaseOuter && shadowBaseOuter.length) {
                            // Limit tool to stay within part bounds: trim to outer part footprint (shadowBaseOuter) inset by tool radius
                            let partLimit = POLY.offset(shadowBaseOuter.map(p => p.clone(true)), -toolRadius, { z: targetZ, ...offopt });
                            expandedArea = POLY.trimTo(expandedArea, partLimit) || [];
                        }
                    }

                    // When op.ignore is set, bypass shadow clipping entirely; reuse prefetched shadow when available
                    let shadow = op.ignore
                        ? []
                        : (prefetchedShadow !== undefined ? prefetchedShadow : await shadowAt(targetZ + 0.01));
                    if (!op.ignore && prefetchedShadow === undefined && op.omitthru && shadow.length) {
                        shadow = omitMatching(shadow, thruHoles);
                    }

                    // Subtract solid part wall obstacles (offset by tool radius) from clearable area
                    let clip = [];
                    let wallObstacles = shadow && shadow.length ?
                        POLY.offset(shadow, toolRadius, { z: targetZ, ...offopt }) : [];
                    if (wallObstacles.length) {
                        POLY.subtract(expandedArea, wallObstacles, clip, undefined, undefined, 0);
                    } else {
                        clip = expandedArea;
                    }

                    POLY.setZ(clip, targetZ);
                    return clip;
                }

                // Identify the z-plane of the pocket (maximum Z height of points in the pocket polygon),
                // clamped to [zBottom, zTop] for surface-selected pockets so ov_topz/ov_botz overrides apply.
                let pocketZ = fromSurface
                    ? Math.max(zBottom, Math.min(zTop, areaMaxZ))
                    : area.maxZ();

                /**
                 * pocketBottomArea: Pre-computed milling boundary calculated at pocketZ (the pocket floor/bottom depth).
                 * When clipToBottomProfile is enabled (e.g. for pocket ops), this bounding area ensures that slices at higher
                 * Z planes (z > pocketZ) are strictly constrained/trimmed to the footprint of the target pocket feature,
                 * preventing toolpaths from expanding into unrelated open-air regions above surrounding geometry.
                 */
                let pocketBottomArea = clipToBottomProfile ? await computeAreaToBeMachined(area, pocketZ) : undefined;

                outer: for (;;)
                for (let z of zs) {
                    let slice = newLayer(z);
                    let layers = slice.output();
                    let shadow = await shadowAt(z + 0.01);
                    // Filter omitted thru-holes from shadow for roughing/outline backward compatibility
                    if (op.omitthru) {
                        shadow = omitMatching(shadow, thruHoles);
                    }
                    // Compute travel boundary that triggers up-and-over retract moves
                    let tool_shadow = [
                        ...POLY.offset(shadow, [  ts_off ], { count: 1, z, ...offopt }),
                        ...POLY.offset(shadow, [ -ts_off ], { count: 1, z, ...offopt }),
                    ];
                    let outs = [];
                    let targetZ = z - zMov;

                    // Compute clipped area-to-be-machined at current slice Z height (reuse shadow when zMov === 0)
                    let clip = await computeAreaToBeMachined(area, targetZ, zMov === 0 ? shadow : undefined);

                    // When clipToBottomProfile is enabled (pocket ops), restrict the slice's clearable area to pocketBottomArea.
                    // This constrains machining at higher Z levels to the footprint of the pocket feature floor.
                    if (clipToBottomProfile && pocketBottomArea && pocketBottomArea.length && clip && clip.length) {
                        let pocketBottomAtZ = pocketBottomArea.map(p => p.clone(true));
                        POLY.setZ(pocketBottomAtZ, targetZ);
                        clip = POLY.trimTo(clip, pocketBottomAtZ) || [];
                        POLY.setZ(clip, targetZ);
                    }

                    if (op.clearing === 'linear') {
                        let perimeter = outs;
                        perimeter.push(...clip);
                        if (!op.walls && perimeter.length) {
                            let finish_cut = op.finish_cut ?? 0;
                            let fillSource = perimeter;
                            if (finish_cut != 0) {
                                // Emit an inner finish pass in linear clear mode before generating fill.
                                fillSource = [];
                                POLY.offset(perimeter, [ -finish_cut ], {
                                    count: 1, outs: fillSource, flat: true, z: targetZ, ...offopt
                                });
                                outs.push(...fillSource);
                            }
                            let fillArea = [],
                                fillGap = Math.max(linearClearWallGap, toolDiam * linearClearWallGapToolFactor);
                            POLY.offset(fillSource, [ -fillGap ], {
                                count: 1, outs: fillArea, flat: true, z: targetZ, ...offopt
                            });
                            let fill = linearClear(fillArea, toolOver, toolDiam);
                            let linearClearRoute = {
                                boundary: fillArea,
                                tolerance: fillGap * 1.1
                            };
                            outs.forEach(poly => poly.linearClearRoute = linearClearRoute);
                            fill.forEach(poly => poly.linearClearRoute = linearClearRoute);
                            alignPerimeterToFill(perimeter, fill);
                            outs.push(...fill);
                        }
                    } else if (op.clearing === 'spiral') {
                        // The clip polygon is already the outermost safe tool-center boundary at targetZ.
                        let finish_cut = op.finish_cut ?? 0;
                        let stepCount = op.steps ?? 999;
                        if (finish_cut !== 0) {
                            // Keep outer finish pass separate so bulk interior rings spiralize cleanly
                            let finishLoops = clip.map(p => p.clone(true));
                            POLY.setZ(finishLoops, targetZ);
                            let innerLoops = [];
                            if (finishLoops.length && !op.walls) {
                                POLY.offset(finishLoops, [ -finish_cut, -toolOver ], {
                                    count: stepCount, outs: innerLoops, flat: true, z: targetZ, ...offopt
                                });
                            }
                            let spiralInner = spiralizeLoops(innerLoops, {
                                climb: direction === 'climb',
                                stepOver: toolOver,
                                boundary: clip
                            });
                            outs.push(...spiralInner, ...finishLoops);
                        } else {
                            let rawLoops = clip.map(p => p.clone(true));
                            POLY.setZ(rawLoops, targetZ);
                            if (!op.walls && clip.length) {
                                POLY.offset(clip, [ -toolOver ], {
                                    count: stepCount, outs: rawLoops, flat: true, z: targetZ, ...offopt
                                });
                            }
                            outs.push(...spiralizeLoops(rawLoops, {
                                climb: direction === 'climb',
                                stepOver: toolOver,
                                boundary: clip
                            }));
                        }
                        const hasActiveTabs = Boolean(tabs?.some(tab => tab.top >= z - 1e-4));
                        const fullSpiralCleared = !op.walls &&
                            !op.flats &&
                            !(op.steps > 0) &&
                            !op.omitouter &&
                            !op.omitinner &&
                            !hasActiveTabs &&
                            toolOver <= toolDiam + 1e-6 &&
                            Math.abs(op.finish_cut ?? 0) <= toolDiam + 1e-6;
                        slice.spiralFloorZ = targetZ + (op.leave_z ?? 0);
                        if (fullSpiralCleared) {
                            // On jeffs-working-branch, `clip` is already the nested outer tool-center
                            // boundary at targetZ (preserving .inner island holes).
                            slice.spiralClearedBounds = clip.map(poly => poly.clone(true));
                        }
                    } else {
                        // The clip polygon represents the outermost safe tool-center boundary.
                        // Add initial boundary pass to output.
                        outs.push(...clip);

                        // Generate inward concentric offsets using stepover
                        let offsets = [];
                        let finish_cut = op.finish_cut ?? 0;
                        if (finish_cut != 0) {
                            offsets.push(-finish_cut);
                        }
                        offsets.push(-toolOver);

                        // Offset inwards from the safe boundary
                        if (clip.length) {
                            POLY.offset(clip, offsets, {
                                count: op.walls ? 0 : (op.steps ?? 999), outs, flat: true, z: targetZ, ...offopt
                            });
                        }
                    }
                    // if we see no offsets, re-check the mesh bottom Z then exit
                    if (outs.length === 0) {
                        if (op.flats) {
                            // Keep processing lower flats; break only after the final flat.
                            if (z === zs.peek()) {
                                break outer;
                            }
                            continue;
                        }
                        if (!fromSurface && bounds && lzo > bounds.min.z && Math.abs(z - bounds.min.z) > 1e-6) {
                            // try a bottom layer matching bottom of selection
                            zs = [ bounds.min.z ];
                            bounds = undefined;
                            continue outer;
                        }
                        // terminate z descent when no further output possible
                        break outer;
                    }
                    // support legacy outline features (allow both omitouter and omitinner together)
                    if (op.omitouter) {
                        outs = omitOuter(outs);
                    }
                    if (op.omitinner) {
                        outs = omitInner(outs);
                    }
                    // cut tabs when present
                    if (tabs.length) outs = cutTabs(tabs, outs);
                    // for roughing backward compatability
                    if (op.leave_z) {
                        for (let out of outs)
                            for (let p of out.points)
                                p.z += op.leave_z;
                    }
                    // add tabs to travel boundaries
                    if (tabs.length) {
                        let tab_shadows = tabs.filter(t => t.top >= z).map(t => t.poly);
                        if (tab_shadows) tool_shadow.push(...tab_shadows);
                    }
                    POLY.setWinding(outs.filter(poly => !poly.isOpen()), direction === 'climb');
                    // store travel boundary that triggers up and over moves.
                    // Only include the raw `area` polygon when `limitPocket` restricts all
                    // toolpaths strictly inside `area`; otherwise toolpaths expand outside
                    // `area` into open air by toolRadius and concentric stepovers legitimately
                    // cross `area`'s open-air edges (solid walls remain in `shadow` and `tool_shadow`).
                    slice.tool_shadow = op.limitPocket
                        ? [ area, ...shadow, ...tool_shadow ]
                        : [ ...shadow, ...tool_shadow ];
                    slice.camLines = outs;
                    zroc += zinc;
                    lzo = z;
                    progress(proc + (pinc * zroc), 'clear');
                    if (devel) layers
                        .setLayer("base", { line: 0xff0000 }, false)
                        .addPolys(shadowBase)
                        .setLayer("shadow", { line: 0x00ff00 }, false)
                        .addPolys(shadow)
                        .setLayer("tool shadow", { line: 0x44ff88 }, false)
                        .addPolys(tool_shadow);
                    layers
                        .setLayer(rename ?? "clear", { line: color }, false)
                        .addPolys(outs);
                    // of the last output still cuts, we need an escape
                    if (z === zs.peek()) {
                        break outer;
                    }
                }
                proc += pinc;
                progress(proc, 'clear');
            } else
            if (mode === 'trace') {
                let { tr_over, tr_offz, tr_type  } = op;
                // determine target bottom Z level based on cut-thru option or minimum geometry Z
                let zTarget = op.thru ? zBottom : Math.max(zBottom, area.minZ());
                // Non-planar 3D centerline traces (offset='none', !thru) preserve per-point Z via clampZ
                // and must not be flattened into 2D Z-ramping passes.
                let is3DTrace = tr_type === 'none' && !op.thru && !isPlanarPoly(area);
                // Continuous helical Z-ramping applies only to closed, non-3D-centerline loops
                // with positive Z descent from zTop down to zTarget.
                let canContinuous = Boolean(op.continuous && !area.isOpen() && !is3DTrace && zTop > zTarget);
                // generate Z level array; if continuous mode is active without step-down (down = 0),
                // perform a single continuous sweep directly from zTop down to zTarget.
                let zs = down ? base_util.lerp(zTop, zTarget, down) :
                    (canContinuous ? [ zTarget ] : [ op.thru ? zBottom : bounds.min.z ]);
                let zroc = 0;
                let zinc = 1 / zs.length;
                if (tr_offz) zs = zs.map(z => z - tr_offz);
                for (let i = 0; i < zs.length; i++) {
                    let z = zs[i];
                    let slice = newLayer(z);
                    let layers = slice.output();
                    let shadow = op.base ? state.shadow.base : await shadowAt(z);
                    let outs = [];
                    if (tr_type === 'none') {
                        // todo: move this out of the zs loop and only setZ when needed
                        area = area.clone(true);
                        // Apply z when multi-pass, thru, continuous, or tr_offz is set so offset='none' traces honor Z.
                        outs = [ zs.length > 1 || op.thru || canContinuous || tr_offz ? area.setZ(z) : clampZ(area, zTop, zBottom) ];
                    } else {
                        // drape is legacy outline
                        let offit = op.drape ? shadow : [ area ];
                        if (op.omitthru && op.drape) {
                            offit = omitMatching(offit, thruHoles);
                        }
                        // todo: move this out of the zs loop
                        let stepping = tr_type === 'inside' ?
                            ( tr_over ? -tr_over : [ -toolDiam / 2 - (op.leave_xy ?? 0), -toolOver ] ) :
                            ( tr_over ? tr_over : [ toolDiam / 2 + (op.leave_xy ?? 0), toolOver ] );
                        POLY.offset(offit, stepping, {
                            count: op.steps ?? 1, outs, flat: true, z, minArea: 0, open: true
                        });
                    }
                    if (outs.length === 0 && !op.drape) {
                        // terminate z descent when no further output possible
                        break;
                    }
                    // add dogbones when specified
                    if (op.dogbones) outs.forEach(out => out.addDogbones(toolDiam / 5, op.revbones));
                    // support legacy outline features (allow both omitouter and omitinner together)
                    if (op.omitouter) {
                        outs = omitOuter(outs);
                    }
                    if (op.omitinner) {
                        outs = omitInner(outs);
                    }
                    // cut tabs when present
                    if (tabs.length) outs = cutTabs(tabs, outs);
                    POLY.setWinding(outs, direction === 'climb');
                    // transform closed loops into continuous 3D ramping paths when continuous mode is active
                    if (canContinuous) {
                        // start Z for current pass: zTop (adjusted for tr_offz) for pass 0, or previous pass Z
                        let zStart = i === 0 ? zTop - (tr_offz ?? 0) : zs[i - 1];
                        let zEnd = z;
                        let newOuts = [];
                        for (let poly of outs) {
                            // open polylines remain flat and flat top/bottom passes are skipped to prevent duplicate moves
                            if (poly.isOpen()) {
                                newOuts.push(poly);
                                continue;
                            }
                            // optional flat top pass: prepend unmodified 2D closed loop at zStart before ramping begins
                            if (i === 0 && op.cont_top) {
                                newOuts.push(poly.clone(true).setZ(zStart));
                            }
                            // continuous ramp pass: linearly interpolate Z height along perimeter length from zStart to zEnd
                            let rampPoly = poly.clone(true);
                            let pts = rampPoly.points;
                            let n = pts.length;
                            let totalDist = rampPoly.perimeter();
                            let dist = 0;
                            for (let j = 0; j < n; j++) {
                                let p1 = pts[j];
                                let p2 = pts[(j + 1) % n];
                                let t = totalDist > 0 ? dist / totalDist : 0;
                                p1.z = zStart - t * (zStart - zEnd);
                                dist += Math.sqrt(p1.distToSq2D(p2));
                            }
                            // append closing point at zEnd and set open to avoid auto-closing flat horizontal jumps
                            pts.push(pts[0].clone().setZ(zEnd));
                            rampPoly.setOpen(true);
                            newOuts.push(rampPoly);
                            // optional flat bottom pass: append unmodified 2D closed loop at final bottom Z
                            if (i === zs.length - 1 && (op.cont_bottom ?? true)) {
                                newOuts.push(poly.clone(true).setZ(zEnd));
                            }
                        }
                        outs = newOuts;
                    }
                    slice.camLines = outs;
                    // store travel boundary that triggers up and over moves
                    let tool_shadow = slice.tool_shadow = shadow.clone(true);
                    if (area.isOpen()) {
                        // Guard empty outs (e.g. drape/omitouter/tabs) and include all split segments.
                        for (let out of outs) {
                            if (out?.length) {
                                tool_shadow.push(...out.clone().setZ(z).offset_open(toolDiam / 2, 'round'));
                            }
                        }
                    } else {
                        tool_shadow.push(
                            area,
                            ...POLY.offset(shadow, [  ts_off ], { count: 1, z, ...offopt }),
                            ...POLY.offset(shadow, [ -ts_off ], { count: 1, z, ...offopt }),
                        );
                    }
                    // add tabs to travel boundaries
                    if (tabs) {
                        let tab_shadows = tabs.filter(t => t.top >= z).map(t => t.poly);
                        if (tab_shadows) slice.tool_shadow.push(...tab_shadows);
                    }
                    zroc += zinc;
                    progress(proc + (pinc * zroc), 'trace');
                    if (devel) layers
                        .setLayer("base", { line: 0xff0000 }, false)
                        .addPolys(shadowBase)
                        .setLayer("shadow", { line: 0x00ff00 }, false)
                        .addPolys(shadow)
                        .setLayer("tool shadow", { line: 0x44ff88 }, false)
                        .addPolys(tool_shadow);
                    layers
                        .setLayer(rename ?? "trace", { line: color }, false)
                        .addPolys(outs);
                }
                proc += pinc;
                progress(proc, 'trace');
                // legacy outline early termination b/c use of
                // shadow will cause duplicate output with area
                if (tr_type === 'outside' && op.drape) {
                    break;
                }
            } else
            if (mode === 'fillet') {
                let {
                    fillet_len = 5,
                    fillet_ang = 85,
                    fillet_min_ang = 5,
                    fillet_alt = true,
                    tolerance
                } = op;
                let stepDist = toolOver > 0 ? toolOver : Math.max(0.05, toolDiam * 0.1);
                let filletPolys = generateFilletPaths({
                    area,
                    vertices,
                    tool: areaTool,
                    stepDist,
                    filletLen: fillet_len,
                    maxAngle: fillet_ang,
                    minAngle: fillet_min_ang,
                    alternating: fillet_alt,
                    direction,
                    zTop,
                    zBottom,
                    tabs,
                    tolerance,
                    dropCutter: filletDropCutter,
                    onProgress: progressFraction => progress(proc + pinc * progressFraction, 'fillet')
                });

                if (filletPolys.length) {
                    let slice = newLayer(zTop);
                    slice.camLines = filletPolys;
                    slice.output()
                        .setLayer(rename ?? "fillet", { line: color }, false)
                        .addPolys(filletPolys);
                    fillets.push(filletPolys);
                }

                proc += pinc;
                progress(proc, 'fillet');
            } else
            if (mode === 'surface') {
                let { sr_type, sr_angle, sr_alter, sr_slope_min, sr_slope_max, tolerance } = op;

                let resolution = tolerance || 0.05;
                let raster = await self.get_raster_gpu({ mode: "tracing", resolution });
                let surface = [];
                let paths = [];
                let output, coastOutput, zFloor, resampleNs;
                // Always release the GPU raster context, including early skips when paths is empty.
                try {
                    // prepare paths
                    if (sr_type === 'linear') {
                        // scan the area bounding box with rays at defined angle
                        let scan = scanBoxAtAngle(bounds, sr_angle * DEG2RAD, toolOver);
                        let lines = scan.map(line => {
                            let { a, b } = line;
                            return [ newPoint(a.x, a.y, 0).toClipper(), newPoint(b.x, b.y, 0).toClipper() ]
                        });
                        // use clipper to clip lines to the area polygon
                        let clip = new clib.Clipper();
                        let ctre = new clib.PolyTree();
                        clip.AddPaths(lines, ptyp.ptSubject, false);
                        clip.AddPaths(POLY.toClipper([ area ]), ptyp.ptClip, true);
                        if (clip.Execute(ctyp.ctIntersection, ctre, cfil.pftNonZero, cfil.pftEvenOdd)) {
                            for (let node of ctre.m_AllPolys) {
                                paths.push(POLY.fromClipperNode(node, 0));
                            }
                        }
                        // in surfacing mode, direction is simply reversal
                        if (direction === 'climb') {
                            paths.forEach(path => path.reverse());
                        }
                        // optional alternating paths
                        if (paths.length && sr_alter) {
                            paths = tip2tipJoin(paths, paths[0].first(), toolOver * 10);
                        }
                    } else
                    if (sr_type === 'offset') {
                        // progressive inset from perimeter
                        POLY.offset([ area ], [ -toolDiam / 2, -toolOver ], {
                            count: 999, outs: paths, flat: true, z: 0, minArea: 0
                        });
                        paths.forEach(poly => poly.isClosed() && poly.push(poly.first()));
                        POLY.setWinding(paths.filter(p => p.isClosed()), direction === 'climb');
                    } else
                    if (sr_type === 'spiral') {
                        // progressive inset chained into safe continuous outward spiral passes
                        let offsetLoops = [];
                        POLY.offset([ area ], [ -toolDiam / 2, -toolOver ], {
                            count: 999, outs: offsetLoops, flat: true, z: 0, minArea: 0
                        });
                        paths = spiralizeLoops(offsetLoops, {
                            climb: direction === 'climb',
                            stepOver: toolOver,
                            boundary: [ area ],
                            closeAsOpen: true
                        });
                    }

                    // Retain per-revolution sample counts so spiral preview slices can split cleanly
                    // while emitted G-code remains a single continuous spiral path.
                    resampleNs = paths.map(poly => poly.resampleN);

                    // retain the selected boundary for safe travel routing
                    let coastPaths = POLY.flatten([ area ]).map(poly => {
                        let points = [ ...poly.points, poly.first() ];
                        return points.map(p => [ p.x, p.y ]).flat().toFloat32();
                    });

                    // convert resulting poly lines to raster float32 array groups
                    paths = paths.map(poly => poly.points.map(p => [ p.x, p.y ]).flat().toFloat32());

                    // prepare tool mesh points
                    let toolBounds = new THREE.Box3()
                        .expandByPoint({ x: -toolDiam/2, y: -toolDiam/2, z: 0 })
                        .expandByPoint({ x: toolDiam/2, y: toolDiam/2, z: 0 });
                    let toolPos = areaTool.generateProfile(resolution).profile.slice();
                    for (let i=0; i<toolPos.length; i+= 3) {
                        toolBounds.expandByPoint({ x: toolPos[i], y: toolPos[i+1], z: toolPos[i+2] });
                    }
                    let toolData = { positions: toolPos, bounds: toolBounds };

                    // prepare terrain and raster paths over terrain
                    let wbounds = bounds.clone().expandByVector({ x: toolDiam/2, y: toolDiam/2, z: 0 });
                    wbounds.min.z = zBottom;
                    wbounds.max.z = zTop;
                    // Tab tops are already in the terrain. Distant tabs must not
                    // enlarge the XY grid beyond the area and its tool margin.
                    for (let tab of tabs ?? []) {
                        wbounds.min.z = Math.min(wbounds.min.z, tab.top);
                        wbounds.max.z = Math.max(wbounds.max.z, tab.top);
                    }
                    await raster.loadTool({
                        sparseData: toolData
                    });
                    await raster.loadTerrain({
                        triangles: vertices,
                        boundsOverride: wbounds
                    });
                    if (paths.length === 0) {
                        // skip raster if no output generated
                        continue;
                    }
                    zFloor = zBottom - 1;
                    output = await raster.generateToolpaths({
                        paths,
                        step: toolOver / 2,
                        zFloor,
                        onProgress: pct => progress(proc + (pinc * (pct/100)))
                    });
                    coastOutput = await raster.generateToolpaths({
                        paths: coastPaths,
                        step: toolOver / 2,
                        zFloor
                    });
                } finally {
                    raster.terminate();
                }

                let slopeMin = sr_slope_min ?? 0;
                let slopeMax = sr_slope_max ?? 90;
                output.paths = filterSlopePaths(output.paths, slopeMin, slopeMax, toolDiam/2, zFloor);

                let canSplitPreview = output.paths.length === resampleNs.length;
                // convert terrain raster output back to open polylines
                // todo: add leave_z support
                for (let pathIdx = 0; pathIdx < output.paths.length; pathIdx++) {
                    let rawPath = output.paths[pathIdx];
                    let path = newPolygon().fromArray([1, ...rawPath]);
                    if (op.refine) path.refine(op.refine);
                    // When 'omit through' is active on surfacing, drop points inside through-holes
                    // and split paths whenever bridging would cross or graze solid material.
                    let pathsToEmit = (op.omitthru && thruHoles?.length)
                        ? prunePolysInHoles([ path ], thruHoles, toolDiam / 2)
                        : [ path ];
                    let chunkSize = canSplitPreview ? resampleNs[pathIdx] : 0;
                    let layerName = rename ?? (sr_type === 'spiral' ? "spiral" : "linear");

                    for (let emitted of pathsToEmit) {
                        if (emitted.points.length < 2) continue;
                        surface.push(emitted);
                        let pts = emitted.points;
                        if (chunkSize && pts.length > chunkSize) {
                            // Split spiral preview into per-revolution slices while keeping `surface` continuous
                            for (let i = 0; i < pts.length; i += chunkSize) {
                                let startIdx = Math.max(0, i - 1);
                                let endIdx = Math.min(pts.length, i + chunkSize);
                                if (endIdx - startIdx < 2) continue;
                                let previewPoly = newPolygon(pts.slice(startIdx, endIdx)).setOpen();
                                let slice = newLayer();
                                slice.camLines = [ previewPoly ];
                                slice.output()
                                    .setLayer(layerName, { line: color }, false)
                                    .addPolys([ previewPoly ]);
                            }
                        } else {
                            let slice = newLayer();
                            slice.camLines = [ emitted ];
                            slice.output()
                                .setLayer(layerName, { line: color }, false)
                                .addPolys([ emitted ]);
                        }
                    }
                }

                // output this surface
                surface.coastline = coastOutput.paths.map(path => {
                    let poly = newPolygon().fromArray([ 0, ...path ]);
                    if (poly.length > 1 && poly.first().isEqual2D(poly.last())) {
                        poly.points.pop();
                    }
                    return poly;
                }).filter(poly => poly.points.every(point => point.z > zFloor + 0.00001));
                surfaces.push(surface);

                proc += pinc;
                progress(proc);
            }
        }
        // filter out empty slices
        this.areas = areas = areas.map(area => {
            return area.filter(slice => slice.camLines && slice.camLines.length);
        }).filter(a => a.length);

        // only render slices containing ares to mill
        addSlices(areas.flat().filter(s => s.camLines && s.camLines.length));
    }

    prepare(ops, progress) {
        let { op, state, areas, surfaces, fillets, toolOver } = this;
        let { newLayer, pocket, polyEmit, poly2polyEmit, printPoint, tip2tipEmit } = ops;
        let { camOut, getLastPoint, setContouring, setNextIsMove, setTolerance, setTravelBoundary } = ops;
        let { process } = state.settings;

        // process fillet paths with explicit safe retracts between disconnected chains
        if (fillets.length) {
            let totalPolys = fillets.reduce((count, filletGroup) => count + filletGroup.length, 0) || 1;
            let donePolys = 0;
            setContouring(true, toolOver * 2);
            setTolerance(op.tolerance || 0.005);
            for (let filletGroup of fillets) {
                for (let filletPoly of filletGroup) {
                    setNextIsMove(true);
                    printPoint = polyEmit(filletPoly);
                    newLayer();
                    progress(++donePolys / totalPolys, "fillet");
                }
            }
            setContouring(false);
            return;
        }

        // process surface paths
        if (surfaces.length) {
            for (let surfaceIdx = 0; surfaceIdx < surfaces.length; surfaceIdx++) {
                let surface = surfaces[surfaceIdx];
                setContouring(true, toolOver * 2, surface.coastline);
                for (let polyIdx = 0; polyIdx < surface.length; polyIdx++) {
                    let poly = surface[polyIdx];
                    // Force a clearance retract when transitioning between separate selected 3D surfaces.
                    setNextIsMove(surfaceIdx > 0 && polyIdx === 0);
                    printPoint = polyEmit(poly);
                    newLayer();
                }
            }
            setContouring(false);
            // skip areas when processing surfaces
            return;
        }

        // process areas as pockets
        let areaIndex = 0;
        while (areas?.length) {
            let min = {
                dist: Infinity,
                area: undefined,
                point: undefined
            };

            let candidates = [];
            for (let area of areas.filter(p => !p.used)) {
                // skip devel / debug only areas
                let topPolys = area[0].camLines;
                if (!topPolys) continue;
                // select poly with largest area
                let poly = topPolys.slice().sort((a,b) => b.area() - a.area())[0];
                if (!poly) continue;
                candidates.push({
                    area,
                    poly,
                    floorZ: getAreaFloorZ(area),
                });
            }

            if (!candidates.length) {
                break;
            }

            // Machine higher-floor pockets before deeper ones so upper shelves/counterbores
            // clear before lower cavities; tie-break by 2D distance within the same elevation tier.
            let maxFloorZ = -Infinity;
            for (let candidate of candidates) {
                if (candidate.floorZ !== undefined && candidate.floorZ > maxFloorZ) {
                    maxFloorZ = candidate.floorZ;
                }
            }
            let eligible = Number.isFinite(maxFloorZ)
                ? candidates.filter(candidate => candidate.floorZ !== undefined && candidate.floorZ >= maxFloorZ - 1e-3)
                : candidates;

            for (let candidate of eligible) {
                // compute move distance to top poly for efficient routing
                let find = candidate.poly.findClosestPointTo(printPoint);
                if (find.distance < min.dist) {
                    min.area = candidate.area;
                    min.dist = find.distance;
                    min.point = find.point;
                }
            }

            // if we have a next-closest top poly, pocket that
            if (min.area) {
                min.area.used = true;
                printPoint = min.point;
                let areaSlices = min.area.filter(slice => slice.camLines);
                // Force a clearance retract whenever transitioning between separate selected areas/pockets.
                if (areaIndex++ > 0) {
                    setNextIsMove?.(true);
                }
                // Only use spiral clearing emission in clear mode; trace/area ops in trace mode
                // can inherit a hidden clearing='spiral' process default.
                if (op.mode === 'clear' && op.clearing === 'spiral') {
                    // Keep spiral clearing transitions low (0.1 mm above prior cleared floor) when
                    // the 2D chord stays strictly inside the prior slice's cleared tool-center region;
                    // otherwise delegate to prepare.js upAndOver so retracts also rapid back to stock top.
                    const spiralHopZ = 0.1;
                    const endpointEps = Math.max(0.02, (this.toolDiam || ops.getTool?.()?.fluteDiameter?.() || 0) * 0.01);
                    for (let sliceIdx = 0; sliceIdx < areaSlices.length; sliceIdx++) {
                        let slice = areaSlices[sliceIdx];
                        let prevSlice = sliceIdx > 0 ? areaSlices[sliceIdx - 1] : undefined;
                        if (slice.tool_shadow) {
                            setTravelBoundary(slice.tool_shadow.clone(true));
                        }
                        let curPt = sliceIdx === 0 ? printPoint : getLastPoint();
                        poly2polyEmit(slice.camLines, curPt, (poly, index, count) => {
                            if (sliceIdx > 0 || count > 1) {
                                let fromPt = getLastPoint();
                                let targetPt = poly.points[index || 0];
                                let prevFloorZ = prevSlice?.spiralFloorZ;
                                let hopZ = Number.isFinite(prevFloorZ) ? prevFloorZ + spiralHopZ : undefined;
                                let easeDownClosed = Boolean(process.camEaseDown && poly.isClosed());
                                let hopBelowStock = !easeDownClosed || (hopZ < state.workarea.top_stock - 1e-3);
                                let canLowHop = Boolean(
                                    !process.camForceZMax &&
                                    prevSlice?.spiralClearedBounds?.length &&
                                    targetPt &&
                                    Number.isFinite(hopZ) &&
                                    targetPt.z < prevFloorZ - 1e-4 &&
                                    hopBelowStock &&
                                    isSegmentInsideClearedArea(fromPt, targetPt, prevSlice.spiralClearedBounds, endpointEps)
                                );
                                if (canLowHop) {
                                    // Stay inside the already-cleared pocket cavity: lift 0.1 mm above
                                    // the prior Z floor, rapid horizontally to the next entry point,
                                    // then plunge straight down (or let ease-down ramp closed loops).
                                    camOut(fromPt.clone().setZ(hopZ), 0, { direct: true });
                                    camOut(targetPt.clone().setZ(hopZ), 0, { direct: true });
                                    newLayer();
                                    if (!easeDownClosed) {
                                        camOut(targetPt.clone(), 1);
                                    }
                                } else {
                                    // Route via prepare.js safe up-and-over so the tool retracts to zSafe,
                                    // rapids across, and rapids back down to stock top before plunging.
                                    setNextIsMove(true);
                                    newLayer();
                                }
                            }
                            return polyEmit(poly, index, true);
                        }, { swapdir: false });
                        newLayer();
                    }
                } else {
                    pocket({
                        // Resolve climb/conventional direction when ov_conv is not defined.
                        cutdir: op.ov_conv ?? (op.direction === 'climb'),
                        depthFirst: process.camDepthFirst,
                        easeDown: op.down && process.easeDown ? op.down : 0,
                        outline: op.drape || op.mode === 'trace',
                        progress: (n,m) => progress(n/m, "area"),
                        slices: areaSlices
                    });
                }
            } else {
                break;
            }
        }
    }
}

function linearClear(polys, spacing, toolDiam) {
    if (!(polys && polys.length)) {
        return [];
    }

    let best;
    for (let angle of [ 0, 90, 45, -45, 30, -30, 60, -60 ]) {
        let points = [];
        POLY.fillArea(polys, angle, spacing, points, toolDiam);
        let lines = pointPairsToLines(points);
        if (!lines.length) {
            continue;
        }
        let score = scoreLinearClear(lines);
        if (!best || score > best.score) {
            best = { angle, lines, score };
        }
    }

    return best ? routeLinearLines(best.lines) : [];
}

function alignPerimeterToFill(perimeter, fill) {
    let start = fill?.[0]?.first();
    if (!start) {
        return;
    }

    let closest;
    for (let poly of perimeter) {
        if (poly.isOpen()) {
            continue;
        }
        let find = poly.findClosestPointTo(start);
        if (!closest || find.distance < closest.distance) {
            closest = find;
        }
    }

    if (!(closest && closest.index)) {
        return;
    }

    let poly = closest.poly;
    poly.points = [
        ...poly.points.slice(closest.index),
        ...poly.points.slice(0, closest.index)
    ];
}

function pointPairsToLines(points) {
    let lines = [];
    for (let i = 0; i < points.length; i += 2) {
        let p1 = points[i],
            p2 = points[i + 1];
        if (p1 && p2) {
            lines.push({ p1, p2, len: p1.distTo2D(p2) });
        }
    }
    return lines;
}

function scoreLinearClear(lines) {
    let cut = 0,
        travel = 0,
        last;

    for (let line of lines) {
        cut += line.len;
        if (last) {
            travel += Math.min(last.distTo2D(line.p1), last.distTo2D(line.p2));
        }
        last = line.p2;
    }

    return (cut / lines.length) - (travel / lines.length) * 0.5;
}

function routeLinearLines(lines) {
    let routed = [],
        last;

    while (lines.length) {
        let best,
            bestIndex = 0,
            bestReverse = false,
            bestDist = Infinity;

        for (let i = 0; i < lines.length; i++) {
            let line = lines[i];
            if (!last) {
                best = line;
                bestIndex = i;
                break;
            }
            let d1 = last.distTo2D(line.p1),
                d2 = last.distTo2D(line.p2);
            if (d1 < bestDist) {
                best = line;
                bestIndex = i;
                bestReverse = false;
                bestDist = d1;
            }
            if (d2 < bestDist) {
                best = line;
                bestIndex = i;
                bestReverse = true;
                bestDist = d2;
            }
        }

        lines.splice(bestIndex, 1);
        let points = bestReverse ? [ best.p2, best.p1 ] : [ best.p1, best.p2 ];
        last = points[1];
        routed.push(newPolygon().setOpen().addPoints(points));
    }

    return routed;
}

function filterSlopePaths(paths, min, max, minRunLength = 0, zFloor) {
    min = Math.max(0, Math.min(90, min));
    max = Math.max(0, Math.min(90, max));
    if (min > max) {
        let swap = min;
        min = max;
        max = swap;
    }
    if (!surfaceSlopeMerge && min <= 0 && max >= 90) {
        return paths;
    }

    const out = [];
    const eps = 0.00001;
    const avoidVoid = max < 90;
    for (let path of paths) {
        let run;
        let lastAngle;
        let resumeZ;
        for (let i = 3; i < path.length; i += 3) {
            let x0 = path[i - 3],
                y0 = path[i - 2],
                z0 = path[i - 1],
                x1 = path[i],
                y1 = path[i + 1],
                z1 = path[i + 2],
                dxy = Math.hypot(x1 - x0, y1 - y0),
                dz = z1 - z0,
                angle = Math.atan2(Math.abs(dz), dxy) * RAD2DEG,
                signedAngle = normalizeSlopeAngle(Math.atan2(dz, dxy) * RAD2DEG);

            if (resumeZ !== undefined) {
                if (z1 >= resumeZ - eps) {
                    resumeZ = undefined;
                }
                continue;
            }

            if (avoidVoid && (z0 <= zFloor + eps || z1 <= zFloor + eps)) {
                if (run) emitSlopeRun(out, run, minRunLength);
                run = undefined;
                lastAngle = undefined;
                resumeZ = zFloor + 1;
                continue;
            }

            if (run && Math.hypot(dxy, dz) <= surfaceSlopeMergePointEps) {
                run[run.length - 3] = x1;
                run[run.length - 2] = y1;
                run[run.length - 1] = z1;
                continue;
            }

            if (angle + eps >= min && angle - eps <= max) {
                if (!run) {
                    run = [ x0, y0, z0 ];
                } else if (surfaceSlopeMerge && canMergeSlope(run, x1, y1, signedAngle, lastAngle)) {
                    run[run.length - 3] = x1;
                    run[run.length - 2] = y1;
                    run[run.length - 1] = z1;
                    lastAngle = signedAngle;
                    continue;
                }
                run.push(x1, y1, z1);
                lastAngle = signedAngle;
            } else if (run) {
                emitSlopeRun(out, run, minRunLength);
                run = undefined;
                lastAngle = undefined;
            }
            if (dz < 0 && angle > max + eps && reachesVoidFloor(path, i, z0, zFloor, eps)) {
                resumeZ = z0;
            }
        }
        if (run) emitSlopeRun(out, run, minRunLength);
    }
    return out;
}

function reachesVoidFloor(path, start, entryZ, zFloor, eps) {
    for (let i = start; i < path.length; i += 3) {
        let z = path[i + 2];
        if (z <= zFloor + eps) return true;
        if (z >= entryZ - eps) return false;
    }
    return false;
}

function emitSlopeRun(out, run, minRunLength) {
    if (run.length >= 6 && pathLength(run) >= minRunLength) {
        out.push(run);
    }
}

function pathLength(path) {
    let length = 0;
    for (let i = 3; i < path.length; i += 3) {
        length += Math.hypot(path[i] - path[i - 3], path[i + 1] - path[i - 2]);
    }
    return length;
}

function canMergeSlope(run, x1, y1, angle, lastAngle) {
    if (lastAngle === undefined || Math.abs(angle - lastAngle) > surfaceSlopeMergeEps || run.length < 6) {
        return false;
    }
    let i = run.length;
    let x0 = run[i - 6],
        y0 = run[i - 5],
        xm = run[i - 3],
        ym = run[i - 2],
        dx0 = xm - x0,
        dy0 = ym - y0,
        dx1 = x1 - xm,
        dy1 = y1 - ym,
        len = Math.hypot(dx0, dy0) * Math.hypot(dx1, dy1);

    if (len === 0) {
        return false;
    }

    let cross = Math.abs(dx0 * dy1 - dy0 * dx1) / len,
        dot = dx0 * dx1 + dy0 * dy1;
    return dot >= 0 && cross <= surfaceSlopeMergeColinearEps;
}

function normalizeSlopeAngle(angle) {
    return Math.abs(angle) <= surfaceSlopeMergeFlatEps ? 0 : angle;
}

function omitOuter(polys) {
    let inner = [];
    for (let poly of polys) {
        if (poly.inner) inner.push(...poly.inner);
    }
    return inner;
}

function omitInner(polys) {
    for (let poly of polys) {
        poly.inner = undefined;
    }
    return polys;
}

function omitMatching(target, matches) {
    target = target.clone(true);
    for (let poly of target.filter(p => p.inner)) {
        poly.inner = poly.inner.filter(inner => {
            for (let ho of matches) {
                if (inner.isEquivalent(ho)) {
                    return false;
                }
            }
            return true;
        });
    }
    return target;
}

/**
 * Group closed polygons by matching Z elevation (and surface min/max bounds for
 * surface-selected polygons) and union each bucket independently so pockets at
 * different heights never merge in XY.
 *
 * @param {Polygon[]} inputPolys - Closed polygons to merge per elevation bucket
 * @param {number} minArea - Minimum polygon area passed to POLY.union
 * @param {number} [zEps=0.001] - Tolerance for grouping matching Z heights
 * @returns {Polygon[]} Merged polygons with preserved Z and surface metadata
 */
function unionPolysByZ(inputPolys, minArea, zEps = 0.001) {
    let buckets = [];
    for (let poly of inputPolys) {
        if (!poly) {
            continue;
        }
        let fromSurface = Boolean(poly._fromSurface);
        let polyMinZ = poly.minZ();
        let hasFiniteZ = Number.isFinite(polyMinZ);
        let polyMaxZ = poly._surfaceMaxZ ?? (hasFiniteZ ? poly.maxZ() : polyMinZ);

        // Match both minZ and maxZ for surface polygons so a sloped patch cannot
        // merge with a disjoint flat surface that happens to share the same minZ.
        let bucket = buckets.find(existing => {
            if (existing.fromSurface !== fromSurface || existing.hasFiniteZ !== hasFiniteZ) {
                return false;
            }
            if (!hasFiniteZ) {
                return true;
            }
            if (Math.abs(existing.refMinZ - polyMinZ) > zEps) {
                return false;
            }
            if (fromSurface && Math.abs(existing.refMaxZ - polyMaxZ) > zEps) {
                return false;
            }
            return true;
        });

        if (!bucket) {
            bucket = {
                fromSurface,
                hasFiniteZ,
                refMinZ: polyMinZ,
                refMaxZ: polyMaxZ,
                minZ: polyMinZ,
                maxZ: polyMaxZ,
                polys: [],
            };
            buckets.push(bucket);
        } else if (hasFiniteZ) {
            bucket.minZ = Math.min(bucket.minZ, polyMinZ);
            bucket.maxZ = Math.max(bucket.maxZ, polyMaxZ);
        }
        bucket.polys.push(poly);
    }

    let mergedResult = [];
    for (let bucket of buckets) {
        let merged = POLY.union(bucket.polys, minArea, true);
        // Re-stamp bucket Z and surface metadata after Clipper unioning (poly.union stamps only one source Z).
        if (bucket.hasFiniteZ) {
            POLY.setZ(merged, bucket.minZ);
        }
        if (bucket.fromSurface) {
            for (let mergedPoly of merged) {
                mergedPoly._fromSurface = true;
                if (Number.isFinite(bucket.maxZ)) {
                    mergedPoly._surfaceMaxZ = bucket.maxZ;
                }
            }
        }
        mergedResult.push(...merged);
    }
    return mergedResult;
}

/**
 * Find the lowest finite slice Z height within a prepared area slice stack.
 *
 * @param {Slice[]} areaSlices - Slices belonging to a single area/pocket stack
 * @returns {number|undefined} Minimum finite slice Z, or undefined if none present
 */
function getAreaFloorZ(areaSlices) {
    let minFloorZ = Infinity;
    for (let slice of areaSlices) {
        if (Number.isFinite(slice?.z) && slice.z < minFloorZ) {
            minFloorZ = slice.z;
        }
    }
    return Number.isFinite(minFloorZ) ? minFloorZ : undefined;
}

// Check whether a polygon (and any nested inner loops) lies on a single Z plane.
// Avoids calling poly.maxZ() so this helper remains safe on branches predating #525.
function isPlanarPoly(poly, z = poly.avgZ()) {
    if (!poly.onZ(z)) return false;
    if (poly.inner) {
        for (let inner of poly.inner) {
            if (!isPlanarPoly(inner, z)) return false;
        }
    }
    return true;
}

function clampZ(poly, max, min) {
    for (let p of poly.points) {
        if (p.z < min) p.z = min;
        else if (p.z > max) p.z = max;
    }
    if (poly.inner) {
        for (let p of poly.inner) {
            clampZ(p, max, min);
        }
    }
    return poly;
}

// box2: THREE.Box2
// angle: radians (direction of each scan ray)
// step: spacing between parallel rays (world units)
function scanBoxAtAngle(box2, angle, step) {
    const cx = (box2.min.x + box2.max.x) * 0.5;
    const cy = (box2.min.y + box2.max.y) * 0.5;
    const w = box2.max.x - box2.min.x;
    const h = box2.max.y - box2.min.y;

    // ray direction
    const dx = Math.cos(angle);
    const dy = Math.sin(angle);

    // normal between rays (perpendicular to ray dir)
    const nx = -dy;
    const ny = dx;

    // extent of the box along the normal
    const extentN = Math.abs(nx) * w + Math.abs(ny) * h;

    // length of each ray across the box (along ray dir)
    const extentD = Math.abs(dx) * w + Math.abs(dy) * h;

    // how many rays to cover the box; +1 so edges are covered
    const count = Math.max(1, Math.ceil(extentN / step) + 1);

    const halfSpan = step * (count - 1) * 0.5;
    const halfD = extentD * 0.5;
    const rays = [];

    for (let i = 0; i < count; i++) {
        // offset along normal
        const o = -halfSpan + i * step;
        const ox = cx + nx * o;
        const oy = cy + ny * o;

        // segment endpoints for this ray inside (or slightly outside) the box
        const ax = ox - dx * halfD;
        const ay = oy - dy * halfD;
        const bx = ox + dx * halfD;
        const by = oy + dy * halfD;

        rays.push({
            a: new THREE.Vector2(ax, ay),
            b: new THREE.Vector2(bx, by),
        });
    }

    return rays;
}

/**
 * Check whether a 2D point lies inside a cleared tool-center polygon (respecting
 * nested `.inner` island holes) or within `tolerance` of its outer or hole edges.
 *
 * @param {Point} point - Point to test in widget coordinates
 * @param {Polygon} clearedPoly - Cleared tool-center boundary polygon
 * @param {number} tolerance - Edge proximity tolerance in mm
 * @returns {boolean} True if point is safely inside or on the cleared boundary
 */
function isPointInClearedPoly(point, clearedPoly, tolerance) {
    if (point.isInPolygon(clearedPoly)) {
        return true;
    }
    const tolSq = tolerance * tolerance;
    if (point.nearPolygon?.(clearedPoly, tolSq)) {
        return true;
    }
    if (clearedPoly.inner) {
        for (const hole of clearedPoly.inner) {
            if (point.nearPolygon?.(hole, tolSq)) {
                return true;
            }
        }
    }
    return false;
}

/**
 * Verify that the straight 2D rapid segment from `fromPt` to `toPt` remains
 * completely inside a single already-cleared tool-center polygon from the prior
 * slice (checking both endpoints, strict midpoint containment, and deep edge/hole
 * intersections so islands and concave peninsulas trigger a safe retract).
 *
 * @param {Point} fromPt - Segment start point in widget coordinates
 * @param {Point} toPt - Segment end point in widget coordinates
 * @param {Polygon[]} clearedPolys - Nested cleared tool-center polygons from prior slice
 * @param {number} [endpointEps=0.02] - Tolerance for endpoint placement near edges
 * @returns {boolean} True when a low in-cavity rapid across the chord is unobstructed
 */
function isSegmentInsideClearedArea(fromPt, toPt, clearedPolys, endpointEps = 0.02) {
    if (!fromPt || !toPt || !clearedPolys?.length) {
        return false;
    }
    if (fromPt.distTo2D(toPt) <= endpointEps) {
        return true;
    }
    const midPt = newPoint(
        (fromPt.x + toPt.x) * 0.5,
        (fromPt.y + toPt.y) * 0.5,
        fromPt.z
    );
    for (const clearedPoly of clearedPolys) {
        if (!isPointInClearedPoly(fromPt, clearedPoly, endpointEps) ||
            !isPointInClearedPoly(toPt, clearedPoly, endpointEps)) {
            continue;
        }
        // Require strict midpoint containment so concave chords cannot bridge open walls.
        if (!midPt.isInPolygon(clearedPoly)) {
            continue;
        }
        const intersections = clearedPoly.intersections?.(fromPt, toPt, true) ?? [];
        const blocksSegment = intersections.some(
            hit => hit.distTo2D(fromPt) > endpointEps && hit.distTo2D(toPt) > endpointEps
        );
        if (!blocksSegment) {
            return true;
        }
    }
    return false;
}

export { OpArea };
