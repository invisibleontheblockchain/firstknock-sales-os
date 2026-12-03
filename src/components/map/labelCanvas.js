// Leaflet 1.9 Canvas draws paths in one pass. Draw labels in a second pass so
// later dots never cover earlier numbers. Visual bounds include the text;
// CircleMarker's original hit testing still uses only the circle/touch radius.
import { isWithinTapTarget } from './mapTapTarget.js';
import { liveZoomCanvasClass } from './liveZoomCanvas.js';

const classes = new WeakMap();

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
                L.Canvas.prototype._draw.call(this);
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
                    if (!layer.options.stopLabel || layer._empty() || (bounds && !layer._pxBounds.intersects(bounds))) continue;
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
