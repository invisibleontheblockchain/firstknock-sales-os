const EARTH_RADIUS_MILES = 3958.7613;
const SMALL_EXACT_TSP_LIMIT = 300;
const DEFAULT_MAX_2_OPT_PASSES = 25;
const DEFAULT_MAX_2_OPT_STOPS = 15000;
const IMPROVEMENT_EPSILON_MILES = 1e-9;
const SPATIAL_NEIGHBOR_COUNT = 24;
const MAX_LONG_EDGE_SWEEPS = 128;
const MAX_LARGE_REFINEMENT_PASSES = 20;
const TIE_EPSILON_SQ = 1e-18;

function numericCoordinate(value) {
    if (value === null || value === undefined || value === '') return null;
    const coordinate = Number(value);
    return Number.isFinite(coordinate) ? coordinate : null;
}

function normalizedPoint(point) {
    const lat = numericCoordinate(point?.lat);
    const lng = numericCoordinate(point?.lng);
    if (lat === null || lng === null) return null;
    if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
    return { lat, lng };
}

function assertPoint(point, label) {
    const normalized = normalizedPoint(point);
    if (!normalized) {
        throw new TypeError(`${label} must contain finite lat/lng coordinates within geographic bounds.`);
    }
    return normalized;
}

function resolveBounds({ startLocation = null, endLocation = null, returnToStart = false } = {}) {
    const start = startLocation === null || startLocation === undefined
        ? null
        : assertPoint(startLocation, 'startLocation');

    if (returnToStart && !start) {
        throw new TypeError('returnToStart requires a valid startLocation.');
    }

    const end = returnToStart
        ? start
        : endLocation === null || endLocation === undefined
            ? null
            : assertPoint(endLocation, 'endLocation');

    return { start, end };
}

function assertStops(stops) {
    if (!Array.isArray(stops)) {
        throw new TypeError('stops must be an array.');
    }

    return stops.map((stop, index) => ({
        stop,
        point: assertPoint(stop, `stops[${index}]`),
    }));
}

export function isValidRoutePoint(point) {
    return normalizedPoint(point) !== null;
}

export function haversineDistanceMiles(from, to) {
    const a = assertPoint(from, 'from');
    const b = assertPoint(to, 'to');
    const toRadians = (degrees) => degrees * Math.PI / 180;
    const dLat = toRadians(b.lat - a.lat);
    const dLng = toRadians(b.lng - a.lng);
    const lat1 = toRadians(a.lat);
    const lat2 = toRadians(b.lat);
    const haversine = Math.sin(dLat / 2) ** 2
        + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
    const clamped = Math.min(1, Math.max(0, haversine));
    return EARTH_RADIUS_MILES * 2 * Math.atan2(Math.sqrt(clamped), Math.sqrt(1 - clamped));
}

export function calculateRouteDistanceMiles(stops, bounds = {}) {
    const routeStops = assertStops(stops);
    const { start, end } = resolveBounds(bounds);
    const path = [];
    if (start) path.push(start);
    path.push(...routeStops.map(({ point }) => point));
    if (end) path.push(end);

    let distance = 0;
    for (let index = 0; index < path.length - 1; index += 1) {
        distance += haversineDistanceMiles(path[index], path[index + 1]);
    }
    return distance;
}

function nearestNeighbor(stops, start, end) {
    if (stops.length <= 1) return [...stops];

    const remaining = [...stops];
    const ordered = [];
    let current = start;
    let finalStop = null;

    // Reserve a door close to the fixed finish so routes above the 2-opt safety
    // cap still end near home instead of wherever the greedy walk happens to stop.
    if (end && remaining.length > 1) {
        let finalIndex = 0;
        let finalDistance = Infinity;
        remaining.forEach(({ point }, index) => {
            const distance = haversineDistanceMiles(point, end);
            if (distance < finalDistance) {
                finalDistance = distance;
                finalIndex = index;
            }
        });
        [finalStop] = remaining.splice(finalIndex, 1);
    }

    if (!current) {
        let firstIndex = 0;
        if (end) {
            let farthestDistance = -Infinity;
            remaining.forEach(({ point }, index) => {
                const distance = haversineDistanceMiles(point, end);
                if (distance > farthestDistance) {
                    farthestDistance = distance;
                    firstIndex = index;
                }
            });
        }
        const [first] = remaining.splice(firstIndex, 1);
        ordered.push(first);
        current = first.point;
    }

    while (remaining.length > 0) {
        let nearestIndex = 0;
        let nearestDistance = Infinity;
        remaining.forEach(({ point }, index) => {
            const distance = haversineDistanceMiles(current, point);
            if (distance < nearestDistance) {
                nearestDistance = distance;
                nearestIndex = index;
            }
        });
        const [next] = remaining.splice(nearestIndex, 1);
        ordered.push(next);
        current = next.point;
    }

    if (finalStop) ordered.push(finalStop);

    return ordered;
}

