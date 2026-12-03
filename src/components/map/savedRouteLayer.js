import L from 'leaflet';
import { outcomeColor } from '@/components/logic/outcomeStatus';
import { zoomAdjustedPinSize } from './densePinSize';

// One saved route, built once into a reusable Leaflet layer group.
//
// Routes mode used to rebuild every door, label and line of every visible route
// on each settled zoom/pan, because zooming out always leaves the padded view box.
// At ~40,000 markers that rebuild is seconds of blocked main thread per zoom step.
// Building per route and caching the group lets a zoom become an attach/detach,
// while dot sizes, borders, lines and route badges scale imperatively with zoom.

export const MAX_DOOR_PINS_PER_ROUTE = 15000;
export const ROUTE_BADGE_MIN_ZOOM = 11;
export const ROUTE_LINE_MIN_ZOOM = 10;

const decisionStatus = (property) => property?.effective_status || property?.parsed_status || property?.original_status || 'ELIGIBLE';
const hasRecordedDecision = (property) => decisionStatus(property) !== 'ELIGIBLE';

function passesQuickFilter(property, quickFilter) {
    if (quickFilter === 'all') return true;
    if (quickFilter === 'eligible') return property.effective_status === 'ELIGIBLE' || property.effective_status === 'NO_ANSWER';
    if (quickFilter === 'sold') return property.effective_status === 'SOLD' || property.effective_status === 'QUALIFIED';
    if (quickFilter === 'rejected') return property.effective_status === 'HARD_NO';
    return true;
}

function borderZoomScale(zoomLevel) {
    if (zoomLevel === null || zoomLevel === undefined || zoomLevel === '') return 1;
    const z = Number(zoomLevel);
    if (!Number.isFinite(z)) return 1;
    if (z >= 14) return 1;
    if (z <= 7) return 0.35;
    return 0.35 + ((z - 7) / 7) * 0.65;
}

export function savedRoutePinZoomStyle({ pinSize, zoomLevel, style = {}, isSold = false, hasDecision = false, explicitDotSize = null }) {
    const baseRadius = explicitDotSize !== null ? Number(explicitDotSize) : zoomAdjustedPinSize(pinSize, zoomLevel);
    const soldBonus = isSold ? Math.min(2, Math.max(0.5, Number((baseRadius * 0.45).toFixed(2)))) : 0;
    const radius = Number((baseRadius + soldBonus).toFixed(2));
    const scale = borderZoomScale(zoomLevel);

    let weight;
    if (hasDecision) {
        const baseDecisionRim = isSold ? 1.35 : 1.1;
        weight = Math.max(isSold ? 0.95 : 0.8, Number((baseDecisionRim * scale).toFixed(2)));
    } else if (style.fillStyle === 'outline') {
        weight = Math.max(0.85, Number((2 * scale).toFixed(2)));
    } else {
        // Keep a crisp dark hairline rim even when the pin theme defaults to
        // pinBorderWidth: 0 so dense route dots read as individual dots rather
        // than melting together into solid color blobs.
        const configured = style.pinBorderWidth !== undefined && style.pinBorderWidth !== null
            ? Number(style.pinBorderWidth)
            : 1;
        const baseRim = configured > 0 ? configured : 0.95;
        weight = Math.max(0.75, Number((baseRim * scale).toFixed(2)));
    }

    return { radius, weight, stroke: weight > 0 };
}

export function savedRouteBadgeStyle(zoomLevel, style = {}) {
    if (style.decisionFilterActive) return { showCircle: false, showLabel: false, radius: 0 };
    if (zoomLevel === null || zoomLevel === undefined || zoomLevel === '' || !Number.isFinite(Number(zoomLevel))) {
        return { showCircle: true, showLabel: true, radius: 14 };
    }
    const z = Number(zoomLevel);
    if (z < ROUTE_BADGE_MIN_ZOOM) {
        if (style.showRouteDetails === false) {
            const compactRadius = Math.max(3, Math.min(6, Number((zoomAdjustedPinSize(3, z) * 2.4).toFixed(1))));
            return { showCircle: true, showLabel: false, radius: compactRadius };
        }
        return { showCircle: false, showLabel: false, radius: 0 };
    }
    const radius = Math.min(14, Math.max(10, Math.round(10 + (z - ROUTE_BADGE_MIN_ZOOM))));
    return { showCircle: true, showLabel: true, radius };
}

