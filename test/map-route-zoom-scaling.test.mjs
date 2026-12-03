import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import { DENSE_PIN_SIZE, zoomAdjustedPinSize } from '../src/components/map/densePinSize.js';
import { createDeclutterPass, createLabelCanvas, DECLUTTER_MAX_ZOOM, declutterSpacingPx } from '../src/components/map/labelCanvas.js';
import { isWithinTapTarget } from '../src/components/map/mapTapTarget.js';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

function createMockLeaflet() {
    return {
        layerGroup() {
            const layers = [];
            return {
                layers,
                addLayer(layer) { if (!layers.includes(layer)) layers.push(layer); },
                removeLayer(layer) {
                    const idx = layers.indexOf(layer);
                    if (idx !== -1) layers.splice(idx, 1);
                },
            };
        },
        circleMarker(point, options) {
            const handlers = {};
            const marker = {
                type: 'circle',
                point,
                options: { ...options },
                _radius: options.radius,
                on(event, fn) { handlers[event] = fn; },
                fire(event, payload) { handlers[event]?.(payload); },
                setRadius(r) { this.options.radius = this._radius = r; },
                setStyle(style) { Object.assign(this.options, style); },
            };
            return marker;
        },
        marker(point, options) {
            return { type: 'marker', point, options };
        },
        divIcon: (options) => options,
        polyline(points, options) {
            const handlers = {};
            return {
                type: 'line',
                points,
                options: { ...options },
                on(event, fn) { handlers[event] = fn; },
                setStyle(style) { Object.assign(this.options, style); },
                bringToBack() {},
            };
        },
        DomEvent: { stopPropagation() {} },
    };
}

function loadSavedRouteLayer(leaflet) {
    const exports = {};
    const imports = {
        leaflet: { default: leaflet },
        '@/components/logic/outcomeStatus': { outcomeColor: (status) => (status === 'SOLD' ? '#2EEB57' : '#FFD93D') },
        './densePinSize': { zoomAdjustedPinSize },
    };
    const code = ts.transpileModule(read('src/components/map/savedRouteLayer.js'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS },
    }).outputText;
    vm.runInNewContext(code, { exports, require: (name) => imports[name] });
    return exports;
}

test('zoomAdjustedPinSize scales smoothly both down when zooming out and up when zooming in', () => {
    const zooms = [4, 5, 6, 7, 7.5, 8, 9, 10, 11, 12, 13, 14, 15, 15.5, 16, 17, 18, 19];
    const sizes = zooms.map((z) => zoomAdjustedPinSize(DENSE_PIN_SIZE, z));

    for (let i = 1; i < sizes.length; i++) {
        assert.ok(
            sizes[i] > sizes[i - 1],
            `expected strictly increasing dot size from z=${zooms[i - 1]} (${sizes[i - 1]}) to z=${zooms[i]} (${sizes[i]})`
        );
    }

    // Wide views (Image 1 z~8 and Image 2 z~7) are significantly smaller than the old flat 3px radius
    // while ~7% fuller than the first pass so dots read clearly across the map.
    assert.ok(zoomAdjustedPinSize(DENSE_PIN_SIZE, 8) < 2.0);
    assert.ok(zoomAdjustedPinSize(DENSE_PIN_SIZE, 7) < zoomAdjustedPinSize(DENSE_PIN_SIZE, 8));
    assert.ok(zoomAdjustedPinSize(DENSE_PIN_SIZE, 4) >= 1.15, 'never vanishes below floor');
    // Neighborhood and street zooms scale ~7% thicker smoothly as you zoom in.
    assert.equal(zoomAdjustedPinSize(DENSE_PIN_SIZE, 15), 3.21);
    assert.equal(zoomAdjustedPinSize(DENSE_PIN_SIZE, 19), 7.49);
    // Missing or invalid zoomLevel safely falls back to the base size.
    assert.equal(zoomAdjustedPinSize(3, undefined), 3);
    assert.equal(zoomAdjustedPinSize(3, NaN), 3);
});

