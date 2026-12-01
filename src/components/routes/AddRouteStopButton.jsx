import React, { useCallback, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Loader2, Plus } from 'lucide-react';
import { toast } from 'sonner';
import { base44 } from '@/api/base44Client';
import { addSavedRouteStop, routeCanTakeProperty } from '@/lib/routeStopAddition';

const ROUTE_LIST_KEYS = ['savedRoutes', 'myRoutes'];
const ROUTE_KEYS = [...ROUTE_LIST_KEYS, 'routeProperties'];

/**
 * Adds a house to a saved route and keeps every route list on screen in step.
 * Resolves to the saved route, or null when nothing was added (the reason is
 * already shown to the user).
 */
export function useAddRouteStop() {
    const queryClient = useQueryClient();
    const [busy, setBusy] = useState(false);
    const inFlight = useRef(false);

    const add = useCallback(async (route, property) => {
        if (inFlight.current || !route?.id || !property) return null;
        inFlight.current = true;
        setBusy(true);
        try {
            const result = await addSavedRouteStop({ route, property, client: base44 });
            const saved = result.savedRoute;
            // Stop older refetches from overwriting the just-saved stop list.
            await Promise.all(ROUTE_KEYS.map(key => queryClient.cancelQueries({ queryKey: [key] })));
            for (const key of ROUTE_LIST_KEYS) {
                queryClient.setQueriesData({ queryKey: [key] }, previous => {
                    const merge = rows => rows.map(row => (row?.id === saved.id
                        ? { ...row, property_hashes: saved.property_hashes, metrics: saved.metrics, updated_date: saved.updated_date }
                        : row));
                    if (Array.isArray(previous)) return merge(previous);
                    if (Array.isArray(previous?.items)) return { ...previous, items: merge(previous.items) };
                    return previous;
                });
            }
            for (const key of ROUTE_KEYS) queryClient.invalidateQueries({ queryKey: [key] });
            if (result.alreadyOnRoute) toast.info('This house is already on the route.');
            else toast.success(`Added to ${route.name || 'the route'}.`);
            return result;
        } catch (error) {
            toast.error(error?.response?.data?.message || error?.message || 'This house could not be added to the route.');
            return null;
        } finally {
            inFlight.current = false;
            setBusy(false);
        }
    }, [queryClient]);

    return { add, busy };
}

/** Shown on a house card when the house is not on the open route yet. */
export default function AddRouteStopButton({ route, property, onAdded, mine = true, compact = false }) {
    const { add, busy } = useAddRouteStop();
    if (!route?.id || !routeCanTakeProperty(route, property)) return null;

    return (
        <button
            type="button"
            disabled={busy}
            aria-busy={busy}
            onClick={async () => {
                const result = await add(route, property);
                if (result) onAdded?.(result.savedRoute, property, result.addressHash);
            }}
            className={`${compact ? 'inline-flex min-h-8 rounded-full px-3 text-[11px]' : 'flex min-h-11 w-full rounded-xl px-3 py-2 text-sm'} items-center justify-center gap-2 border border-[#39FF4A]/35 bg-[#39FF4A]/10 font-black text-[#39FF4A] transition-all active:scale-[0.98] disabled:opacity-60`}
        >
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />}
            {busy ? 'Adding to route…' : (mine ? 'Add to my route' : 'Add to this route')}
        </button>
    );
}
