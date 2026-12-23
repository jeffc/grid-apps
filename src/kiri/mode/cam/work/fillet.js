/** Copyright Stewart Allen <sa@grid.space> -- All Rights Reserved */

/**
 * Analytical drop-cutter fillet toolpath generator.
 *
 * Traces arbitrary open or closed 2D/3D polylines (`area`) and mills
 * perpendicular cross-sectional passes across any adjacent fillet or chamfer
 * surface within configured slope bounds (`[minAngle, maxAngle]`) and
 * lateral reach (`filletLen`).
 *
 * Unlike discrete heightmap rasterization (which suffers from stair-stepping,
 * XY/Z coupling errors near steep walls, and corner aliasing), `DropCutter`
 * computes exact analytical contact heights across all tool profiles
 * (`endmill`, `ballmill`, `tapermill`, `taperball`, `drill`) directly against
 * the triangle mesh accelerated by a 2D uniform spatial grid.
 */

import { newPoint } from '../../../../geo/point.js';
import { newPolygon } from '../../../../geo/polygon.js';

const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;
const SHARP_CORNER_ANGLE_RAD = 25 * DEG_TO_RAD;

/**
 * Flatten a Polygon (which may carry nested `.inner` polygons from `POLY.nest`)
 * into a flat array of individual polygons to process independently.
 *
 * @param {Polygon} rootPoly - root polygon or polyline
 * @param {Polygon[]} [collected] - accumulator array
 * @returns {Polygon[]} flat list of polygons
 */
function flattenPolys(rootPoly, collected = []) {
    if (!rootPoly) return collected;
    collected.push(rootPoly);
    if (rootPoly.inner && rootPoly.inner.length) {
        for (let innerPoly of rootPoly.inner) {
            flattenPolys(innerPoly, collected);
        }
    }
    return collected;
}

/**
 * Record a candidate contact in scratch `queryState` if it raises tool tip
 * height, or breaks a numerical height tie in favor of the contact closest to
 * the tool axis (so flat horizontal planes record directly beneath the cutter).
 */
function updateBest(queryState, toolTipZ, contactX, contactY, contactZ, contactKind, surfaceNormalZ) {
    let contactDistSq = (contactX - queryState.queryX) * (contactX - queryState.queryX)
        + (contactY - queryState.queryY) * (contactY - queryState.queryY);
    if (toolTipZ > queryState.bestTipZ + 1e-9 ||
        (toolTipZ >= queryState.bestTipZ - 1e-9 && contactDistSq < queryState.bestContactDistSq)) {
        if (toolTipZ > queryState.bestTipZ) {
            queryState.bestTipZ = toolTipZ;
        }
        queryState.bestContactX = contactX;
        queryState.bestContactY = contactY;
        queryState.bestContactZ = contactZ;
        queryState.bestKind = contactKind;
        queryState.bestNormalZ = surfaceNormalZ;
        queryState.bestContactDistSq = contactDistSq;
    }
}

/**
 * Test whether 2D point `(testX, testY)` lies inside upward-facing `triangle`.
 */
function pointInTri2D(testX, testY, triangle) {
    let edgeTolerance = -1e-8 * Math.max(1, Math.abs(triangle.doubledArea2D));
    let edgeCross0 = (triangle.v1x - triangle.v0x) * (testY - triangle.v0y)
        - (triangle.v1y - triangle.v0y) * (testX - triangle.v0x);
    if (edgeCross0 < edgeTolerance) return false;
    let edgeCross1 = (triangle.v2x - triangle.v1x) * (testY - triangle.v1y)
        - (triangle.v2y - triangle.v1y) * (testX - triangle.v1x);
    if (edgeCross1 < edgeTolerance) return false;
    let edgeCross2 = (triangle.v0x - triangle.v2x) * (testY - triangle.v2y)
        - (triangle.v0y - triangle.v2y) * (testX - triangle.v2x);
    return edgeCross2 >= edgeTolerance;
}

/**
 * Intersect a 3D triangle edge with a horizontal cutter disk of squared radius `radiusSq`
 * centered at `(queryState.queryX, queryState.queryY)` and record the highest endpoint inside the disk.
 */
function checkDiskEdge(queryState, startX, startY, startZ, endX, endY, endZ, radiusSq, zOffset, surfaceNormalZ) {
    if ((startZ > endZ ? startZ : endZ) + zOffset <= queryState.bestTipZ - 1e-9) return;
    let edgeDx = endX - startX;
    let edgeDy = endY - startY;
    let edgeDz = endZ - startZ;
    let edgeLenSqXY = edgeDx * edgeDx + edgeDy * edgeDy;
    if (edgeLenSqXY <= 1e-12) return;

    let offsetStartX = startX - queryState.queryX;
    let offsetStartY = startY - queryState.queryY;
    let dotStartEdge = offsetStartX * edgeDx + offsetStartY * edgeDy;
    let quadTermC = offsetStartX * offsetStartX + offsetStartY * offsetStartY - radiusSq;
    let discriminant = dotStartEdge * dotStartEdge - edgeLenSqXY * quadTermC;
    if (discriminant < 0) return;

    let sqrtDiscriminant = Math.sqrt(discriminant);
    let paramMin = Math.max(0, (-dotStartEdge - sqrtDiscriminant) / edgeLenSqXY);
    let paramMax = Math.min(1, (-dotStartEdge + sqrtDiscriminant) / edgeLenSqXY);
    if (paramMin > paramMax) return;

    // Along a straight edge monotonic in Z, maximum height lies at one of the clipped endpoints
    let bestParam = edgeDz >= 0 ? paramMax : paramMin;
    let contactX = startX + bestParam * edgeDx;
    let contactY = startY + bestParam * edgeDy;
    let contactZ = startZ + bestParam * edgeDz;
    updateBest(queryState, contactZ + zOffset, contactX, contactY, contactZ, 'edge', surfaceNormalZ);
}

/**
 * Analytical drop-test of a horizontal flat disk of radius `diskRadius`
 * shifted vertically by `zOffset` relative to the tool tip (i.e. `toolTipZ = contactZ + zOffset`).
 */
function dropFlatDisk(queryState, triangle, diskRadius, zOffset) {
    if (triangle.maxZ + zOffset <= queryState.bestTipZ - 1e-9) return;
    let queryX = queryState.queryX;
    let queryY = queryState.queryY;
    if (triangle.maxX < queryX - diskRadius || triangle.minX > queryX + diskRadius ||
        triangle.maxY < queryY - diskRadius || triangle.minY > queryY + diskRadius) {
        return;
    }

    let radiusSq = diskRadius * diskRadius;

    // 1. Face contact: uphill point on the disk perimeter (or center for horizontal planes)
    if (triangle.normalZ > 1e-6) {
        let horizNormalLen = triangle.normalXYLen;
        let uphillX = horizNormalLen > 1e-9 ? queryX - diskRadius * (triangle.normalX / horizNormalLen) : queryX;
        let uphillY = horizNormalLen > 1e-9 ? queryY - diskRadius * (triangle.normalY / horizNormalLen) : queryY;
        if (pointInTri2D(uphillX, uphillY, triangle)) {
            let contactZ = (triangle.planeOffset - triangle.normalX * uphillX - triangle.normalY * uphillY) * triangle.invNormalZ;
            updateBest(queryState, contactZ + zOffset, uphillX, uphillY, contactZ, 'face', triangle.normalZ);
        }
    }

    // 2. Vertices inside the disk (cull below current bestTipZ before distance check)
    if (triangle.v0z + zOffset > queryState.bestTipZ - 1e-9) {
        let v0OffsetX = triangle.v0x - queryX;
        let v0OffsetY = triangle.v0y - queryY;
        if (v0OffsetX * v0OffsetX + v0OffsetY * v0OffsetY <= radiusSq + 1e-9) {
            updateBest(queryState, triangle.v0z + zOffset, triangle.v0x, triangle.v0y, triangle.v0z, 'vertex', triangle.normalZ);
        }
    }
    if (triangle.v1z + zOffset > queryState.bestTipZ - 1e-9) {
        let v1OffsetX = triangle.v1x - queryX;
        let v1OffsetY = triangle.v1y - queryY;
        if (v1OffsetX * v1OffsetX + v1OffsetY * v1OffsetY <= radiusSq + 1e-9) {
            updateBest(queryState, triangle.v1z + zOffset, triangle.v1x, triangle.v1y, triangle.v1z, 'vertex', triangle.normalZ);
        }
    }
    if (triangle.v2z + zOffset > queryState.bestTipZ - 1e-9) {
        let v2OffsetX = triangle.v2x - queryX;
        let v2OffsetY = triangle.v2y - queryY;
        if (v2OffsetX * v2OffsetX + v2OffsetY * v2OffsetY <= radiusSq + 1e-9) {
            updateBest(queryState, triangle.v2z + zOffset, triangle.v2x, triangle.v2y, triangle.v2z, 'vertex', triangle.normalZ);
        }
    }

    // 3. Edge intersections with the disk boundary circle
    if (diskRadius > 0) {
        checkDiskEdge(queryState, triangle.v0x, triangle.v0y, triangle.v0z, triangle.v1x, triangle.v1y, triangle.v1z, radiusSq, zOffset, triangle.normalZ);
        checkDiskEdge(queryState, triangle.v1x, triangle.v1y, triangle.v1z, triangle.v2x, triangle.v2y, triangle.v2z, radiusSq, zOffset, triangle.normalZ);
        checkDiskEdge(queryState, triangle.v2x, triangle.v2y, triangle.v2z, triangle.v0x, triangle.v0y, triangle.v0z, radiusSq, zOffset, triangle.normalZ);
    }
}

