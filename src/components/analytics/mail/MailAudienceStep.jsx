import React, { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { format } from 'date-fns';
import { Download, Loader2, MapPin, PenLine, Route as RouteIcon, Search, Users } from 'lucide-react';
import { base44 } from '@/api/base44Client';
import { hydrateRoutesForMap } from '@/components/logic/routeHydration';
import { buildLogsByAddress, withDerivedStatus } from '@/components/logic/routePropertyStatus';
import { ANALYTICS_LOG_FIELDS } from '@/lib/analyticsLoading';
import { recordBelongsToCurrentAccount, toEntityArray } from '@/lib/accountScope';
import { withReadDeadline } from '@/lib/readRequest';
import { mapWithConcurrency } from '@/lib/mapWithConcurrency';
import { loadDirectMailCandidates } from '@/lib/directMailLoading';
import { mailRecipientRequest } from '@/lib/mailCampaignFlow';
import { checkMailedKeys, mailErrorMessage, previewMailAudience } from '@/api/newMoverMail';
import { createPageUrl } from '@/utils';
import MailAreaMap from '@/components/analytics/mail/MailAreaMap';
import {
    DIRECT_MAIL_DEFAULT_EXCLUDED_STATUSES,
    directMailAddressKey,
} from '../../../../base44/shared/lobDirectMail.js';
import {
    MAIL_HOME_TYPES,
    MAIL_MAX_PIECES,
    MAIL_MAX_ROUTES,
    MAIL_MOVE_IN_WINDOWS,
    MAIL_SKIP_REASONS,
    formatCents,
    mailPolygonAreaSqMi,
    selectMailAudience,
} from '../../../../base44/shared/newMoverMail.js';
import { card, chip, fieldBase, fieldClass, StepTitle } from '@/components/analytics/mail/mailUi';

const LOG_HASH_CHUNK = 250;
const SOURCES = [
    { id: 'area', label: 'Draw an area', icon: PenLine, detail: 'Trace a neighborhood and mail the new movers you have already pulled inside it.' },
    { id: 'pull', label: 'Use a pull', icon: Download, detail: 'Mail every home from one Precision pull, or pull a new area first.' },
    { id: 'routes', label: 'Saved routes', icon: RouteIcon, detail: 'Mail the homes on routes your team already works.' },
];

async function readTeamLogs(hashes, user) {
    const chunks = [];
    for (let start = 0; start < hashes.length; start += LOG_HASH_CHUNK) chunks.push(hashes.slice(start, start + LOG_HASH_CHUNK));
    const pages = await mapWithConcurrency(chunks, async (chunk) => {
        const response = await withReadDeadline(() => base44.entities.InteractionLog.filter(
            { address_hash: chunk }, '-created_date', 5000, 0, ANALYTICS_LOG_FIELDS,
        ), 30_000);
        return toEntityArray(response).filter((log) => recordBelongsToCurrentAccount(log, user));
    }, 3);
    return pages.flat();
}

/** Homes the team has closed, been refused at, or been told to stay away from. */
async function workedHashes(hashes, user) {
    if (!hashes.length) return new Set();
    const logs = await readTeamLogs(hashes, user);
    const homes = withDerivedStatus(hashes.map((hash) => ({ address_hash: hash })), buildLogsByAddress(logs));
    const blocked = new Set(DIRECT_MAIL_DEFAULT_EXCLUDED_STATUSES);
    return new Set(homes.filter((home) => blocked.has(String(home.effective_status || '').toUpperCase())).map((home) => home.address_hash));
}

function limitFrom(input) {
    const count = Number(input);
    return Number.isFinite(count) && count > 0 ? Math.min(Math.floor(count), MAIL_MAX_PIECES) : null;
}

export default function MailAudienceStep({ user, routes = [], capability, size = '6x9', value, onChange }) {
    const [source, setSource] = useState(value?.audience?.source || 'area');
    const [polygon, setPolygon] = useState(value?.audience?.polygon || null);
    const [drawing, setDrawing] = useState(false);
    const [movedDays, setMovedDays] = useState(value?.audience?.moved_within_days ?? 90);
    const [homeTypes, setHomeTypes] = useState(() => new Set(value?.audience?.home_types || ['single_family', 'townhome']));
    const [recipientMode, setRecipientMode] = useState(value?.recipientMode || 'resident');
    const [skipWorked, setSkipWorked] = useState(true);
    const [limitInput, setLimitInput] = useState('');
    const [pullId, setPullId] = useState(value?.audience?.fetch_job_id || '');
    const [routeIds, setRouteIds] = useState(() => new Set(value?.audience?.route_ids || []));
    const [routeSearch, setRouteSearch] = useState('');
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState('');

    const pricePerCard = capability?.prices?.[size] || 0;
    const reset = () => { setError(''); onChange(null); };

    const { data: pulls = [], isLoading: pullsLoading } = useQuery({
        queryKey: ['newMoverMail', 'pulls', user?.email],
        enabled: source === 'pull' && !!user?.email,
        staleTime: 60_000,
        queryFn: async () => {
            const rows = toEntityArray(await base44.entities.FetchJob.filter(
                { user_email: user.email }, '-created_date', 40, 0,
                ['id', 'status', 'created_date', 'completed_at', 'total_inserted', 'total_existed', 'precision_usage_count', 'area_sq_mi', 'sold_months', 'mode_tag', 'provider'],
            ));
            return rows.filter((job) => String(job.status).toLowerCase() === 'completed'
                && (job.mode_tag === 'PRECISION_TARGET' || job.provider === 'batchdata'));
        },
    });

    const routesWithHomes = useMemo(() => routes
        .filter((route) => (route.property_hashes || []).length > 0)
        .filter((route) => !routeSearch.trim() || String(route.name || '').toLowerCase().includes(routeSearch.trim().toLowerCase())),
    [routes, routeSearch]);
    const selectedRoutes = useMemo(() => routes.filter((route) => routeIds.has(route.id)), [routes, routeIds]);

    const audienceRequest = () => ({
        source,
        polygon: source === 'area' ? polygon : null,
        fetch_job_id: source === 'pull' ? pullId : '',
        route_ids: source === 'routes' ? selectedRoutes.map((route) => route.id) : [],
        moved_within_days: movedDays === 'any' ? null : movedDays,
        home_types: [...homeTypes],
    });

    const countHomes = async () => {
        setLoading(true);
        setError('');
        onChange(null);
        try {
            const audience = audienceRequest();
            const limit = limitFrom(limitInput);
            if (source === 'routes') {
                const candidates = await loadDirectMailCandidates({
                    routes: selectedRoutes,
                    hydrate: (list) => hydrateRoutesForMap(list, user?.email, []),
                    readLogs: (hashes) => readTeamLogs(hashes, user),
                    deriveStatus: (homes, logs) => withDerivedStatus(homes, buildLogsByAddress(logs)),
                    checkSent: async () => [],
                });
                const blocked = new Set(DIRECT_MAIL_DEFAULT_EXCLUDED_STATUSES);
                const excludeHashes = skipWorked
                    ? candidates.properties.filter((home) => blocked.has(String(home.effective_status || '').toUpperCase())).map((home) => String(home.address_hash || home.id))
                    : [];
                const keys = [...new Set(candidates.properties.map((home) => directMailAddressKey(home)).filter(Boolean))];
                const mailed = keys.length ? (await checkMailedKeys(keys))?.mailed_keys || [] : [];
                const selection = selectMailAudience(candidates.properties, {
                    movedWithinDays: audience.moved_within_days,
                    homeTypes: audience.home_types,
                    excludeHashes,
                    mailedKeys: mailed,
                    recipient: recipientMode,
                    limit,
                });
                onChange({
                    audience,
                    recipientMode,
                    recipients: selection.selected.map((row) => mailRecipientRequest(row.property)),
                    count: selection.selected.length,
                    skipped: selection.skipped,
                    missing: candidates.missingCount,
                    points: [],
                    sample: selection.selected.slice(0, 25).map((row) => ({
                        address_hash: String(row.property.address_hash || row.property.id),
                        name: row.payload.name,
                        company: row.payload.company || '',
                        line1: row.payload.address_line1,
                        line2: row.payload.address_line2 || '',
                        city: row.payload.address_city,
                        state: row.payload.address_state,
                        zip: row.payload.address_zip,
                        sold_date: row.property.sold_date || null,
                    })),
                });
                return;
            }

            const preview = await previewMailAudience({ audience, recipient_mode: recipientMode, size });
            let hashes = preview.hashes || [];
            let points = preview.points || [];
            let sample = preview.sample || [];
            const skipped = { ...(preview.skipped || {}) };
            if (skipWorked && hashes.length) {
                const worked = await workedHashes(hashes, user);
                if (worked.size) {
                    points = points.filter((_point, index) => !worked.has(hashes[index]));
                    sample = sample.filter((row) => !worked.has(row.address_hash));
                    hashes = hashes.filter((hash) => !worked.has(hash));
                    skipped.excluded = (skipped.excluded || 0) + worked.size;
                }
            }
            if (limit && hashes.length > limit) {
                skipped.overLimit = (skipped.overLimit || 0) + (hashes.length - limit);
                hashes = hashes.slice(0, limit);
                points = points.slice(0, limit);
            }
            onChange({
                audience,
                recipientMode,
                recipients: hashes.map((hash) => ({ address_hash: hash })),
                count: hashes.length,
                skipped,
                missing: 0,
                points,
                sample,
                scanCapped: preview.scan_capped === true,
            });
        } catch (failure) {
            setError(mailErrorMessage(failure));
        } finally {
            setLoading(false);
        }
    };

    const canCount = !loading && (
        (source === 'area' && polygon && polygon.length >= 3)
        || (source === 'pull' && !!pullId)
        || (source === 'routes' && selectedRoutes.length > 0)
    );
    const areaSqMi = polygon && polygon.length >= 3 ? mailPolygonAreaSqMi(polygon) : 0;
    const skipLines = value?.skipped ? Object.entries(value.skipped).filter(([, count]) => count > 0) : [];

    return (
        <div className="space-y-3">
            <section className={card} aria-labelledby="mail-audience-source">
                <StepTitle number={1} title={<span id="mail-audience-source">Who gets the postcard</span>} detail="Homes come from data you have already pulled, so counting is free." />
                <div className="grid grid-cols-1 gap-2 md:grid-cols-3" role="radiogroup" aria-label="Audience source">
                    {SOURCES.map((option) => {
                        const Icon = option.icon;
                        const active = source === option.id;
                        return (
                            <button
                                key={option.id}
                                type="button"
                                role="radio"
                                aria-checked={active}
                                onClick={() => {
                                    setSource(option.id);
                                    setDrawing(false);
                                    // New movers are the point of a drawn area; a pull or a route is mailed as it is.
                                    setMovedDays(option.id === 'area' ? 90 : 'any');
                                    setHomeTypes(new Set(option.id === 'area' ? ['single_family', 'townhome'] : []));
                                    reset();
                                }}
                                className={`rounded-lg border p-3 text-left transition-colors ${active ? 'border-yellow-400/60 bg-yellow-400/[0.06]' : 'border-white/[0.07] bg-white/[0.02] hover:bg-white/[0.05]'}`}
                            >
                                <span className="flex items-center gap-2 text-sm font-black text-white"><Icon className="h-4 w-4" /> {option.label}</span>
                                <span className="mt-1 block text-[11px] leading-snug text-gray-400">{option.detail}</span>
                            </button>
                        );
                    })}
                </div>

                {source === 'area' && (
                    <div className="mt-3">
                        <div className="mb-2 flex flex-wrap items-center gap-2">
                            <button
                                type="button"
                                onClick={() => { setDrawing((current) => !current); if (!drawing) { setPolygon(null); reset(); } }}
                                aria-pressed={drawing}
                                className={`${chip(drawing)} flex items-center gap-1.5`}
                            >
                                <PenLine className="h-3.5 w-3.5" /> {drawing ? 'Drawing… press and trace the area' : polygon ? 'Draw again' : 'Draw area'}
                            </button>
                            {polygon && !drawing && (
                                <span className="text-xs text-gray-400">About {areaSqMi < 10 ? areaSqMi.toFixed(1) : Math.round(areaSqMi).toLocaleString()} sq mi</span>
                            )}
                            {!polygon && !drawing && <span className="text-xs text-gray-500">Move the map to the neighborhood, then choose Draw area.</span>}
                        </div>
                        <div className="h-[340px] overflow-hidden rounded-lg border border-white/[0.06] md:h-[420px]">
                            <MailAreaMap
                                user={user}
                                polygon={polygon}
                                drawing={drawing}
                                points={value?.points || []}
                                onDrawn={(points) => { setPolygon(points.map((point) => ({ lat: point.lat, lng: point.lng }))); setDrawing(false); reset(); }}
                            />
                        </div>
                    </div>
                )}

                {source === 'pull' && (
                    <div className="mt-3">
                        <div className="max-h-64 overflow-y-auto rounded-lg border border-white/[0.05] divide-y divide-white/[0.04]">
                            {pullsLoading ? (
                                <p className="flex items-center justify-center gap-2 p-4 text-xs text-gray-400"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading your pulls…</p>
                            ) : pulls.length === 0 ? (
                                <p className="p-4 text-center text-xs text-gray-500">No completed pulls yet.</p>
                            ) : pulls.map((job) => {
                                const homes = Number(job.precision_usage_count) || (Number(job.total_inserted) || 0) + (Number(job.total_existed) || 0);
                                const when = job.completed_at || job.created_date;
                                return (
                                    <label key={job.id} className="flex cursor-pointer items-center gap-3 px-3 py-2.5 hover:bg-white/[0.03]">
                                        <input type="radio" name="mail-pull" checked={pullId === job.id} onChange={() => { setPullId(job.id); reset(); }} className="h-4 w-4 shrink-0 accent-yellow-400" />
                                        <span className="min-w-0 flex-1">
                                            <span className="block text-sm font-bold text-white">{when ? format(new Date(when), 'MMM d, yyyy h:mm a') : 'Pull'}</span>
                                            <span className="block text-[11px] text-gray-500">
                                                {job.area_sq_mi ? `${Number(job.area_sq_mi).toFixed(1)} sq mi` : 'Drawn area'}
                                                {job.sold_months ? ` · sold in the last ${Number(job.sold_months) < 1 ? `${Math.round(Number(job.sold_months) * 30)} days` : `${job.sold_months} months`}` : ''}
                                            </span>
                                        </span>
                                        <span className="shrink-0 text-xs font-bold text-gray-400">{homes.toLocaleString()} homes</span>
                                    </label>
                                );
                            })}
                        </div>
                        <p className="mt-2 text-xs text-gray-400">
                            Need homes you have not pulled yet?{' '}
                            <a href={`${createPageUrl('Home')}?startDraw=true`} className="font-bold text-yellow-300 hover:text-yellow-200">Pull a new area on the map</a>
                            , then come back and choose it here. A pull uses Precision credits; mailing a pull you already have does not.
                        </p>
                    </div>
                )}

                {source === 'routes' && (
                    <div className="mt-3">
                        <div className="mb-2 flex items-center gap-2">
                            <div className="relative flex-1">
                                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-gray-500" />
                                <input type="search" value={routeSearch} onChange={(event) => setRouteSearch(event.target.value)} placeholder="Search routes" aria-label="Search routes" className={`${fieldClass} pl-8`} />
                            </div>
                            {routeIds.size > 0 && <button type="button" onClick={() => { setRouteIds(new Set()); reset(); }} className={chip(false)}>Clear</button>}
                        </div>
                        <div className="max-h-64 overflow-y-auto rounded-lg border border-white/[0.05] divide-y divide-white/[0.04]">
                            {routesWithHomes.length === 0 ? (
                                <p className="p-4 text-center text-xs text-gray-500">{routes.length ? 'No routes match that search.' : 'No saved routes with homes yet.'}</p>
                            ) : routesWithHomes.map((route) => {
                                const checked = routeIds.has(route.id);
                                const disabled = !checked && routeIds.size >= MAIL_MAX_ROUTES;
                                return (
                                    <label key={route.id} className={`flex cursor-pointer items-center gap-3 px-3 py-2.5 hover:bg-white/[0.03] ${disabled ? 'opacity-40' : ''}`}>
                                        <input
                                            type="checkbox"
                                            checked={checked}
                                            disabled={disabled}
                                            onChange={() => {
                                                setRouteIds((current) => {
                                                    const next = new Set(current);
                                                    if (next.has(route.id)) next.delete(route.id);
                                                    else next.add(route.id);
                                                    return next;
                                                });
                                                reset();
                                            }}
                                            className="h-4 w-4 shrink-0 accent-yellow-400"
                                        />
                                        <span className="min-w-0 flex-1">
                                            <span className="block truncate text-sm font-bold text-white">{route.name || 'Untitled route'}</span>
                                            <span className="block text-[11px] text-gray-500">{route.assigned_to_name || 'Unassigned'}</span>
                                        </span>
                                        <span className="shrink-0 text-xs font-bold text-gray-400">{(route.property_hashes || []).length.toLocaleString()} homes</span>
                                    </label>
                                );
                            })}
                        </div>
                    </div>
                )}
            </section>

            <section className={card} aria-labelledby="mail-audience-filters">
                <StepTitle number={2} title={<span id="mail-audience-filters">Narrow it down</span>} />
                <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                    <div>
                        <p className="mb-1.5 text-xs font-bold text-gray-300">Moved in within</p>
                        <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label="Moved in within">
                            {MAIL_MOVE_IN_WINDOWS.map((days) => (
                                <button key={days} type="button" role="radio" aria-checked={movedDays === days} onClick={() => { setMovedDays(days); reset(); }} className={chip(movedDays === days)}>
                                    {days === 365 ? '1 year' : `${days} days`}
                                </button>
                            ))}
                            <button type="button" role="radio" aria-checked={movedDays === 'any'} onClick={() => { setMovedDays('any'); reset(); }} className={chip(movedDays === 'any')}>Any time</button>
                        </div>
                        <p className="mb-1.5 mt-4 text-xs font-bold text-gray-300">Home type</p>
                        <div className="flex flex-wrap gap-1.5" role="group" aria-label="Home type">
                            <button type="button" aria-pressed={homeTypes.size === 0} onClick={() => { setHomeTypes(new Set()); reset(); }} className={chip(homeTypes.size === 0)}>All</button>
                            {Object.entries(MAIL_HOME_TYPES).map(([id, label]) => (
                                <button
                                    key={id}
                                    type="button"
                                    aria-pressed={homeTypes.has(id)}
                                    onClick={() => {
                                        setHomeTypes((current) => {
                                            const next = new Set(current);
                                            if (next.has(id)) next.delete(id);
                                            else next.add(id);
                                            return next;
                                        });
                                        reset();
                                    }}
                                    className={chip(homeTypes.has(id))}
                                >
                                    {label}
                                </button>
                            ))}
                        </div>
                    </div>
                    <div>
                        <p className="mb-1.5 text-xs font-bold text-gray-300">Address each card to</p>
                        <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label="Recipient name">
                            <button type="button" role="radio" aria-checked={recipientMode === 'resident'} onClick={() => { setRecipientMode('resident'); reset(); }} className={chip(recipientMode === 'resident')}>Current Resident</button>
                            <button type="button" role="radio" aria-checked={recipientMode === 'owner'} onClick={() => { setRecipientMode('owner'); reset(); }} className={chip(recipientMode === 'owner')}>Owner name</button>
                        </div>
                        <p className="mt-1.5 text-[11px] text-gray-500">
                            {recipientMode === 'owner'
                                ? 'Uses the owner on record, or "Current Resident" when there isn\'t one.'
                                : 'The safe choice for new movers: the card reaches whoever lives there now.'}
                        </p>
                        <label className="mt-4 flex items-start gap-2.5 text-xs text-gray-300">
                            <input type="checkbox" checked={skipWorked} onChange={(event) => { setSkipWorked(event.target.checked); reset(); }} className="mt-0.5 h-4 w-4 accent-yellow-400" />
                            <span>Skip homes my team marked Sold, Not interested, or Do not knock</span>
                        </label>
                        <label className="mt-3 flex items-center gap-2.5 text-xs text-gray-300">
                            <span>Mail at most</span>
                            <input
                                type="number"
                                min={1}
                                max={MAIL_MAX_PIECES}
                                inputMode="numeric"
                                value={limitInput}
                                onChange={(event) => { setLimitInput(event.target.value.replace(/\D/g, '')); reset(); }}
                                placeholder="all"
                                aria-label="Most homes to mail"
                                className={`${fieldBase} w-24`}
                            />
                            <span>homes</span>
                        </label>
                    </div>
                </div>

                <button
                    type="button"
                    onClick={countHomes}
                    disabled={!canCount}
                    className="mt-4 flex min-h-10 w-full items-center justify-center gap-2 rounded-lg bg-white px-4 text-xs font-black text-black hover:bg-gray-200 disabled:cursor-not-allowed disabled:opacity-40"
                >
                    {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Users className="h-4 w-4" />}
                    {loading ? 'Counting homes…' : value ? 'Count again' : 'Count homes'}
                </button>
                {error && <p role="alert" className="mt-2 text-xs text-red-300">{error}</p>}
            </section>

            {value && (
                <section className={card} aria-labelledby="mail-audience-result" aria-live="polite">
                    <div className="flex flex-col gap-3 md:flex-row md:items-end md:justify-between">
                        <div>
                            <p id="mail-audience-result" className="text-2xl font-black text-white">
                                {value.count.toLocaleString()} <span className="text-sm font-bold text-gray-400">{value.count === 1 ? 'home' : 'homes'} to mail</span>
                            </p>
                            {skipLines.length > 0 && (
                                <ul className="mt-1 space-y-0.5 text-[11px] text-gray-400">
                                    {skipLines.map(([reason, count]) => (
                                        <li key={reason}>{count.toLocaleString()} left out · {MAIL_SKIP_REASONS[reason] || reason}</li>
                                    ))}
                                </ul>
                            )}
                            {value.missing > 0 && <p className="mt-0.5 text-[11px] text-yellow-300">{value.missing.toLocaleString()} homes could not be loaded and are not included.</p>}
                            {value.scanCapped && <p className="mt-0.5 text-[11px] text-yellow-300">This area holds more homes than one mailing can scan. Draw a smaller area to be sure none are missed.</p>}
                            {value.count === 0 && <p className="mt-1 text-xs text-yellow-300">No homes match. Widen the move-in window, pick more home types, or pull this area first.</p>}
                        </div>
                        {value.count > 0 && pricePerCard > 0 && (
                            <div className="rounded-lg border border-white/[0.07] bg-white/[0.03] px-4 py-2 text-right">
                                <p className="text-[10px] font-bold uppercase tracking-wide text-gray-500">{size} card · {formatCents(pricePerCard)} each, all-in</p>
                                <p className="text-lg font-black text-white">{formatCents(pricePerCard * value.count)}</p>
                            </div>
                        )}
                    </div>

                    {value.sample.length > 0 && (
                        <div className="mt-4 overflow-x-auto rounded-lg border border-white/[0.05]">
                            <table className="w-full min-w-[560px] text-left text-xs">
                                <caption className="sr-only">First {value.sample.length} homes that will be mailed</caption>
                                <thead className="bg-white/[0.03] text-[10px] uppercase tracking-wide text-gray-500">
                                    <tr>
                                        <th scope="col" className="px-3 py-2 font-bold">To</th>
                                        <th scope="col" className="px-3 py-2 font-bold">Address</th>
                                        <th scope="col" className="px-3 py-2 font-bold">City, state, ZIP</th>
                                        <th scope="col" className="px-3 py-2 font-bold">Moved in</th>
                                    </tr>
                                </thead>
                                <tbody className="divide-y divide-white/[0.04] text-gray-300">
                                    {value.sample.slice(0, 8).map((row) => (
                                        <tr key={row.address_hash}>
                                            <td className="px-3 py-2 text-white">{row.name}{row.company ? <span className="block text-[11px] text-gray-500">{row.company}</span> : null}</td>
                                            <td className="px-3 py-2">{row.line1}{row.line2 ? `, ${row.line2}` : ''}</td>
                                            <td className="px-3 py-2">{row.city}, {row.state} {row.zip}</td>
                                            <td className="px-3 py-2 text-gray-400">{row.sold_date ? format(new Date(row.sold_date), 'MMM d, yyyy') : '—'}</td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                            {value.count > 8 && (
                                <p className="flex items-center gap-1.5 border-t border-white/[0.04] px-3 py-2 text-[11px] text-gray-500">
                                    <MapPin className="h-3 w-3" /> Showing 8 of {value.count.toLocaleString()}.
                                </p>
                            )}
                        </div>
                    )}
                </section>
            )}
        </div>
    );
}
