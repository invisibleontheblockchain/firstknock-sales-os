import React, { useEffect, useRef } from 'react';
import { Check, Pencil, Trash2, X } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { validateCanvasBoundary } from '@/components/canvas/canvasPlannerUtils';

const stopMapTouch = (event) => {
  event?.preventDefault?.();
  event?.stopPropagation?.();
  event?.nativeEvent?.stopImmediatePropagation?.();
};

/**
 * Drawing an area on the map, for a Team Lead.
 *
 * A manager gets these controls from TerritoryPrompt, which also carries every
 * Precision pull screen. Team Leads never pull data (the manager does), so they
 * get only this: start a drawing, confirm or cancel it, and then build routes
 * from the homes the manager already pulled inside it. Without it a Team Lead
 * who started a drawing had no way to finish or leave it.
 */
export default function TeamLeadDrawControls({
  mode,
  routeMode = 'precision',
  activeRoute,
  routesGenerating,
  drawingMode,
  setDrawingMode,
  drawnPolygon,
  setDrawnPolygon,
  draftPolygon,
  setDraftPolygon,
  setShowCompare,
  setShowRoutePanel,
}) {
  // The map page hands over setters that are new functions on every render.
  // Effects read them through a ref so they run when the mode changes, not on
  // every render (which would clear the drawing in a loop).
  const setters = useRef({ setDrawingMode, setDrawnPolygon, setDraftPolygon });
  setters.current = { setDrawingMode, setDrawnPolygon, setDraftPolygon };

  // An unfinished drawing does not follow the Team Lead out of the builder.
  useEffect(() => {
    if (mode !== 'generate') {
      setters.current.setDrawingMode(false);
      setters.current.setDraftPolygon([]);
    }
  }, [mode]);

  // The toolbar's DRAW button.
  useEffect(() => {
    const startDrawing = () => {
      setters.current.setDrawnPolygon(null);
      setters.current.setDraftPolygon([]);
      setters.current.setDrawingMode(true);
    };
    window.addEventListener('fk-start-drawing', startDrawing);
    return () => window.removeEventListener('fk-start-drawing', startDrawing);
  }, []);

  const confirmDraftPolygon = (event) => {
    stopMapTouch(event);
    window.__fkSuppressMapFitUntil = Date.now() + 8000;
    if (!draftPolygon || draftPolygon.length < 3) {
      toast.error('Draw a complete area first.');
      return;
    }
    const canvasBoundary = routeMode === 'canvas' ? validateCanvasBoundary(draftPolygon) : null;
    if (canvasBoundary && !canvasBoundary.valid) {
      toast.error(canvasBoundary.message);
      return;
    }
    setDrawnPolygon(canvasBoundary?.points || draftPolygon);
    setDraftPolygon([]);
    setDrawingMode(false);
    setShowRoutePanel?.(false);
    setShowCompare(true);
    toast.success('Area selected. Build routes from the homes already pulled here.');
  };

  const clearArea = () => {
    setDrawnPolygon(null);
    setDraftPolygon([]);
    setDrawingMode(false);
  };

  if (mode !== 'generate') return null;

  if (drawingMode) {
    return (
      <div
        className="absolute top-3 left-3 right-3 sm:top-16 sm:left-4 sm:right-auto z-[2000] animate-in slide-in-from-top-4"
        onPointerDown={stopMapTouch}
        onTouchStart={stopMapTouch}
        onMouseDown={stopMapTouch}
      >
        <div className="bg-black/85 backdrop-blur-md border border-[#2EEB57]/30 rounded-2xl px-3 py-2 shadow-2xl flex flex-wrap items-center gap-2 max-w-[calc(100vw-1.5rem)] sm:max-w-[640px]">
          <div className="flex items-center gap-2 shrink-0">
            <div className="w-6 h-6 rounded-full bg-[#2EEB57]/20 flex items-center justify-center">
              <Pencil className="w-3 h-3 text-[#39FF4A]" />
            </div>
            <span className="text-xs font-bold text-white whitespace-nowrap">Draw Area</span>
          </div>
          <div className="flex flex-col gap-0.5 min-w-[210px] flex-1">
            <span className="text-[10px] text-[#39FF4A] font-bold">Freehand draw mode</span>
            <span className="text-[10px] text-gray-400 leading-tight">Hold and drag on the map to outline the area, then tap the checkmark.</span>
          </div>
          {draftPolygon?.length > 2 && (
            <button
              type="button"
              onPointerDown={stopMapTouch}
              onPointerUp={confirmDraftPolygon}
              onTouchStart={stopMapTouch}
              onTouchEnd={(event) => { if (!window.PointerEvent) confirmDraftPolygon(event); }}
              onMouseDown={stopMapTouch}
              onClick={stopMapTouch}
              className="w-10 h-10 rounded-full bg-green-500 hover:bg-green-400 text-black flex items-center justify-center transition-all shrink-0 shadow-[0_0_18px_rgba(34,197,94,0.45)] touch-manipulation"
              aria-label="Confirm drawn area"
            >
              <Check className="w-5 h-5" />
            </button>
          )}
          <button
            type="button"
            onClick={() => { setDrawingMode(false); setDraftPolygon([]); }}
            className="ml-auto w-7 h-7 rounded-full bg-white/5 hover:bg-red-500/20 text-gray-500 hover:text-red-400 flex items-center justify-center transition-all shrink-0"
            aria-label="Cancel drawing"
          >
            <X className="w-3 h-3" />
          </button>
        </div>
      </div>
    );
  }

  const hasArea = Array.isArray(drawnPolygon) && drawnPolygon.length > 2;
  if (!hasArea || activeRoute || routesGenerating || routeMode !== 'precision') return null;

  return (
    <div className="absolute top-3 sm:top-16 left-3 right-3 sm:left-4 sm:right-auto z-[1001] max-w-[calc(100vw-1.5rem)] sm:max-w-none bg-black/85 backdrop-blur-md border border-gray-800 rounded-2xl p-3 sm:px-4 sm:py-2 shadow-2xl flex flex-wrap items-center gap-2">
      <div className="flex items-center gap-2 shrink-0">
        <div className="w-2 h-2 rounded-full bg-[#2EEB57] animate-pulse shrink-0" />
        <span className="text-xs font-bold text-white whitespace-nowrap">Area selected</span>
      </div>
      <Button
        onClick={() => { setShowRoutePanel?.(false); setShowCompare(true); }}
        className="h-11 flex-1 rounded-xl border border-[#2EEB57]/25 bg-[#2EEB57]/10 px-4 text-[11px] font-black tracking-wide text-white shadow-none hover:border-[#2EEB57]/45 hover:bg-[#2EEB57]/15 sm:h-9 sm:flex-none"
      >
        BUILD ROUTES
      </Button>
      <button
        type="button"
        onClick={clearArea}
        aria-label="Clear selected area"
        title="Clear selected area"
        className="text-gray-400 hover:text-red-500 transition-colors p-2 bg-white/5 rounded-full shrink-0"
      >
        <Trash2 className="w-3 h-3" />
      </button>
      <p className="w-full text-[10px] leading-tight text-gray-400">
        Routes are built from homes your manager already pulled in this area. Pulling new homes stays with your manager.
      </p>
    </div>
  );
}
