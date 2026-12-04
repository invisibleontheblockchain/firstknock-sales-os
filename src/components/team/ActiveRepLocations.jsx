import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { MapContainer, CircleMarker, Circle, Tooltip, Popup, useMap } from 'react-leaflet';
import { LocateFixed, MapPin, RefreshCw, Radio } from 'lucide-react';
import 'leaflet/dist/leaflet.css';
import { base44 } from '@/api/base44Client';
import BaseMapTiles from '@/components/map/BaseMapTiles';
import { locationStatus, locationAgeLabel, locationProblemLabel, LOCATION_REPORT_MS, LOCATION_RETRY_MAX_MS } from '../../../base44/shared/repLocations';
import { WORKSPACE_FEATURE, useWorkspaceFeature } from '@/lib/workspaceFeatures';

const COLORS = ['#FFD700', '#38bdf8', '#a78bfa', '#fb923c', '#f472b6', '#2dd4bf'];
const STATUS_ORDER = { live: 0, stale: 1, paused: 2, offline: 3 };
const STATUS_LABEL = { live: 'LIVE', stale: 'DELAYED', paused: 'PAUSED' };
const markerColor = (rep, index) => /^#[\da-f]{6}$/i.test(rep.color || '') ? rep.color : COLORS[index % COLORS.length];

function MapFocus({ reps, selectedId, fitVersion }) {
  const map = useMap();
  const fitted = useRef(false);
  const previousFit = useRef(fitVersion);
  useEffect(() => {
    map.invalidateSize();
    const selected = reps.find(rep => rep.member_id === selectedId);
    if (selected) {
      map.setView([selected.location.lat, selected.location.lng], Math.max(map.getZoom(), 16));
      return;
    }
    if (!reps.length) return;
    if (!fitted.current || previousFit.current !== fitVersion) {
      map.fitBounds(reps.map(rep => [rep.location.lat, rep.location.lng]), { padding: [55, 55], maxZoom: 16 });
      fitted.current = true;
      previousFit.current = fitVersion;
    }
  }, [map, reps, selectedId, fitVersion]);
  return null;
}