/**
 * Compute analytical drop height of a spherical cutter section against a single mesh vertex.
 */
function checkSphereVertex(queryState, vertexX, vertexY, vertexZ, ballRadius, ballRadiusSq, maxRadiusSq, zOffset, surfaceNormalZ) {
    if (vertexZ + zOffset <= queryState.bestTipZ - 1e-9) return;
    let horizDistSq = (vertexX - queryState.queryX) * (vertexX - queryState.queryX)
        + (vertexY - queryState.queryY) * (vertexY - queryState.queryY);
    if (horizDistSq <= maxRadiusSq + 1e-9) {
        let toolTipZ = vertexZ + Math.sqrt(Math.max(0, ballRadiusSq - horizDistSq)) - ballRadius + zOffset;
        updateBest(queryState, toolTipZ, vertexX, vertexY, vertexZ, 'vertex', surfaceNormalZ);
    }
}

/**
 * Compute analytical drop height of a spherical cutter section against the interior of a 3D edge.
 */
function checkSphereEdge(queryState, startX, startY, startZ, endX, endY, endZ, ballRadius, ballRadiusSq, maxRadiusSq, zOffset, surfaceNormalZ) {
    let highestEdgeZ = startZ > endZ ? startZ : endZ;
    if (highestEdgeZ + zOffset <= queryState.bestTipZ - 1e-9) return;
    let edgeDx = endX - startX;
    let edgeDy = endY - startY;
    let edgeDz = endZ - startZ;
    let edgeLenSqXY = edgeDx * edgeDx + edgeDy * edgeDy;
    if (edgeLenSqXY <= 1e-12) return;

    let queryX = queryState.queryX;
    let queryY = queryState.queryY;
    let offsetStartX = startX - queryX;
    let offsetStartY = startY - queryY;
    let dotStartEdge = offsetStartX * edgeDx + offsetStartY * edgeDy;
    let perpDistSq = Math.max(0, offsetStartX * offsetStartX + offsetStartY * offsetStartY - (dotStartEdge * dotStartEdge) / edgeLenSqXY);
    if (perpDistSq > maxRadiusSq + 1e-9) return;

    // Upper-bound sphere-edge contact Z using highest endpoint + max chord rise at perpDistSq
    let maxChordRise = Math.sqrt(Math.max(0, ballRadiusSq - perpDistSq));
    if (highestEdgeZ + maxChordRise - ballRadius + zOffset <= queryState.bestTipZ - 1e-9) return;

    let optimalParam;
    if (edgeDz === 0) {
        optimalParam = -dotStartEdge / edgeLenSqXY;
    } else {
        let edgeLenXY = Math.sqrt(edgeLenSqXY);
        let edgeLen3D = Math.sqrt(edgeLenSqXY + edgeDz * edgeDz);
        let optimalAlongEdge = (edgeDz / edgeLen3D) * maxChordRise;
        let maxAlongEdge = maxRadiusSq === ballRadiusSq ? maxChordRise : Math.sqrt(Math.max(0, maxRadiusSq - perpDistSq));
        if (optimalAlongEdge > maxAlongEdge) {
            optimalAlongEdge = maxAlongEdge;
        } else if (optimalAlongEdge < -maxAlongEdge) {
            optimalAlongEdge = -maxAlongEdge;
        }
        optimalParam = (optimalAlongEdge * edgeLenXY - dotStartEdge) / edgeLenSqXY;
    }
    if (optimalParam <= 0 || optimalParam >= 1) return;

    let contactX = startX + optimalParam * edgeDx;
    let contactY = startY + optimalParam * edgeDy;
    let contactZ = startZ + optimalParam * edgeDz;
    let horizDistSq = (contactX - queryX) * (contactX - queryX) + (contactY - queryY) * (contactY - queryY);
    if (horizDistSq <= maxRadiusSq + 1e-9) {
        let toolTipZ = contactZ + Math.sqrt(Math.max(0, ballRadiusSq - horizDistSq)) - ballRadius + zOffset;
        updateBest(queryState, toolTipZ, contactX, contactY, contactZ, 'edge', surfaceNormalZ);
    }
}

/**
 * Analytical drop-test of a spherical section of radius `ballRadius` clipped
 * horizontally to `0 <= d <= maxHorizRadius` and vertically offset by `zOffset`.
 */
function dropSphere(queryState, triangle, ballRadius, maxHorizRadius, zOffset) {
    if (triangle.maxZ + zOffset <= queryState.bestTipZ - 1e-9) return;
    let queryX = queryState.queryX;
    let queryY = queryState.queryY;
    if (triangle.maxX < queryX - maxHorizRadius || triangle.minX > queryX + maxHorizRadius ||
        triangle.maxY < queryY - maxHorizRadius || triangle.minY > queryY + maxHorizRadius) {
        return;
    }

    let ballRadiusSq = ballRadius * ballRadius;
    let maxRadiusSq = maxHorizRadius * maxHorizRadius;

    // 1. Sphere-plane tangent contact
    if (triangle.normalZ > 1e-6) {
        let tangentHorizRadius = ballRadius * triangle.normalXYLen;
        if (tangentHorizRadius <= maxHorizRadius + 1e-9) {
            let tangentX = queryX - ballRadius * triangle.normalX;
            let tangentY = queryY - ballRadius * triangle.normalY;
            if (pointInTri2D(tangentX, tangentY, triangle)) {
                let contactZ = (triangle.planeOffset - triangle.normalX * tangentX - triangle.normalY * tangentY) * triangle.invNormalZ;
                let toolTipZ = contactZ + ballRadius * (triangle.normalZ - 1) + zOffset;
                updateBest(queryState, toolTipZ, tangentX, tangentY, contactZ, 'face', triangle.normalZ);
            }
        }
    }

    // 2. Sphere-vertex contacts
    checkSphereVertex(queryState, triangle.v0x, triangle.v0y, triangle.v0z, ballRadius, ballRadiusSq, maxRadiusSq, zOffset, triangle.normalZ);
    checkSphereVertex(queryState, triangle.v1x, triangle.v1y, triangle.v1z, ballRadius, ballRadiusSq, maxRadiusSq, zOffset, triangle.normalZ);
    checkSphereVertex(queryState, triangle.v2x, triangle.v2y, triangle.v2z, ballRadius, ballRadiusSq, maxRadiusSq, zOffset, triangle.normalZ);

    // 3. Sphere-edge contacts
    checkSphereEdge(queryState, triangle.v0x, triangle.v0y, triangle.v0z, triangle.v1x, triangle.v1y, triangle.v1z, ballRadius, ballRadiusSq, maxRadiusSq, zOffset, triangle.normalZ);
    checkSphereEdge(queryState, triangle.v1x, triangle.v1y, triangle.v1z, triangle.v2x, triangle.v2y, triangle.v2z, ballRadius, ballRadiusSq, maxRadiusSq, zOffset, triangle.normalZ);
    checkSphereEdge(queryState, triangle.v2x, triangle.v2y, triangle.v2z, triangle.v0x, triangle.v0y, triangle.v0z, ballRadius, ballRadiusSq, maxRadiusSq, zOffset, triangle.normalZ);
}

/**
 * Compute analytical drop height of a conical frustum section against a single mesh vertex.
 */
function checkConeVertex(queryState, vertexX, vertexY, vertexZ, innerRadius, outerRadius, innerZ, coneSlope, surfaceNormalZ) {
    if (vertexZ - innerZ <= queryState.bestTipZ - 1e-9) return;
    let offsetX = vertexX - queryState.queryX;
    let offsetY = vertexY - queryState.queryY;
    let horizDistSq = offsetX * offsetX + offsetY * offsetY;
    let outerRadiusLimit = outerRadius + 1e-9;
    if (horizDistSq > outerRadiusLimit * outerRadiusLimit) return;
    let horizDist = Math.sqrt(horizDistSq);
    if (horizDist >= innerRadius - 1e-9) {
        let clampedDist = Math.max(innerRadius, Math.min(outerRadius, horizDist));
        let toolTipZ = vertexZ - innerZ - coneSlope * (clampedDist - innerRadius);
        updateBest(queryState, toolTipZ, vertexX, vertexY, vertexZ, 'vertex', surfaceNormalZ);
    }
}

/**
 * Compute analytical drop height of a conical frustum section against the interior of a 3D edge.
 */