function boundaryDistance(from, to) {
    return from && to ? haversineDistanceMiles(from, to) : 0;
}

function fixedEndpoint2Opt(route, start, end, maxPasses) {
    if (route.length < 2 || maxPasses <= 0) return route;

    for (let pass = 0; pass < maxPasses; pass += 1) {
        let bestImprovement = IMPROVEMENT_EPSILON_MILES;
        let bestStart = -1;
        let bestEnd = -1;

        for (let segmentStart = 0; segmentStart < route.length - 1; segmentStart += 1) {
            const before = segmentStart === 0 ? start : route[segmentStart - 1].point;

            for (let segmentEnd = segmentStart + 1; segmentEnd < route.length; segmentEnd += 1) {
                const after = segmentEnd === route.length - 1 ? end : route[segmentEnd + 1].point;
                const oldBoundaryDistance = boundaryDistance(before, route[segmentStart].point)
                    + boundaryDistance(route[segmentEnd].point, after);
                const newBoundaryDistance = boundaryDistance(before, route[segmentEnd].point)
                    + boundaryDistance(route[segmentStart].point, after);
                const improvement = oldBoundaryDistance - newBoundaryDistance;

                if (improvement > bestImprovement) {
                    bestImprovement = improvement;
                    bestStart = segmentStart;
                    bestEnd = segmentEnd;
                }
            }
        }

        if (bestStart < 0) break;
        const reversed = route.slice(bestStart, bestEnd + 1).reverse();
        route.splice(bestStart, reversed.length, ...reversed);
    }

    return route;
}

function projectToUnitSphere(point) {
    const latRad = point.lat * Math.PI / 180;
    const lngRad = point.lng * Math.PI / 180;
    const cosLat = Math.cos(latRad);
    return [
        cosLat * Math.cos(lngRad),
        cosLat * Math.sin(lngRad),
        Math.sin(latRad),
    ];
}

function comparePointOnAxis(a, b, axisCoords) {
    const diff = axisCoords[a] - axisCoords[b];
    return diff !== 0 ? diff : a - b;
}

function nthElement(arr, left, right, target, axisCoords) {
    while (left < right) {
        const mid = (left + right) >> 1;
        // Median-of-three pivot with strict total order (coord, index) prevents
        // degeneration even when many coordinates are identical or collinear.
        if (comparePointOnAxis(arr[mid], arr[left], axisCoords) < 0) {
            const tmp = arr[left]; arr[left] = arr[mid]; arr[mid] = tmp;
        }
        if (comparePointOnAxis(arr[right], arr[left], axisCoords) < 0) {
            const tmp = arr[left]; arr[left] = arr[right]; arr[right] = tmp;
        }
        if (comparePointOnAxis(arr[mid], arr[right], axisCoords) < 0) {
            const tmp = arr[mid]; arr[mid] = arr[right]; arr[right] = tmp;
        }
        const pivot = arr[right];
        let store = left;
        for (let i = left; i < right; i += 1) {
            if (comparePointOnAxis(arr[i], pivot, axisCoords) < 0) {
                const tmp = arr[store]; arr[store] = arr[i]; arr[i] = tmp;
                store += 1;
            }
        }
        arr[right] = arr[store];
        arr[store] = pivot;
        if (store === target) return;
        if (store < target) left = store + 1;
        else right = store - 1;
    }
}

