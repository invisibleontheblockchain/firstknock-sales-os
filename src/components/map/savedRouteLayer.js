import L from 'leaflet';
import { outcomeColor } from '@/components/logic/outcomeStatus';

// One saved route, built once into a reusable Leaflet layer group.
//
// Routes mode used to rebuild every door, label and line of every visible route
// on each settled zoom/pan, because zooming out always leaves the padded view box.
// At ~40,000 markers that rebuild is seconds of blocked main thread per zoom step.
// Building per route and caching the group lets a zoom become an attach/detach.

export const MAX_DOOR_PINS_PER_ROUTE = 15000;

const decisionStatus = (property) => property?.effective_status || property?.parsed_status || property?.original_status || 'ELIGIBLE';
const hasRecordedDecision = (property) => decisionStatus(property) !== 'ELIGIBLE';

function passesQuickFilter(property, quickFilter) {
    if (quickFilter === 'all') return true;
    if (quickFilter === 'eligible') return property.effective_status === 'ELIGIBLE' || property.effective_status === 'NO_ANSWER';
    if (quickFilter === 'sold') return property.effective_status === 'SOLD' || property.effective_status === 'QUALIFIED';
    if (quickFilter === 'rejected') return property.effective_status === 'HARD_NO';
    return true;
}

/**
 * Everything that changes a route's drawn appearance *except* the dot radius.
 * Radius is applied imperatively so a zoom band change never forces a rebuild.
 */
export function savedRouteStyleKey(style) {
    return [
        style.quickFilter,
        style.showRouteDetails ? 1 : 0,
        style.showRouteLines ? 1 : 0,
        style.decisionFilterActive ? 1 : 0,
        style.overviewOnly ? 1 : 0,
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

function simplifyOverviewLatLngs(points, minStepDeg = 0.0012) {
    if (!Array.isArray(points) || points.length <= 1000) {
        return points.map(p => [Number(p.lat), Number(p.lng)]);
    }
    const minStepSq = minStepDeg * minStepDeg;
    const out = [[Number(points[0].lat), Number(points[0].lng)]];
    let lastLat = out[0][0];
    let lastLng = out[0][1];
    for (let i = 1; i < points.length - 1; i += 1) {
        const lat = Number(points[i].lat);
        const lng = Number(points[i].lng);
        const dLat = lat - lastLat;
        const dLng = lng - lastLng;
        if ((dLat * dLat + dLng * dLng) >= minStepSq) {
            out.push([lat, lng]);
            lastLat = lat;
            lastLng = lng;
        }
    }
    out.push([Number(points[points.length - 1].lat), Number(points[points.length - 1].lng)]);
    return out;
}

/**
 * @returns {{ group: L.LayerGroup, doorPins: L.CircleMarker[] }}
 * doorPins are returned so the caller can resize them on a zoom band change.
 */
export function buildSavedRouteGroup({ doors, linePoints, centerPoint, number, color, style, dotSize, onSelect, circleMarker = L.circleMarker }) {
    const group = L.layerGroup();
    const doorPins = [];
    const selectRoute = (event) => {
        L.DomEvent.stopPropagation(event);
        onSelect();
    };

    // Center marker with the route number — hidden while a decision filter is
    // active so only the matching outcome pins remain on the map.
    if (!style.decisionFilterActive && centerPoint) {
        const centerCircle = L.circleMarker(centerPoint, {
            radius: 14, fillColor: 'black', fillOpacity: 0.7, color, weight: 2
        });
        centerCircle.on('click', selectRoute);
        group.addLayer(centerCircle);

        group.addLayer(L.marker(centerPoint, {
            icon: L.divIcon({
                className: '',
                html: `<div style="color:${color};font-weight:900;font-size:10px;text-shadow:0 0 3px #000;pointer-events:none;transform:translate(-50%,-50%);white-space:nowrap">#${number}</div>`,
                iconSize: [0, 0], iconAnchor: [0, 0],
            }),
            interactive: false, keyboard: false,
        }));
    }

    // Route lines are added before door pins so a route-colored line can never
    // cover a smaller outcome-colored pin at wide zoom levels.
    if (!style.overviewOnly && style.showRouteLines && linePoints.length > 1) {
        const latLngs = simplifyOverviewLatLngs(linePoints, 0.0010);
        const hitLatLngs = linePoints.length > 1000 ? simplifyOverviewLatLngs(linePoints, 0.0015) : latLngs;

        const hitLine = L.polyline(hitLatLngs, { color: 'transparent', weight: 26, opacity: 0, interactive: true });
        hitLine.on('click', selectRoute);
        group.addLayer(hitLine);

        const line = L.polyline(latLngs, {
            color,
            weight: style.lineWidth || 3,
            opacity: style.lineOpacity || 0.7,
            dashArray: style.lineDashArray || '4,6',
        });
        line.on('click', selectRoute);
        group.addLayer(line);
    }

    {
        const shouldThinOverview = doors.length > 1200;
        const cellDeg = 0.0018;
        const occupied = shouldThinOverview ? new Set() : null;
        let drawn = 0;
        for (let index = 0; index < doors.length; index += 1) {
            const property = doors[index];
            if (style.overviewOnly) break;
            if (drawn >= MAX_DOOR_PINS_PER_ROUTE) break;
            if (!passesQuickFilter(property, style.quickFilter)) continue;
            const hasDecision = hasRecordedDecision(property);
            // Keep outcome pins visible in the saved-route overview even when
            // unvisited route details are hidden.
            if (!style.showRouteDetails && !hasDecision) continue;
            const point = [Number(property.lat), Number(property.lng)];
            if (shouldThinOverview) {
                const bucket = `${Math.floor(point[0] / cellDeg)}:${Math.floor(point[1] / cellDeg)}`;
                const mustKeep = hasDecision || index === 0 || index === doors.length - 1;
                if (mustKeep) {
                    occupied.add(bucket);
                } else if (occupied.has(bucket)) {
                    continue;
                } else {
                    occupied.add(bucket);
                }
            }
            drawn++;
            // Recorded decisions use the same colors as Run Route across every saved route.
            const decisionColor = hasDecision ? outcomeColor(decisionStatus(property)) : null;
            // No separate transparent hitbox: the global 12px canvas tap slop
            // covers tapping without doubling the layer count.
            const circle = circleMarker(point, {
                radius: property.effective_status === 'SOLD' ? dotSize + 2 : dotSize,
                fillColor: decisionColor || color,
                fillOpacity: hasDecision ? 1 : (style.pinOpacity || 1),
                color: hasDecision ? (decisionColor === '#FFFFFF' ? '#111827' : '#FFFFFF') : (style.fillStyle === 'outline' ? color : (style.pinBorderColor || '#000')),
                weight: hasDecision ? 2 : (style.fillStyle === 'outline' ? 2 : (style.pinBorderWidth || 1)),
                stopLabel: style.showLabels ? { text: doorLabelText(property, style), size: 8, weight: 700, centered: true } : null,
            });
            circle.__sold = property.effective_status === 'SOLD';
            circle.on('click', selectRoute);
            group.addLayer(circle);
            doorPins.push(circle);
        }
    }

    return { group, doorPins };
}
