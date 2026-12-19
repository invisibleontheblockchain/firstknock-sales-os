import React from 'react';

// Shared look for the postcard screens, matching the rest of Direct Mail.

export const card = 'rounded-xl border border-white/[0.06] bg-[#111113] p-4 md:p-5';

export const chip = (active) => `min-h-9 rounded-lg px-3 text-xs font-bold transition-colors ${active
    ? 'bg-white text-black shadow-lg shadow-white/10'
    : 'border border-white/[0.07] bg-white/[0.03] text-gray-300 hover:text-white hover:bg-white/[0.06]'}`;

// `fieldBase` leaves the width to the caller; `fieldClass` fills its container.
export const fieldBase = 'h-9 rounded-lg border border-white/[0.07] bg-black/40 px-2.5 text-xs text-white placeholder:text-gray-500 focus:border-white/20 focus:outline-none';
export const fieldClass = `${fieldBase} w-full`;

export const primaryButton = 'flex min-h-10 items-center justify-center gap-2 rounded-lg bg-yellow-400 px-4 text-xs font-black text-black hover:bg-yellow-300 disabled:cursor-not-allowed disabled:opacity-40';

export const quietButton = 'flex min-h-9 items-center justify-center gap-1.5 rounded-lg border border-white/[0.07] bg-white/[0.03] px-3 text-xs font-bold text-gray-300 hover:bg-white/[0.06] hover:text-white disabled:cursor-not-allowed disabled:opacity-40';

export function StepTitle({ number, title, detail = '' }) {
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

export function ModeBadge({ mode }) {
    if (mode === 'live') return <span className="rounded-md border border-green-500/30 bg-green-500/10 px-2 py-0.5 text-[10px] font-black uppercase tracking-wide text-green-300">Live</span>;
    if (mode === 'test') return <span className="rounded-md border border-yellow-400/30 bg-yellow-400/10 px-2 py-0.5 text-[10px] font-black uppercase tracking-wide text-yellow-300">Test mode</span>;
    return null;
}

export function Field({ label, hint = '', children }) {
    return (
        <label className="block">
            <span className="mb-1 block text-[11px] font-bold text-gray-300">{label}</span>
            {children}
            {hint && <span className="mt-1 block text-[10px] text-gray-500">{hint}</span>}
        </label>
    );
}
