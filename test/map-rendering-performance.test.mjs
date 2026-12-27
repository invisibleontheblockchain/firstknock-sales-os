import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import { labelGeometry } from '../src/components/map/labelCanvas.js';
import { reconcileMapPins } from '../src/components/map/reconcileMapPins.js';

function harness() {
    const store = new Map();
    const calls = [];
    const operations = {
        create(entry) {
            calls.push(['create', entry.key]);
            return { setLatLng(point) { calls.push(['move', point]); }, setStyle(style) { calls.push(['style', style]); } };
        },
        remove(marker) { calls.push(['remove', marker]); },
    };
    return { store, calls, update: entries => reconcileMapPins(store, entries, operations) };
}
const door = (n, status = 'ELIGIBLE') => ({ key: String(n), point: [33 + n / 100000, -112], style: { radius: 3, status, stopLabel: { text: n } }, payload: { id: n, status } });

test('1,000-stop route retains every layer and label through unchanged viewport/GPS updates', () => {
    const h = harness();
    const entries = Array.from({ length: 1000 }, (_, n) => door(n));
    assert.equal(h.update(entries).added, 1000);
    const before = [...h.store.values()].map(record => record.marker);
    h.calls.length = 0;
    assert.deepEqual(h.update(entries.map(entry => structuredClone(entry))), { added: 0, removed: 0, moved: 0, styled: 0 });
    assert.deepEqual([...h.store.values()].map(record => record.marker), before);
    assert.equal(h.calls.length, 0);
    assert.equal(h.store.size, 1000);
});

test('pan updates only entering/leaving stops; status and coordinates update in place', () => {
    const h = harness();
    h.update(Array.from({ length: 1000 }, (_, n) => door(n)));
    const retained = h.store.get('500').marker;
    const entries = Array.from({ length: 1000 }, (_, n) => door(n + 25));
    entries[475] = { ...door(500, 'SOLD'), point: [34, -113], payload: { id: 500, status: 'SOLD', route_position: 501 } };
    assert.deepEqual(h.update(entries), { added: 25, removed: 25, moved: 1, styled: 1 });
    assert.equal(h.store.get('500').marker, retained);
    assert.deepEqual(retained.__payload, entries[475].payload);
    assert.equal(h.store.size, 1000);
});

test('fresh click payload does not redraw unchanged pins; empty route removes everything', () => {
    const h = harness();
    h.update([door(1)]);
    const marker = h.store.get('1').marker;
    h.calls.length = 0;
    const payload = { ...door(1).payload, note: 'updated' };
    h.update([{ ...door(1), payload }]);
    assert.equal(marker.__payload, payload);
    assert.equal(h.calls.length, 0);
    assert.equal(h.update([]).removed, 1);
    assert.equal(h.store.size, 0);
});

test('label redraw bounds cover the full number, offset and shadow', () => {
    const measured = [];
    const label = labelGeometry({ x: 100, y: 100 }, { text: 1000, size: 11, weight: 800, offsetY: -5 }, (text, font) => {
        measured.push([text, font]);
        return 28;
    });
    assert.deepEqual(measured, [['1000', '800 11px Arial, sans-serif']]);
    assert.deepEqual(label.min, [81, 79]);
    assert.deepEqual(label.max, [119, 100]);
    assert.equal(label.bottom, 95);
    const centered = labelGeometry({ x: 0, y: 0 }, { text: '<address>', size: 8, centered: true }, () => 36);
    assert.equal(centered.text, '<address>');
    assert.equal(centered.bottom, 4);
    assert.equal(labelGeometry({ x: 0, y: 0 }, null, () => { throw Error('must not measure'); }), null);
});

function loadMapLayerExports(relativePath, stubs) {
    const source = readFileSync(new URL(`../${relativePath}`, import.meta.url), 'utf8');
    const compiled = ts.transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React },
    }).outputText;
    const exports = {};
    vm.runInNewContext(compiled, { exports, require: (name) => stubs[name] || {} });
    return exports;
}

function buildMegaRouteStops(count = 5902) {
    return Array.from({ length: count }, (_, idx) => {
        const cluster = Math.floor(idx / 74);
        const within = idx % 74;
        const lat = 33.65 + (cluster % 8) * 0.025 + ((within % 12) * 0.00025);
        const lng = -79.05 + Math.floor(cluster / 8) * 0.03 + (Math.floor(within / 12) * 0.00025);
        const effective_status = idx === 100 || idx === 2500 ? 'SOLD' : idx === 4000 ? 'CALLBACK' : 'ELIGIBLE';
        return { address_hash: `mb-${idx}`, id: `mb-${idx}`, lat, lng, effective_status };
    });
}