const ROUTE_LINE_BOLD_SCALE = 1.07;

export function savedRouteLineZoomStyle(zoomLevel, style = {}) {
    const baseWeight = Number(((style.lineWidth || 3) * ROUTE_LINE_BOLD_SCALE).toFixed(2));
    const baseOpacity = Math.min(1, Number(((style.lineOpacity || 0.7) * ROUTE_LINE_BOLD_SCALE).toFixed(2)));
    if (zoomLevel === null || zoomLevel === undefined || zoomLevel === '' || !Number.isFinite(Number(zoomLevel))) {
        return { visible: true, weight: baseWeight, opacity: baseOpacity, stroke: true };
    }
    const z = Number(zoomLevel);
    if (z < ROUTE_LINE_MIN_ZOOM) {
        return { visible: false, weight: 0, opacity: 0, stroke: false };
    }
    if (z < 12) {
        const factor = 0.65 + ((z - ROUTE_LINE_MIN_ZOOM) / 2) * 0.35;
        return {
            visible: true,
            weight: Math.max(1.2, Number((baseWeight * factor).toFixed(2))),
            opacity: Math.min(1, Number((baseOpacity * factor).toFixed(2))),
            stroke: true,
        };
    }
    return { visible: true, weight: baseWeight, opacity: baseOpacity, stroke: true };
}

/**
 * Everything that changes a route's drawn appearance *except* zoom-scaled sizing.
 * Dot radii, border weights, line visibility and route badges are applied
 * imperatively so zooming across any level never forces a route rebuild.
 */
export function savedRouteStyleKey(style) {
    return [
        style.quickFilter,
        style.showRouteDetails ? 1 : 0,
        style.showRouteLines ? 1 : 0,
        style.decisionFilterActive ? 1 : 0,
        style.pinOpacity,
        style.fillStyle,
        style.pinBorderColor,
        style.pinBorderWidth,
        style.showLabels ? 1 : 0,
        style.labelType,
        style.lineWidth,
        style.lineOpacity,
        style.lineDashArray || '',
    ].join('|');
}

function doorLabelText(property, style) {
    if (style.labelType === 'number') return property.house_number;
    if (style.labelType === 'status') return (property.effective_status || '').slice(0, 1);
    return (property.street_name || '').split(' ')[0];
}

function setLayerAttached(group, layer, shouldAttach, isAttached) {
    if (!layer || shouldAttach === isAttached) return isAttached;
    if (shouldAttach) group.addLayer(layer);
    else group.removeLayer(layer);
    return shouldAttach;
}

/**
 * Update a cached saved route group for a new zoom level or pin size in place,
 * without rebuilding its markers. Returns true when canvas pins were mutated
 * directly and the shared renderer needs a single redraw.
 */
