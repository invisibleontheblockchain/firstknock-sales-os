import React, { Suspense, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { format } from 'date-fns';
import { AlertTriangle, CheckCircle2, Download, Loader2, Mail, Search, Send, X } from 'lucide-react';
import { base44 } from '@/api/base44Client';
import {
    AlertDialog,
    AlertDialogAction,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { hydrateRoutesForMap } from '@/components/logic/routeHydration';
import { buildLogsByAddress, withDerivedStatus } from '@/components/logic/routePropertyStatus';
import { ANALYTICS_LOG_FIELDS } from '@/lib/analyticsLoading';
import { recordBelongsToCurrentAccount, toEntityArray } from '@/lib/accountScope';
import { withReadDeadline } from '@/lib/readRequest';
import {
    loadDirectMailCandidates,
    newDirectMailBatchId,
    sendDirectMailSelection,
} from '@/lib/directMailLoading';
import {
    checkDirectMailSent,
    directMailErrorMessage,
    getDirectMailHistory,
    sendDirectMailChunk,
} from '@/api/lobDirectMail';
import {
    DIRECT_MAIL_DEFAULT_EXCLUDED_STATUSES,
    DIRECT_MAIL_MAX_ROUTES,
    DIRECT_MAIL_MAX_SELECTION,
    DIRECT_MAIL_SKIP_REASONS,
    directMailCsv,
    selectDirectMailRecipients,
} from '../../../base44/shared/lobDirectMail.js';

// Postcards bring the map and the designer with them, so they load on demand.
const PostcardCampaigns = React.lazy(() => import('@/components/analytics/mail/PostcardCampaigns'));

const QUICK_COUNTS = [100, 250, 500, 1000];
const PREVIEW_ROWS = 25;

const card = 'rounded-xl border border-white/[0.06] bg-[#111113] p-4 md:p-5';
const chip = (active) => `min-h-9 rounded-lg px-3 text-xs font-bold transition-colors ${active
    ? 'bg-white text-black shadow-lg shadow-white/10'
    : 'border border-white/[0.07] bg-white/[0.03] text-gray-300 hover:text-white hover:bg-white/[0.06]'}`;

function downloadCsv(rows) {
    const blob = new Blob([directMailCsv(rows)], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `firstknock-direct-mail-${format(new Date(), 'yyyy-MM-dd')}.csv`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function StepTitle({ number, title, detail = '' }) {
    return (
        <div className="mb-3 flex items-start gap-3">
            <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-white/[0.06] text-[11px] font-black text-white">{number}</span>
            <div>
                <h3 className="text-sm font-black text-white">{title}</h3>
                {detail && <p className="mt-0.5 text-xs text-gray-400">{detail}</p>}
            </div>
        </div>
    );
}

function ModeBadge({ mode }) {
    if (mode === 'live') return <span className="rounded-md border border-green-500/30 bg-green-500/10 px-2 py-0.5 text-[10px] font-black uppercase tracking-wide text-green-300">Live</span>;
    if (mode === 'test') return <span className="rounded-md border border-yellow-400/30 bg-yellow-400/10 px-2 py-0.5 text-[10px] font-black uppercase tracking-wide text-yellow-300">Test mode</span>;
    return null;
}

// Direct Mail has two jobs. "Postcards" designs, prices, prints and mails a
// card to each home (New Mover Mail). "Address book" is the original export:
// it only adds route homes to the Lob address book for mailings built in Lob.
export default function DirectMailPanel({ routes = [], user, capability }) {
    const [mode, setMode] = useState('postcards');
    return (
        <div className="space-y-3">
            <div className="flex flex-wrap items-center gap-2" role="radiogroup" aria-label="Direct mail">
                <button type="button" role="radio" aria-checked={mode === 'postcards'} onClick={() => setMode('postcards')} className={chip(mode === 'postcards')}>
                    <span className="flex items-center gap-1.5"><Send className="h-3.5 w-3.5" /> Postcards</span>
                </button>
                <button type="button" role="radio" aria-checked={mode === 'address-book'} onClick={() => setMode('address-book')} className={chip(mode === 'address-book')}>
                    <span className="flex items-center gap-1.5"><Mail className="h-3.5 w-3.5" /> Address book</span>
                </button>
                <span className="ml-1"><ModeBadge mode={capability?.lob_mode || null} /></span>
            </div>
            {mode === 'postcards' ? (
                <Suspense fallback={<p className={`${card} flex items-center gap-2 text-xs text-gray-400`}><Loader2 className="h-4 w-4 animate-spin" /> Loading postcards…</p>}>
                    <PostcardCampaigns routes={routes} user={user} />
                </Suspense>
            ) : (
                <AddressBookExport routes={routes} user={user} capability={capability} />
            )}
        </div>
    );
}

function AddressBookExport({ routes = [], user, capability }) {
    const queryClient = useQueryClient();
    const [selectedIds, setSelectedIds] = useState(() => new Set());
    const [routeSearch, setRouteSearch] = useState('');
    const [countInput, setCountInput] = useState('');
    const [recipientMode, setRecipientMode] = useState('owner');
    const [skipWorked, setSkipWorked] = useState(true);
    const [skipSent, setSkipSent] = useState(true);
    const [loaded, setLoaded] = useState(null);
    const [loading, setLoading] = useState(false);
    const [loadError, setLoadError] = useState('');
    const [confirmOpen, setConfirmOpen] = useState(false);
    const [sending, setSending] = useState(false);
    const [progress, setProgress] = useState({ done: 0, total: 0 });
    const [result, setResult] = useState(null);
    const cancelRef = useRef(false);

    const configured = capability?.configured === true;
    const lobMode = capability?.lob_mode || null;

    const { data: history } = useQuery({
        queryKey: ['lobDirectMail', 'history', user?.id],
        queryFn: getDirectMailHistory,
        enabled: !!user?.id,
        staleTime: 60_000,
    });

    const sortedRoutes = useMemo(() => routes
        .filter((route) => (route.property_hashes || []).length > 0)
        .filter((route) => !routeSearch.trim() || String(route.name || '').toLowerCase().includes(routeSearch.trim().toLowerCase())),
    [routes, routeSearch]);
    const selectedRoutes = useMemo(() => routes.filter((route) => selectedIds.has(route.id)), [routes, selectedIds]);
    const selectedDoorCount = selectedRoutes.reduce((sum, route) => sum + (route.property_hashes || []).length, 0);
    const selectionKey = selectedRoutes.map((route) => `${route.id}:${route.updated_date || ''}`).join(',');
    const loadedIsCurrent = loaded && loaded.key === selectionKey;

    const requestedCount = countInput === '' ? null : Number(countInput);
    const selection = useMemo(() => {
        if (!loadedIsCurrent) return null;
        return selectDirectMailRecipients(loaded.properties, {
            limit: requestedCount,
            recipient: recipientMode,
            excludeStatuses: skipWorked ? DIRECT_MAIL_DEFAULT_EXCLUDED_STATUSES : [],
            alreadySentHashes: skipSent ? loaded.sentHashes : null,
        });
    }, [loadedIsCurrent, loaded, requestedCount, recipientMode, skipWorked, skipSent]);
    const rows = useMemo(() => (selection?.selected || []).map((row) => ({ ...row, routeName: row.property.route_name })), [selection]);

    const toggleRoute = (id) => {
        setResult(null);
        setSelectedIds((current) => {
            const next = new Set(current);
            if (next.has(id)) next.delete(id);
            else if (next.size < DIRECT_MAIL_MAX_ROUTES) next.add(id);
            return next;
        });
    };

    const selectVisible = () => {
        setResult(null);
        setSelectedIds(new Set(sortedRoutes.slice(0, DIRECT_MAIL_MAX_ROUTES).map((route) => route.id)));
    };

    const loadAddresses = async () => {
        setLoading(true);
        setLoadError('');
        setResult(null);
        try {
            const candidates = await loadDirectMailCandidates({
                routes: selectedRoutes,
                hydrate: (list) => hydrateRoutesForMap(list, user?.email, []),
                readLogs: async (hashes) => {
                    const response = await withReadDeadline(() => base44.entities.InteractionLog.filter(
                        { address_hash: hashes }, '-created_date', 5000, 0, ANALYTICS_LOG_FIELDS,
                    ), 30_000);
                    return toEntityArray(response).filter((log) => recordBelongsToCurrentAccount(log, user));
                },
                deriveStatus: (homes, logs) => withDerivedStatus(homes, buildLogsByAddress(logs)),
                checkSent: async (hashes) => (await checkDirectMailSent(hashes))?.sent_hashes || [],
            });
            setLoaded({ key: selectionKey, ...candidates });
        } catch (error) {
            setLoadError(directMailErrorMessage(error));
        } finally {
            setLoading(false);
        }
    };

    const send = async () => {
        if (!selection?.selected?.length) return;
        setConfirmOpen(false);
        setSending(true);
        setResult(null);
        cancelRef.current = false;
        setProgress({ done: 0, total: selection.selected.length });
        const outcome = await sendDirectMailSelection({
            selected: selection.selected,
            batchId: newDirectMailBatchId(),
            recipientMode,
            sendChunk: sendDirectMailChunk,
            onProgress: setProgress,
            shouldContinue: () => !cancelRef.current,
        });
        const sentHashes = new Set(outcome.sent.map((row) => row.address_hash));
        setLoaded((current) => current && ({ ...current, sentHashes: new Set([...current.sentHashes, ...sentHashes]) }));
        const byHash = new Map(selection.selected.map(({ property }) => [String(property.address_hash || property.id), property]));
        setResult({
            ...outcome,
            failedRows: outcome.failed.map((row) => ({ ...row, property: byHash.get(row.address_hash) })),
            errorMessage: outcome.error ? directMailErrorMessage(outcome.error) : '',
        });
        setSending(false);
        queryClient.invalidateQueries({ queryKey: ['lobDirectMail', 'history'] });
    };

    if (!configured) {
        return (
            <div className={`${card} flex items-start gap-3`} role="status">
                <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-yellow-300" />
                <div>
                    <h3 className="text-sm font-black text-white">Connect Lob to send direct mail</h3>
                    <p className="mt-1 text-xs text-gray-400">
                        Add your Lob secret key as <code className="rounded bg-white/10 px-1 text-gray-200">LOB_API_KEY</code> in the Base44 secrets, then reopen this tab.
                    </p>
                </div>
            </div>
        );
    }

    const skipped = selection?.skipped;
    const skipLines = skipped ? Object.entries(skipped).filter(([, count]) => count > 0) : [];

    return (
        <div className="space-y-3">
            <div className={`${card} flex flex-col gap-2 md:flex-row md:items-center md:justify-between`}>
                <div className="flex items-start gap-3">
                    <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-white/10 bg-white/[0.06]">
                        <Mail className="h-4 w-4 text-white" />
                    </div>
                    <div>
                        <div className="flex items-center gap-2">
                            <h2 className="text-base font-black text-white">Lob address book</h2>
                            <ModeBadge mode={lobMode} />
                        </div>
                        <p className="text-xs text-gray-400">
                            Pick homes from your routes and add their addresses to your Lob address book. Nothing is mailed until you create the mailing in Lob.
                        </p>
                    </div>
                </div>
            </div>

            <div className="grid grid-cols-1 gap-3 lg:grid-cols-[1fr,1fr]">
                <section className={card} aria-labelledby="direct-mail-routes">
                    <StepTitle number={1} title={<span id="direct-mail-routes">Choose routes</span>} detail={`Up to ${DIRECT_MAIL_MAX_ROUTES} routes per pull.`} />
                    <div className="mb-2 flex items-center gap-2">
                        <div className="relative flex-1">
                            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-gray-500" />
                            <input
                                type="search"
                                value={routeSearch}
                                onChange={(event) => setRouteSearch(event.target.value)}
                                placeholder="Search routes"
                                aria-label="Search routes"
                                className="h-9 w-full rounded-lg border border-white/[0.07] bg-black/40 pl-8 pr-2 text-xs text-white placeholder:text-gray-500 focus:border-white/20 focus:outline-none"
                            />
                        </div>
                        <button type="button" onClick={selectVisible} className={chip(false)}>Select all</button>
                        {selectedIds.size > 0 && <button type="button" onClick={() => { setSelectedIds(new Set()); setResult(null); }} className={chip(false)}>Clear</button>}
                    </div>
                    <div className="max-h-72 overflow-y-auto rounded-lg border border-white/[0.05] divide-y divide-white/[0.04]">
                        {sortedRoutes.length === 0 ? (
                            <p className="p-4 text-center text-xs text-gray-500">{routes.length ? 'No routes match that search.' : 'No saved routes with homes yet.'}</p>
                        ) : sortedRoutes.map((route) => {
                            const checked = selectedIds.has(route.id);
                            const disabled = !checked && selectedIds.size >= DIRECT_MAIL_MAX_ROUTES;
                            return (
                                <label key={route.id} className={`flex cursor-pointer items-center gap-3 px-3 py-2.5 hover:bg-white/[0.03] ${disabled ? 'opacity-40' : ''}`}>
                                    <input
                                        type="checkbox"
                                        checked={checked}
                                        disabled={disabled}
                                        onChange={() => toggleRoute(route.id)}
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
                    <p className="mt-2 text-xs text-gray-400" aria-live="polite">
                        {selectedRoutes.length
                            ? `${selectedRoutes.length} route${selectedRoutes.length === 1 ? '' : 's'} selected · ${selectedDoorCount.toLocaleString()} homes`
                            : 'No routes selected'}
                    </p>
                </section>

                <section className={card} aria-labelledby="direct-mail-options">
                    <StepTitle number={2} title={<span id="direct-mail-options">How many homes</span>} detail="Homes are taken in route order." />
                    <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Number of homes">
                        {QUICK_COUNTS.map((count) => (
                            <button key={count} type="button" aria-pressed={requestedCount === count} onClick={() => setCountInput(String(count))} className={chip(requestedCount === count)}>
                                {count.toLocaleString()}
                            </button>
                        ))}
                        <button type="button" aria-pressed={countInput === ''} onClick={() => setCountInput('')} className={chip(countInput === '')}>All</button>
                        <input
                            type="number"
                            min={1}
                            max={DIRECT_MAIL_MAX_SELECTION}
                            inputMode="numeric"
                            value={countInput}
                            onChange={(event) => {
                                const count = Number(event.target.value.replace(/\D/g, ''));
                                setCountInput(count > 0 ? String(Math.min(count, DIRECT_MAIL_MAX_SELECTION)) : '');
                            }}
                            placeholder="Custom"
                            aria-label="Custom number of homes"
                            className="h-9 w-24 rounded-lg border border-white/[0.07] bg-black/40 px-2 text-xs text-white placeholder:text-gray-500 focus:border-white/20 focus:outline-none"
                        />
                    </div>

                    <div className="mt-4">
                        <p className="mb-1.5 text-xs font-bold text-gray-300">Address each piece to</p>
                        <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label="Recipient name">
                            <button type="button" role="radio" aria-checked={recipientMode === 'owner'} onClick={() => setRecipientMode('owner')} className={chip(recipientMode === 'owner')}>Owner name</button>
                            <button type="button" role="radio" aria-checked={recipientMode === 'resident'} onClick={() => setRecipientMode('resident')} className={chip(recipientMode === 'resident')}>Current Resident</button>
                        </div>
                        <p className="mt-1.5 text-[11px] text-gray-500">
                            {recipientMode === 'owner'
                                ? 'Uses the owner on record, or "Current Resident" when there isn\'t one. Businesses and trusts go on the company line.'
                                : 'Every piece is addressed to "Current Resident".'}
                        </p>
                    </div>

                    <div className="mt-4 space-y-2">
                        <label className="flex items-start gap-2.5 text-xs text-gray-300">
                            <input type="checkbox" checked={skipWorked} onChange={(event) => setSkipWorked(event.target.checked)} className="mt-0.5 h-4 w-4 accent-yellow-400" />
                            <span>Skip homes marked Sold, Not interested, or Do not knock</span>
                        </label>
                        <label className="flex items-start gap-2.5 text-xs text-gray-300">
                            <input type="checkbox" checked={skipSent} onChange={(event) => setSkipSent(event.target.checked)} className="mt-0.5 h-4 w-4 accent-yellow-400" />
                            <span>Skip homes already sent to Lob</span>
                        </label>
                    </div>

                    <button
                        type="button"
                        onClick={loadAddresses}
                        disabled={!selectedRoutes.length || loading || sending}
                        className="mt-4 flex min-h-10 w-full items-center justify-center gap-2 rounded-lg bg-white px-4 text-xs font-black text-black hover:bg-gray-200 disabled:cursor-not-allowed disabled:opacity-40"
                    >
                        {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Search className="h-4 w-4" />}
                        {loading ? 'Loading addresses…' : loadedIsCurrent ? 'Reload addresses' : 'Load addresses'}
                    </button>
                    {loaded && !loadedIsCurrent && !loading && (
                        <p className="mt-2 text-[11px] text-yellow-300">Routes changed. Load the addresses again.</p>
                    )}
                    {loadError && <p role="alert" className="mt-2 text-xs text-red-300">{loadError}</p>}
                </section>
            </div>

            {selection && (
                <section className={card} aria-labelledby="direct-mail-review">
                    <StepTitle number={3} title={<span id="direct-mail-review">Review and send</span>} />
                    <div className="flex flex-col gap-3 md:flex-row md:items-end md:justify-between">
                        <div>
                            <p className="text-2xl font-black text-white">{rows.length.toLocaleString()} <span className="text-sm font-bold text-gray-400">homes ready</span></p>
                            {skipLines.length > 0 && (
                                <ul className="mt-1 space-y-0.5 text-[11px] text-gray-400">
                                    {skipLines.map(([reason, count]) => (
                                        <li key={reason}>{count.toLocaleString()} left out · {DIRECT_MAIL_SKIP_REASONS[reason]}</li>
                                    ))}
                                </ul>
                            )}
                            {loaded.missingCount > 0 && (
                                <p className="mt-0.5 text-[11px] text-yellow-300">{loaded.missingCount.toLocaleString()} homes could not be loaded and are not included.</p>
                            )}
                            {requestedCount > 0 && rows.length < requestedCount && !result && (
                                <p className="mt-0.5 text-[11px] text-yellow-300">Only {rows.length.toLocaleString()} of the {requestedCount.toLocaleString()} you asked for qualify. Add routes for more.</p>
                            )}
                        </div>
                        <div className="flex flex-wrap gap-2">
                            <button type="button" onClick={() => downloadCsv(rows)} disabled={!rows.length || sending} className={`${chip(false)} flex items-center gap-1.5 disabled:opacity-40`}>
                                <Download className="h-3.5 w-3.5" /> Download CSV
                            </button>
                            <button
                                type="button"
                                onClick={() => setConfirmOpen(true)}
                                disabled={!rows.length || sending}
                                className="flex min-h-9 items-center gap-1.5 rounded-lg bg-yellow-400 px-4 text-xs font-black text-black hover:bg-yellow-300 disabled:cursor-not-allowed disabled:opacity-40"
                            >
                                <Send className="h-3.5 w-3.5" /> Send {rows.length.toLocaleString()} to Lob
                            </button>
                        </div>
                    </div>

                    {sending && (
                        <div className="mt-4" role="status" aria-live="polite">
                            <div className="flex items-center justify-between text-xs text-gray-300">
                                <span className="flex items-center gap-2"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Sending to Lob… {progress.done.toLocaleString()} of {progress.total.toLocaleString()}</span>
                                <button type="button" onClick={() => { cancelRef.current = true; }} className="flex items-center gap-1 text-gray-400 hover:text-white"><X className="h-3.5 w-3.5" /> Stop</button>
                            </div>
                            <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-white/[0.06]">
                                <div className="h-full rounded-full bg-yellow-400 transition-all" style={{ width: `${progress.total ? Math.round((progress.done / progress.total) * 100) : 0}%` }} />
                            </div>
                        </div>
                    )}

                    {result && (
                        <div className={`mt-4 rounded-lg border p-3 ${result.failed.length || result.errorMessage ? 'border-yellow-400/20 bg-yellow-400/[0.04]' : 'border-green-500/20 bg-green-500/[0.05]'}`} role="status">
                            <p className="flex items-center gap-2 text-sm font-black text-white">
                                <CheckCircle2 className="h-4 w-4 text-green-400" />
                                {result.sent.length.toLocaleString()} of {result.total.toLocaleString()} homes added to Lob{lobMode === 'test' ? ' (test mode)' : ''}
                            </p>
                            {result.stoppedEarly && !result.errorMessage && <p className="mt-1 text-xs text-gray-300">Stopped before the rest were sent.</p>}
                            {result.errorMessage && <p className="mt-1 text-xs text-red-300">{result.errorMessage}</p>}
                            {!result.historySaved && <p className="mt-1 text-xs text-yellow-300">The homes are in Lob, but FirstKnock could not record this send, so they may not be skipped next time.</p>}
                            {result.failedRows.length > 0 && (
                                <details className="mt-2">
                                    <summary className="cursor-pointer text-xs font-bold text-yellow-200">
                                        {result.failedRows.length.toLocaleString()} {result.failedRows.length === 1 ? 'home was' : 'homes were'} not added
                                    </summary>
                                    <ul className="mt-1 max-h-48 space-y-1 overflow-y-auto text-[11px] text-gray-300">
                                        {result.failedRows.slice(0, 100).map((row) => (
                                            <li key={row.address_hash}>
                                                <span className="text-white">{row.property?.full_address || row.address_hash}</span> · {row.message}
                                            </li>
                                        ))}
                                    </ul>
                                </details>
                            )}
                        </div>
                    )}

                    {rows.length > 0 && (
                        <div className="mt-4 overflow-x-auto rounded-lg border border-white/[0.05]">
                            <table className="w-full min-w-[640px] text-left text-xs">
                                <caption className="sr-only">First {Math.min(PREVIEW_ROWS, rows.length)} homes that will be sent</caption>
                                <thead className="bg-white/[0.03] text-[10px] uppercase tracking-wide text-gray-500">
                                    <tr>
                                        <th scope="col" className="px-3 py-2 font-bold">To</th>
                                        <th scope="col" className="px-3 py-2 font-bold">Address</th>
                                        <th scope="col" className="px-3 py-2 font-bold">City, state, ZIP</th>
                                        <th scope="col" className="px-3 py-2 font-bold">Route</th>
                                    </tr>
                                </thead>
                                <tbody className="divide-y divide-white/[0.04] text-gray-300">
                                    {rows.slice(0, PREVIEW_ROWS).map(({ property, payload }) => (
                                        <tr key={property.address_hash || property.id}>
                                            <td className="px-3 py-2 text-white">{payload.name}{payload.company ? <span className="block text-[11px] text-gray-500">{payload.company}</span> : null}</td>
                                            <td className="px-3 py-2">{payload.address_line1}{payload.address_line2 ? `, ${payload.address_line2}` : ''}</td>
                                            <td className="px-3 py-2">{payload.address_city}, {payload.address_state} {payload.address_zip}</td>
                                            <td className="px-3 py-2 text-gray-400">{property.route_name}</td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                            {rows.length > PREVIEW_ROWS && (
                                <p className="border-t border-white/[0.04] px-3 py-2 text-[11px] text-gray-500">Showing {PREVIEW_ROWS} of {rows.length.toLocaleString()}. Download the CSV to see every home.</p>
                            )}
                        </div>
                    )}

                    {selection.invalid.length > 0 && (
                        <details className="mt-3">
                            <summary className="cursor-pointer text-xs font-bold text-gray-400">
                                {selection.invalid.length.toLocaleString()} {selection.invalid.length === 1 ? 'home has' : 'homes have'} an incomplete mailing address
                            </summary>
                            <ul className="mt-1 max-h-40 space-y-1 overflow-y-auto text-[11px] text-gray-400">
                                {selection.invalid.slice(0, 50).map(({ property, message }, index) => (
                                    <li key={`${property?.address_hash || index}`}>{property?.full_address || property?.address_hash || 'Unknown home'} · {message}</li>
                                ))}
                            </ul>
                        </details>
                    )}
                </section>
            )}

            {history?.batches?.length > 0 && (
                <section className={card} aria-labelledby="direct-mail-history">
                    <h3 id="direct-mail-history" className="mb-2 text-sm font-black text-white">Recent sends</h3>
                    <ul className="divide-y divide-white/[0.04]">
                        {history.batches.slice(0, 10).map((batch) => (
                            <li key={batch.batch_id} className="flex flex-wrap items-center justify-between gap-2 py-2 text-xs">
                                <span className="text-gray-300">
                                    {batch.created_date ? format(new Date(batch.created_date), 'MMM d, yyyy h:mm a') : 'Unknown date'}
                                    <span className="text-gray-500"> · {batch.route_count} route{batch.route_count === 1 ? '' : 's'}{batch.requested_by_email ? ` · ${batch.requested_by_email}` : ''}</span>
                                </span>
                                <span className="flex items-center gap-2">
                                    <ModeBadge mode={batch.lob_mode} />
                                    <span className="font-bold text-white">{Number(batch.sent_count || 0).toLocaleString()} sent</span>
                                    {batch.failed_count > 0 && <span className="text-yellow-300">{batch.failed_count} failed</span>}
                                </span>
                            </li>
                        ))}
                    </ul>
                </section>
            )}

            <AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
                <AlertDialogContent className="border-white/10 bg-[#111113] text-white">
                    <AlertDialogHeader>
                        <AlertDialogTitle>Send {rows.length.toLocaleString()} homes to Lob?</AlertDialogTitle>
                        <AlertDialogDescription className="text-gray-400">
                            {lobMode === 'test'
                                ? 'Lob is in test mode, so these go to the test address book. '
                                : 'These addresses are added to your live Lob address book. '}
                            Nothing is printed or mailed until you create a mailing in Lob.
                        </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                        <AlertDialogCancel className="border-white/10 bg-transparent text-white hover:bg-white/10 hover:text-white">Cancel</AlertDialogCancel>
                        <AlertDialogAction onClick={send} className="bg-yellow-400 text-black hover:bg-yellow-300">Send to Lob</AlertDialogAction>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>
        </div>
    );
}
