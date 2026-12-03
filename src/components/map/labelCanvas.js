// Leaflet 1.9 Canvas draws paths in one pass. Draw labels in a second pass so
// later dots never cover earlier numbers. Visual bounds include the text;
// CircleMarker's original hit testing still uses only the circle/touch radius.
import { isWithinTapTarget } from './mapTapTarget.js';
import { liveZoomCanvasClass } from './liveZoomCanvas.js';

const classes = new WeakMap();
export const DECLUTTER_MAX_ZOOM = 13;

/**
 * Minimum screen-space center-to-center spacing (px) between decluttered map
 * dots at wide zooms so dense routes read as crisp individual dots instead of
 * overlapping mush. Returns 0 at zoom >= 13 so every house dot renders.
 */
export function declutterSpacingPx(zoom, radius, weight = 0, group = 'route') {
    if (!Number.isFinite(zoom) || zoom >= DECLUTTER_MAX_ZOOM) return 0;
    const dia = Math.max(1, Number(radius) || 1) * 2 + Math.max(0, Number(weight) || 0);
    const mult = zoom >= 12 ? 0.95 : zoom >= 11 ? 1.05 : zoom >= 10 ? 1.12 : 1.2;
    const groupFactor = group === 'decision' ? 0.85 : 1;
    return Math.max(2.5, Number((dia * mult * groupFactor).toFixed(2)));
}

/**
 * World-locked spatial hash pass for one canvas draw frame. Coordinates are
 * projected in Web Mercator pixels at half-zoom steps so panning produces zero
 * shimmer while zooming smoothly reveals more dots as screen space opens up.
 */
export function createDeclutterPass(zoom) {
    if (!Number.isFinite(zoom) || zoom >= DECLUTTER_MAX_ZOOM) return null;
    const gridZoom = Math.floor(zoom * 2) / 2;
    const worldSize = 256 * (2 ** gridZoom);
    const buckets = new Map();

    return {
        accept(layer) {
            const group = layer.options?.declutterGroup;
            if (!group) return true;
            const latlng = layer._latlng;
            const lat = Number(latlng?.lat);
            const lng = Number(latlng?.lng);
            if (!Number.isFinite(lat) || !Number.isFinite(lng)) return true;

            const minDist = declutterSpacingPx(zoom, layer._radius, layer.options?.weight || 0, group);
            if (!(minDist > 0)) return true;

            const wx = ((lng + 180) / 360) * worldSize;
            const clampedLat = Math.max(-85.05112878, Math.min(85.05112878, lat));
            const sinLat = Math.sin((clampedLat * Math.PI) / 180);
            const wy = (0.5 - Math.log((1 + sinLat) / (1 - sinLat)) / (4 * Math.PI)) * worldSize;

            let bucket = buckets.get(group);
            if (!bucket) {
                bucket = { cellSize: Math.max(6, Math.ceil(minDist * 1.35)), cells: new Map() };
                buckets.set(group, bucket);
            }

            const cellSize = bucket.cellSize;
            const cx = Math.floor(wx / cellSize);
            const cy = Math.floor(wy / cellSize);
            const always = Boolean(layer.options?.declutterAlways);

            if (!always) {
                const effectiveDist = Math.min(minDist, cellSize);
                const minDistSq = effectiveDist * effectiveDist;
                for (let dx = -1; dx <= 1; dx++) {
                    for (let dy = -1; dy <= 1; dy++) {
                        const list = bucket.cells.get(`${cx + dx},${cy + dy}`);
                        if (!list) continue;
                        for (let i = 0; i < list.length; i += 2) {
                            const ddx = list[i] - wx;
                            const ddy = list[i + 1] - wy;
                            if (ddx * ddx + ddy * ddy < minDistSq) return false;
                        }
                    }
                }
            }

            const key = `${cx},${cy}`;
            let list = bucket.cells.get(key);
            if (!list) {
                list = [];
                bucket.cells.set(key, list);
            }
            list.push(wx, wy);
            return true;
        },
    };
}

export function labelGeometry(point, label, measure) {
    if (!label || label.text === null || label.text === undefined || label.text === '') return null;
    const text = String(label.text);
    const size = label.size || 10;
    const font = `${label.weight || 600} ${size}px Arial, sans-serif`;
    const width = measure(text, font);
    const x = point.x;
    const y = point.y + (label.offsetY || 0);
    const bottom = label.centered ? y + size / 2 : y;
    return { text, font, x, bottom, min: [x - width / 2 - 5, bottom - size - 5], max: [x + width / 2 + 5, bottom + 5] };
}