test('savedRoutePinZoomStyle keeps a crisp dark rim on route dots and scales decision rings & SOLD bonus with zoom', () => {
    const leaflet = createMockLeaflet();
    const layer = loadSavedRouteLayer(leaflet);

    // Even when a pin theme defaults to pinBorderWidth: 0 (neon_grid/dense), route dots
    // keep a crisp hairline dark rim so dense clusters read as individual dots rather than mush.
    const defaultRimWide = layer.savedRoutePinZoomStyle({
        pinSize: 3, zoomLevel: 8, style: { pinBorderWidth: 0 }, isSold: false, hasDecision: false,
    });
    const defaultRimClose = layer.savedRoutePinZoomStyle({
        pinSize: 3, zoomLevel: 15, style: { pinBorderWidth: 0 }, isSold: false, hasDecision: false,
    });
    assert.ok(defaultRimWide.weight >= 0.75 && defaultRimWide.weight <= 0.9);
    assert.equal(defaultRimWide.stroke, true);
    assert.ok(defaultRimClose.weight > defaultRimWide.weight);

    // Explicit thicker borders scale down at wide zoom and restore at close zoom.
    const borderedWide = layer.savedRoutePinZoomStyle({
        pinSize: 3, zoomLevel: 7, style: { pinBorderWidth: 2 }, isSold: false, hasDecision: false,
    });
    const borderedClose = layer.savedRoutePinZoomStyle({
        pinSize: 3, zoomLevel: 15, style: { pinBorderWidth: 2 }, isSold: false, hasDecision: false,
    });
    assert.ok(borderedWide.weight < borderedClose.weight && borderedWide.weight >= 0.75);
    assert.equal(borderedClose.weight, 2);

    // SOLD emphasis scales proportionally at wide zoom instead of adding a flat +2px blob.
    const normalWide = layer.savedRoutePinZoomStyle({ pinSize: 3, zoomLevel: 7, style: { pinBorderWidth: 0 } });
    const soldWide = layer.savedRoutePinZoomStyle({ pinSize: 3, zoomLevel: 7, style: { pinBorderWidth: 0 }, isSold: true, hasDecision: true });
    assert.ok(soldWide.radius > normalWide.radius);
    assert.ok(soldWide.radius - normalWide.radius < 1, 'SOLD bonus stays proportional when zoomed out');
    assert.ok(soldWide.weight <= 1, 'decision outline stays subtle at wide zoom');
});

