import React, { useEffect, useMemo } from 'react';
import { CircleMarker, MapContainer, TileLayer, useMap } from 'react-leaflet';
import '@/components/map/leafletPatches';
import MapDrawTool from '@/components/map/MapDrawTool';
import { BASEMAP_URLS, LABEL_URL, MAX_NATIVE_ZOOM } from '@/components/map/basemapUrls';
import { CARTO_ATTRIBUTION, ESRI_IMAGERY_ATTRIBUTION } from '@/components/map/mapAttribution';
import { readStoredMapView } from '@/lib/mapViewStorage';

const US_VIEW = { center: [39.5, -98.35], zoom: 4 };
const MAX_DOTS = 3000;

function FitToArea({ polygon }) {
    const map = useMap();
    useEffect(() => {
        if (!polygon || polygon.length < 3) return;
        map.fitBounds(polygon.map((point) => [point.lat, point.lng]), { padding: [24, 24], maxZoom: 16 });
    }, [map, polygon]);
    return null;
}

// The map is kept mounted while other steps are shown, so it re-measures
// itself whenever its box changes size (including coming back into view).
function KeepSized() {
    const map = useMap();
    useEffect(() => {
        if (typeof ResizeObserver === 'undefined') return undefined;
        const observer = new ResizeObserver(() => map.invalidateSize());
        observer.observe(map.getContainer());
        return () => observer.disconnect();
    }, [map]);
    return null;
}

// Satellite map for drawing the mailing area. Drawing is freehand: press, trace
// the neighborhood, release. Dots are the homes the last count found inside it.
export default function MailAreaMap({ user, polygon, drawing, onDrawn, points = [] }) {
    const initial = useMemo(() => readStoredMapView(user) || US_VIEW, [user]);
    const dots = useMemo(() => points.filter(Boolean).slice(0, MAX_DOTS), [points]);

    return (
        <MapContainer
            center={initial.center}
            zoom={Math.min(initial.zoom, 14)}
            className="h-full w-full rounded-lg"
            scrollWheelZoom
            preferCanvas
        >
            <TileLayer url={BASEMAP_URLS.satellite} attribution={ESRI_IMAGERY_ATTRIBUTION} maxNativeZoom={MAX_NATIVE_ZOOM} maxZoom={20} />
            <TileLayer url={LABEL_URL} attribution={CARTO_ATTRIBUTION} subdomains="abc" maxNativeZoom={MAX_NATIVE_ZOOM} maxZoom={20} />
            <MapDrawTool mode="generate" active={drawing} onConfirm={onDrawn} drawnPolygon={polygon} />
            {!drawing && dots.map(([lat, lng], index) => (
                <CircleMarker
                    key={`${lat},${lng},${index}`}
                    center={[lat, lng]}
                    radius={4}
                    interactive={false}
                    pathOptions={{ color: '#0b0b0b', weight: 1, fillColor: '#FACC15', fillOpacity: 0.95 }}
                />
            ))}
            <FitToArea polygon={drawing ? null : polygon} />
            <KeepSized />
        </MapContainer>
    );
}