function checkConeEdge(queryState, startX, startY, startZ, endX, endY, endZ, innerRadius, outerRadius, innerZ, coneSlope, surfaceNormalZ) {
    if ((startZ > endZ ? startZ : endZ) - innerZ <= queryState.bestTipZ - 1e-9) return;
    let edgeDx = endX - startX;
    let edgeDy = endY - startY;
    let edgeDz = endZ - startZ;
    let edgeLenSqXY = edgeDx * edgeDx + edgeDy * edgeDy;
    if (edgeLenSqXY <= 1e-12) return;
    let edgeLenXY = Math.sqrt(edgeLenSqXY);
    let edgeSlope = edgeDz / edgeLenXY;
    if (Math.abs(edgeSlope) >= coneSlope - 1e-9) return;

    let queryX = queryState.queryX;
    let queryY = queryState.queryY;
    let offsetStartX = startX - queryX;
    let offsetStartY = startY - queryY;
    let dotStartEdge = offsetStartX * edgeDx + offsetStartY * edgeDy;
    let perpDistSq = Math.max(0, offsetStartX * offsetStartX + offsetStartY * offsetStartY - (dotStartEdge * dotStartEdge) / edgeLenSqXY);
    if (perpDistSq > outerRadius * outerRadius + 1e-9 || perpDistSq <= 1e-12) return;

    let perpDist = Math.sqrt(perpDistSq);
    let optimalAlongEdge = (edgeSlope * perpDist) / Math.sqrt(coneSlope * coneSlope - edgeSlope * edgeSlope);
    let optimalParam = (optimalAlongEdge * edgeLenXY - dotStartEdge) / edgeLenSqXY;
    if (optimalParam <= 0 || optimalParam >= 1) return;

    let contactX = startX + optimalParam * edgeDx;
    let contactY = startY + optimalParam * edgeDy;
    let contactZ = startZ + optimalParam * edgeDz;
    let contactOffsetX = contactX - queryX;
    let contactOffsetY = contactY - queryY;
    let horizDist = Math.sqrt(contactOffsetX * contactOffsetX + contactOffsetY * contactOffsetY);
    if (horizDist >= innerRadius - 1e-9 && horizDist <= outerRadius + 1e-9) {
        let clampedDist = Math.max(innerRadius, Math.min(outerRadius, horizDist));
        let toolTipZ = contactZ - innerZ - coneSlope * (clampedDist - innerRadius);
        updateBest(queryState, toolTipZ, contactX, contactY, contactZ, 'edge', surfaceNormalZ);
    }
}

/**
 * Analytical drop-test of a frustum cone section `f(d) = innerZ + coneSlope * (d - innerRadius)`
 * spanning `d in [innerRadius, outerRadius]`.
 */
function dropCone(queryState, triangle, innerRadius, outerRadius, innerZ, coneSlope) {
    if (triangle.maxZ - innerZ <= queryState.bestTipZ - 1e-9) return;
    let queryX = queryState.queryX;
    let queryY = queryState.queryY;
    if (triangle.maxX < queryX - outerRadius || triangle.minX > queryX + outerRadius ||
        triangle.maxY < queryY - outerRadius || triangle.minY > queryY + outerRadius) {
        return;
    }

    // Planar contacts on a convex cone occur at the inner or outer boundary circles
    if (innerRadius > 0) {
        dropFlatDisk(queryState, triangle, innerRadius, -innerZ);
    } else if (triangle.normalZ > 1e-6 && pointInTri2D(queryX, queryY, triangle)) {
        let contactZ = (triangle.planeOffset - triangle.normalX * queryX - triangle.normalY * queryY) * triangle.invNormalZ;
        updateBest(queryState, contactZ - innerZ, queryX, queryY, contactZ, 'face', triangle.normalZ);
    }
    let outerZ = innerZ + coneSlope * (outerRadius - innerRadius);
    dropFlatDisk(queryState, triangle, outerRadius, -outerZ);

    // Cone-vertex contacts
    checkConeVertex(queryState, triangle.v0x, triangle.v0y, triangle.v0z, innerRadius, outerRadius, innerZ, coneSlope, triangle.normalZ);
    checkConeVertex(queryState, triangle.v1x, triangle.v1y, triangle.v1z, innerRadius, outerRadius, innerZ, coneSlope, triangle.normalZ);
    checkConeVertex(queryState, triangle.v2x, triangle.v2y, triangle.v2z, innerRadius, outerRadius, innerZ, coneSlope, triangle.normalZ);

    // Cone-edge contacts (stationary point exists only when |edgeSlope| < coneSlope)
    checkConeEdge(queryState, triangle.v0x, triangle.v0y, triangle.v0z, triangle.v1x, triangle.v1y, triangle.v1z, innerRadius, outerRadius, innerZ, coneSlope, triangle.normalZ);
    checkConeEdge(queryState, triangle.v1x, triangle.v1y, triangle.v1z, triangle.v2x, triangle.v2y, triangle.v2z, innerRadius, outerRadius, innerZ, coneSlope, triangle.normalZ);
    checkConeEdge(queryState, triangle.v2x, triangle.v2y, triangle.v2z, triangle.v0x, triangle.v0y, triangle.v0z, innerRadius, outerRadius, innerZ, coneSlope, triangle.normalZ);
}

/**
 * Evaluate a spatial cell bucket sorted descending by `maxZ` against `queryState`.
 * Breaks early as soon as `triangle.maxZ <= cullZ` since no remaining triangle
 * in the bucket can raise the cutter height.
 */
function evalBucket(dropCutter, queryState, triBucket, queryStamp) {
    const visitStamp = dropCutter.visitStamp;
    const triangles = dropCutter.triangles;
    const hasLargerShaft = dropCutter.hasLargerShaft;
    const isBall = dropCutter.isBall;
    const isTaperBall = dropCutter.isTaperBall;
    const isTaper = dropCutter.isTaper;
    const isDrill = dropCutter.isDrill;
    const fluteRadius = dropCutter.fluteRadius;
    const shaftRadius = dropCutter.shaftRadius;
    const fluteLength = dropCutter.fluteLength;
    const tipRadius = dropCutter.tipRadius;
    const taperBallRadius = dropCutter.taperBallRadius;
    const taperBlendRadius = dropCutter.taperBlendRadius;
    const taperBlendZ = dropCutter.taperBlendZ;
    const coneSlope = dropCutter.coneSlope;
    const hasCone = dropCutter.hasCone;
    const queryX = queryState.queryX;
    const queryY = queryState.queryY;
    const maxToolRadius = dropCutter.maxToolRadius;
    const queryMinX = queryX - maxToolRadius;
    const queryMaxX = queryX + maxToolRadius;
    const queryMinY = queryY - maxToolRadius;
    const queryMaxY = queryY + maxToolRadius;

    for (let bucketIdx = 0; bucketIdx < triBucket.length; bucketIdx++) {
        let triIndex = triBucket[bucketIdx];
        let triangle = triangles[triIndex];
        // Once a direct center contact has been found, no equal-Z neighbor can improve Z or center closeness;
        // check maxZ before visitStamp so sorted tail triangles break early even if already visited.
        let cullZ = queryState.bestContactDistSq <= 1e-12 ? queryState.bestTipZ + 1e-9 : queryState.bestTipZ - 1e-9;
        if (triangle.maxZ <= cullZ) break;
        if (visitStamp[triIndex] === queryStamp) continue;
        visitStamp[triIndex] = queryStamp;
        if (triangle.maxX < queryMinX || triangle.minX > queryMaxX ||
            triangle.maxY < queryMinY || triangle.minY > queryMaxY) {
            continue;
        }

        if (isBall) {
            dropSphere(queryState, triangle, fluteRadius, fluteRadius, 0);
        } else if (isTaperBall) {
            dropSphere(queryState, triangle, taperBallRadius, taperBlendRadius, 0);
            if (hasCone) {
                dropCone(queryState, triangle, taperBlendRadius, fluteRadius, taperBlendZ, coneSlope);
            }
        } else if (isTaper) {
            if (tipRadius > 0) {
                dropFlatDisk(queryState, triangle, tipRadius, 0);
            }
            if (hasCone) {
                dropCone(queryState, triangle, tipRadius, fluteRadius, 0, coneSlope);
            }
        } else if (isDrill) {
            dropCone(queryState, triangle, 0, fluteRadius, 0, coneSlope);
        } else {
            dropFlatDisk(queryState, triangle, fluteRadius, 0);
        }

        if (hasLargerShaft) {
            dropFlatDisk(queryState, triangle, shaftRadius, -fluteLength);
        }
    }
}

/**
 * Exact analytical drop-cutter against an unrolled triangle mesh within an
 * XY region of interest (ROI).
 */
