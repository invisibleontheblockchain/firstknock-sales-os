import React, { useMemo } from 'react';
import { X, TrendingUp, DoorOpen, Trophy, Clock, Flame, DollarSign, Target, Phone, Award, Zap, CalendarCheck } from 'lucide-react';
import { startOfDay, subDays, isToday } from 'date-fns';
import { filterKnockActivityLogs } from '@/lib/interactionLogs';
import { WORKSPACE_FEATURE, useOutcomeVocabulary, useWorkspaceFeature } from '@/lib/workspaceFeatures';
import { DAY_OUTCOMES, dayOutcomeLabel } from '@/lib/dayBreakdown';
import { OUTCOME_COLORS } from '@/components/logic/outcomeStatus';

const SALES_STATUSES = ['SOLD', 'QUALIFIED'];
const CONTACT_EXCLUDE = ['NO_ANSWER', 'ELIGIBLE'];

export default function RepAnalytics({ logs, routeProperties, activeRoute, onClose, loading = false, loadFailed = false, onRetry }) {
    const { appointmentSetting, wins } = useOutcomeVocabulary();
    const showBreakdown = useWorkspaceFeature(WORKSPACE_FEATURE.DAILY_BREAKDOWN);
    const stats = useMemo(() => {
        const activityLogs = filterKnockActivityLogs(logs);
        if (!activityLogs.length) return null;
        const today = startOfDay(new Date());

        const todayLogs = activityLogs.filter(l => isToday(new Date(l.created_date)));
        const countStatus = (arr, statuses) => arr.filter(l => statuses.includes(l.parsed_status)).length;
        const contacts = todayLogs.filter(l => !CONTACT_EXCLUDE.includes(l.parsed_status)).length;

        const knocks = todayLogs.length;
        // A set is the SOLD outcome alone; Qualified is not an appointment.
        const sales = countStatus(todayLogs, appointmentSetting ? ['SOLD'] : SALES_STATUSES);
        const outcomes = Object.fromEntries(DAY_OUTCOMES.map((status) => [status, countStatus(todayLogs, [status])]));
        const callbacks = countStatus(todayLogs, ['CALLBACK']);
        const noAnswer = countStatus(todayLogs, ['NO_ANSWER']);
        const hardNo = countStatus(todayLogs, ['HARD_NO']);
        const revenue = todayLogs.reduce((s, l) => s + (l.sale_amount || 0), 0);
        const contactRate = knocks > 0 ? Math.round((contacts / knocks) * 100) : 0;
        const convRate = knocks > 0 ? ((sales / knocks) * 100).toFixed(1) : '0.0';

        // Streak
        let streak = 0;
        for (let i = 0; i < 365; i++) {
            const day = subDays(today, i);
            if (activityLogs.some(l => startOfDay(new Date(l.created_date)).getTime() === day.getTime())) streak++;
            else break;
        }

        // Route progress
        const routeTotal = Math.max(
            routeProperties?.length || 0,
            activeRoute?.property_hashes?.length || 0,
            activeRoute?.metrics?.house_count || activeRoute?.houseCount || 0
        );
        const totalProps = routeTotal;
        const doneProps = routeProperties?.filter(p => p.effective_status !== 'ELIGIBLE').length || 0;

        // Hourly breakdown for today
        const hourly = [];
        const nowHour = new Date().getHours();
        for (let h = 8; h <= Math.max(nowHour, 20); h++) {
            const hLogs = todayLogs.filter(l => new Date(l.created_date).getHours() === h);
            hourly.push({ hour: h, count: hLogs.length });
        }
        const maxHourly = Math.max(...hourly.map(h => h.count), 1);

        return { knocks, sales, callbacks, noAnswer, hardNo, contacts, revenue, contactRate, convRate, streak, totalProps, doneProps, hourly, maxHourly, outcomes };
    }, [logs, routeProperties, activeRoute, appointmentSetting]);

    if (loading || loadFailed) {
        return (
            <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/90 p-6 text-center" onClick={onClose}>
                <div className="max-w-sm rounded-2xl border border-gray-800 bg-[#111] p-8" onClick={event => event.stopPropagation()}>
                    <p className="text-sm text-gray-300" role="status">{loadFailed ? 'Performance data could not be loaded.' : 'Loading your performance…'}</p>
                    {loadFailed && <button onClick={onRetry} className="mt-4 rounded-lg bg-[#2EEB57] px-4 py-2 font-bold text-black">Try Again</button>}
                    <button onClick={onClose} className="mt-4 block w-full text-sm font-bold text-yellow-500">Close</button>
                </div>
            </div>
        );
    }

    if (!stats) {
        return (
            <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center" onClick={onClose}>
                <div className="bg-[#111] rounded-2xl p-8 text-center border border-gray-800" onClick={e => e.stopPropagation()}>
                    <p className="text-gray-500">No data yet. Start knocking!</p>
                    <button onClick={onClose} className="mt-4 text-yellow-500 font-bold text-sm">Close</button>
                </div>
            </div>
        );
    }

    const fmt = (v) => v >= 1000 ? `$${(v / 1000).toFixed(1)}k` : `$${v.toLocaleString()}`;

    return (
        <div className="fixed inset-0 z-50 bg-black/95 backdrop-blur-md flex flex-col pt-[env(safe-area-inset-top)]" onClick={onClose}>
            <div className="flex-1 overflow-y-auto" onClick={e => e.stopPropagation()}>
                {/* Header */}
                <div className="sticky top-0 bg-black/95 backdrop-blur px-4 py-3 flex items-center justify-between border-b border-white/5 z-20">
                    <div className="flex items-center gap-3">
                        <div className="w-9 h-9 rounded-xl bg-gradient-to-br from-yellow-500/20 to-orange-500/20 flex items-center justify-center border border-yellow-500/20">
                            <TrendingUp className="w-4 h-4 text-yellow-500" />
                        </div>
                        <div>
                            <h2 className="font-bold text-base text-white tracking-tight">Today's Performance</h2>
                            <p className="text-[9px] text-gray-500 font-medium uppercase tracking-wider">Daily Stats · {new Date().toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric' })}</p>
                        </div>
                    </div>
                    <button onClick={onClose} className="w-10 h-10 rounded-full bg-[#2EEB57] flex items-center justify-center active:scale-90 transition-all shadow-[0_4px_16px_rgba(46,235,87,0.3)] hover:bg-[#39FF4A]">
                        <X className="w-5 h-5 text-black font-bold" />
                    </button>
                </div>

                <div className="p-4 space-y-4">
                    {/* Revenue Hero — Today (sets, for an appointment-setting team) */}
                    {appointmentSetting ? (
                        <div className="rounded-2xl border border-green-500/20 bg-gradient-to-br from-green-500/[0.08] to-transparent p-4">
                            <div className="flex items-center justify-between mb-1">
                                <span className="text-[10px] font-bold uppercase tracking-wider text-green-400">Today's Sets</span>
                                <CalendarCheck className="w-4 h-4 text-green-400" />
                            </div>
                            <div className="text-3xl font-black text-white tracking-tight">{stats.sales}</div>
                            <p className="text-[10px] text-gray-500 mt-1">appointment{stats.sales !== 1 ? 's' : ''} set from {stats.knocks} door{stats.knocks !== 1 ? 's' : ''} today</p>
                        </div>
                    ) : (
                    <div className="rounded-2xl border border-green-500/20 bg-gradient-to-br from-green-500/[0.08] to-transparent p-4">
                        <div className="flex items-center justify-between mb-1">
                            <span className="text-[10px] font-bold uppercase tracking-wider text-green-400">Today's Revenue</span>
                            <DollarSign className="w-4 h-4 text-green-400" />
                        </div>
                        <div className="text-3xl font-black text-white tracking-tight">{fmt(stats.revenue)}</div>
                        <p className="text-[10px] text-gray-500 mt-1">{stats.sales} deal{stats.sales !== 1 ? 's' : ''} closed today</p>
                    </div>
                    )}

                    {/* Today's breakdown: every door by outcome */}
                    {showBreakdown && (
                        <div className="rounded-2xl border border-white/[0.06] bg-[#111113] p-4">
                            <div className="mb-2 flex items-baseline justify-between">
                                <p className="text-[10px] font-bold text-gray-500 uppercase tracking-wider">Today's Breakdown</p>
                                <p className="text-sm font-black text-white">{stats.knocks} knocked</p>
                            </div>
                            <ul className="divide-y divide-white/[0.05]">
                                {DAY_OUTCOMES.filter((status) => status !== 'QUALIFIED' || stats.outcomes.QUALIFIED > 0).map((status) => (
                                    <li key={status} className="flex items-center justify-between py-1.5">
                                        <span className="flex items-center gap-2 text-xs text-gray-300">
                                            <span className="h-2 w-2 rounded-full" style={{ background: OUTCOME_COLORS[status] || '#6b7280' }} />
                                            {dayOutcomeLabel(status, { appointmentSetting })}
                                        </span>
                                        <span className={`font-mono text-sm font-black ${stats.outcomes[status] ? 'text-white' : 'text-white/25'}`}>{stats.outcomes[status]}</span>
                                    </li>
                                ))}
                            </ul>
                        </div>
                    )}

                    {/* Streak */}
                    {stats.streak > 0 && (
                        <div className="bg-gradient-to-r from-orange-600/15 to-yellow-600/10 border border-orange-500/20 rounded-2xl p-3 flex items-center gap-3">
                            <div className="w-9 h-9 rounded-full bg-orange-500/20 flex items-center justify-center shrink-0">
                                <Flame className="w-4 h-4 text-orange-500" />
                            </div>
                            <div>
                                <p className="text-lg font-black text-orange-400">{stats.streak} Day Streak 🔥</p>
                                <p className="text-[9px] text-gray-500">Keep the momentum going</p>
                            </div>
                        </div>
                    )}

                    {/* Main KPIs */}
                    <div className="grid grid-cols-4 gap-2">
                        <KpiCard icon={DoorOpen} label="Knocks" value={stats.knocks} accent="#3b82f6" />
                        <KpiCard icon={Trophy} label={wins} value={stats.sales} accent="#22c55e" />
                        <KpiCard icon={Clock} label="Callbacks" value={stats.callbacks} accent="#f59e0b" />
                        <KpiCard icon={Target} label="No Answer" value={stats.noAnswer} accent="#6b7280" />
                    </div>

                    {/* Rates */}
                    <div className="grid grid-cols-3 gap-2">
                        <KpiCard icon={Phone} label="Contacts" value={stats.contacts} accent="#06b6d4" />
                        <KpiCard icon={Zap} label="Contact %" value={`${stats.contactRate}%`} accent="#f59e0b" />
                        <KpiCard icon={TrendingUp} label="Conv %" value={`${stats.convRate}%`} accent="#22c55e" />
                    </div>

                    {/* Hourly Activity */}
                    <div className="rounded-2xl border border-white/[0.06] bg-[#111113] p-4">
                        <p className="text-[10px] font-bold text-gray-500 uppercase tracking-wider mb-3">Hourly Activity</p>
                        <div className="flex items-end gap-1 h-16">
                            {stats.hourly.map((h, i) => (
                                <div key={i} className="flex-1 flex flex-col items-center gap-0.5">
                                    <div className="w-full rounded-t bg-yellow-500/80 min-h-[2px]"
                                        style={{ height: `${(h.count / stats.maxHourly) * 56}px`, borderRadius: '3px 3px 0 0' }} />
                                    <span className="text-[7px] text-gray-600 font-bold">{h.hour > 12 ? h.hour - 12 : h.hour}{h.hour >= 12 ? 'p' : 'a'}</span>
                                </div>
                            ))}
                        </div>
                    </div>

                    {/* Today's Funnel */}
                    <div className="rounded-2xl border border-white/[0.06] bg-[#111113] p-4 space-y-2.5">
                        <p className="text-[10px] font-bold text-gray-500 uppercase tracking-wider mb-1">Today's Funnel</p>
                        <FunnelBar label="Knocks" value={stats.knocks} max={stats.knocks} color="#ffffff" />
                        <FunnelBar label="Contacts" value={stats.contacts} max={stats.knocks} color="#06b6d4" />
                        <FunnelBar label="Callbacks" value={stats.callbacks} max={stats.knocks} color="#f59e0b" />
                        <FunnelBar label={wins} value={stats.sales} max={stats.knocks} color="#22c55e" />
                    </div>

                    {/* Route Progress */}
                    {stats.totalProps > 0 && (
                        <div className="rounded-2xl border border-white/[0.06] bg-[#111113] p-4">
                            <div className="flex justify-between items-center mb-2">
                                <span className="text-xs text-gray-400">Route Progress</span>
                                <span className="text-sm font-black text-white">{stats.doneProps}/{stats.totalProps}</span>
                            </div>
                            <div className="h-3 bg-white/[0.04] rounded-full overflow-hidden">
                                <div className="h-full bg-gradient-to-r from-yellow-500 to-green-500 rounded-full transition-all"
                                    style={{ width: `${(stats.doneProps / stats.totalProps) * 100}%` }} />
                            </div>
                        </div>
                    )}

                    {/* Footer */}
                    <div className="text-center py-3">
                        <Award className="w-5 h-5 text-yellow-500/30 mx-auto mb-1" />
                        <p className="text-[9px] text-gray-600">For detailed analytics & commission tracking, check the Analytics tab</p>
                    </div>
                </div>
            </div>
        </div>
    );
}

function KpiCard({ icon: Icon, label, value, accent }) {
    return (
        <div className="rounded-xl border border-white/[0.06] bg-[#111113] p-2.5 text-center">
            <div className="w-6 h-6 rounded-lg mx-auto mb-1.5 flex items-center justify-center" style={{ background: `${accent}15` }}>
                <Icon className="w-3 h-3" style={{ color: accent }} />
            </div>
            <div className="text-base font-black text-white leading-none">{value}</div>
            <p className="text-[8px] text-gray-500 mt-1 font-semibold uppercase tracking-wide">{label}</p>
        </div>
    );
}

function FunnelBar({ label, value, max, color }) {
    const pct = max > 0 ? (value / max) * 100 : 0;
    return (
        <div>
            <div className="flex items-baseline justify-between mb-1">
                <span className="text-xs font-semibold text-gray-300">{label}</span>
                <span className="text-sm font-black text-white">{value}</span>
            </div>
            <div className="h-2 rounded-full bg-white/[0.04] overflow-hidden">
                <div className="h-full rounded-full transition-all duration-700"
                    style={{ width: `${Math.max(pct, 2)}%`, background: `linear-gradient(90deg, ${color}60, ${color})` }} />
            </div>
        </div>
    );
}
