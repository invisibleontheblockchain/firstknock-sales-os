import React, { useMemo, useState } from 'react';
import { CalendarDays, Monitor } from 'lucide-react';
import { useTeamLeaderboard } from '@/lib/useTeamLeaderboard';
import { useOutcomeVocabulary } from '@/lib/workspaceFeatures';
import { dayOutcomeColumns, dayOutcomeLabel, dayRowFromLeaderboard, dayTotals, rankDayRows } from '@/lib/dayBreakdown';

const PERIODS = [
    { id: 'today', label: 'Today' },
    { id: 'week', label: '7 days' },
    { id: 'month', label: '30 days' },
];

const cell = (value) => (value ? value.toLocaleString() : <span className="text-white/20">0</span>);

// Each rep's day as door decisions: knocked, set, no answer, not qualified...
// Read from the team leaderboard, so it matches the leaderboard and the TV.
export default function TeamDayBreakdown({ members, currentUser, onOpenTv }) {
    const [period, setPeriod] = useState('today');
    const { appointmentSetting } = useOutcomeVocabulary();
    const { data: leaderboard = [], isLoading, isError, refetch } = useTeamLeaderboard(currentUser, period);

    const rows = useMemo(() => {
        const memberIds = new Set((members || []).map((member) => member.id));
        return rankDayRows(leaderboard
            .filter((row) => memberIds.has(row.id))
            .map(dayRowFromLeaderboard)
            // A manager who did not knock is not part of the day.
            .filter((row) => row.role !== 'manager' || row.knocks > 0));
    }, [leaderboard, members]);
    const columns = useMemo(() => dayOutcomeColumns(rows), [rows]);
    const totals = useMemo(() => dayTotals(rows), [rows]);
    const label = (status) => dayOutcomeLabel(status, { appointmentSetting });

    return (
        <section className="rounded-xl md:rounded-2xl border border-white/5 bg-gradient-to-b from-[#151515] to-[#0A0A0A] p-3 md:p-5 shadow-2xl">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                    <CalendarDays className="h-4 w-4 text-[#39FF4A]" />
                    <div>
                        <h3 className="text-sm md:text-lg font-black tracking-tight text-white">Day Breakdown</h3>
                        <p className="text-[10px] md:text-sm text-gray-500">Every rep&apos;s doors by outcome</p>
                    </div>
                </div>
                <div className="flex items-center gap-2">
                    <div className="flex gap-1 rounded-lg bg-gray-900 p-1" role="group" aria-label="Breakdown period">
                        {PERIODS.map((option) => (
                            <button
                                key={option.id}
                                type="button"
                                onClick={() => setPeriod(option.id)}
                                aria-pressed={period === option.id}
                                className={`rounded px-2 py-1 text-[10px] font-bold uppercase transition-all ${period === option.id ? 'bg-yellow-500 text-black' : 'text-gray-500 hover:text-white'}`}
                            >
                                {option.label}
                            </button>
                        ))}
                    </div>
                    {onOpenTv && (
                        <button
                            type="button"
                            onClick={onOpenTv}
                            className="flex min-h-9 items-center gap-1.5 rounded-lg border border-[#39FF4A]/30 bg-[#39FF4A]/10 px-3 text-[11px] font-black text-[#39FF4A] hover:bg-[#39FF4A]/15"
                        >
                            <Monitor className="h-3.5 w-3.5" /> TV display
                        </button>
                    )}
                </div>
            </div>

            {isLoading || (!(members || []).length && leaderboard.length > 0) ? (
                <p className="py-6 text-center text-sm text-gray-500" role="status">Loading the day…</p>
            ) : isError && !leaderboard.length ? (
                <div role="alert" className="py-6 text-center text-sm text-gray-400">
                    <p>Couldn&apos;t load the breakdown.</p>
                    <button type="button" onClick={() => refetch()} className="mt-2 font-bold text-yellow-500">Retry</button>
                </div>
            ) : !rows.length ? (
                <p className="py-6 text-center text-sm text-gray-500">No reps on this team yet.</p>
            ) : (
                <div className="-mx-3 overflow-x-auto md:mx-0">
                    <table className="w-full min-w-[640px] border-separate border-spacing-0 text-sm">
                        <caption className="sr-only">Doors by outcome for each rep, {PERIODS.find((option) => option.id === period)?.label}</caption>
                        <thead>
                            <tr className="text-[9px] md:text-[10px] font-black uppercase tracking-[0.1em] text-white/40">
                                <th scope="col" className="sticky left-0 z-10 bg-[#111] px-3 py-2 text-left">Rep</th>
                                <th scope="col" className="px-2 py-2 text-right">Knocked</th>
                                {columns.map((status) => (
                                    <th key={status} scope="col" className={`px-2 py-2 text-right ${status === 'SOLD' ? 'text-[#39FF4A]' : ''}`}>{label(status)}</th>
                                ))}
                            </tr>
                        </thead>
                        <tbody>
                            {rows.map((row) => (
                                <tr key={row.id} className={row.knocks ? 'text-white' : 'text-white/35'}>
                                    <th scope="row" className="sticky left-0 z-10 max-w-[160px] truncate border-t border-white/5 bg-[#0E0E0E] px-3 py-2 text-left font-bold">
                                        <span className="mr-2 inline-block h-2 w-2 rounded-full align-middle" style={{ background: row.color }} />
                                        {row.name}
                                    </th>
                                    <td className="border-t border-white/5 px-2 py-2 text-right font-mono font-black">{cell(row.knocks)}</td>
                                    {columns.map((status) => (
                                        <td key={status} className={`border-t border-white/5 px-2 py-2 text-right font-mono ${status === 'SOLD' ? 'font-black text-[#39FF4A]' : ''}`}>
                                            {cell(row.outcomes[status] || 0)}
                                        </td>
                                    ))}
                                </tr>
                            ))}
                        </tbody>
                        <tfoot>
                            <tr className="text-white">
                                <th scope="row" className="sticky left-0 z-10 border-t border-white/15 bg-[#111] px-3 py-2 text-left text-[10px] font-black uppercase tracking-[0.12em]">Team</th>
                                <td className="border-t border-white/15 px-2 py-2 text-right font-mono font-black">{totals.knocks.toLocaleString()}</td>
                                {columns.map((status) => (
                                    <td key={status} className={`border-t border-white/15 px-2 py-2 text-right font-mono font-black ${status === 'SOLD' ? 'text-[#39FF4A]' : ''}`}>
                                        {(totals.outcomes[status] || 0).toLocaleString()}
                                    </td>
                                ))}
                            </tr>
                        </tfoot>
                    </table>
                </div>
            )}
        </section>
    );
}