export class DropCutter {
    /**
     * Construct a spatial-grid-accelerated analytical drop-cutter.
     *
     * @param {Object} opts
     * @param {Float32Array|number[]} opts.vertices - unrolled triangle vertices (9 floats/tri)
     * @param {Tool} opts.tool - CAM tool instance
     * @param {number} opts.zBottom - minimum floor Z (world/widget space)
     * @param {{minX:number, maxX:number, minY:number, maxY:number}} opts.roi - XY query bounds
     */
    constructor({ vertices, tool, zBottom, roi }) {
        this.zBottom = zBottom;
        this.fluteRadius = tool.fluteDiameter() / 2;
        this.shaftRadius = Math.max(this.fluteRadius, tool.shaftDiameter() / 2);
        this.fluteLength = tool.fluteLength();
        this.hasLargerShaft = (this.shaftRadius - this.fluteRadius > 0.001) && this.fluteLength > 0;
        this.maxToolRadius = this.hasLargerShaft ? this.shaftRadius : this.fluteRadius;

        this.isBall = tool.isBallMill();
        this.isTaperBall = tool.isTaperBall();
        this.isTaper = tool.isTaperMill();
        this.isDrill = tool.isDrill();

        // Precompute analytical cutter profile parameters matching core/tool.js
        this.tipRadius = tool.tipDiameter() / 2;
        if (this.isTaperBall) {
            let { r: taperBallRadius, b: taperBlendRadius } = tool.getBallTaperParams();
            this.taperBallRadius = taperBallRadius;
            this.taperBlendRadius = taperBlendRadius;
            // Taper cone starts tangent at radial distance taperBlendRadius and reaches fluteRadius at -fluteLength
            if (this.fluteRadius > this.tipRadius + 1e-6 && this.fluteLength > 0) {
                this.coneSlope = this.fluteLength / (this.fluteRadius - this.tipRadius);
                this.taperBlendZ = this.taperBallRadius - Math.sqrt(Math.max(
                    0,
                    this.taperBallRadius * this.taperBallRadius - this.taperBlendRadius * this.taperBlendRadius
                ));
                this.hasCone = this.fluteRadius > this.taperBlendRadius + 1e-6;
            } else {
                this.taperBallRadius = this.fluteRadius;
                this.taperBlendRadius = this.fluteRadius;
                this.coneSlope = 0;
                this.taperBlendZ = this.fluteRadius;
                this.hasCone = false;
            }
        } else if (this.isTaper) {
            if (this.fluteRadius > this.tipRadius + 1e-6 && this.fluteLength > 0) {
                this.coneSlope = this.fluteLength / (this.fluteRadius - this.tipRadius);
                this.hasCone = true;
            } else {
                this.coneSlope = 0;
                this.hasCone = false;
            }
        } else if (this.isDrill) {
            // Standard 118° point drill has 59° half-angle => dz/dr = tan(31°)
            this.coneSlope = Math.tan(31 * DEG_TO_RAD);
            this.hasCone = true;
        }

        // Expand ROI by tool radius so triangles touching the cutter edge are indexed
        let roiPadding = this.maxToolRadius + 0.5;
        let roiMinX = roi.minX - roiPadding;
        let roiMaxX = roi.maxX + roiPadding;
        let roiMinY = roi.minY - roiPadding;
        let roiMaxY = roi.maxY + roiPadding;

        // Track highest non-downward triangle Z in ROI so dead-center hits on the top plateau can exit early
        let globalMaxZ = zBottom;

        // Collect all upward-facing and vertical triangles overlapping ROI above zBottom
        const triangles = [];
        for (let vertIdx = 0, totalFloats = vertices.length; vertIdx < totalFloats; vertIdx += 9) {
            let v0x = vertices[vertIdx],     v0y = vertices[vertIdx + 1], v0z = vertices[vertIdx + 2];
            let v1x = vertices[vertIdx + 3], v1y = vertices[vertIdx + 4], v1z = vertices[vertIdx + 5];
            let v2x = vertices[vertIdx + 6], v2y = vertices[vertIdx + 7], v2z = vertices[vertIdx + 8];

            let triMaxZ = Math.max(v0z, v1z, v2z);
            if (triMaxZ <= zBottom) continue;

            let triMinX = Math.min(v0x, v1x, v2x);
            if (triMinX > roiMaxX) continue;
            let triMaxX = Math.max(v0x, v1x, v2x);
            if (triMaxX < roiMinX) continue;
            let triMinY = Math.min(v0y, v1y, v2y);
            if (triMinY > roiMaxY) continue;
            let triMaxY = Math.max(v0y, v1y, v2y);
            if (triMaxY < roiMinY) continue;

            // Compute unnormalized face normal (v1 - v0) x (v2 - v0)
            let edge1X = v1x - v0x, edge1Y = v1y - v0y, edge1Z = v1z - v0z;
            let edge2X = v2x - v0x, edge2Y = v2y - v0y, edge2Z = v2z - v0z;
            let normalX = edge1Y * edge2Z - edge1Z * edge2Y;
            let normalY = edge1Z * edge2X - edge1X * edge2Z;
            let normalZ = edge1X * edge2Y - edge1Y * edge2X;
            let normalLen = Math.hypot(normalX, normalY, normalZ);
            if (normalLen < 1e-10) continue;

            let invNormalLen = 1 / normalLen;
            normalX *= invNormalLen;
            normalY *= invNormalLen;
            normalZ *= invNormalLen;

            // Skip strictly downward-facing underside triangles
            if (normalZ < -1e-6) continue;

            if (triMaxZ > globalMaxZ) globalMaxZ = triMaxZ;

            // Precompute XY normal magnitude to avoid repeated Math.hypot inside per-triangle drop tests
            let normalXYLen = Math.sqrt(normalX * normalX + normalY * normalY);
            let doubledArea2D = (v1x - v0x) * (v2y - v0y) - (v1y - v0y) * (v2x - v0x);
            let planeOffset = normalX * v0x + normalY * v0y + normalZ * v0z;
            let invNormalZ = normalZ > 1e-6 ? 1 / normalZ : 0;

            triangles.push({
                v0x, v0y, v0z,
                v1x, v1y, v1z,
                v2x, v2y, v2z,
                minX: triMinX,
                maxX: triMaxX,
                minY: triMinY,
                maxY: triMaxY,
                maxZ: triMaxZ,
                normalX,
                normalY,
                normalZ,
                normalXYLen,
                planeOffset,
                invNormalZ,
                doubledArea2D
            });
        }

        this.triangles = triangles;
        this.globalMaxZ = globalMaxZ;

        // Build 2D uniform spatial hash grid over triangle XY bounding boxes
        let roiWidth = Math.max(1, roiMaxX - roiMinX);
        let roiHeight = Math.max(1, roiMaxY - roiMinY);
        let cellSize = Math.max(0.5, this.maxToolRadius * 0.6, Math.max(roiWidth, roiHeight) / 256);

        let gridCols = Math.max(1, Math.min(512, Math.ceil(roiWidth / cellSize)));
        let gridRows = Math.max(1, Math.min(512, Math.ceil(roiHeight / cellSize)));
        cellSize = Math.max(roiWidth / gridCols, roiHeight / gridRows);

        this.gridMinX = roiMinX;
        this.gridMinY = roiMinY;
        this.invCellSize = 1 / cellSize;
        this.gridCols = gridCols;
        this.gridRows = gridRows;

        const cells = this.cells = new Array(gridCols * gridRows);
        for (let cellIdx = 0; cellIdx < cells.length; cellIdx++) {
            cells[cellIdx] = [];
        }

        for (let triIdx = 0; triIdx < triangles.length; triIdx++) {
            let triangle = triangles[triIdx];
            let cellMinX = Math.max(0, Math.floor((triangle.minX - roiMinX) * this.invCellSize));
            let cellMaxX = Math.min(gridCols - 1, Math.floor((triangle.maxX - roiMinX) * this.invCellSize));
            let cellMinY = Math.max(0, Math.floor((triangle.minY - roiMinY) * this.invCellSize));
            let cellMaxY = Math.min(gridRows - 1, Math.floor((triangle.maxY - roiMinY) * this.invCellSize));
            for (let cellY = cellMinY; cellY <= cellMaxY; cellY++) {
                let rowOffset = cellY * gridCols;
                for (let cellX = cellMinX; cellX <= cellMaxX; cellX++) {
                    cells[rowOffset + cellX].push(triIdx);
                }
            }
        }

        // Sort each cell bucket descending by maxZ for exact early-exit pruning and record cell max Z
        const cellMaxZ = this.cellMaxZ = new Float64Array(cells.length);
        for (let cellIdx = 0; cellIdx < cells.length; cellIdx++) {
            let triBucket = cells[cellIdx];
            if (triBucket.length > 1) {
                triBucket.sort((triIdxA, triIdxB) => triangles[triIdxB].maxZ - triangles[triIdxA].maxZ);
            }
            cellMaxZ[cellIdx] = triBucket.length ? triangles[triBucket[0]].maxZ : -Infinity;
        }

        this.visitStamp = new Int32Array(triangles.length);
        this.stamp = 0;
        this._queryState = {
            queryX: 0,
            queryY: 0,
            bestTipZ: 0,
            bestContactX: 0,
            bestContactY: 0,
            bestContactZ: 0,
            bestKind: 'floor',
            bestNormalZ: 1,
            bestContactDistSq: Infinity
        };
    }

    /**
     * Drop the tool vertically at `(queryX, queryY)` and return the highest collision-free
     * tool tip height and exact surface contact metadata.
     *
     * @param {number} queryX - query X coordinate
     * @param {number} queryY - query Y coordinate
     * @returns {{z:number, contactX:number, contactY:number, contactZ:number, kind:string, normalZ:number}}
     */
    query(queryX, queryY) {
        const queryState = this._queryState;
        queryState.queryX = queryX;
        queryState.queryY = queryY;
        queryState.bestTipZ = this.zBottom;
        queryState.bestContactX = queryX;
        queryState.bestContactY = queryY;
        queryState.bestContactZ = this.zBottom;
        queryState.bestKind = 'floor';
        queryState.bestNormalZ = 1;
        queryState.bestContactDistSq = Infinity;

        const maxToolRadius = this.maxToolRadius;
        let cellMinX = Math.max(0, Math.floor((queryX - maxToolRadius - this.gridMinX) * this.invCellSize));
        let cellMaxX = Math.min(this.gridCols - 1, Math.floor((queryX + maxToolRadius - this.gridMinX) * this.invCellSize));
        let cellMinY = Math.max(0, Math.floor((queryY - maxToolRadius - this.gridMinY) * this.invCellSize));
        let cellMaxY = Math.min(this.gridRows - 1, Math.floor((queryY + maxToolRadius - this.gridMinY) * this.invCellSize));

        // Guard queries strictly outside the padded grid footprint so cell indexing never goes out of bounds
        if (cellMinX > cellMaxX || cellMinY > cellMaxY) {
            return {
                z: queryState.bestTipZ,
                contactX: queryState.bestContactX,
                contactY: queryState.bestContactY,
                contactZ: queryState.bestContactZ,
                kind: queryState.bestKind,
                normalZ: queryState.bestNormalZ
            };
        }

        const queryStamp = ++this.stamp;
        const cells = this.cells;
        const cellMaxZ = this.cellMaxZ;
        const gridCols = this.gridCols;

        // Probe the center cell first to tighten bestTipZ immediately for early bucket breaks
        let centerCellX = Math.max(cellMinX, Math.min(cellMaxX, Math.floor((queryX - this.gridMinX) * this.invCellSize)));
        let centerCellY = Math.max(cellMinY, Math.min(cellMaxY, Math.floor((queryY - this.gridMinY) * this.invCellSize)));
        let centerCellIndex = centerCellY * gridCols + centerCellX;
        if (cellMaxZ[centerCellIndex] > queryState.bestTipZ - 1e-9) {
            evalBucket(this, queryState, cells[centerCellIndex], queryStamp);
        }

        // If cutter sits dead-center on the highest mesh plateau, no surrounding cell can lift it further
        if (queryState.bestContactDistSq <= 1e-12 && queryState.bestTipZ >= this.globalMaxZ - 1e-9) {
            return {
                z: queryState.bestTipZ,
                contactX: queryState.bestContactX,
                contactY: queryState.bestContactY,
                contactZ: queryState.bestContactZ,
                kind: queryState.bestKind,
                normalZ: queryState.bestNormalZ
            };
        }

        for (let cellY = cellMinY; cellY <= cellMaxY; cellY++) {
            let rowOffset = cellY * gridCols;
            for (let cellX = cellMinX; cellX <= cellMaxX; cellX++) {
                if (cellX === centerCellX && cellY === centerCellY) continue;
                let cellIndex = rowOffset + cellX;
                let cullZ = queryState.bestContactDistSq <= 1e-12 ? queryState.bestTipZ + 1e-9 : queryState.bestTipZ - 1e-9;
                if (cellMaxZ[cellIndex] <= cullZ) continue;
                evalBucket(this, queryState, cells[cellIndex], queryStamp);
            }
        }

        return {
            z: queryState.bestTipZ,
            contactX: queryState.bestContactX,
            contactY: queryState.bestContactY,
            contactZ: queryState.bestContactZ,
            kind: queryState.bestKind,
            normalZ: queryState.bestNormalZ
        };
    }