function buildBalancedKdTree(ux, uy, uz, n) {
    const coords = [ux, uy, uz];
    const order = new Int32Array(n);
    for (let i = 0; i < n; i += 1) order[i] = i;

    const nodePoint = new Int32Array(n);
    const nodeAxis = new Uint8Array(n);
    const nodeLeft = new Int32Array(n).fill(-1);
    const nodeRight = new Int32Array(n).fill(-1);
    const nodeParent = new Int32Array(n).fill(-1);
    const activeCount = new Int32Array(n);
    const pointNode = new Int32Array(n);

    // Explicit stack keeps tree construction non-recursive.
    const stackLo = [0];
    const stackHi = [n - 1];
    const stackDepth = [0];
    const stackParent = [-1];
    const stackSide = [0]; // 0 = left, 1 = right
    let nodeCount = 0;

    while (stackLo.length > 0) {
        const lo = stackLo.pop();
        const hi = stackHi.pop();
        const depth = stackDepth.pop();
        const parent = stackParent.pop();
        const side = stackSide.pop();
        if (lo > hi) continue;

        const axis = depth % 3;
        const mid = (lo + hi) >> 1;
        nthElement(order, lo, hi, mid, coords[axis]);

        const nodeIdx = nodeCount;
        nodeCount += 1;
        const pt = order[mid];
        nodePoint[nodeIdx] = pt;
        nodeAxis[nodeIdx] = axis;
        nodeParent[nodeIdx] = parent;
        activeCount[nodeIdx] = hi - lo + 1;
        pointNode[pt] = nodeIdx;

        if (parent !== -1) {
            if (side === 0) nodeLeft[parent] = nodeIdx;
            else nodeRight[parent] = nodeIdx;
        }

        if (mid + 1 <= hi) {
            stackLo.push(mid + 1);
            stackHi.push(hi);
            stackDepth.push(depth + 1);
            stackParent.push(nodeIdx);
            stackSide.push(1);
        }
        if (lo <= mid - 1) {
            stackLo.push(lo);
            stackHi.push(mid - 1);
            stackDepth.push(depth + 1);
            stackParent.push(nodeIdx);
            stackSide.push(0);
        }
    }

    return { coords, nodePoint, nodeAxis, nodeLeft, nodeRight, nodeParent, activeCount, pointNode };
}

