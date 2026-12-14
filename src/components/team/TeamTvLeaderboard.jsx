import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Maximize2, Minimize2, X } from 'lucide-react';
import { useTeamLeaderboard } from '@/lib/useTeamLeaderboard';
import { useOutcomeVocabulary } from '@/lib/workspaceFeatures';
import {
    BOARD_COLUMNS, SET_GOAL_CONTACTS_PER_SET, boardHasHours, boardStats, contactSetRate, dayRowFromLeaderboard, dayTotals,
    hoursLabel, meetsSetGoal, rankDayRows, totalHoursMs,
} from '@/lib/dayBreakdown';

const REFRESH_MS = 30_000;
// Past this the screen says so, rather than showing old numbers as live.
const STALE_MS = 2 * 60_000;
const RANK_STYLES = ['bg-[#FFD700] text-black', 'bg-gray-300 text-black', 'bg-[#CD7F32] text-black'];
// A long roster lists only the reps who have knocked; the rest are named below.
const MAX_ROWS_WITH_IDLE = 12;
// Share of the screen height the rep rows may use.
const ROWS_VH = 59;
// Out today: has knocked a door or been on the clock.
const isOut = (row) => row.knocks > 0 || row.hoursMs > 0;
const percent = (rate) => (rate === null ? '\u2014' : `${Math.round(rate)}%`);