    /**
     * Drop-cutter query clamped against any CAM holding tabs.
     *
     * @param {number} queryX - query X coordinate
     * @param {number} queryY - query Y coordinate
     * @param {Array} [tabs] - widget holding tab descriptors
     * @returns {{z:number, contactX:number, contactY:number, contactZ:number, kind:string, normalZ:number}}
     */
    queryWithTabs(queryX, queryY, tabs) {
        let surfaceHit = this.query(queryX, queryY);
        if (!tabs || !tabs.length) {
            return surfaceHit;
        }
        let queryPoint = newPoint(queryX, queryY, surfaceHit.z);
        let clampedZ = surfaceHit.z;
        let hitTab = false;
        for (let tab of tabs) {
            let tabTopZ = tab.top ?? (tab.pos.z + tab.dim.z / 2);
            if (tabTopZ <= clampedZ) continue;
            let tabPolys = tab.off?.length ? tab.off : (tab.poly ? [ tab.poly ] : null);
            if (tabPolys && queryPoint.isInPolygon(tabPolys)) {
                clampedZ = tabTopZ;
                hitTab = true;
            }
        }
        if (!hitTab) return surfaceHit;
        return {
            z: clampedZ,
            contactX: queryX,
            contactY: queryY,
            contactZ: clampedZ,
            kind: 'tab',
            normalZ: 1
        };
    }
}

/**
 * Normalize a 2D vector, returning `(fallbackX, fallbackY)` if near-zero length.
 */
function normalize2D(vecX, vecY, fallbackX = 0, fallbackY = 1) {
    let vecLen = Math.hypot(vecX, vecY);
    if (vecLen > 1e-9) {
        return { x: vecX / vecLen, y: vecY / vecLen };
    }
    return { x: fallbackX, y: fallbackY };
}

/**
 * Rotate 2D vector `(vecX, vecY)` by signed angle `angleRad` (CCW positive).
 */
function rotate2D(vecX, vecY, angleRad) {
    let cosAngle = Math.cos(angleRad);
    let sinAngle = Math.sin(angleRad);
    return {
        x: vecX * cosAngle - vecY * sinAngle,
        y: vecX * sinAngle + vecY * cosAngle
    };
}

/**
 * Shortest-arc spherical linear interpolation between two unit 2D vectors.
 */
function slerp2D(startVec, endVec, fraction) {
    let deltaAngleRad = Math.atan2(
        startVec.x * endVec.y - startVec.y * endVec.x,
        startVec.x * endVec.x + startVec.y * endVec.y
    );
    return rotate2D(startVec.x, startVec.y, deltaAngleRad * fraction);
}

/**
 * Convert an arbitrary open or closed trace polyline into ordered perpendicular
 * sampling stations, preserving exact normals on straight edges, smoothly
 * interpolating across curved tessellations, and emitting corner anchor pairs
 * at sharp corners (`|turnAngleRad| >= 25 deg`) for adaptive radial fanning.
 *
 * @param {Polygon} tracePoly - input trace polygon or polyline
 * @param {number} stepDistance - target station spacing along the trace
 * @returns {{closed:boolean, stations:Array}}
 */
export function buildTraceStations(tracePoly, stepDistance) {
    let rawPoints = tracePoly.points || [];
    if (rawPoints.length < 2) {
        return { closed: false, stations: [] };
    }

    let isClosed = !tracePoly.isOpen();
    if (!isClosed && rawPoints.length >= 3 && rawPoints[0].distTo2D(rawPoints[rawPoints.length - 1]) < 1e-4) {
        isClosed = true;
    }

    // Deduplicate consecutive XY points (eliminating vertical 3D edge drops)
    const dedupedPoints = [];
    for (let i = 0; i < rawPoints.length; i++) {
        let candidatePoint = rawPoints[i];
        if (!dedupedPoints.length || candidatePoint.distTo2D(dedupedPoints[dedupedPoints.length - 1]) > 1e-5) {
            dedupedPoints.push(candidatePoint);
        }
    }
    if (isClosed && dedupedPoints.length > 1 && dedupedPoints[0].distTo2D(dedupedPoints[dedupedPoints.length - 1]) <= 1e-5) {
        dedupedPoints.pop();
    }

    if ((isClosed && dedupedPoints.length < 3) || (!isClosed && dedupedPoints.length < 2)) {
        return { closed: isClosed, stations: [] };
    }

    let pointCount = dedupedPoints.length;
    let segmentCount = isClosed ? pointCount : pointCount - 1;
    let segments = [];
    for (let i = 0; i < segmentCount; i++) {
        let startPt = dedupedPoints[i];
        let endPt = dedupedPoints[(i + 1) % pointCount];
        let deltaX = endPt.x - startPt.x;
        let deltaY = endPt.y - startPt.y;
        let segLen = Math.hypot(deltaX, deltaY);
        if (segLen <= 1e-6) continue;
        let tangentX = deltaX / segLen;
        let tangentY = deltaY / segLen;
        // Right-hand unit normal in XY
        let normalX = tangentY;
        let normalY = -tangentX;
        segments.push({ startPt, endPt, len: segLen, tangentX, tangentY, normalX, normalY });
    }

    if (!segments.length) {
        return { closed: isClosed, stations: [] };
    }

    // Abort closed-loop classification if tiny segments collapsed below 3 valid segments
    let validSegmentCount = segments.length;
    if (isClosed && validSegmentCount < 3) {
        return { closed: false, stations: [] };
    }

    // Classify junctions between consecutive segments as sharp corners or smooth bends
    let sharpCornerAt = new Array(validSegmentCount).fill(false);
    let smoothNormalAt = new Array(validSegmentCount).fill(null);

    for (let i = 0; i < validSegmentCount; i++) {
        if (!isClosed && i === 0) continue;
        let prevSeg = segments[(i - 1 + validSegmentCount) % validSegmentCount];
        let currSeg = segments[i];
        let turnAngleRad = Math.atan2(
            prevSeg.tangentX * currSeg.tangentY - prevSeg.tangentY * currSeg.tangentX,
            prevSeg.tangentX * currSeg.tangentX + prevSeg.tangentY * currSeg.tangentY
        );
        if (Math.abs(turnAngleRad) >= SHARP_CORNER_ANGLE_RAD) {
            sharpCornerAt[i] = true;
        } else {
            smoothNormalAt[i] = normalize2D(
                prevSeg.normalX + currSeg.normalX,
                prevSeg.normalY + currSeg.normalY,
                currSeg.normalX,
                currSeg.normalY
            );
        }
    }

    // Partition segments into maximal smooth runs separated by sharp corners
    let smoothRuns = [];
    if (isClosed) {
        let firstSharpIdx = sharpCornerAt.findIndex(Boolean);
        if (firstSharpIdx === -1) {
            // Single continuous closed smooth loop
            smoothRuns.push({
                segments: segments.slice(),
                vertNormals: smoothNormalAt.slice(),
                loopClosed: true
            });
        } else {
            // Rotate segment list so runs begin and end cleanly at sharp corners
            let currentSegments = [];
            let currentVertexNormals = [];
            for (let segOffset = 0; segOffset < validSegmentCount; segOffset++) {
                let segIdx = (firstSharpIdx + segOffset) % validSegmentCount;
                if (segOffset > 0 && sharpCornerAt[segIdx]) {
                    smoothRuns.push({ segments: currentSegments, vertNormals: currentVertexNormals, loopClosed: false });
                    currentSegments = [];
                    currentVertexNormals = [];
                }
                currentSegments.push(segments[segIdx]);
                if (currentSegments.length > 1) {
                    currentVertexNormals.push(smoothNormalAt[segIdx]);
                }
            }
            if (currentSegments.length) {
                smoothRuns.push({ segments: currentSegments, vertNormals: currentVertexNormals, loopClosed: false });
            }
        }
    } else {
        let currentSegments = [ segments[0] ];
        let currentVertexNormals = [];
        for (let i = 1; i < validSegmentCount; i++) {
            if (sharpCornerAt[i]) {
                smoothRuns.push({ segments: currentSegments, vertNormals: currentVertexNormals, loopClosed: false });
                currentSegments = [ segments[i] ];
                currentVertexNormals = [];
            } else {
                currentSegments.push(segments[i]);
                currentVertexNormals.push(smoothNormalAt[i]);
            }
        }
        smoothRuns.push({ segments: currentSegments, vertNormals: currentVertexNormals, loopClosed: false });
    }

    // Sample stations at uniform arc-length spacing across each smooth run
    const stations = [];
    for (let run of smoothRuns) {
        let runSegments = run.segments;
        let runLength = 0;
        let segmentStartOffsets = new Array(runSegments.length);
        for (let i = 0; i < runSegments.length; i++) {
            segmentStartOffsets[i] = runLength;
            runLength += runSegments[i].len;
        }
        if (runLength <= 1e-6) continue;

        let stepCount = Math.max(1, Math.round(runLength / stepDistance));
        let stepSpacing = runLength / stepCount;
        let sampleCount = run.loopClosed ? stepCount : stepCount + 1;

        function sampleRunAt(arcDistance) {
            let clampedDistance = Math.max(0, Math.min(runLength, arcDistance));
            // Binary search for segment containing clampedDistance
            let lowIdx = 0;
            let highIdx = runSegments.length - 1;
            while (lowIdx < highIdx) {
                let midIdx = (lowIdx + highIdx + 1) >> 1;
                if (segmentStartOffsets[midIdx] <= clampedDistance) lowIdx = midIdx;
                else highIdx = midIdx - 1;
            }
            let segment = runSegments[lowIdx];
            let localDistance = Math.max(0, Math.min(segment.len, clampedDistance - segmentStartOffsets[lowIdx]));
            let segFraction = segment.len > 0 ? localDistance / segment.len : 0;

            let stationPoint = newPoint(
                segment.startPt.x + (segment.endPt.x - segment.startPt.x) * segFraction,
                segment.startPt.y + (segment.endPt.y - segment.startPt.y) * segFraction,
                segment.startPt.z + (segment.endPt.z - segment.startPt.z) * segFraction
            );

            // Determine start/end vertex normals for smooth blending near smooth junctions
            let hasStartVertex = run.loopClosed || lowIdx > 0;
            let hasEndVertex = run.loopClosed || lowIdx < runSegments.length - 1;
            let startNormal = hasStartVertex
                ? (run.loopClosed ? run.vertNormals[lowIdx] : run.vertNormals[lowIdx - 1])
                : { x: segment.normalX, y: segment.normalY };
            let endNormal = hasEndVertex
                ? (run.loopClosed ? run.vertNormals[(lowIdx + 1) % runSegments.length] : run.vertNormals[lowIdx])
                : { x: segment.normalX, y: segment.normalY };

            let blendStartLen = hasStartVertex ? Math.min(segment.len * 0.5, stepDistance) : 0;
            let blendEndLen = hasEndVertex ? Math.min(segment.len * 0.5, stepDistance) : 0;

            let blendedNormal = { x: segment.normalX, y: segment.normalY };
            if (blendStartLen > 1e-6 && localDistance < blendStartLen) {
                blendedNormal = slerp2D(startNormal, blendedNormal, localDistance / blendStartLen);
            } else if (blendEndLen > 1e-6 && localDistance > segment.len - blendEndLen) {
                blendedNormal = slerp2D(endNormal, blendedNormal, (segment.len - localDistance) / blendEndLen);
            }

            return {
                point: stationPoint,
                normalX: blendedNormal.x,
                normalY: blendedNormal.y,
                tangentX: -blendedNormal.y,
                tangentY: blendedNormal.x
            };
        }

        for (let stepIdx = 0; stepIdx < sampleCount; stepIdx++) {
            let stationSample = sampleRunAt(stepIdx * stepSpacing);
            stations.push({
                point: stationSample.point,
                normalX: stationSample.normalX,
                normalY: stationSample.normalY,
                tangentX: -stationSample.normalY,
                tangentY: stationSample.normalX
            });
        }
    }

    return { closed: isClosed, stations };
}