test('saved routes stay clean dots when zoomed all the way out and scale up smoothly in place without rebuilds', () => {
    const leaflet = createMockLeaflet();
    const layer = loadSavedRouteLayer(leaflet);
    let selectedCount = 0;

    const doors = [
        { address_hash: 'a', lat: 28.5, lng: -81.4, effective_status: 'ELIGIBLE' },
        { address_hash: 'b', lat: 28.51, lng: -81.41, effective_status: 'SOLD' },
    ];
    const style = {
        quickFilter: 'all',
        showRouteDetails: true,
        showRouteLines: true,
        decisionFilterActive: false,
        pinOpacity: 1,
        fillStyle: 'glow',
        pinBorderColor: '#000',
        pinBorderWidth: 0,
        lineWidth: 3,
        lineOpacity: 0.7,
    };

    // Style key is invariant to zoom so crossing z=7<->8<->11 never invalidates the route cache.
    assert.equal(layer.savedRouteStyleKey({ ...style }), layer.savedRouteStyleKey({ ...style, overviewOnly: true }));

    let activePinSize = 3;
    const entry = layer.buildSavedRouteGroup({
        doors,
        linePoints: doors,
        centerPoint: [28.5, -81.4],
        number: 14,
        color: '#FFD700',
        style,
        pinSize: activePinSize,
        zoomLevel: 6.5,
        getPinSize: () => activePinSize,
        onSelect: () => { selectedCount++; },
    });

    // At z=6.5 (Image 2): both door dots are visible, small, clickable, with NO giant #14 badge ring and NO visible line.
    assert.equal(entry.doorPins.length, 2);
    assert.ok(entry.group.layers.includes(entry.doorPins[0]));
    assert.ok(entry.group.layers.includes(entry.doorPins[1]));
    assert.equal(entry.centerLayers.circleAttached, false);
    assert.equal(entry.centerLayers.labelAttached, false);
    assert.equal(entry.group.layers.some((l) => l.type === 'marker'), false);
    assert.equal(entry.routeLines.line.options.opacity, 0);
    assert.equal(entry.routeLines.hitAttached, false);

    // Recorded decisions use dark outlines (never glaring white rings that turn dots into white blobs).
    assert.equal(entry.doorPins[1].options.color, '#000');

    // Tapping a zoomed-out route dot still selects the route.
    entry.doorPins[0].fire('click', {});
    assert.equal(selectedCount, 1);

    const rAt65 = entry.doorPins[0].options.radius;

    // Zooming to z=8 (Image 1): dots scale up slightly, still compact, still no #14 badge ring or spaghetti line.
    layer.applySavedRouteZoom(entry, { zoomLevel: 8, pinSize: activePinSize, style });
    const rAt8 = entry.doorPins[0].options.radius;
    assert.ok(rAt8 > rAt65 && rAt8 < 2.0);
    assert.equal(entry.centerLayers.circleAttached, false);
    assert.equal(entry.routeLines.line.options.opacity, 0);

    // Zooming to z=10: route line gently fades in (~7% bolder), badge still hidden until z=11.
    layer.applySavedRouteZoom(entry, { zoomLevel: 10, pinSize: activePinSize, style });
    assert.ok(entry.routeLines.line.options.opacity > 0.45 && entry.routeLines.line.options.opacity < 0.75);
    assert.equal(entry.routeLines.hitAttached, true);
    assert.equal(entry.centerLayers.circleAttached, false);

    // Zooming to z=11: #14 badge attaches cleanly at compact radius 10 and grows toward 14 by z=15.
    layer.applySavedRouteZoom(entry, { zoomLevel: 11, pinSize: activePinSize, style });
    assert.equal(entry.centerLayers.circleAttached, true);
    assert.equal(entry.centerLayers.labelAttached, true);
    assert.equal(entry.centerLayers.circle.options.radius, 10);

    layer.applySavedRouteZoom(entry, { zoomLevel: 15, pinSize: activePinSize, style });
    assert.equal(entry.centerLayers.circle.options.radius, 14);
    assert.equal(entry.doorPins[0].options.radius, 3.21);
    assert.equal(entry.routeLines.line.options.weight, 3.21);
    assert.equal(entry.routeLines.line.options.opacity, 0.75);

    // Zooming back out detaches the badge and shrinks the dots back cleanly.
    layer.applySavedRouteZoom(entry, { zoomLevel: 6.5, pinSize: activePinSize, style });
    assert.equal(entry.centerLayers.circleAttached, false);
    assert.equal(entry.centerLayers.labelAttached, false);
    assert.equal(entry.doorPins[0].options.radius, rAt65);
});

test('when showRouteDetails is off at wide zoom, a subtle compact dot remains without overlapping #N text', () => {
    const leaflet = createMockLeaflet();
    const layer = loadSavedRouteLayer(leaflet);
    const style = { quickFilter: 'all', showRouteDetails: false, showRouteLines: false, decisionFilterActive: false };

    const entry = layer.buildSavedRouteGroup({
        doors: [{ address_hash: 'a', lat: 28.5, lng: -81.4, effective_status: 'ELIGIBLE' }],
        linePoints: [],
        centerPoint: [28.5, -81.4],
        number: 5,
        color: '#3b82f6',
        style,
        pinSize: 3,
        zoomLevel: 7,
        onSelect() {},
    });

    assert.equal(entry.doorPins.length, 0);
    assert.equal(entry.centerLayers.circleAttached, true);
    assert.equal(entry.centerLayers.labelAttached, false, 'no overlapping #5 text at wide zoom');
    assert.ok(entry.centerLayers.circle.options.radius <= 6, 'compact dot instead of giant 14px ring');
});

