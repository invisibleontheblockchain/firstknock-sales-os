import test from 'node:test';
import assert from 'node:assert/strict';

import {
    calculateRouteDistanceMiles,
    haversineDistanceMiles,
    isValidRoutePoint,
    optimizeRouteWithBounds,
} from '../src/lib/routeBounds.js';

const stop = (id, lat, lng) => ({ id, lat, lng });

test('keeps the default route open and returns only the original doors', () => {
    const doors = [
        stop('a', 34, -82),
        stop('c', 34, -81.98),
        stop('b', 34, -81.99),
    ];
    const originalOrder = doors.map(({ id }) => id);

    const optimized = optimizeRouteWithBounds(doors);

    assert.deepEqual(optimized.map(({ id }) => id), ['a', 'b', 'c']);
    assert.deepEqual(doors.map(({ id }) => id), originalOrder);
    assert.equal(optimized.length, doors.length);
    assert.ok(calculateRouteDistanceMiles(optimized) > 0);
});

test('optimizes a home round trip without inserting home as a door', () => {
    const home = { lat: 34, lng: -82, address: 'Home' };
    const doors = [
        stop('east', 34, -81.98),
        stop('near', 34, -81.995),
        stop('north', 34.01, -82),
    ];

    const optimized = optimizeRouteWithBounds(doors, {
        startLocation: home,
        returnToStart: true,
    });
    const distance = calculateRouteDistanceMiles(optimized, {
        startLocation: home,
        returnToStart: true,
    });
    const expected = haversineDistanceMiles(home, optimized[0])
        + haversineDistanceMiles(optimized[0], optimized[1])
        + haversineDistanceMiles(optimized[1], optimized[2])
        + haversineDistanceMiles(optimized[2], home);

    assert.equal(optimized.length, doors.length);
    assert.ok(optimized.every((door) => door !== home));
    assert.ok(Math.abs(distance - expected) < 1e-9);
});

test('anchors a current-location start and a distinct home destination', () => {
    const currentLocation = { lat: 34, lng: -82.02 };
    const home = { lat: 34, lng: -81.97 };
    const doors = [
        stop('near-home', 34, -81.975),
        stop('middle', 34, -81.995),
        stop('near-current', 34, -82.015),
    ];

    const optimized = optimizeRouteWithBounds(doors, {
        startLocation: currentLocation,
        endLocation: home,
    });

    assert.deepEqual(optimized.map(({ id }) => id), ['near-current', 'middle', 'near-home']);
    assert.ok(calculateRouteDistanceMiles(optimized, {
        startLocation: currentLocation,
        endLocation: home,
    }) > calculateRouteDistanceMiles(optimized));
});

test('validates coordinates and rejects invalid doors or requested bounds', () => {
    assert.equal(isValidRoutePoint({ lat: 0, lng: 0 }), true);
    assert.equal(isValidRoutePoint({ lat: '34.5', lng: '-82.6' }), true);
    assert.equal(isValidRoutePoint({ lat: 91, lng: 0 }), false);
    assert.equal(isValidRoutePoint({ lat: 0, lng: -181 }), false);
    assert.equal(isValidRoutePoint({ lat: Number.NaN, lng: 0 }), false);
    assert.equal(isValidRoutePoint(null), false);

    assert.throws(
        () => optimizeRouteWithBounds([stop('valid', 34, -82)], { startLocation: { lat: 34 } }),
        /startLocation/,
    );
    assert.throws(
        () => optimizeRouteWithBounds([stop('invalid', 100, -82)]),
        /stops\[0\]/,
    );
    assert.throws(
        () => calculateRouteDistanceMiles([stop('valid', 34, -82)], { returnToStart: true }),
        /requires a valid startLocation/,
    );
});