export function createLabelCanvas(L) {
    if (!classes.has(L)) {
        // Redraws at the live zoom mid-pinch, so dots and numbers keep their size.
        const Renderer = liveZoomCanvasClass(L).extend({
            _updateCircle(layer) {
                if (!this._drawing || !(layer._radius > 0) || layer._empty()) return;
                if (this._declutter && layer.options?.declutterGroup) {
                    if (!this._declutter.accept(layer)) {
                        layer._declutterSkipped = true;
                        return;
                    }
                    layer._declutterSkipped = false;
                } else if (layer._declutterSkipped) {
                    layer._declutterSkipped = false;
                }
                const p = layer._point;
                const ctx = this._ctx;
                // Keep sub-pixel radii instead of Leaflet's Math.round so dots
                // scale smoothly in and out across zoom levels without snapping.
                const r = Math.max(layer._radius, 0.75);
                const ry = layer._radiusY ? Math.max(layer._radiusY, 0.75) : r;
                const s = ry / r;
                if (s !== 1) {
                    ctx.save();
                    ctx.scale(1, s);
                }
                ctx.beginPath();
                ctx.arc(p.x, p.y / s, r, 0, Math.PI * 2, false);
                if (s !== 1) ctx.restore();
                this._fillStroke(ctx, layer);
            },
            measureLabel(text, font) {
                this._ctx.save();
                this._ctx.font = font;
                const width = this._ctx.measureText(text).width;
                this._ctx.restore();
                return width;
            },
            _draw() {
                const zoom = this._map?.getZoom?.();
                this._declutter = createDeclutterPass(zoom);
                try {
                    L.Canvas.prototype._draw.call(this);
                } finally {
                    this._declutter = null;
                }
                const ctx = this._ctx;
                const bounds = this._redrawBounds;
                ctx.save();
                if (bounds) {
                    const size = bounds.getSize();
                    ctx.beginPath();
                    ctx.rect(bounds.min.x, bounds.min.y, size.x, size.y);
                    ctx.clip();
                }
                ctx.globalAlpha = 1;
                ctx.textAlign = 'center';
                ctx.textBaseline = 'bottom';
                ctx.shadowColor = '#000';
                ctx.shadowBlur = 3;
                ctx.shadowOffsetY = 1;
                for (let order = this._drawFirst; order; order = order.next) {
                    const layer = order.layer;
                    if (!layer.options.stopLabel || layer._declutterSkipped || layer._empty() || (bounds && !layer._pxBounds.intersects(bounds))) continue;
                    const label = layer._stopLabelGeometry;
                    if (!label) continue;
                    ctx.font = label.font;
                    ctx.fillStyle = layer.options.stopLabel.color || '#fff';
                    ctx.fillText(label.text, label.x, label.bottom);
                }
                ctx.restore();
            },
        });
        const Marker = L.CircleMarker.extend({
            _project() {
                if (typeof this.options.zoomStyle === 'function' && this._map?.getZoom) {
                    const next = this.options.zoomStyle(this._map.getZoom());
                    if (next) {
                        if (Number.isFinite(next.radius)) {
                            this.options.radius = this._radius = next.radius;
                        }
                        if (Number.isFinite(next.weight)) {
                            this.options.weight = next.weight;
                            this.options.stroke = next.weight > 0;
                        }
                    }
                }
                L.CircleMarker.prototype._project.call(this);
            },
            _containsPoint(point) {
                return isWithinTapTarget(this, point);
            },
            _updateBounds() {
                L.CircleMarker.prototype._updateBounds.call(this);
                const touch = this.options.touchRadius || 0;
                if (touch) this._pxBounds.extend(this._point.subtract([touch, touch])).extend(this._point.add([touch, touch]));
                const label = labelGeometry(this._point, this.options.stopLabel, (text, font) => this._renderer.measureLabel(text, font));
                this._stopLabelGeometry = label;
                if (label) this._pxBounds.extend(label.min).extend(label.max);
            },
        });
        classes.set(L, { Renderer, Marker });
    }
    const { Renderer, Marker } = classes.get(L);
    const renderer = new Renderer({ padding: 0.25, tolerance: 12 });
    return { renderer, circleMarker: (point, options) => new Marker(point, { ...options, renderer }) };
}