export default function ActiveRepLocations({ managerId, activeTeamCode = 'all' }) {
  const [now, setNow] = useState(Date.now());
  const [selectedId, setSelectedId] = useState(null);
  const [fitVersion, setFitVersion] = useState(0);
  const [showStale, setShowStale] = useState(true);
  // Workspaces with location diagnostics see why a clocked-in rep is missing.
  const explainGaps = useWorkspaceFeature(WORKSPACE_FEATURE.LOCATION_DIAGNOSTICS);
  useEffect(() => {
    setSelectedId(null);
    setFitVersion(value => value + 1);
  }, [managerId, activeTeamCode]);
  const { data, dataUpdatedAt, error, isPending, isFetching, refetch } = useQuery({
    queryKey: ['repLocations', managerId],
    queryFn: async () => {
      const response = await base44.functions.invoke('repLocations', { action: 'report' });
      if (!response.data?.success || response.data.manager_id !== managerId) throw new Error('Unable to verify rep locations.');
      return response.data;
    },
    enabled: !!managerId,
    // Preserve freshness/expiry locally while reducing repeated roster/location
    // reads. Failed polling backs off instead of adding immediate retries.
    refetchInterval: query => Math.min(LOCATION_REPORT_MS * 2 ** (query.state.status === 'error' ? Math.min(query.state.errorUpdateCount || 1, 2) : 0), LOCATION_RETRY_MAX_MS),
    refetchIntervalInBackground: false,
    staleTime: LOCATION_REPORT_MS,
    retry: false,
  });
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(timer);
  }, []);
  // Compare GPS timestamps with server time even if the manager's clock differs.
  const serverOffset = data?.server_time ? Date.parse(data.server_time) - dataUpdatedAt : 0;
  const reps = useMemo(() => (data?.reps || [])
    .filter(rep => activeTeamCode === 'all' || rep.invite_code === activeTeamCode)
    .map((rep, index) => ({ ...rep, status: locationStatus(rep.location, now + serverOffset, rep.on_shift), markerColor: markerColor(rep, index) }))
    .sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || a.name.localeCompare(b.name)),
  [data, activeTeamCode, now, serverOffset]);
  const visibleReps = useMemo(() => reps.filter(rep => rep.status === 'live' || (showStale && ['stale', 'paused'].includes(rep.status))), [reps, showStale]);
  const liveCount = reps.filter(rep => rep.status === 'live').length;
  const staleCount = reps.filter(rep => rep.status === 'stale').length;
  const pausedCount = reps.filter(rep => rep.status === 'paused').length;
  const offShiftCount = reps.filter(rep => !rep.on_shift).length;
  const gapReason = (rep) => (explainGaps ? locationProblemLabel({ status: rep.status, problem: rep.problem, onShift: rep.on_shift, hasLocation: !!rep.location }) : '');
  const missingReps = explainGaps ? reps.filter(rep => rep.on_shift && rep.status !== 'live') : [];
  const blockedCount = missingReps.filter(rep => rep.problem === 'permission_denied').length;

  return (
    <section className="space-y-4 rounded-2xl border border-gray-800 bg-[#111] p-3 text-white md:p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="flex items-center gap-2 text-lg font-bold"><Radio className="h-5 w-5 text-green-400" />Active Rep Locations</h2>
          <p className="mt-1 text-xs text-gray-400">{liveCount} live · {staleCount} delayed · {pausedCount} paused · {offShiftCount} off the clock</p>
          <p className="mt-1 text-xs text-gray-500">Refreshes every 30 seconds. Reps share their location automatically while they are clocked in.</p>
        </div>
        <div className="flex gap-2">
          <button type="button" onClick={() => { setSelectedId(null); setFitVersion(value => value + 1); }}
            className="flex min-h-10 items-center gap-1.5 rounded-lg border border-gray-700 px-3 text-xs hover:bg-white/5"><LocateFixed className="h-4 w-4" />Fit all reps</button>
          <button type="button" onClick={() => refetch()} disabled={isFetching} aria-label="Refresh rep locations"
            className="flex min-h-10 items-center rounded-lg border border-gray-700 px-3 hover:bg-white/5 disabled:opacity-50"><RefreshCw className={`h-4 w-4 ${isFetching ? 'animate-spin' : ''}`} /></button>
        </div>
      </div>
      {error && <p role="alert" className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-200">
        {error?.response?.data?.error || error.message || 'Unable to refresh rep locations.'} Use refresh to retry. Displayed locations may be out of date.
      </p>}
      {missingReps.length > 0 && <div role="status" className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-100">
        <p className="font-bold">{missingReps.length} clocked-in rep{missingReps.length === 1 ? ' is' : 's are'} not showing live{blockedCount ? ` · ${blockedCount} with location blocked on their phone` : ''}.</p>
        <p className="mt-1 text-amber-100/70">FirstKnock can only send a rep&apos;s location while it is open on their phone with location allowed. Each rep below says why they are missing.</p>
      </div>}
      <label className="flex items-center gap-2 text-xs text-gray-400"><input type="checkbox" checked={showStale} onChange={event => setShowStale(event.target.checked)} />Show last known locations for delayed and paused reps</label>
      <div className="grid gap-3 lg:grid-cols-[minmax(0,1fr)_280px]">
        <div className="relative isolate h-[380px] overflow-hidden rounded-xl border border-gray-800 md:h-[520px]">
          <MapContainer center={[39.5, -98.35]} zoom={4} className="h-full w-full" attributionControl zoomControl>
            <BaseMapTiles mapTheme="dark" />
            <MapFocus reps={visibleReps} selectedId={selectedId} fitVersion={fitVersion} />
            {visibleReps.map(rep => (
              <React.Fragment key={rep.member_id}>
                <Circle center={[rep.location.lat, rep.location.lng]} radius={Math.min(rep.location.accuracy || 0, 2000)}
                  pathOptions={{ color: rep.markerColor, weight: 1, fillOpacity: 0.06, opacity: rep.status === 'live' ? 0.5 : 0.2 }} />
                <CircleMarker center={[rep.location.lat, rep.location.lng]} radius={selectedId === rep.member_id ? 11 : 8}
                  pathOptions={{ color: '#fff', weight: 2, fillColor: rep.markerColor, fillOpacity: rep.status === 'live' ? 1 : rep.status === 'stale' ? 0.35 : 0.2, dashArray: rep.status === 'live' ? undefined : rep.status === 'stale' ? '3 3' : '2 4' }}
                  eventHandlers={{ click: () => setSelectedId(rep.member_id) }}>
                  <Tooltip permanent direction="top">{rep.name}{rep.status === 'stale' ? ' · delayed' : rep.status === 'paused' ? ' · paused' : ''}</Tooltip>
                  <Popup><strong>{rep.name}</strong><br />{rep.status === 'live' ? 'Live' : rep.status === 'paused' ? 'Paused: phone locked or app closed. Last seen' : 'Last known location'} · {locationAgeLabel(rep.location, now + serverOffset)}<br />GPS accuracy: ±{Math.round(rep.location.accuracy || 0)}m</Popup>
                </CircleMarker>
              </React.Fragment>
            ))}
          </MapContainer>
          {!visibleReps.length && <div className="pointer-events-none absolute inset-0 z-[1000] flex items-center justify-center bg-black/45 p-6 text-center">
            <div className="max-w-sm rounded-xl border border-gray-700 bg-[#111]/95 p-5">
              <MapPin className="mx-auto mb-2 h-7 w-7 text-yellow-500" />
              <p className="font-bold">{isPending ? 'Loading rep locations…' : error && !data ? 'Rep locations unavailable' : 'No active locations yet'}</p>
              <p className="mt-2 text-xs text-gray-400">Reps appear here when they clock in and allow location access. They update live while FirstKnock is open on their phone.</p>
            </div>
          </div>}
        </div>
        <div className="max-h-[520px] space-y-2 overflow-y-auto">
          {reps.map(rep => <button type="button" key={rep.member_id}
            disabled={rep.status === 'offline' || (['stale', 'paused'].includes(rep.status) && !showStale)}
            aria-pressed={selectedId === rep.member_id} onClick={() => setSelectedId(rep.member_id)}
            className={`w-full rounded-xl border p-3 text-left transition ${selectedId === rep.member_id ? 'border-yellow-500 bg-yellow-500/10' : 'border-gray-800 bg-black/30'} disabled:cursor-default`}>
            <div className="flex items-center justify-between gap-2"><span className="truncate text-sm font-semibold">{rep.name}</span>
              <span className={`shrink-0 text-[10px] font-bold ${rep.status === 'live' ? 'text-green-400' : rep.status === 'stale' ? 'text-amber-400' : rep.status === 'paused' ? 'text-orange-300' : 'text-gray-500'}`}>{STATUS_LABEL[rep.status] || (rep.on_shift ? 'NO SIGNAL' : 'OFF THE CLOCK')}</span></div>
            <p className="mt-1 text-xs text-gray-400">{rep.location ? `${rep.status === 'paused' ? 'Phone locked or app closed · last seen ' : ''}${locationAgeLabel(rep.location, now + serverOffset)} · ±${Math.round(rep.location.accuracy || 0)}m`
              : rep.on_shift ? 'Clocked in · waiting for GPS from their phone' : 'Not clocked in'}</p>
            {gapReason(rep) && <p className={`mt-1 text-[11px] ${rep.problem === 'permission_denied' ? 'font-semibold text-red-300' : 'text-amber-200/80'}`}>{gapReason(rep)}</p>}
            {selectedId === rep.member_id && <p className="mt-1 text-[10px] text-yellow-400">Following this rep on the map</p>}
          </button>)}
          {!isPending && !error && !reps.length && <p className="p-3 text-xs text-gray-500">No active reps in this team. Add reps from the Roster tab.</p>}
        </div>
      </div>
      <p className="text-[11px] text-gray-500">A signal becomes delayed after 1 minute. After 5 minutes a clocked-in rep shows as paused at their last spot: their phone is locked or the app is closed. Reps leave the map when they clock out.</p>
    </section>
  );
}