/**
 * 3D Ramer-Douglas-Peucker polyline decimation preserving exact endpoints
 * and true 3D curved fillet fidelity within `tolerance`.
 *
 * @param {Point[]} points - input 3D polyline points
 * @param {number} tolerance - maximum perpendicular 3D deviation tolerance
 * @returns {Point[]} simplified 3D polyline points
 */
function rdp3D(points, tolerance) {
    let pointCount = points.length;
    if (pointCount <= 2 || tolerance <= 0) return points;

    const keepMask = new Uint8Array(pointCount);
    keepMask[0] = 1;
    keepMask[pointCount - 1] = 1;

    const indexStack = [[ 0, pointCount - 1 ]];
    while (indexStack.length) {
        let [ startIdx, endIdx ] = indexStack.pop();
        if (endIdx - startIdx <= 1) continue;

        let startPoint = points[startIdx];
        let endPoint = points[endIdx];
        let segDx = endPoint.x - startPoint.x;
        let segDy = endPoint.y - startPoint.y;
        let segDz = endPoint.z - startPoint.z;
        let segLenSq3D = segDx * segDx + segDy * segDy + segDz * segDz;

        let segLenSqXY = segDx * segDx + segDy * segDy;
        let maxError = -1;
        let furthestIdx = -1;
        for (let i = startIdx + 1; i < endIdx; i++) {
            let candidatePoint = points[i];
            let pointError;
            if (segLenSq3D <= 1e-12) {
                pointError = Math.hypot(
                    candidatePoint.x - startPoint.x,
                    candidatePoint.y - startPoint.y,
                    candidatePoint.z - startPoint.z
                );
            } else {
                let projParam3D = (
                    (candidatePoint.x - startPoint.x) * segDx +
                    (candidatePoint.y - startPoint.y) * segDy +
                    (candidatePoint.z - startPoint.z) * segDz
                ) / segLenSq3D;
                projParam3D = Math.max(0, Math.min(1, projParam3D));
                let perpDist3D = Math.hypot(
                    candidatePoint.x - (startPoint.x + projParam3D * segDx),
                    candidatePoint.y - (startPoint.y + projParam3D * segDy),
                    candidatePoint.z - (startPoint.z + projParam3D * segDz)
                );
                let verticalSag = 0;
                if (segLenSqXY > 1e-12) {
                    let projParamXY = (
                        (candidatePoint.x - startPoint.x) * segDx +
                        (candidatePoint.y - startPoint.y) * segDy
                    ) / segLenSqXY;
                    projParamXY = Math.max(0, Math.min(1, projParamXY));
                    verticalSag = Math.abs(candidatePoint.z - (startPoint.z + projParamXY * segDz));
                }
                // Cap both 3D perpendicular chord deviation (<= tolerance) and vertical Z sag (<= 2*tolerance)
                pointError = Math.max(perpDist3D, verticalSag * 0.5);
            }
            if (pointError > maxError) {
                maxError = pointError;
                furthestIdx = i;
            }
        }

        if (maxError > tolerance && furthestIdx !== -1) {
            keepMask[furthestIdx] = 1;
            indexStack.push([ startIdx, furthestIdx ], [ furthestIdx, endIdx ]);
        }
    }

    const simplifiedPoints = [];
    for (let i = 0; i < pointCount; i++) {
        if (keepMask[i]) simplifiedPoints.push(points[i]);
    }
    return simplifiedPoints;
}

/**
 * Sample a perpendicular cross-section across `(originPoint, normalX, normalY)` and extract
 * the single sloped fillet/chamfer pass anchored to `originPoint`.
 *
 * @param {Object} station - `{ point, normalX, normalY, tangentX, tangentY }`
 * @param {Object} options - extraction configuration
 * @returns {Object|null} extracted pass descriptor or null if no fillet exists here
 */
