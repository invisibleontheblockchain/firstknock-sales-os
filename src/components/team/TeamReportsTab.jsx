import React, { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Download, FileText, Phone, RefreshCw, Search } from 'lucide-react';
import { base44 } from '@/api/base44Client';
import { useOutcomeVocabulary } from '@/lib/workspaceFeatures';
import { dayOutcomeLabel } from '@/lib/dayBreakdown';
import { downloadReportCsv } from '@/lib/teamReportCsv';

const RANGES = [
    { id: 'all', label: 'All time', days: null },
    { id: 'today', label: 'Today', days: 0 },
    { id: '7d', label: 'Last 7 days', days: 7 },
    { id: '30d', label: 'Last 30 days', days: 30 },
];

const REPORT_STATUSES = ['NOT_QUALIFIED', 'HARD_NO', 'NO_ANSWER', 'NOT_MOVED_IN', 'DM_NOT_HOME'];

const rangeStart = (range) => {
    if (range.days === null) return null;
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    start.setDate(start.getDate() - Math.max(0, range.days - 1));
    return start.toISOString();
};

const formatWhen = (iso) => (iso
    ? new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
    : '');
const fullAddress = (row) => [row.address, [row.city, row.state].filter(Boolean).join(', '), row.zip_code].filter(Boolean).join(' ');

