import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import { DENSE_PIN_SIZE, zoomAdjustedPinSize } from '../src/components/map/densePinSize.js';
import { createLabelCanvas } from '../src/components/map/labelCanvas.js';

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

    // Wide views (Image 1 z~8 and Image 2 z~7) are significantly smaller than the old flat 3px radius.
    assert.ok(zoomAdjustedPinSize(DENSE_PIN_SIZE, 8) < 1.8);
    assert.ok(zoomAdjustedPinSize(DENSE_PIN_SIZE, 7) < zoomAdjustedPinSize(DENSE_PIN_SIZE, 8));
    assert.ok(zoomAdjustedPinSize(DENSE_PIN_SIZE, 4) >= 1, 'never vanishes below 1px');
    // Neighborhood reference zoom matches pinSize and street zooms still grow smoothly.
    assert.equal(zoomAdjustedPinSize(DENSE_PIN_SIZE, 15), DENSE_PIN_SIZE);
    assert.equal(zoomAdjustedPinSize(DENSE_PIN_SIZE, 19), DENSE_PIN_SIZE + 4);
    // Missing or invalid zoomLevel safely falls back to the base size.
    assert.equal(zoomAdjustedPinSize(3, undefined), 3);
    assert.equal(zoomAdjustedPinSize(3, NaN), 3);
});

test('savedRoutePinZoomStyle respects pinBorderWidth: 0 and scales decision rings & SOLD bonus with zoom', () => {
    const leaflet = createMockLeaflet();
    const layer = loadSavedRouteLayer(leaflet);

    // Regression: pinBorderWidth: 0 used to fall through `|| 1` and draw a thick 1px black outline.
    const borderless = layer.savedRoutePinZoomStyle({
        pinSize: 3, zoomLevel: 8, style: { pinBorderWidth: 0 }, isSold: false, hasDecision: false,
    });
    assert.equal(borderless.weight, 0);
    assert.equal(borderless.stroke, false);

    // Non-zero border width scales down at wide zoom and restores at close zoom.
    const borderedWide = layer.savedRoutePinZoomStyle({
        pinSize: 3, zoomLevel: 7, style: { pinBorderWidth: 1 }, isSold: false, hasDecision: false,
    });
    const borderedClose = layer.savedRoutePinZoomStyle({
        pinSize: 3, zoomLevel: 15, style: { pinBorderWidth: 1 }, isSold: false, hasDecision: false,
    });
    assert.ok(borderedWide.weight < borderedClose.weight && borderedWide.weight > 0);
    assert.equal(borderedClose.weight, 1);

    // SOLD emphasis scales proportionally at wide zoom instead of adding a flat +2px blob.
    const normalWide = layer.savedRoutePinZoomStyle({ pinSize: 3, zoomLevel: 7, style: { pinBorderWidth: 0 } });
    const soldWide = layer.savedRoutePinZoomStyle({ pinSize: 3, zoomLevel: 7, style: { pinBorderWidth: 0 }, isSold: true, hasDecision: true });
    assert.ok(soldWide.radius > normalWide.radius);
    assert.ok(soldWide.radius - normalWide.radius < 1, 'SOLD bonus stays proportional when zoomed out');
    assert.ok(soldWide.weight < 1, 'decision outline shrinks at wide zoom');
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

    // Tapping a zoomed-out route dot still selects the route.
    entry.doorPins[0].fire('click', {});
    assert.equal(selectedCount, 1);

    const rAt65 = entry.doorPins[0].options.radius;

    // Zooming to z=8 (Image 1): dots scale up slightly, still compact, still no #14 badge ring or spaghetti line.
    layer.applySavedRouteZoom(entry, { zoomLevel: 8, pinSize: activePinSize, style });
    const rAt8 = entry.doorPins[0].options.radius;
    assert.ok(rAt8 > rAt65 && rAt8 < 1.8);
    assert.equal(entry.centerLayers.circleAttached, false);
    assert.equal(entry.routeLines.line.options.opacity, 0);

    // Zooming to z=10: route line gently fades in, badge still hidden until z=11.
    layer.applySavedRouteZoom(entry, { zoomLevel: 10, pinSize: activePinSize, style });
    assert.ok(entry.routeLines.line.options.opacity > 0 && entry.routeLines.line.options.opacity < 0.7);
    assert.equal(entry.routeLines.hitAttached, true);
    assert.equal(entry.centerLayers.circleAttached, false);

    // Zooming to z=11: #14 badge attaches cleanly at compact radius 10 and grows toward 14 by z=15.
    layer.applySavedRouteZoom(entry, { zoomLevel: 11, pinSize: activePinSize, style });
    assert.equal(entry.centerLayers.circleAttached, true);
    assert.equal(entry.centerLayers.labelAttached, true);
    assert.equal(entry.centerLayers.circle.options.radius, 10);

    layer.applySavedRouteZoom(entry, { zoomLevel: 15, pinSize: activePinSize, style });
    assert.equal(entry.centerLayers.circle.options.radius, 14);
    assert.equal(entry.doorPins[0].options.radius, 3);
    assert.equal(entry.routeLines.line.options.opacity, 0.7);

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