export function applySavedRouteZoom(entry, { zoomLevel, pinSize, style = {}, updateDoorPins = true }) {
    let needsCanvasRedraw = false;

    if (entry.centerLayers) {
        const badge = savedRouteBadgeStyle(zoomLevel, style);
        const { circle, label } = entry.centerLayers;
        if (badge.showCircle) {
            const weight = badge.showLabel ? 2 : 1.25;
            if (circle.options) {
                circle.options.radius = badge.radius;
                circle.options.weight = weight;
            }
            circle.setRadius?.(badge.radius);
            circle.setStyle?.({ weight });
        }
        entry.centerLayers.circleAttached = setLayerAttached(
            entry.group, circle, badge.showCircle, entry.centerLayers.circleAttached
        );
        entry.centerLayers.labelAttached = setLayerAttached(
            entry.group, label, badge.showLabel, entry.centerLayers.labelAttached
        );
    }

    if (entry.routeLines) {
        const lineStyle = savedRouteLineZoomStyle(zoomLevel, style);
        const { hitLine, line } = entry.routeLines;
        if (line.options) {
            line.options.weight = lineStyle.weight;
            line.options.opacity = lineStyle.opacity;
            line.options.stroke = lineStyle.stroke;
        }
        line.setStyle?.({ weight: lineStyle.weight, opacity: lineStyle.opacity, stroke: lineStyle.stroke });
        entry.routeLines.hitAttached = setLayerAttached(
            entry.group, hitLine, lineStyle.visible, entry.routeLines.hitAttached
        );
        if (lineStyle.visible) hitLine.bringToBack?.();
    }

    if (!updateDoorPins) return false;

    const normal = savedRoutePinZoomStyle({ pinSize, zoomLevel, style, isSold: false, hasDecision: false });
    const decision = savedRoutePinZoomStyle({ pinSize, zoomLevel, style, isSold: false, hasDecision: true });
    const sold = savedRoutePinZoomStyle({ pinSize, zoomLevel, style, isSold: true, hasDecision: true });

    for (const pin of entry.doorPins) {
        const next = pin.__sold ? sold : pin.__hasDecision ? decision : normal;
        const currentRadius = pin._radius ?? pin.options?.radius;
        const currentWeight = pin.options?.weight;
        if (currentRadius === next.radius && currentWeight === next.weight) continue;

        if (pin._renderer && pin._map && typeof pin._renderer._redraw === 'function') {
            pin.options.radius = pin._radius = next.radius;
            pin.options.weight = next.weight;
            pin.options.stroke = next.stroke;
            pin._updateBounds?.();
            needsCanvasRedraw = true;
        } else {
            if (pin.options) {
                pin.options.radius = next.radius;
                pin.options.weight = next.weight;
                pin.options.stroke = next.stroke;
            }
            pin.setRadius?.(next.radius);
            pin.setStyle?.({ weight: next.weight, stroke: next.stroke });
        }
    }

    return needsCanvasRedraw;
}

/**
 * @returns {{ group: L.LayerGroup, doorPins: L.CircleMarker[], centerLayers: object|null, routeLines: object|null }}
 * doorPins, centerLayers and routeLines are returned so the caller can scale
 * them in place across zoom levels without rebuilding the route group.
 */