// Team → Reports: callbacks with the homeowner's contact, sets, and every
// other outcome, each downloadable as CSV.
export default function TeamReportsTab({ managerId }) {
    const { appointmentSetting } = useOutcomeVocabulary();
    const [report, setReport] = useState('CALLBACK');
    const [rangeId, setRangeId] = useState('all');
    const [search, setSearch] = useState('');
    const range = RANGES.find((option) => option.id === rangeId) || RANGES[0];
    const label = (status) => dayOutcomeLabel(status, { appointmentSetting });
    const reports = [
        { id: 'CALLBACK', label: 'Callbacks', statuses: ['CALLBACK'] },
        { id: 'SOLD', label: appointmentSetting ? 'Sets' : 'Sales', statuses: ['SOLD'] },
        ...REPORT_STATUSES.map((status) => ({ id: status, label: label(status), statuses: [status] })),
        { id: 'ALL', label: 'All outcomes', statuses: [] },
    ];
    const selected = reports.find((option) => option.id === report) || reports[0];
    const followUp = report === 'CALLBACK' || report === 'SOLD';

    const query = useQuery({
        queryKey: ['teamOutcomeReport', managerId, report, rangeId],
        queryFn: async () => {
            const response = await base44.functions.invoke('getTeamOutcomeReport', {
                statuses: selected.statuses,
                from: rangeStart(range),
            });
            if (!response.data?.success || response.data.manager_id !== managerId) throw new Error('This report could not be verified.');
            return response.data;
        },
        enabled: !!managerId,
        staleTime: 60_000,
        retry: false,
    });

    const rows = useMemo(() => {
        const needle = search.trim().toLowerCase();
        const all = query.data?.rows || [];
        if (!needle) return all;
        return all.filter((row) => [fullAddress(row), row.rep_name, row.contact_name, row.phone, row.route_name, row.note]
            .some((value) => String(value || '').toLowerCase().includes(needle)));
    }, [query.data, search]);

    const columns = [
        { id: 'address', label: 'Address', csv: (row) => row.address },
        { id: 'city', label: 'City' },
        { id: 'state', label: 'State' },
        { id: 'zip_code', label: 'ZIP' },
        ...(report === 'ALL' ? [{ id: 'status', label: 'Outcome', csv: (row) => label(row.status) }] : []),
        ...(followUp || report === 'ALL' ? [
            { id: 'contact_name', label: 'Contact' },
            { id: 'phone', label: 'Phone' },
            { id: 'contact_time', label: report === 'SOLD' ? 'Appointment' : report === 'CALLBACK' ? 'Callback time' : 'Callback / appointment', csv: (row) => formatWhen(row.contact_time) },
        ] : []),
        { id: 'rep_name', label: 'Rep' },
        { id: 'decided_at', label: 'Logged', csv: (row) => formatWhen(row.decided_at) },
        { id: 'route_name', label: 'Route' },
        { id: 'visits', label: 'Visits' },
        { id: 'note', label: 'Note' },
    ];

    const download = () => {
        const stamp = new Date().toISOString().slice(0, 10);
        const name = `${selected.label.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${range.id}-${stamp}.csv`;
        downloadReportCsv(name, columns, rows);
    };

    return (
        <section className="space-y-3 rounded-2xl border border-gray-800 bg-[#111] p-3 text-white md:p-5">
            <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                    <h2 className="flex items-center gap-2 text-lg font-bold"><FileText className="h-5 w-5 text-[#39FF4A]" />Reports</h2>
                    <p className="mt-1 text-xs text-gray-400">Every house by its current outcome. Callbacks and {appointmentSetting ? 'sets' : 'sales'} include the homeowner&apos;s contact.</p>
                </div>
                <div className="flex gap-2">
                    <button type="button" onClick={() => query.refetch()} disabled={query.isFetching} aria-label="Refresh report"
                        className="flex min-h-10 items-center rounded-lg border border-gray-700 px-3 hover:bg-white/5 disabled:opacity-50">
                        <RefreshCw className={`h-4 w-4 ${query.isFetching ? 'animate-spin' : ''}`} />
                    </button>
                    <button type="button" onClick={download} disabled={!rows.length || query.isFetching}
                        className="flex min-h-10 items-center gap-1.5 rounded-lg bg-[#2EEB57] px-3 text-xs font-black text-black disabled:opacity-40">
                        <Download className="h-4 w-4" /> Download CSV
                    </button>
                </div>
            </div>

            <div className="flex flex-wrap gap-1.5" role="group" aria-label="Report">
                {reports.map((option) => (
                    <button key={option.id} type="button" onClick={() => setReport(option.id)} aria-pressed={report === option.id}
                        className={`rounded-full border px-3 py-1.5 text-xs font-bold transition-colors ${report === option.id ? 'border-[#39FF4A] bg-[#39FF4A]/15 text-white' : 'border-white/10 text-white/55 hover:text-white'}`}>
                        {option.label}
                    </button>
                ))}
            </div>

            <div className="flex flex-wrap items-center gap-2">
                <select value={rangeId} onChange={(event) => setRangeId(event.target.value)} aria-label="Logged within"
                    className="min-h-10 rounded-lg border border-gray-700 bg-black px-3 text-xs text-white">
                    {RANGES.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
                </select>
                <label className="relative min-w-[200px] flex-1">
                    <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-500" />
                    <input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search address, rep, contact, phone"
                        aria-label="Search the report"
                        className="min-h-10 w-full rounded-lg border border-gray-700 bg-black pl-9 pr-3 text-xs text-white focus:border-[#39FF4A] focus:outline-none" />
                </label>
                <span className="text-xs text-gray-400" role="status">
                    {query.isFetching && !query.data ? 'Building report…' : `${rows.length.toLocaleString()} house${rows.length === 1 ? '' : 's'}`}
                </span>
            </div>

            {query.isError && (
                <p role="alert" className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-200">
                    {query.error?.response?.data?.error || query.error?.message || 'This report could not be loaded.'} Use refresh to retry.
                </p>
            )}
            {query.data?.truncated && (
                <p className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-200">
                    Showing the first 10,000 houses. Choose a shorter date range to see the rest.
                </p>
            )}

            <div className="-mx-3 overflow-x-auto md:mx-0">
                <table className="w-full min-w-[760px] border-separate border-spacing-0 text-xs">
                    <thead>
                        <tr className="text-[10px] font-black uppercase tracking-[0.1em] text-white/40">
                            <th scope="col" className="px-2 py-2 text-left">Address</th>
                            {report === 'ALL' && <th scope="col" className="px-2 py-2 text-left">Outcome</th>}
                            {(followUp || report === 'ALL') && <th scope="col" className="px-2 py-2 text-left">Contact</th>}
                            {(followUp || report === 'ALL') && <th scope="col" className="px-2 py-2 text-left">{report === 'SOLD' ? 'Appointment' : report === 'CALLBACK' ? 'Callback' : 'Follow-up'}</th>}
                            <th scope="col" className="px-2 py-2 text-left">Rep</th>
                            <th scope="col" className="px-2 py-2 text-left">Logged</th>
                            <th scope="col" className="px-2 py-2 text-left">Route</th>
                            <th scope="col" className="px-2 py-2 text-left">Note</th>
                        </tr>
                    </thead>
                    <tbody>
                        {rows.slice(0, 500).map((row) => (
                            <tr key={row.address_hash} className="align-top">
                                <td className="border-t border-white/5 px-2 py-2">
                                    <p className="font-semibold text-white">{row.address || 'Address unavailable'}</p>
                                    <p className="text-white/40">{[row.city, row.state].filter(Boolean).join(', ')} {row.zip_code}</p>
                                </td>
                                {report === 'ALL' && <td className="border-t border-white/5 px-2 py-2 font-bold">{label(row.status)}</td>}
                                {(followUp || report === 'ALL') && (
                                    <td className="border-t border-white/5 px-2 py-2">
                                        <p>{row.contact_name || <span className="text-white/30">No name</span>}</p>
                                        {row.phone
                                            ? <a href={`tel:${row.phone.replace(/[^\d+]/g, '')}`} className="inline-flex items-center gap-1 whitespace-nowrap font-bold text-[#39FF4A]"><Phone className="h-3 w-3" />{row.phone}</a>
                                            : <span className="text-white/30">No phone</span>}
                                    </td>
                                )}
                                {(followUp || report === 'ALL') && <td className="whitespace-nowrap border-t border-white/5 px-2 py-2">{formatWhen(row.contact_time) || <span className="text-white/30">Not set</span>}</td>}
                                <td className="border-t border-white/5 px-2 py-2">{row.rep_name}</td>
                                <td className="whitespace-nowrap border-t border-white/5 px-2 py-2 text-white/60">{formatWhen(row.decided_at)}</td>
                                <td className="border-t border-white/5 px-2 py-2 text-white/60">{row.route_name}</td>
                                <td className="max-w-[260px] border-t border-white/5 px-2 py-2 text-white/60">{row.note}</td>
                            </tr>
                        ))}
                    </tbody>
                </table>
                {!query.isFetching && !query.isError && query.data && !rows.length && (
                    <p className="py-8 text-center text-sm text-gray-500">No houses in this report.</p>
                )}
                {rows.length > 500 && (
                    <p className="py-3 text-center text-xs text-gray-500">Showing 500 of {rows.length.toLocaleString()} here. Download the CSV for all of them.</p>
                )}
            </div>
        </section>
    );
}