test('reconcileMapPins accepts pre-built styleKey without calling JSON.stringify and still updates styles', () => {
    const h = harness();
    const first = [{ key: 'a', point: [33.7, -78.9], styleKey: 'k1', style: { radius: 3, fillColor: '#fff' }, payload: { id: 1 } }];
    h.update(first);
    h.calls.length = 0;
    h.update([{ ...first[0], styleKey: 'k1', payload: { id: 2 } }]);
    assert.equal(h.calls.length, 0);
    h.update([{ ...first[0], styleKey: 'k2', style: { radius: 5, fillColor: '#000' }, payload: { id: 3 } }]);
    assert.deepEqual(h.calls.map(([kind]) => kind), ['style']);
});

test('ActiveRouteLayer wide-zoom thinning and line simplification shrink 5,902 stops while preserving full detail at zoom 14+', () => {
    const mod = loadMapLayerExports('src/components/map/ManagerMapLayers.jsx', {
        react: { memo: (c) => c, default: { memo: (c) => c } },
        'react-leaflet': {},
        leaflet: { default: {} },
        './pinStyle': { pinKey: (p) => p.address_hash || p.id },
        './mapLayerVisibility.js': {},
        '@/components/logic/outcomeStatus': { outcomeColor: () => '#22c55e' },
        '@/lib/approximateAccess': {},
        '@/components/logic/routeWalkingOrder': {},
    });
    const stops = buildMegaRouteStops(5902);
    const approx = new Set(['mb-333']);
    const wideBox = { south: 33.4, north: 34.1, west: -79.4, east: -78.4 };

    const wide = mod.thinActiveRoutePoints(stops, { zoom: 10, viewBox: wideBox, approximateStops: approx });
    assert.ok(wide.length < 1500, `expected <1500 wide-zoom dots, got ${wide.length}`);
    const keptIds = new Set(wide.map(({ p }) => p.address_hash));
    for (const required of ['mb-0', 'mb-100', 'mb-333', 'mb-2500', 'mb-4000', 'mb-5901']) {
        assert.ok(keptIds.has(required), `missing required wide-zoom stop ${required}`);
    }

    const street = mod.thinActiveRoutePoints(stops, { zoom: 14, viewBox: wideBox, approximateStops: approx });
    assert.equal(street.length, 5902, 'zoom >= 14 keeps every in-view stop');

    const wideLine = mod.simplifyRouteLinePoints(stops, 10);
    assert.ok(wideLine.length < 1500, `expected <1500 wide-zoom vertices, got ${wideLine.length}`);
    assert.equal(wideLine[0], stops[0]);
    assert.equal(wideLine.at(-1), stops.at(-1));
    assert.equal(mod.simplifyRouteLinePoints(stops, 14), stops, 'zoom >= 14 keeps exact line vertices');
});

test('buildSavedRouteGroup thins 5,902-stop mega-route overviews and simplifies hitLine while keeping <=1,000 exact', () => {
    const polylines = [];
    const fakeL = {
        layerGroup: () => {
            const layers = [];
            return { layers, addLayer: (l) => layers.push(l) };
        },
        circleMarker: (point, options) => ({ point, options, on() {} }),
        marker: (point, options) => ({ point, options }),
        divIcon: (options) => options,
        polyline: (points, options) => {
            const line = { points, options, on() {} };
            polylines.push(line);
            return line;
        },
        DomEvent: { stopPropagation() {} },
    };
    const mod = loadMapLayerExports('src/components/map/savedRouteLayer.js', {
        leaflet: { default: fakeL },
        '@/components/logic/outcomeStatus': { outcomeColor: () => '#22c55e' },
    });
    const style = { quickFilter: 'all', showRouteDetails: true, showRouteLines: true, overviewOnly: false };

    const mega = buildMegaRouteStops(5902);
    const builtMega = mod.buildSavedRouteGroup({
        doors: mega, linePoints: mega, centerPoint: [33.7, -78.9], number: 1, color: '#a855f7', style, dotSize: 3, onSelect() {},
        circleMarker: fakeL.circleMarker,
    });
    assert.ok(builtMega.doorPins.length < 1500, `expected <1500 overview dots, got ${builtMega.doorPins.length}`);
    const hitLine = polylines.find((l) => l.options.weight === 26);
    assert.ok(hitLine.points.length < 1500, `expected simplified hitLine (<1500), got ${hitLine.points.length}`);
    assert.deepEqual([...hitLine.points[0]], [mega[0].lat, mega[0].lng]);
    assert.deepEqual([...hitLine.points.at(-1)], [mega.at(-1).lat, mega.at(-1).lng]);
    const soldPins = builtMega.doorPins.filter((pin) => pin.__sold);
    assert.equal(soldPins.length, 2, 'every SOLD pin remains visible in overview');

    polylines.length = 0;
    const small = buildMegaRouteStops(900);
    const builtSmall = mod.buildSavedRouteGroup({
        doors: small, linePoints: small, centerPoint: [33.7, -78.9], number: 2, color: '#a855f7', style, dotSize: 3, onSelect() {},
        circleMarker: fakeL.circleMarker,
    });
    assert.equal(builtSmall.doorPins.length, 900);
    assert.equal(polylines[0].points.length, 900);
});