export function buildSavedRouteGroup({
    doors, linePoints, centerPoint, number, color, style = {},
    dotSize, pinSize, zoomLevel, getPinSize,
    onSelect, circleMarker = L.circleMarker,
}) {
    const group = L.layerGroup();
    const doorPins = [];
    let centerLayers = null;
    let routeLines = null;
    const selectRoute = (event) => {
        L.DomEvent.stopPropagation(event);
        onSelect();
    };
    const hasExplicitZoom = zoomLevel !== undefined && zoomLevel !== null;
    const resolvedPinSize = pinSize ?? dotSize ?? 3;
    const readPinSize = typeof getPinSize === 'function' ? getPinSize : () => resolvedPinSize;

    // Center marker with the route number — hidden while a decision filter is
    // active, and hidden at wide zooms when route dots are visible so zoomed-out
    // state views stay crisp dots instead of overlapping rings.
    if (!style.decisionFilterActive && centerPoint) {
        const badge = savedRouteBadgeStyle(zoomLevel, style);
        const centerCircle = L.circleMarker(centerPoint, {
            radius: badge.radius || 10, fillColor: 'black', fillOpacity: 0.7, color, weight: badge.showLabel ? 2 : 1.25
        });
        centerCircle.on('click', selectRoute);

        const centerLabel = L.marker(centerPoint, {
            icon: L.divIcon({
                className: '',
                html: `<div style="color:${color};font-weight:900;font-size:10px;text-shadow:0 0 3px #000;pointer-events:none;transform:translate(-50%,-50%);white-space:nowrap">#${number}</div>`,
                iconSize: [0, 0], iconAnchor: [0, 0],
            }),
            interactive: false, keyboard: false,
        });

        if (badge.showCircle) group.addLayer(centerCircle);
        if (badge.showLabel) group.addLayer(centerLabel);
        centerLayers = {
            circle: centerCircle,
            label: centerLabel,
            circleAttached: badge.showCircle,
            labelAttached: badge.showLabel,
        };
    }

    // Route lines are added before door pins so a route-colored line can never
    // cover a smaller outcome-colored pin at wide zoom levels.
    if (style.showRouteLines && linePoints.length > 1) {
        const latLngs = linePoints.map(p => [Number(p.lat), Number(p.lng)]);
        const lineStyle = savedRouteLineZoomStyle(zoomLevel, style);

        const hitLine = L.polyline(latLngs, { color: 'transparent', weight: 26, opacity: 0, interactive: true });
        hitLine.on('click', selectRoute);
        if (lineStyle.visible) group.addLayer(hitLine);

        const line = L.polyline(latLngs, {
            color,
            weight: lineStyle.weight,
            opacity: lineStyle.opacity,
            stroke: lineStyle.stroke,
            dashArray: style.lineDashArray || '4,6',
        });
        line.on('click', selectRoute);
        group.addLayer(line);
        routeLines = { hitLine, line, hitAttached: lineStyle.visible };
    }

    {
        const explicitDotSize = !hasExplicitZoom && pinSize === undefined && dotSize !== undefined ? dotSize : null;
        const initialNormal = savedRoutePinZoomStyle({
            pinSize: resolvedPinSize, zoomLevel, style, isSold: false, hasDecision: false, explicitDotSize,
        });
        const initialDecision = savedRoutePinZoomStyle({
            pinSize: resolvedPinSize, zoomLevel, style, isSold: false, hasDecision: true, explicitDotSize,
        });
        const initialSold = savedRoutePinZoomStyle({
            pinSize: resolvedPinSize, zoomLevel, style, isSold: true, hasDecision: true, explicitDotSize,
        });
        const normalZoomStyle = (z) => savedRoutePinZoomStyle({
            pinSize: readPinSize(), zoomLevel: z, style, isSold: false, hasDecision: false,
        });
        const decisionZoomStyle = (z) => savedRoutePinZoomStyle({
            pinSize: readPinSize(), zoomLevel: z, style, isSold: false, hasDecision: true,
        });
        const soldZoomStyle = (z) => savedRoutePinZoomStyle({
            pinSize: readPinSize(), zoomLevel: z, style, isSold: true, hasDecision: true,
        });

        let drawn = 0;
        let anchorAssigned = false;
        const decisionPins = [];
        for (let doorIndex = 0; doorIndex < doors.length; doorIndex++) {
            const property = doors[doorIndex];
            if (drawn >= MAX_DOOR_PINS_PER_ROUTE) break;
            if (!passesQuickFilter(property, style.quickFilter)) continue;
            const hasDecision = hasRecordedDecision(property);
            // Keep outcome pins visible in the saved-route overview even when
            // unvisited route details are hidden.
            if (!style.showRouteDetails && !hasDecision) continue;
            drawn++;

            const isSold = property.effective_status === 'SOLD';
            const pinZoom = isSold ? initialSold : hasDecision ? initialDecision : initialNormal;
            const point = [Number(property.lat), Number(property.lng)];
            // Recorded decisions use the same colors as Run Route across every saved route.
            const decisionColor = hasDecision ? outcomeColor(decisionStatus(property)) : null;
            const isAnchor = !hasDecision && !anchorAssigned;
            if (isAnchor) anchorAssigned = true;
            // No separate transparent hitbox: the global 12px canvas tap slop
            // covers tapping without doubling the layer count.
            const circle = circleMarker(point, {
                radius: pinZoom.radius,
                fillColor: decisionColor || color,
                fillOpacity: hasDecision ? 1 : (style.pinOpacity || 1),
                color: !hasDecision && style.fillStyle === 'outline' ? color : (style.pinBorderColor || '#09090b'),
                weight: pinZoom.weight,
                stroke: pinZoom.stroke,
                declutterGroup: style.decisionFilterActive ? null : (hasDecision ? 'decision' : 'route'),
                declutterAlways: isAnchor,
                zoomStyle: isSold ? soldZoomStyle : hasDecision ? decisionZoomStyle : normalZoomStyle,
                stopLabel: style.showLabels ? { text: doorLabelText(property, style), size: 8, weight: 700, centered: true } : null,
            });
            circle.__sold = isSold;
            circle.__hasDecision = hasDecision;
            circle.on('click', selectRoute);
            if (hasDecision) decisionPins.push(circle);
            else group.addLayer(circle);
            doorPins.push(circle);
        }
        // Add recorded decision pins after unvisited route dots so outcomes
        // stay cleanly visible on top at every zoom level.
        for (const circle of decisionPins) group.addLayer(circle);
    }

    return { group, doorPins, centerLayers, routeLines };
}