test('fixed endpoint 2-opt improves an endpoint-aware route', () => {
    const startLocation = { lat: 0, lng: 0 };
    const endLocation = { lat: 0, lng: 5 };
    const doors = [
        stop('a', -2, 1),
        stop('b', -2, 2),
        stop('c', -2, 3),
        stop('d', -2, 4),
        stop('e', -1, 2),
    ];
    const nearestNeighborOnly = optimizeRouteWithBounds(doors, {
        startLocation,
        endLocation,
        max2OptPasses: 0,
    });
    const endpointAware = optimizeRouteWithBounds(doors, {
        startLocation,
        endLocation,
    });

    const baselineDistance = calculateRouteDistanceMiles(nearestNeighborOnly, { startLocation, endLocation });
    const optimizedDistance = calculateRouteDistanceMiles(endpointAware, { startLocation, endLocation });

    assert.ok(optimizedDistance < baselineDistance);
    assert.deepEqual(nearestNeighborOnly.map(({ id }) => id), ['a', 'b', 'c', 'e', 'd']);
    assert.deepEqual(endpointAware.map(({ id }) => id), ['a', 'b', 'e', 'c', 'd']);
    assert.equal(endpointAware[0].id, 'a');
    assert.equal(endpointAware.at(-1).id, 'd');
});

test('large bounded routes still reserve a final door near the fixed finish when 2-opt is capped', () => {
    const startLocation = { lat: 34, lng: -82.02 };
    const endLocation = { lat: 34, lng: -81.97 };
    const doors = Array.from({ length: 350 }, (_, index) => stop(
        `door-${index}`,
        34 + (index % 7) * 0.00001,
        -82.015 + index * 0.0001,
    ));

    const optimized = optimizeRouteWithBounds(doors, { startLocation, endLocation });
    const closestToFinish = [...doors].sort(
        (left, right) => haversineDistanceMiles(left, endLocation) - haversineDistanceMiles(right, endLocation),
    )[0];

    assert.equal(optimized.length, doors.length);
    assert.equal(optimized.at(-1).id, closestToFinish.id);
});

function seededUnit(seedState) {
    seedState.value = (Math.imul(seedState.value, 1664525) + 1013904223) >>> 0;
    return seedState.value / 0x100000000;
}

function buildMultiCountyStops(count) {
    const towns = [
        { lat: 34.85, lng: -82.40, weight: 0.40, spreadLat: 0.09, spreadLng: 0.09 },
        { lat: 34.94, lng: -82.22, weight: 0.16, spreadLat: 0.05, spreadLng: 0.06 },
        { lat: 34.74, lng: -82.25, weight: 0.16, spreadLat: 0.05, spreadLng: 0.06 },
        { lat: 34.83, lng: -82.60, weight: 0.11, spreadLat: 0.04, spreadLng: 0.05 },
        { lat: 34.68, lng: -82.84, weight: 0.09, spreadLat: 0.04, spreadLng: 0.05 },
        { lat: 34.76, lng: -83.06, weight: 0.08, spreadLat: 0.04, spreadLng: 0.05 },
    ];
    const rng = { value: 0x51a7beef };
    const stops = [];
    for (let i = 0; i < count; i += 1) {
        const pick = seededUnit(rng);
        let cumulative = 0;
        let town = towns[towns.length - 1];
        for (const candidate of towns) {
            cumulative += candidate.weight;
            if (pick <= cumulative) { town = candidate; break; }
        }
        const lat = town.lat + (seededUnit(rng) - 0.5) * 2 * town.spreadLat;
        const lng = town.lng + (seededUnit(rng) - 0.5) * 2 * town.spreadLng;
        stops.push(stop(`mc-${i}`, Number(lat.toFixed(6)), Number(lng.toFixed(6))));
    }
    return stops;
}

function horizontalScanlineMiles(stops) {
    const cellSize = 0.01;
    const sorted = [...stops].sort((a, b) => {
        const rowA = Math.floor(a.lat / cellSize);
        const rowB = Math.floor(b.lat / cellSize);
        if (rowA !== rowB) return rowA - rowB;
        return rowA % 2 === 0 ? a.lng - b.lng : b.lng - a.lng;
    });
    return calculateRouteDistanceMiles(sorted);
}