// Today's stats for every rep, sized for a TV across the room. It refreshes on
// its own every 30 seconds and needs no clicks once it is open.
//
// The columns are the ones the team reads its day by: hours on the clock,
// doors, why each door did not set, contacts, leads set, and the share of
// contacts that set against the one-in-three goal.
export default function TeamTvLeaderboard({ members, currentUser, onClose }) {
    const rootRef = useRef(null);
    const [now, setNow] = useState(() => Date.now());
    const [fullscreen, setFullscreen] = useState(false);
    const { appointmentSetting } = useOutcomeVocabulary();
    const { data: leaderboard = [], dataUpdatedAt, isLoading, isError } = useTeamLeaderboard(currentUser, 'today', { refetchInterval: REFRESH_MS });

    useEffect(() => {
        const timer = setInterval(() => setNow(Date.now()), 1000);
        return () => clearInterval(timer);
    }, []);

    useEffect(() => {
        const onKey = (event) => { if (event.key === 'Escape' && !document.fullscreenElement) onClose(); };
        const onFullscreen = () => setFullscreen(!!document.fullscreenElement);
        window.addEventListener('keydown', onKey);
        document.addEventListener('fullscreenchange', onFullscreen);
        return () => {
            window.removeEventListener('keydown', onKey);
            document.removeEventListener('fullscreenchange', onFullscreen);
        };
    }, [onClose]);

    const toggleFullscreen = () => {
        if (document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
        else rootRef.current?.requestFullscreen?.().catch(() => {});
    };

    const rows = useMemo(() => {
        const memberIds = new Set((members || []).map((member) => member.id));
        return rankDayRows(leaderboard
            .filter((row) => memberIds.has(row.id))
            .map(dayRowFromLeaderboard)
            .filter((row) => row.role !== 'manager' || row.knocks > 0)
            .map((row) => ({ ...row, stats: boardStats(row) })));
    }, [leaderboard, members]);
    const team = useMemo(() => boardStats(dayTotals(rows)), [rows]);
    const showHours = boardHasHours(rows);
    const teamHoursMs = totalHoursMs(rows);
    const idleRows = rows.filter((row) => !isOut(row));
    // Before anyone is out (first thing in the morning) every rep is listed.
    const shownRows = rows.length > MAX_ROWS_WITH_IDLE && idleRows.length < rows.length ? rows.filter(isOut) : rows;
    // The stats can arrive before the team roster does; that is still loading,
    // not an empty team.
    const waitingForRoster = !(members || []).length && leaderboard.length > 0;
    const hiddenIdle = shownRows.length < rows.length ? idleRows : [];
    // Rows shrink with the roster so the whole team, and its totals, fit on one screen.
    const rowVh = ROWS_VH / Math.max(shownRows.length + 1 + (hiddenIdle.length ? 1 : 0), 8);
    const winLabel = appointmentSetting ? 'Leads Set' : 'Sales';
    const rateLabel = `${appointmentSetting ? 'Set' : 'Close'} %`;
    const age = dataUpdatedAt ? now - dataUpdatedAt : 0;
    const stale = !!dataUpdatedAt && age > STALE_MS;
    const outCount = rows.filter(isOut).length;
    // A dash in Hours needs explaining only when someone knocking has one.
    const unclocked = showHours && shownRows.some((row) => row.knocks > 0 && !Number.isFinite(row.hoursMs));
    const onClockNow = showHours && shownRows.some((row) => row.onClock);
    const clock = new Date(now);
    // Sized from the row count, so a long roster shrinks instead of pushing the
    // team totals off the bottom of the screen.
    const rowFont = `clamp(10px, min(1.7vw, ${(rowVh * 0.44).toFixed(2)}vh), 40px)`;
    const cellPad = { paddingTop: `${(rowVh * 0.12).toFixed(2)}vh`, paddingBottom: `${(rowVh * 0.12).toFixed(2)}vh` };

    return (
        <div ref={rootRef} className="fixed inset-0 z-[5000] flex flex-col overflow-hidden bg-black text-white" role="dialog" aria-modal="true" aria-label="Team leaderboard TV display">
            <header className="flex items-center justify-between gap-4 border-b border-white/10 px-[2.5vw] py-[1.6vh]">
                <div className="min-w-0">
                    <p className="text-[clamp(12px,1.1vw,22px)] font-black uppercase tracking-[0.25em] text-[#39FF4A]">Today&apos;s Leaderboard</p>
                    <p className="text-[clamp(14px,1.3vw,26px)] font-semibold text-white/60">
                        {clock.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' })}
                        {outCount > 0 && <span className="text-white/40"> · {outCount} out today</span>}
                    </p>
                </div>
                <div className="flex items-center gap-[1.2vw]">
                    <div className="text-right">
                        <p className="font-mono text-[clamp(22px,2.6vw,56px)] font-black leading-none tabular-nums">
                            {clock.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}
                        </p>
                        <p className={`mt-1 text-[clamp(10px,0.9vw,18px)] font-bold ${stale || isError ? 'text-amber-300' : 'text-white/40'}`} role="status">
                            {!dataUpdatedAt ? 'Loading…'
                                : stale || isError ? `Reconnecting · last update ${age < 60_000 ? `${Math.max(0, Math.round(age / 1000))}s` : `${Math.round(age / 60_000)} min`} ago`
                                    : `Live · updated ${Math.max(0, Math.round(age / 1000))}s ago`}
                        </p>
                    </div>
                    <button type="button" onClick={toggleFullscreen} aria-label={fullscreen ? 'Exit full screen' : 'Full screen'}
                        className="rounded-xl border border-white/15 p-3 text-white/70 hover:bg-white/10">
                        {fullscreen ? <Minimize2 className="h-5 w-5" /> : <Maximize2 className="h-5 w-5" />}
                    </button>
                    <button type="button" onClick={onClose} aria-label="Close TV display"
                        className="rounded-xl border border-white/15 p-3 text-white/70 hover:bg-white/10">
                        <X className="h-5 w-5" />
                    </button>
                </div>
            </header>

            <div className="grid grid-cols-4 gap-[1.2vw] px-[2.5vw] py-[2vh]">
                {[
                    { label: 'Doors', value: team.doors },
                    { label: 'Contacts', value: team.contacts },
                    { label: winLabel, value: team.sets, accent: true },
                    { label: rateLabel, value: percent(contactSetRate(team)), note: `Goal ${Math.round(100 / SET_GOAL_CONTACTS_PER_SET)}%`, good: meetsSetGoal(team) },
                ].map((stat) => (
                    <div key={stat.label} className={`rounded-2xl border px-[1.4vw] py-[1.4vh] ${stat.accent ? 'border-[#39FF4A]/40 bg-[#39FF4A]/10' : 'border-white/10 bg-white/[0.04]'}`}>
                        <p className="flex items-baseline justify-between gap-2 text-[clamp(11px,1vw,20px)] font-black uppercase tracking-[0.18em] text-white/50">
                            {stat.label}
                            {stat.note && <span className="tracking-normal text-white/35">{stat.note}</span>}
                        </p>
                        <p className={`font-mono text-[clamp(28px,3.6vw,80px)] font-black leading-tight tabular-nums ${stat.accent || stat.good ? 'text-[#39FF4A]' : ''}`}>{stat.value.toLocaleString()}</p>
                    </div>
                ))}
            </div>

            <div className="min-h-0 flex-1 overflow-x-auto overflow-y-hidden px-[2.5vw] pb-[2vh]">
                {(isLoading || waitingForRoster) && !rows.length ? (
                    <p className="pt-[10vh] text-center text-[2vw] text-white/40">Loading today&apos;s stats…</p>
                ) : !rows.length ? (
                    <p className="pt-[10vh] text-center text-[2vw] text-white/40">No reps on this team yet.</p>
                ) : (
                    <table className="w-full min-w-[680px] border-separate border-spacing-y-[0.6vh] leading-[1.3]">
                        <thead>
                            <tr className="align-bottom text-[clamp(10px,0.95vw,20px)] font-black uppercase leading-tight tracking-[0.12em] text-white/40">
                                <th scope="col" className="w-[4vw] text-left">#</th>
                                <th scope="col" className="text-left">Canvasser</th>
                                <th scope="col" className="w-[9vw] text-right">Hours</th>
                                <th scope="col" className="w-[7vw] text-right">Doors</th>
                                {BOARD_COLUMNS.map((column) => <th key={column.id} scope="col" className="w-[8.5vw] text-right">{column.label}</th>)}
                                <th scope="col" className="w-[8.5vw] text-right">Contacts</th>
                                <th scope="col" className="w-[8vw] text-right text-[#39FF4A]">{winLabel}</th>
                                <th scope="col" className="w-[7.5vw] pr-[1vw] text-right">{rateLabel}</th>
                            </tr>
                        </thead>
                        <tbody style={{ fontSize: rowFont }}>
                            {shownRows.map((row, index) => (
                                <tr key={row.id} className={`bg-white/[0.04] ${isOut(row) ? '' : 'opacity-35'}`}>
                                    <td className="rounded-l-xl pl-[0.8vw]" style={cellPad}>
                                        <span className={`inline-flex h-[1.6em] w-[1.6em] items-center justify-center rounded-full text-[0.8em] font-black ${row.knocks && RANK_STYLES[index] ? RANK_STYLES[index] : 'bg-white/10 text-white/60'}`}>
                                            {index + 1}
                                        </span>
                                    </td>
                                    <th scope="row" className="max-w-0 truncate text-left font-black">
                                        <span className="mr-[0.6vw] inline-block h-[0.55em] w-[0.55em] rounded-full align-middle" style={{ background: row.color }} />
                                        {row.name}
                                    </th>
                                    <td className="whitespace-nowrap text-right font-mono tabular-nums text-white/75">
                                        {row.onClock && <span className="mr-[0.4vw] inline-block h-[0.45em] w-[0.45em] rounded-full bg-[#39FF4A] align-middle" aria-label="On the clock now" />}
                                        {hoursLabel(row.hoursMs)}
                                    </td>
                                    <td className="text-right font-mono font-bold tabular-nums">{row.stats.doors}</td>
                                    {BOARD_COLUMNS.map((column) => (
                                        <td key={column.id} className="text-right font-mono tabular-nums text-white/75">{row.stats[column.id]}</td>
                                    ))}
                                    <td className="text-right font-mono font-bold tabular-nums">{row.stats.contacts}</td>
                                    <td className="text-right font-mono text-[1.25em] font-black tabular-nums text-[#39FF4A]">{row.stats.sets}</td>
                                    <td className={`rounded-r-xl pr-[1vw] text-right font-mono font-bold tabular-nums ${meetsSetGoal(row.stats) ? 'text-[#39FF4A]' : 'text-white/60'}`}>
                                        {percent(contactSetRate(row.stats))}
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                        <tfoot style={{ fontSize: rowFont }}>
                            <tr className="bg-white/[0.10] font-black">
                                <td className="rounded-l-xl" style={cellPad} />
                                <th scope="row" className="text-left uppercase tracking-[0.12em] text-white/70">Team</th>
                                <td className="whitespace-nowrap text-right font-mono tabular-nums">{hoursLabel(teamHoursMs)}</td>
                                <td className="text-right font-mono tabular-nums">{team.doors}</td>
                                {BOARD_COLUMNS.map((column) => <td key={column.id} className="text-right font-mono tabular-nums">{team[column.id]}</td>)}
                                <td className="text-right font-mono tabular-nums">{team.contacts}</td>
                                <td className="text-right font-mono text-[1.25em] tabular-nums text-[#39FF4A]">{team.sets}</td>
                                <td className={`rounded-r-xl pr-[1vw] text-right font-mono tabular-nums ${meetsSetGoal(team) ? 'text-[#39FF4A]' : ''}`}>{percent(contactSetRate(team))}</td>
                            </tr>
                        </tfoot>
                    </table>
                )}
                {hiddenIdle.length > 0 && (
                    <p className="mt-[1vh] truncate text-[clamp(11px,1vw,20px)] text-white/35">
                        Not out yet ({hiddenIdle.length}): {hiddenIdle.map((row) => row.name).join(', ')}
                    </p>
                )}
                {rows.length > 0 && (
                    <p className="mt-[0.8vh] truncate text-[clamp(10px,0.85vw,17px)] text-white/30">
                        Contacts = {winLabel.toLowerCase()} + not interested + not qualified + go back · {rateLabel} = {winLabel.toLowerCase()} ÷ contacts
                        {onClockNow && <> · <span className="inline-block h-[0.55em] w-[0.55em] rounded-full bg-[#39FF4A] align-middle" /> on the clock now</>}
                        {unclocked && ' · — in Hours = not clocked in today'}
                    </p>
                )}
            </div>
        </div>
    );
}