export function extractFilletPass(station, options) {
    let { point: originPoint, normalX, normalY, tangentX, tangentY } = station;
    let {
        dropCutter,
        toolRadius,
        filletLen,
        maxAngle,
        minAngle,
        zTop,
        zBottom,
        tabs,
        tolerance
    } = options;

    let searchRadius = filletLen + toolRadius;
    let fineStep = Math.max(searchRadius / 500, Math.min(0.05, Math.max(0.02, toolRadius / 20)));
    let coarseStep = Math.max(fineStep * 3, Math.min(0.20, Math.max(0.08, toolRadius * 0.15)));
    let halfCoarseSteps = Math.max(1, Math.ceil(searchRadius / coarseStep));

    // Pass 1: Coarse cross-section sweep from exact -searchRadius to +searchRadius
    const coarseSamples = [];
    for (let stepIdx = -halfCoarseSteps; stepIdx <= halfCoarseSteps; stepIdx++) {
        let lateralOffset = stepIdx === -halfCoarseSteps ? -searchRadius
            : stepIdx === halfCoarseSteps ? searchRadius
            : (stepIdx / halfCoarseSteps) * searchRadius;
        let sampleX = originPoint.x + normalX * lateralOffset;
        let sampleY = originPoint.y + normalY * lateralOffset;
        let contactHit = dropCutter.queryWithTabs(sampleX, sampleY, tabs);
        coarseSamples.push({
            s: lateralOffset,
            x: sampleX,
            y: sampleY,
            z: contactHit.z,
            contactX: contactHit.contactX,
            contactY: contactHit.contactY,
            contactZ: contactHit.contactZ,
            kind: contactHit.kind
        });
    }

    // Mark intervals where height changes or contact kind transitions (plus adjacent bracket intervals)
    const refineInterval = new Uint8Array(coarseSamples.length - 1);
    for (let i = 0; i < coarseSamples.length - 1; i++) {
        let sampleA = coarseSamples[i];
        let sampleB = coarseSamples[i + 1];
        if (Math.abs(sampleB.z - sampleA.z) > 1e-4 || sampleA.kind !== sampleB.kind) {
            if (i > 0) refineInterval[i - 1] = 1;
            refineInterval[i] = 1;
            if (i + 1 < refineInterval.length) refineInterval[i + 1] = 1;
        }
    }

    // Pass 2: Build unified sorted sample array inserting fine interior samples only inside marked intervals
    const samples = [ coarseSamples[0] ];
    for (let i = 0; i < coarseSamples.length - 1; i++) {
        let sampleA = coarseSamples[i];
        let sampleB = coarseSamples[i + 1];
        if (refineInterval[i]) {
            let intervalSpan = sampleB.s - sampleA.s;
            let fineSubSteps = Math.max(1, Math.ceil(intervalSpan / fineStep));
            for (let subStep = 1; subStep < fineSubSteps; subStep++) {
                let lateralOffset = sampleA.s + (intervalSpan * subStep) / fineSubSteps;
                let sampleX = originPoint.x + normalX * lateralOffset;
                let sampleY = originPoint.y + normalY * lateralOffset;
                let contactHit = dropCutter.queryWithTabs(sampleX, sampleY, tabs);
                samples.push({
                    s: lateralOffset,
                    x: sampleX,
                    y: sampleY,
                    z: contactHit.z,
                    contactX: contactHit.contactX,
                    contactY: contactHit.contactY,
                    contactZ: contactHit.contactZ,
                    kind: contactHit.kind
                });
            }
        }
        samples.push(sampleB);
    }

    // Collect contiguous runs of valid sloped segments within [minAngle, maxAngle]
    const rawRuns = [];
    let runStartIdx = -1;
    for (let i = 0; i < samples.length - 1; i++) {
        let sampleA = samples[i];
        let sampleB = samples[i + 1];
        let deltaOffset = sampleB.s - sampleA.s;
        let isValidSegment = deltaOffset > 1e-9
            && sampleA.kind !== 'floor' && sampleB.kind !== 'floor'
            && sampleA.z <= zTop + 1e-4 && sampleB.z <= zTop + 1e-4
            && sampleA.z >= zBottom - 1e-4 && sampleB.z >= zBottom - 1e-4
            && !(sampleA.z <= zBottom + 1e-4 && sampleB.z <= zBottom + 1e-4);

        if (isValidSegment) {
            let slopeAngleDeg = Math.atan2(Math.abs(sampleB.z - sampleA.z), deltaOffset) * RAD_TO_DEG;
            isValidSegment = slopeAngleDeg >= (minAngle - 1e-3) && slopeAngleDeg <= (maxAngle + 1e-3);
        }

        if (isValidSegment) {
            if (runStartIdx < 0) runStartIdx = i;
        } else if (runStartIdx >= 0) {
            rawRuns.push([ runStartIdx, i ]);
            runStartIdx = -1;
        }
    }
    if (runStartIdx >= 0) {
        rawRuns.push([ runStartIdx, samples.length - 1 ]);
    }

    if (!rawRuns.length) return null;

    function contactMoved(samplePrev, sampleNext) {
        return Math.hypot(
            sampleNext.contactX - samplePrev.contactX,
            sampleNext.contactY - samplePrev.contactY,
            sampleNext.contactZ - samplePrev.contactZ
        ) > 1e-3;
    }

    // Refine each raw run by trimming pinned-crease roll tails and enforcing filletLen
    const candidates = [];
    let contactReachLimit = filletLen + fineStep;
    for (let [ runStart, runEnd ] of rawRuns) {
        while (runStart + 1 < runEnd && !contactMoved(samples[runStart], samples[runStart + 1])) {
            runStart++;
        }
        while (runEnd - 1 > runStart && !contactMoved(samples[runEnd - 1], samples[runEnd])) {
            runEnd--;
        }
        if (runEnd <= runStart) continue;

        // Split into sub-runs whose surface contact points stay within filletLen of trace
        let subStartIdx = -1;
        for (let j = runStart; j <= runEnd; j++) {
            let sample = samples[j];
            let contactDistFromTrace = Math.hypot(sample.contactX - originPoint.x, sample.contactY - originPoint.y);
            if (contactDistFromTrace <= contactReachLimit) {
                if (subStartIdx < 0) subStartIdx = j;
            } else if (subStartIdx >= 0) {
                evaluateSubRun(subStartIdx, j - 1);
                subStartIdx = -1;
            }
        }
        if (subStartIdx >= 0) {
            evaluateSubRun(subStartIdx, runEnd);
        }
    }

    function evaluateSubRun(subStart, subEnd) {
        if (subEnd <= subStart) return;
        let minContactZ = Infinity;
        let maxContactZ = -Infinity;
        let minContactDist = Infinity;
        let minCenterDist = Infinity;
        let runLength3D = 0;

        for (let j = subStart; j <= subEnd; j++) {
            let sample = samples[j];
            if (sample.contactZ < minContactZ) minContactZ = sample.contactZ;
            if (sample.contactZ > maxContactZ) maxContactZ = sample.contactZ;
            let contactDistFromTrace = Math.hypot(sample.contactX - originPoint.x, sample.contactY - originPoint.y);
            if (contactDistFromTrace < minContactDist) minContactDist = contactDistFromTrace;
            let absLateralOffset = Math.abs(sample.s);
            if (absLateralOffset < minCenterDist) minCenterDist = absLateralOffset;
            if (j > subStart) {
                let prevSample = samples[j - 1];
                runLength3D += Math.hypot(sample.x - prevSample.x, sample.y - prevSample.y, sample.z - prevSample.z);
            }
        }

        // Require true CAD surface Z relief (rejects pure sharp-edge ball roll-offs)
        if ((maxContactZ - minContactZ) < 0.01 || runLength3D < 0.05) {
            return;
        }

        candidates.push({
            startIdx: subStart,
            endIdx: subEnd,
            contactDist: minContactDist,
            centerDist: minCenterDist
        });
    }

    if (!candidates.length) return null;

    // Anchor to the single fillet run closest to the selected trace point
    let anchorMaxDist = Math.min(filletLen, Math.max(1.5, filletLen * 0.45));
    let anchoredCandidates = candidates.filter(candidate => candidate.contactDist <= anchorMaxDist);
    if (!anchoredCandidates.length) return null;

    anchoredCandidates.sort((candA, candB) =>
        (candA.contactDist - candB.contactDist) || (candA.centerDist - candB.centerDist)
    );
    let chosenCandidate = anchoredCandidates[0];

    let passRawPoints = [];
    for (let j = chosenCandidate.startIdx; j <= chosenCandidate.endIdx; j++) {
        let sample = samples[j];
        passRawPoints.push(newPoint(sample.x, sample.y, sample.z));
    }

    let simplifyTolerance = Math.max(0.001, Math.min(0.02, tolerance || 0.005));
    let simplifiedPoints = rdp3D(passRawPoints, simplifyTolerance);
    if (simplifiedPoints.length < 2) return null;

    let minLateralOffset = samples[chosenCandidate.startIdx].s;
    let maxLateralOffset = samples[chosenCandidate.endIdx].s;
    return {
        points: simplifiedPoints,
        minLateralOffset,
        maxLateralOffset,
        maxReach: Math.max(Math.abs(minLateralOffset), Math.abs(maxLateralOffset)),
        originPoint,
        tangentX,
        tangentY,
        normalX,
        normalY
    };
}

/**
 * Orient passes for climb/conventional milling and safely link adjacent passes
 * into continuous serpentine chains when `alternating` is enabled.
 *
 * Each extracted pass moves in `+N` (right-hand normal), which places the next
 * uncut stepover (`+T`) on the LEFT (`V x T = +1`), corresponding to climb milling.
 * Reversing the pass moves in `-N` (conventional milling).
 *
 * @param {Array} passRecords - list of `{ pass, gapBefore }` records
 * @param {Object} options - chaining & drop-cutter parameters
 * @returns {Polygon[]} open polylines ready for G-code emission
 */
