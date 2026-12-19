import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
    POSTCARD_BLEED_IN,
    POSTCARD_SIZES,
    postcardInkFreeRect,
    postcardSafeRect,
    renderPostcardPreviewHtml,
} from '../../../../base44/shared/postcardDesign.js';

const CSS_PX_PER_INCH = 96;

// The card exactly as Lob will receive it: the same HTML, shown at true aspect
// ratio and scaled to fit. Guides are drawn on top by the app and are never
// part of the artwork.
export default function PostcardPreview({ design, side = 'front', guides = false, className = '' }) {
    const frameRef = useRef(null);
    const [width, setWidth] = useState(0);
    const spec = POSTCARD_SIZES[design?.size] || POSTCARD_SIZES['6x9'];
    const html = useMemo(() => renderPostcardPreviewHtml(design, side), [design, side]);

    useEffect(() => {
        const node = frameRef.current;
        if (!node) return undefined;
        const measure = () => setWidth(node.clientWidth);
        measure();
        if (typeof ResizeObserver === 'undefined') return undefined;
        const observer = new ResizeObserver(measure);
        observer.observe(node);
        return () => observer.disconnect();
    }, []);

    const pageWidth = spec.bleed.w * CSS_PX_PER_INCH;
    const pageHeight = spec.bleed.h * CSS_PX_PER_INCH;
    const scale = width > 0 ? width / pageWidth : 0;
    const percent = (value, total) => `${(value / total) * 100}%`;
    const rectStyle = (rect) => ({
        left: percent(rect.x, spec.bleed.w),
        top: percent(rect.y, spec.bleed.h),
        width: percent(rect.w, spec.bleed.w),
        height: percent(rect.h, spec.bleed.h),
    });
    const trim = { x: POSTCARD_BLEED_IN, y: POSTCARD_BLEED_IN, w: spec.trim.w, h: spec.trim.h };
    const ink = postcardInkFreeRect(spec.id);

    return (
        <div className={className}>
            <div
                ref={frameRef}
                className="relative w-full overflow-hidden rounded-md bg-white shadow-2xl shadow-black/60 ring-1 ring-white/10"
                style={{ aspectRatio: `${spec.bleed.w} / ${spec.bleed.h}` }}
            >
                {scale > 0 && (
                    <iframe
                        title={`Postcard ${side}`}
                        srcDoc={html}
                        sandbox=""
                        scrolling="no"
                        tabIndex={-1}
                        className="pointer-events-none absolute left-0 top-0 origin-top-left border-0"
                        style={{ width: pageWidth, height: pageHeight, transform: `scale(${scale})` }}
                    />
                )}

                {side === 'back' && (
                    <div className="absolute flex flex-col justify-between bg-white p-[3%] text-[#333]" style={rectStyle(ink)} aria-hidden="true">
                        <div className="flex items-start justify-between gap-2">
                            <div className="text-[clamp(5px,1.15vw,9px)] leading-tight text-[#555]">
                                <div className="font-semibold">{design?.brand?.business_name || 'Your business'}</div>
                                <div>Your return address</div>
                            </div>
                            <div className="rounded-sm border border-[#999] px-1 py-0.5 text-center text-[clamp(4px,0.9vw,7px)] font-semibold uppercase leading-tight text-[#666]">
                                Postage<br />paid
                            </div>
                        </div>
                        <div className="text-[clamp(6px,1.35vw,11px)] font-medium uppercase leading-snug">
                            <div>Current Resident</div>
                            <div>123 Main St</div>
                            <div>Anytown, ST 12345</div>
                        </div>
                    </div>
                )}

                {guides && (
                    <div className="pointer-events-none absolute inset-0" aria-hidden="true">
                        <div className="absolute border border-dashed border-red-500/90" style={rectStyle(trim)} />
                        <div className="absolute border border-dashed border-sky-400/90" style={rectStyle(postcardSafeRect(spec.id))} />
                        {side === 'back' && <div className="absolute border-2 border-red-500/80 bg-red-500/10" style={rectStyle(ink)} />}
                    </div>
                )}
            </div>
            {guides && (
                <p className="mt-1.5 flex flex-wrap gap-x-3 gap-y-0.5 text-[10px] text-gray-500">
                    <span><span className="text-red-400">Red dashes</span> where the card is cut</span>
                    <span><span className="text-sky-400">Blue dashes</span> keep words inside</span>
                    {side === 'back' && <span><span className="text-red-400">Red box</span> address and postage, printed by Lob</span>}
                </p>
            )}
        </div>
    );
}