function optimizeLargeSpatialOrder(routeStops, start, end, { max2OptPasses, max2OptStops }) {
    const n = routeStops.length;
    const ux = new Float64Array(n);
    const uy = new Float64Array(n);
    const uz = new Float64Array(n);
    const lats = new Float64Array(n);
    const lngs = new Float64Array(n);
    for (let i = 0; i < n; i += 1) {
        const { lat, lng } = routeStops[i].point;
        lats[i] = lat;
        lngs[i] = lng;
        const [x, y, z] = projectToUnitSphere(routeStops[i].point);
        ux[i] = x;
        uy[i] = y;
        uz[i] = z;
    }

    const chordDistSqTo = (pt, qx, qy, qz) => {
        const dx = ux[pt] - qx;
        const dy = uy[pt] - qy;
        const dz = uz[pt] - qz;
        return dx * dx + dy * dy + dz * dz;
    };
    const dist = (a, b) => Math.sqrt(chordDistSqTo(a, ux[b], uy[b], uz[b])) * EARTH_RADIUS_MILES;

    let distFromStart = null;
    let startVec = null;
    if (start) {
        startVec = projectToUnitSphere(start);
        distFromStart = new Float64Array(n);
        for (let i = 0; i < n; i += 1) {
            distFromStart[i] = Math.sqrt(chordDistSqTo(i, startVec[0], startVec[1], startVec[2])) * EARTH_RADIUS_MILES;
        }
    }
    let distToEnd = null;
    let endVec = null;
    if (end) {
        endVec = projectToUnitSphere(end);
        distToEnd = new Float64Array(n);
        for (let i = 0; i < n; i += 1) {
            distToEnd[i] = Math.sqrt(chordDistSqTo(i, endVec[0], endVec[1], endVec[2])) * EARTH_RADIUS_MILES;
        }
    }
    const startDist = (pt) => (distFromStart ? distFromStart[pt] : 0);
    const endDist = (pt) => (distToEnd ? distToEnd[pt] : 0);

    const isBetterTie = (pt, bestPt) => {
        if (bestPt === -1) return true;
        const dLat = lats[pt] - lats[bestPt];
        if (dLat !== 0) return dLat < 0;
        const dLng = lngs[pt] - lngs[bestPt];
        if (dLng !== 0) return dLng < 0;
        return pt < bestPt;
    };

    const tree = buildBalancedKdTree(ux, uy, uz, n);
    const { coords, nodePoint, nodeAxis, nodeLeft, nodeRight, nodeParent, activeCount, pointNode } = tree;
    const visited = new Uint8Array(n);

    const markVisited = (pt) => {
        visited[pt] = 1;
        let node = pointNode[pt];
        while (node !== -1) {
            activeCount[node] -= 1;
            node = nodeParent[node];
        }
    };

    let nnBestIdx = -1;
    let nnBestD2 = Infinity;
    const searchNearestUnvisited = (nodeIdx, qx, qy, qz) => {
        if (nodeIdx === -1 || activeCount[nodeIdx] === 0 || nnBestD2 === 0) return;
        const pt = nodePoint[nodeIdx];
        if (visited[pt] === 0) {
            const d2 = chordDistSqTo(pt, qx, qy, qz);
            if (d2 < nnBestD2 - TIE_EPSILON_SQ || (Math.abs(d2 - nnBestD2) <= TIE_EPSILON_SQ && isBetterTie(pt, nnBestIdx))) {
                nnBestD2 = d2;
                nnBestIdx = pt;
                if (nnBestD2 === 0) return;
            }
        }
        const axis = nodeAxis[nodeIdx];
        const qCoord = axis === 0 ? qx : axis === 1 ? qy : qz;
        const dAxis = qCoord - coords[axis][pt];
        const near = dAxis < 0 ? nodeLeft[nodeIdx] : nodeRight[nodeIdx];
        const far = dAxis < 0 ? nodeRight[nodeIdx] : nodeLeft[nodeIdx];
        if (near !== -1 && activeCount[near] > 0) searchNearestUnvisited(near, qx, qy, qz);
        if (far !== -1 && activeCount[far] > 0 && dAxis * dAxis <= nnBestD2 + TIE_EPSILON_SQ) {
            searchNearestUnvisited(far, qx, qy, qz);
        }
    };

    const nearestUnvisited = (qx, qy, qz) => {
        nnBestIdx = -1;
        nnBestD2 = Infinity;
        searchNearestUnvisited(0, qx, qy, qz);
        return nnBestIdx;
    };

    // Boundary-aware Nearest Neighbor tour construction in O(N log N).
    const tour = new Int32Array(n);
    const pos = new Int32Array(n);
    let finalIdx = -1;
    if (distToEnd && n > 1) {
        let bestD = Infinity;
        for (let i = 0; i < n; i += 1) {
            const d = distToEnd[i];
            if (d < bestD - IMPROVEMENT_EPSILON_MILES || (Math.abs(d - bestD) <= IMPROVEMENT_EPSILON_MILES && isBetterTie(i, finalIdx))) {
                bestD = d;
                finalIdx = i;
            }
        }
        markVisited(finalIdx);
    }

    let firstIdx = -1;
    if (distFromStart) {
        let bestD = Infinity;
        for (let i = 0; i < n; i += 1) {
            if (visited[i]) continue;
            const d = distFromStart[i];
            if (d < bestD - IMPROVEMENT_EPSILON_MILES || (Math.abs(d - bestD) <= IMPROVEMENT_EPSILON_MILES && isBetterTie(i, firstIdx))) {
                bestD = d;
                firstIdx = i;
            }
        }
    } else if (distToEnd) {
        let bestD = -Infinity;
        for (let i = 0; i < n; i += 1) {
            if (visited[i]) continue;
            const d = distToEnd[i];
            if (d > bestD + IMPROVEMENT_EPSILON_MILES || (Math.abs(d - bestD) <= IMPROVEMENT_EPSILON_MILES && isBetterTie(i, firstIdx))) {
                bestD = d;
                firstIdx = i;
            }
        }
    } else {
        // Start unbounded large tours at the outer perimeter rather than a
        // random interior coordinate so the sweep progresses across the area.
        let mx = 0;
        let my = 0;
        let mz = 0;
        for (let i = 0; i < n; i += 1) {
            mx += ux[i];
            my += uy[i];
            mz += uz[i];
        }
        mx /= n;
        my /= n;
        mz /= n;
        let maxD2 = -Infinity;
        for (let i = 0; i < n; i += 1) {
            const d2 = chordDistSqTo(i, mx, my, mz);
            if (d2 > maxD2 + TIE_EPSILON_SQ || (Math.abs(d2 - maxD2) <= TIE_EPSILON_SQ && isBetterTie(i, firstIdx))) {
                maxD2 = d2;
                firstIdx = i;
            }
        }
    }

    tour[0] = firstIdx;
    pos[firstIdx] = 0;
    markVisited(firstIdx);
    const bodyLimit = finalIdx !== -1 ? n - 1 : n;
    for (let t = 1; t < bodyLimit; t += 1) {
        const prev = tour[t - 1];
        const next = nearestUnvisited(ux[prev], uy[prev], uz[prev]);
        tour[t] = next;
        pos[next] = t;
        markVisited(next);
    }
    if (finalIdx !== -1) {
        tour[n - 1] = finalIdx;
        pos[finalIdx] = n - 1;
    }

    const passes = Math.min(max2OptPasses, MAX_LARGE_REFINEMENT_PASSES);
    if (passes > 0 && n <= max2OptStops) {
        // Canonical coordinate traversal guarantees permutation-invariant local
        // search results even when callers pass unsorted or reversed inputs.
        const canonicalOrder = new Int32Array(n);
        for (let i = 0; i < n; i += 1) canonicalOrder[i] = i;
        canonicalOrder.sort((a, b) => (isBetterTie(a, b) ? -1 : isBetterTie(b, a) ? 1 : 0));

        // Precompute k nearest spatial neighbors for candidate-list local search.
        const k = Math.min(SPATIAL_NEIGHBOR_COUNT, n - 1);
        const neighbors = new Int32Array(n * k);
        const heapDist = new Float64Array(k);
        const heapIdx = new Int32Array(k);
        let heapSize = 0;
        let queryPt = 0;

        const siftUp = (idx) => {
            while (idx > 0) {
                const parent = (idx - 1) >> 1;
                if (heapDist[parent] >= heapDist[idx]) break;
                const td = heapDist[parent]; heapDist[parent] = heapDist[idx]; heapDist[idx] = td;
                const ti = heapIdx[parent]; heapIdx[parent] = heapIdx[idx]; heapIdx[idx] = ti;
                idx = parent;
            }
        };
        const siftDown = (idx) => {
            while (true) {
                const left = (idx << 1) + 1;
                const right = left + 1;
                let largest = idx;
                if (left < heapSize && heapDist[left] > heapDist[largest]) largest = left;
                if (right < heapSize && heapDist[right] > heapDist[largest]) largest = right;
                if (largest === idx) break;
                const td = heapDist[largest]; heapDist[largest] = heapDist[idx]; heapDist[idx] = td;
                const ti = heapIdx[largest]; heapIdx[largest] = heapIdx[idx]; heapIdx[idx] = ti;
                idx = largest;
            }
        };
        const searchKnn = (nodeIdx, qx, qy, qz) => {
            if (nodeIdx === -1 || (heapSize === k && heapDist[0] === 0)) return;
            const pt = nodePoint[nodeIdx];
            if (pt !== queryPt) {
                const d2 = chordDistSqTo(pt, qx, qy, qz);
                if (heapSize < k) {
                    heapDist[heapSize] = d2;
                    heapIdx[heapSize] = pt;
                    siftUp(heapSize);
                    heapSize += 1;
                } else if (
                    d2 < heapDist[0] - TIE_EPSILON_SQ
                    || (Math.abs(d2 - heapDist[0]) <= TIE_EPSILON_SQ && isBetterTie(pt, heapIdx[0]))
                ) {
                    heapDist[0] = d2;
                    heapIdx[0] = pt;
                    siftDown(0);
                }
            }
            const axis = nodeAxis[nodeIdx];
            const qCoord = axis === 0 ? qx : axis === 1 ? qy : qz;
            const dAxis = qCoord - coords[axis][pt];
            const near = dAxis < 0 ? nodeLeft[nodeIdx] : nodeRight[nodeIdx];
            const far = dAxis < 0 ? nodeRight[nodeIdx] : nodeLeft[nodeIdx];
            if (near !== -1) searchKnn(near, qx, qy, qz);
            if (far !== -1 && (heapSize < k || dAxis * dAxis <= heapDist[0] + TIE_EPSILON_SQ)) {
                searchKnn(far, qx, qy, qz);
            }
        };
        const orderBuf = new Int32Array(k);
        for (let p = 0; p < n; p += 1) {
            queryPt = p;
            heapSize = 0;
            searchKnn(0, ux[p], uy[p], uz[p]);
            // Sort the k candidates by (distance, lat, lng, index) ascending.
            for (let t = 0; t < k; t += 1) orderBuf[t] = t;
            for (let a = 1; a < k; a += 1) {
                const cur = orderBuf[a];
                const curD = heapDist[cur];
                const curPt = heapIdx[cur];
                let b = a - 1;
                while (b >= 0) {
                    const prev = orderBuf[b];
                    const diff = heapDist[prev] - curD;
                    if (diff < -TIE_EPSILON_SQ || (Math.abs(diff) <= TIE_EPSILON_SQ && isBetterTie(heapIdx[prev], curPt))) {
                        break;
                    }
                    orderBuf[b + 1] = prev;
                    b -= 1;
                }
                orderBuf[b + 1] = cur;
            }
            const base = p * k;
            for (let t = 0; t < k; t += 1) neighbors[base + t] = heapIdx[orderBuf[t]];
        }

        const twoOptGain = (left, right) => {
            const first = tour[left];
            const last = tour[right];
            const oldLeft = left === 0 ? startDist(first) : dist(tour[left - 1], first);
            const oldRight = right === n - 1 ? endDist(last) : dist(last, tour[right + 1]);
            const newLeft = left === 0 ? startDist(last) : dist(tour[left - 1], last);
            const newRight = right === n - 1 ? endDist(first) : dist(first, tour[right + 1]);
            return (oldLeft + oldRight) - (newLeft + newRight);
        };

        const reverseSegment = (left, right) => {
            let l = left;
            let r = right;
            while (l < r) {
                const tmp = tour[l];
                tour[l] = tour[r];
                tour[r] = tmp;
                pos[tour[l]] = l;
                pos[tour[r]] = r;
                l += 1;
                r -= 1;
            }
            if (l === r) pos[tour[l]] = l;
        };

        const orOptGain = (src, len, target, reverseSeg) => {
            const segFirst = tour[src];
            const segLast = tour[src + len - 1];
            const insFirst = reverseSeg ? segLast : segFirst;
            const insLast = reverseSeg ? segFirst : segLast;
            const oldBefore = src === 0 ? startDist(segFirst) : dist(tour[src - 1], segFirst);
            const oldAfter = src + len === n ? endDist(segLast) : dist(segLast, tour[src + len]);
            const bridge = src === 0
                ? startDist(tour[src + len])
                : src + len === n
                    ? endDist(tour[src - 1])
                    : dist(tour[src - 1], tour[src + len]);
            const removeSaving = (oldBefore + oldAfter) - bridge;
            let oldTargetEdge;
            let newTargetEdges;
            if (target === -1) {
                oldTargetEdge = startDist(tour[0]);
                newTargetEdges = startDist(insFirst) + dist(insLast, tour[0]);
            } else if (target === n - 1) {
                oldTargetEdge = endDist(tour[n - 1]);
                newTargetEdges = dist(tour[n - 1], insFirst) + endDist(insLast);
            } else {
                oldTargetEdge = dist(tour[target], tour[target + 1]);
                newTargetEdges = dist(tour[target], insFirst) + dist(insLast, tour[target + 1]);
            }
            return removeSaving - (newTargetEdges - oldTargetEdge);
        };

        const relocateSegment = (src, len, target, reverseSeg) => {
            const m0 = reverseSeg ? tour[src + len - 1] : tour[src];
            const m1 = len === 2 ? (reverseSeg ? tour[src] : tour[src + 1]) : -1;
            if (target < src - 1) {
                const insertAt = target + 1;
                for (let t = src - 1; t >= insertAt; t -= 1) {
                    tour[t + len] = tour[t];
                }
                tour[insertAt] = m0;
                if (len === 2) tour[insertAt + 1] = m1;
                for (let t = insertAt; t < src + len; t += 1) {
                    pos[tour[t]] = t;
                }
            } else {
                const insertAt = target - len + 1;
                for (let t = src + len; t <= target; t += 1) {
                    tour[t - len] = tour[t];
                }
                tour[insertAt] = m0;
                if (len === 2) tour[insertAt + 1] = m1;
                for (let t = src; t <= target; t += 1) {
                    pos[tour[t]] = t;
                }
            }
        };

        const dontLook = new Uint8Array(n);
        const clearDontLook = (pt) => {
            if (pt >= 0) dontLook[pt] = 0;
        };
        const edgeLengths = new Float64Array(n + 1);
        const edgeOrder = new Int32Array(n + 1);

        for (let pass = 0; pass < passes; pass += 1) {
            let improved = false;

            // 1. Candidate-list 2-Opt.
            for (let ci = 0; ci < n; ci += 1) {
                const u = canonicalOrder[ci];
                if (dontLook[u]) continue;
                let moved = false;
                const base = u * k;
                for (let nb = 0; nb < k; nb += 1) {
                    const i = pos[u];
                    const j = pos[neighbors[base + nb]];
                    let left = -1;
                    let right = -1;
                    let bestGain = IMPROVEMENT_EPSILON_MILES;

                    if (j > i + 1) {
                        const g = twoOptGain(i + 1, j);
                        if (g > bestGain) { bestGain = g; left = i + 1; right = j; }
                    } else if (j < i - 1) {
                        const g = twoOptGain(j, i - 1);
                        if (g > bestGain) { bestGain = g; left = j; right = i - 1; }
                    }
                    if (i === 0 && j > 0) {
                        const g = twoOptGain(0, j);
                        if (g > bestGain) { bestGain = g; left = 0; right = j; }
                    }
                    if (i === n - 1 && j < n - 1) {
                        const g = twoOptGain(j, n - 1);
                        if (g > bestGain) { bestGain = g; left = j; right = n - 1; }
                    }

                    if (left !== -1) {
                        const a = tour[left];
                        const b = tour[right];
                        const prev = left > 0 ? tour[left - 1] : -1;
                        const next = right < n - 1 ? tour[right + 1] : -1;
                        reverseSegment(left, right);
                        clearDontLook(a);
                        clearDontLook(b);
                        clearDontLook(prev);
                        clearDontLook(next);
                        moved = true;
                        improved = true;
                        break;
                    }
                }
                if (!moved) dontLook[u] = 1;
            }

            // 2. Candidate-list Or-Opt (1-block and 2-block relocations).
            for (let segLen = 1; segLen <= 2; segLen += 1) {
                for (let ci = 0; ci < n; ci += 1) {
                    const u = canonicalOrder[ci];
                    const src = pos[u];
                    if (src + segLen > n) continue;
                    const base = u * k;
                    for (let nb = 0; nb < k; nb += 1) {
                        const j = pos[neighbors[base + nb]];
                        let bestGain = IMPROVEMENT_EPSILON_MILES;
                        let bestTarget = -2;
                        let bestRev = false;

                        for (let cand = 0; cand < 2; cand += 1) {
                            const target = cand === 0 ? j : j - 1;
                            if (target < -1 || target >= n) continue;
                            if (target >= src - 1 && target <= src + segLen - 1) continue;
                            const gFwd = orOptGain(src, segLen, target, false);
                            if (gFwd > bestGain) { bestGain = gFwd; bestTarget = target; bestRev = false; }
                            if (segLen === 2) {
                                const gRev = orOptGain(src, segLen, target, true);
                                if (gRev > bestGain) { bestGain = gRev; bestTarget = target; bestRev = true; }
                            }
                        }

                        if (bestTarget !== -2) {
                            const segFirst = tour[src];
                            const segLast = tour[src + segLen - 1];
                            const oldPrev = src > 0 ? tour[src - 1] : -1;
                            const oldNext = src + segLen < n ? tour[src + segLen] : -1;
                            const tgtCur = bestTarget >= 0 ? tour[bestTarget] : -1;
                            const tgtNext = bestTarget + 1 < n ? tour[bestTarget + 1] : -1;
                            relocateSegment(src, segLen, bestTarget, bestRev);
                            clearDontLook(segFirst);
                            clearDontLook(segLast);
                            clearDontLook(oldPrev);
                            clearDontLook(oldNext);
                            clearDontLook(tgtCur);
                            clearDontLook(tgtNext);
                            improved = true;
                            break;
                        }
                    }
                }
            }

            // 3. Long-edge global 2-Opt sweep fixes sparse cross-county jumps
            // that sit beyond the k nearest spatial neighbors.
            edgeLengths[0] = startDist(tour[0]);
            for (let e = 1; e < n; e += 1) edgeLengths[e] = dist(tour[e - 1], tour[e]);
            edgeLengths[n] = endDist(tour[n - 1]);
            for (let e = 0; e <= n; e += 1) edgeOrder[e] = e;
            const longCount = Math.min(MAX_LONG_EDGE_SWEEPS, n + 1);
            const selectedEdges = new Uint8Array(n + 1);
            const edgesToCheck = [];
            const pushEdge = (e) => {
                if (e >= 0 && e <= n && !selectedEdges[e]) {
                    selectedEdges[e] = 1;
                    edgesToCheck.push(e);
                }
            };
            if (distFromStart) pushEdge(0);
            pushEdge(1);
            pushEdge(n - 1);
            if (distToEnd) pushEdge(n);

            // Partial selection of top longCount longest edges.
            for (let slot = 0; slot < longCount; slot += 1) {
                let bestPos = slot;
                let bestLen = edgeLengths[edgeOrder[slot]];
                for (let idx = slot + 1; idx <= n; idx += 1) {
                    const candidateLen = edgeLengths[edgeOrder[idx]];
                    if (candidateLen > bestLen) {
                        bestLen = candidateLen;
                        bestPos = idx;
                    }
                }
                if (bestLen <= 0) break;
                const tmp = edgeOrder[slot];
                edgeOrder[slot] = edgeOrder[bestPos];
                edgeOrder[bestPos] = tmp;
                pushEdge(edgeOrder[slot]);
            }

            for (let ei = 0; ei < edgesToCheck.length; ei += 1) {
                const e = edgesToCheck[ei];
                let bestGain = IMPROVEMENT_EPSILON_MILES;
                let bestLeft = -1;
                let bestRight = -1;
                if (e === 0) {
                    for (let j = 1; j < n; j += 1) {
                        const g = twoOptGain(0, j);
                        if (g > bestGain) { bestGain = g; bestLeft = 0; bestRight = j; }
                    }
                } else if (e === n) {
                    for (let i = 0; i < n - 1; i += 1) {
                        const g = twoOptGain(i, n - 1);
                        if (g > bestGain) { bestGain = g; bestLeft = i; bestRight = n - 1; }
                    }
                } else {
                    for (let j = e + 1; j < n; j += 1) {
                        const g = twoOptGain(e, j);
                        if (g > bestGain) { bestGain = g; bestLeft = e; bestRight = j; }
                    }
                    for (let i = 0; i <= e - 2; i += 1) {
                        const g = twoOptGain(i, e - 1);
                        if (g > bestGain) { bestGain = g; bestLeft = i; bestRight = e - 1; }
                    }
                }
                if (bestLeft !== -1) {
                    const a = tour[bestLeft];
                    const b = tour[bestRight];
                    const prev = bestLeft > 0 ? tour[bestLeft - 1] : -1;
                    const next = bestRight < n - 1 ? tour[bestRight + 1] : -1;
                    reverseSegment(bestLeft, bestRight);
                    clearDontLook(a);
                    clearDontLook(b);
                    clearDontLook(prev);
                    clearDontLook(next);
                    improved = true;
                }
            }

            if (!improved) break;
        }
    }

    const ordered = new Array(n);
    for (let i = 0; i < n; i += 1) ordered[i] = routeStops[tour[i]].stop;
    return ordered;
}