function chainFilletPasses(passRecords, options) {
    if (!passRecords.length) return [];

    let {
        alternating,
        direction,
        stepDist,
        toolRadius,
        zTop,
        dropCutter,
        tabs
    } = options;

    let preferReverse = direction === 'conventional';
    let maxLinkDist = Math.max(stepDist * 3.0, toolRadius);
    let maxAdjacencyDist = Math.max(stepDist * 2.0, 0.5);

    if (!alternating) {
        return passRecords.map(passRecord => {
            let passPoints = preferReverse
                ? passRecord.pass.points.slice().reverse()
                : passRecord.pass.points.slice();
            return newPolygon(passPoints).setOpen();
        });
    }

    const outputPolys = [];
    let currentChain = null;
    let reverseNext = preferReverse;

    function orientPoints(pass, shouldReverse) {
        let sourcePoints = shouldReverse ? pass.points.slice().reverse() : pass.points;
        return sourcePoints.map(point => point.clone());
    }

    /**
     * Verify whether transitioning directly across XY from `fromPoint` to `toPoint` avoids
     * walls/obstacles and build surface-following intermediate link points.
     */
    function buildSafeLink(fromPoint, toPoint, gapBefore) {
        let horizDist = fromPoint.distTo2D(toPoint);
        if (gapBefore > 0 && horizDist > maxAdjacencyDist) {
            return null;
        }
        if (horizDist > maxLinkDist) {
            return null;
        }
        if (horizDist <= 1e-4) {
            return [];
        }

        let linkSteps = Math.max(1, Math.ceil(horizDist / 0.1));
        let maxAllowedZ = Math.max(fromPoint.z, toPoint.z) + toolRadius * 0.5;
        let bridgePoints = [];
        for (let i = 1; i < linkSteps; i++) {
            let fraction = i / linkSteps;
            let midX = fromPoint.x + (toPoint.x - fromPoint.x) * fraction;
            let midY = fromPoint.y + (toPoint.y - fromPoint.y) * fraction;
            let linearZ = fromPoint.z + (toPoint.z - fromPoint.z) * fraction;
            let linkHit = dropCutter.queryWithTabs(midX, midY, tabs);
            if (linkHit.z > maxAllowedZ || linkHit.z > zTop + 1e-4) {
                return null;
            }
            if (linkHit.z > linearZ + 0.005) {
                bridgePoints.push(newPoint(midX, midY, linkHit.z));
            }
        }
        return bridgePoints;
    }

    for (let passRecord of passRecords) {
        if (!currentChain) {
            currentChain = orientPoints(passRecord.pass, preferReverse);
            reverseNext = !preferReverse;
            continue;
        }

        let orientedPoints = orientPoints(passRecord.pass, reverseNext);
        let lastChainPoint = currentChain[currentChain.length - 1];
        let nextStartPoint = orientedPoints[0];
        let linkPoints = buildSafeLink(lastChainPoint, nextStartPoint, passRecord.gapBefore);

        if (linkPoints !== null) {
            for (let bridgePoint of linkPoints) currentChain.push(bridgePoint);
            for (let passPoint of orientedPoints) currentChain.push(passPoint);
            reverseNext = !reverseNext;
        } else {
            outputPolys.push(newPolygon(currentChain).setOpen());
            currentChain = orientPoints(passRecord.pass, preferReverse);
            reverseNext = !preferReverse;
        }
    }

    if (currentChain && currentChain.length > 1) {
        outputPolys.push(newPolygon(currentChain).setOpen());
    }

    return outputPolys;
}

/**
 * Generate perpendicular fillet toolpath polylines for a selected trace `area`.
 *
 * @param {Object} params
 * @param {Polygon} params.area - selected trace polygon/polyline (may contain `.inner`)
 * @param {Float32Array|number[]} params.vertices - unrolled mesh vertices
 * @param {Tool} params.tool - CAM tool instance
 * @param {number} params.stepDist - stepover distance along the trace
 * @param {number} [params.filletLen=5] - max perpendicular reach from trace
 * @param {number} [params.maxAngle=85] - max surface slope cutoff in degrees
 * @param {number} [params.minAngle=5] - min surface slope cutoff in degrees
 * @param {boolean} [params.alternating=true] - link adjacent passes into serpentine chains
 * @param {string} [params.direction='climb'] - 'climb' or 'conventional'
 * @param {number} params.zTop - upper Z clamp
 * @param {number} params.zBottom - lower floor Z clamp
 * @param {Array} [params.tabs] - widget holding tabs
 * @param {number} [params.tolerance=0.005] - 3D simplification tolerance
 * @param {DropCutter} [params.dropCutter] - optional shared DropCutter instance
 * @param {Function} [params.onProgress] - progress callback `(progressFraction) => void`
 * @returns {Polygon[]} array of open 3D fillet toolpath polylines
 */
export function generateFilletPaths(params) {
    let {
        area,
        vertices,
        tool,
        stepDist,
        filletLen = 5,
        maxAngle = 85,
        minAngle = 5,
        alternating = true,
        direction = 'climb',
        zTop,
        zBottom,
        tabs,
        tolerance = 0.005,
        dropCutter,
        onProgress
    } = params;

    let toolDiameter = tool.fluteDiameter();
    let toolRadius = toolDiameter / 2;
    let maxToolRadius = Math.max(toolDiameter, tool.shaftDiameter()) / 2;
    let effectiveStep = stepDist > 0 ? stepDist : Math.max(0.05, toolDiameter * 0.1);

    let subPolys = flattenPolys(area);
    if (!subPolys.length) return [];

    // Build shared DropCutter over the trace ROI if one wasn't supplied by caller
    if (!dropCutter) {
        let traceBounds = area.getBounds3D();
        let roiPadding = filletLen + maxToolRadius;
        dropCutter = new DropCutter({
            vertices,
            tool,
            zBottom,
            roi: {
                minX: traceBounds.min.x - roiPadding,
                maxX: traceBounds.max.x + roiPadding,
                minY: traceBounds.min.y - roiPadding,
                maxY: traceBounds.max.y + roiPadding
            }
        });
    }

    const extractOptions = {
        dropCutter,
        toolRadius,
        filletLen,
        maxAngle,
        minAngle,
        zTop,
        zBottom,
        tabs,
        tolerance
    };

    const allPolys = [];
    for (let polyIndex = 0; polyIndex < subPolys.length; polyIndex++) {
        let subPoly = subPolys[polyIndex];
        let { closed, stations } = buildTraceStations(subPoly, effectiveStep);
        if (!stations.length) continue;

        // 1. Extract cross-sections at all base stations
        let basePasses = new Array(stations.length);
        for (let i = 0; i < stations.length; i++) {
            basePasses[i] = extractFilletPass(stations[i], extractOptions);
        }

        // 2. Adaptively insert radial fan passes across corners & sharp turns
        const orderedPasses = [];
        let skippedSinceLast = 0;

        function pushPassResult(pass) {
            if (pass) {
                orderedPasses.push({ pass, gapBefore: skippedSinceLast });
                skippedSinceLast = 0;
            } else {
                skippedSinceLast++;
            }
        }

        let pairCount = closed ? stations.length : stations.length - 1;
        for (let i = 0; i < pairCount; i++) {
            let stationA = stations[i];
            let passA = basePasses[i];
            if (i === 0) pushPassResult(passA);

            let nextIdx = (i + 1) % stations.length;
            let stationB = stations[nextIdx];
            let passB = basePasses[nextIdx];

            let turnDeltaRad = Math.atan2(
                stationA.normalX * stationB.normalY - stationA.normalY * stationB.normalX,
                stationA.normalX * stationB.normalX + stationA.normalY * stationB.normalY
            );

            if (Math.abs(turnDeltaRad) > 0.02 && (passA || passB)) {
                let maxCornerReach = Math.max(passA ? passA.maxReach : 0, passB ? passB.maxReach : 0);
                let endpointSpan = 0;
                if (passA && passB) {
                    let passAStart = passA.points[0];
                    let passAEnd = passA.points[passA.points.length - 1];
                    let passBStart = passB.points[0];
                    let passBEnd = passB.points[passB.points.length - 1];
                    endpointSpan = Math.max(
                        passAStart.distTo2D(passBStart),
                        passAEnd.distTo2D(passBEnd)
                    );
                }
                let arcSpan = Math.max(Math.abs(turnDeltaRad) * maxCornerReach, endpointSpan);
                if (arcSpan > effectiveStep * 1.25) {
                    let fanSubdivisions = Math.min(64, Math.ceil(arcSpan / effectiveStep));
                    for (let j = 1; j < fanSubdivisions; j++) {
                        let fraction = j / fanSubdivisions;
                        let fanPoint = newPoint(
                            stationA.point.x + (stationB.point.x - stationA.point.x) * fraction,
                            stationA.point.y + (stationB.point.y - stationA.point.y) * fraction,
                            stationA.point.z + (stationB.point.z - stationA.point.z) * fraction
                        );
                        let rotatedNormal = rotate2D(stationA.normalX, stationA.normalY, turnDeltaRad * fraction);
                        let fanStation = {
                            point: fanPoint,
                            normalX: rotatedNormal.x,
                            normalY: rotatedNormal.y,
                            tangentX: -rotatedNormal.y,
                            tangentY: rotatedNormal.x
                        };
                        pushPassResult(extractFilletPass(fanStation, extractOptions));
                    }
                }
            }

            if (nextIdx !== 0) {
                pushPassResult(passB);
            }
        }

        // Single-station edge case (not normally reached since buildTraceStations >= 2)
        if (stations.length === 1) {
            pushPassResult(basePasses[0]);
        }

        // On closed loops, if the arbitrary start/end seam fell inside an active
        // fillet while another part of the loop has a gap, rotate `orderedPasses`
        // to start right after a gap so continuous fillet regions aren't split.
        let finalPasses = orderedPasses;
        if (closed && orderedPasses.length > 1 && skippedSinceLast === 0 && orderedPasses[0].gapBefore === 0) {
            let seamSplitIdx = orderedPasses.findIndex((passRecord, idx) => idx > 0 && passRecord.gapBefore > 0);
            if (seamSplitIdx > 0) {
                finalPasses = [
                    ...orderedPasses.slice(seamSplitIdx),
                    ...orderedPasses.slice(0, seamSplitIdx)
                ];
            }
        }

        // 3. Orient and safely chain passes into output polylines
        let chainedPolys = chainFilletPasses(finalPasses, {
            alternating,
            direction,
            stepDist: effectiveStep,
            toolRadius,
            zTop,
            dropCutter,
            tabs
        });
        allPolys.push(...chainedPolys);

        if (onProgress) {
            onProgress((polyIndex + 1) / subPolys.length);
        }
    }

    return allPolys;
}