test('labelCanvas applies live zoomStyle on _project and draws sub-pixel circle radii smoothly', () => {
    const extend = (base = function Base() {}) => (props) => {
        function Extended(...args) { base.apply(this, args); }
        Extended.prototype = Object.create(base.prototype);
        Object.assign(Extended.prototype, props);
        Extended.extend = extend(Extended);
        return Extended;
    };
    const arcs = [];
    function Canvas(options) { this.options = options; }
    Canvas.prototype = { _fillStroke() {} };
    Canvas.extend = extend(Canvas);

    function CircleMarker(latlng, options) {
        this._latlng = latlng;
        this.options = { ...options };
        this._radius = options.radius;
    }
    CircleMarker.prototype = {
        _project() { this._point = { x: 50, y: 50 }; this._updateBounds(); },
        _updateBounds() {},
        _empty: () => false,
    };
    CircleMarker.extend = extend(CircleMarker);

    const L = { Canvas, CircleMarker };
    const { renderer, circleMarker } = createLabelCanvas(L);

    let zoom = 7;
    const marker = circleMarker([28.5, -81.4], {
        radius: 3,
        weight: 1,
        zoomStyle: (z) => ({ radius: zoomAdjustedPinSize(3, z), weight: z < 10 ? 0 : 1 }),
    });
    marker._map = { getZoom: () => zoom };
    marker._renderer = renderer;

    // Projecting at zoom 7 and zoom 12 updates radius & stroke weight live.
    marker._project();
    assert.equal(marker._radius, zoomAdjustedPinSize(3, 7));
    assert.equal(marker.options.weight, 0);
    assert.equal(marker.options.stroke, false);

    zoom = 12;
    marker._project();
    assert.equal(marker._radius, zoomAdjustedPinSize(3, 12));
    assert.equal(marker.options.weight, 1);
    assert.equal(marker.options.stroke, true);

    // _updateCircle draws exact fractional radius (no Math.round stair-stepping) and skips radius <= 0.
    renderer._drawing = true;
    renderer._ctx = {
        beginPath() {},
        arc(_x, _y, r) { arcs.push(r); },
        save() {},
        scale() {},
        restore() {},
    };
    renderer._updateCircle(marker);
    assert.equal(arcs.at(-1), zoomAdjustedPinSize(3, 12));

    marker._radius = 0;
    renderer._updateCircle(marker);
    assert.equal(arcs.length, 1, 'radius 0 is skipped cleanly');
});

test('wide-zoom decluttering spaces dense clusters into distinct crisp dots and turns off at street zoom', () => {
    assert.ok(declutterSpacingPx(7, 1.51, 0.65, 'route') >= 4);
    assert.equal(declutterSpacingPx(DECLUTTER_MAX_ZOOM, 2.5, 0.85, 'route'), 0);
    assert.equal(createDeclutterPass(DECLUTTER_MAX_ZOOM), null);

    // 100 houses packed tightly inside a 0.015 deg (~1 mile) Florida neighborhood.
    const tightCluster = Array.from({ length: 100 }, (_, i) => ({
        _latlng: { lat: 27.27 + (i % 10) * 0.0015, lng: -80.35 + Math.floor(i / 10) * 0.0015 },
        _radius: 1.51,
        options: { weight: 0.65, declutterGroup: 'route', declutterAlways: i === 0 },
    }));

    // At zoom 7, overlapping dots are thinned so only crisp well-spaced dots render.
    const passAt7 = createDeclutterPass(7);
    const keptAt7 = tightCluster.filter((layer) => passAt7.accept(layer));
    assert.ok(keptAt7.length >= 1 && keptAt7.length < 15, `expected decluttered cluster at z=7, got ${keptAt7.length}`);

    // A second pass at zoom 7 accepts the exact same dots (world-locked, zero pan shimmer).
    const passAt7Again = createDeclutterPass(7);
    assert.deepEqual(
        tightCluster.map((layer) => passAt7Again.accept(layer)),
        tightCluster.map((layer) => keptAt7.includes(layer))
    );

    // Zooming in to z=11 reveals significantly more individual dots in the same cluster.
    const passAt11 = createDeclutterPass(11);
    const keptAt11 = tightCluster.filter((layer) => passAt11.accept({ ...layer, _radius: 2.13 }));
    assert.ok(keptAt11.length > keptAt7.length, `expected more dots at z=11 (${keptAt11.length}) than z=7 (${keptAt7.length})`);

    // A recorded decision dot at the exact same location as an unvisited dot is never blocked by it.
    const decisionDot = {
        _latlng: tightCluster[0]._latlng,
        _radius: 2.19,
        options: { weight: 0.75, declutterGroup: 'decision' },
    };
    assert.equal(passAt7.accept(decisionDot), true);

    // Skipped markers do not intercept taps meant for drawn dots.
    const point = (x, y) => ({ x, y, distanceTo: (other) => Math.hypot(other.x - x, other.y - y) });
    const skippedMarker = { _radius: 3, _point: point(0, 0), _clickTolerance: () => 12, _declutterSkipped: true, options: {} };
    assert.equal(isWithinTapTarget(skippedMarker, point(0, 0)), false);
    skippedMarker._declutterSkipped = false;
    assert.equal(isWithinTapTarget(skippedMarker, point(0, 0)), true);
});