export function optimizeRouteWithBounds(stops, {
    startLocation = null,
    endLocation = null,
    returnToStart = false,
    max2OptPasses = DEFAULT_MAX_2_OPT_PASSES,
    max2OptStops = DEFAULT_MAX_2_OPT_STOPS,
} = {}) {
    const routeStops = assertStops(stops);
    const { start, end } = resolveBounds({ startLocation, endLocation, returnToStart });
    const safeMaxPasses = Number.isFinite(Number(max2OptPasses))
        ? Math.max(0, Math.floor(Number(max2OptPasses)))
        : DEFAULT_MAX_2_OPT_PASSES;
    const safeMaxStops = Number.isFinite(Number(max2OptStops))
        ? Math.max(0, Math.floor(Number(max2OptStops)))
        : DEFAULT_MAX_2_OPT_STOPS;

    if (routeStops.length > SMALL_EXACT_TSP_LIMIT) {
        return optimizeLargeSpatialOrder(routeStops, start, end, {
            max2OptPasses: safeMaxPasses,
            max2OptStops: safeMaxStops,
        });
    }

    const ordered = nearestNeighbor(routeStops, start, end);
    if (ordered.length <= safeMaxStops) {
        fixedEndpoint2Opt(ordered, start, end, safeMaxPasses);
    }

    return ordered.map(({ stop }) => stop);
}