test('1,200-stop multi-county tour avoids horizontal scanline stripes, stays deterministic, and respects bounds', () => {
    const stops = buildMultiCountyStops(1200);
    const scanlineDistance = horizontalScanlineMiles(stops);

    const startedAt = performance.now();
    const forward = optimizeRouteWithBounds(stops);
    const elapsedMs = performance.now() - startedAt;
    const reversed = optimizeRouteWithBounds([...stops].reverse());

    assert.equal(forward.length, stops.length);
    assert.deepEqual(forward.map(({ id }) => id).sort(), stops.map(({ id }) => id).sort());
    assert.deepEqual(forward.map(({ id }) => id), reversed.map(({ id }) => id));
    assert.ok(elapsedMs < 2000, `1,200-stop optimization took ${elapsedMs.toFixed(1)}ms`);

    const forwardDistance = calculateRouteDistanceMiles(forward);
    const nnOnlyDistance = calculateRouteDistanceMiles(
        optimizeRouteWithBounds(stops, { max2OptPasses: 0 }),
    );
    assert.ok(
        forwardDistance < scanlineDistance * 0.5,
        `expected < 50% of scanline distance (${forwardDistance.toFixed(1)} vs ${scanlineDistance.toFixed(1)} mi)`,
    );
    assert.ok(
        forwardDistance < nnOnlyDistance * 0.9,
        `expected local search to beat NN-only by >10% (${forwardDistance.toFixed(1)} vs ${nnOnlyDistance.toFixed(1)} mi)`,
    );

    let jumpsOver15Miles = 0;
    for (let i = 1; i < forward.length; i += 1) {
        if (haversineDistanceMiles(forward[i - 1], forward[i]) > 15) jumpsOver15Miles += 1;
    }
    assert.equal(jumpsOver15Miles, 0, `unexpected >15 mi jumps: ${jumpsOver15Miles}`);

    const walhallaStart = { lat: 34.76, lng: -83.07 };
    const greerEnd = { lat: 34.95, lng: -82.21 };
    const bounded = optimizeRouteWithBounds(stops, {
        startLocation: walhallaStart,
        endLocation: greerEnd,
    });
    const boundedDistance = calculateRouteDistanceMiles(bounded, {
        startLocation: walhallaStart,
        endLocation: greerEnd,
    });
    assert.equal(bounded.length, stops.length);
    assert.ok(haversineDistanceMiles(walhallaStart, bounded[0]) < 5);
    assert.ok(haversineDistanceMiles(bounded.at(-1), greerEnd) < 5);
    assert.ok(boundedDistance < scanlineDistance * 0.5);
});

test('large spatial solver handles duplicate and identical coordinates safely above 300 stops', () => {
    const fourCoords = [
        { lat: 34.85, lng: -82.40 },
        { lat: 34.86, lng: -82.40 },
        { lat: 34.85, lng: -82.39 },
        { lat: 34.86, lng: -82.39 },
    ];
    const duplicated = Array.from({ length: 360 }, (_, i) => {
        const pt = fourCoords[i % fourCoords.length];
        return stop(`dup-${i}`, pt.lat, pt.lng);
    });
    const allSame = Array.from({ length: 350 }, (_, i) => stop(`same-${i}`, 34.85, -82.40));

    for (const fixture of [duplicated, allSame]) {
        const startedAt = performance.now();
        const ordered = optimizeRouteWithBounds(fixture);
        const elapsedMs = performance.now() - startedAt;
        assert.equal(ordered.length, fixture.length);
        assert.deepEqual(ordered.map(({ id }) => id).sort(), fixture.map(({ id }) => id).sort());
        assert.ok(Number.isFinite(calculateRouteDistanceMiles(ordered)));
        assert.ok(elapsedMs < 1000, `duplicate-coordinate solve took ${elapsedMs.toFixed(1)}ms`);
    }
});
