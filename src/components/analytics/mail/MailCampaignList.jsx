import React, { useState } from 'react';
import { format } from 'date-fns';
import { ChevronDown, ChevronRight, Loader2 } from 'lucide-react';
import { getMailCampaign, mailErrorMessage } from '@/api/newMoverMail';
import { MAIL_PIECE_STATUS_LABELS, formatCents } from '../../../../base44/shared/newMoverMail.js';
import { card, ModeBadge, quietButton } from '@/components/analytics/mail/mailUi';

const STATUS = {
    building: { label: 'Not finished', tone: 'text-gray-400 border-white/10 bg-white/[0.04]' },
    awaiting_payment: { label: 'Awaiting payment', tone: 'text-yellow-300 border-yellow-400/30 bg-yellow-400/10' },
    ready: { label: 'Ready to send', tone: 'text-sky-300 border-sky-400/30 bg-sky-400/10' },
    sending: { label: 'Sending', tone: 'text-sky-300 border-sky-400/30 bg-sky-400/10' },
    sent: { label: 'Sent', tone: 'text-green-300 border-green-500/30 bg-green-500/10' },
    cancelled: { label: 'Cancelled', tone: 'text-gray-500 border-white/10 bg-white/[0.03]' },
};
const ACTION = { awaiting_payment: 'Pay', ready: 'Send', sending: 'Resume sending', building: 'Open' };
const SOURCE = { area: 'Drawn area', pull: 'Precision pull', routes: 'Saved routes' };

function Tile({ label, value, tone = 'text-white' }) {
    return (
        <div className="rounded-lg border border-white/[0.06] bg-white/[0.02] px-3 py-2">
            <p className="text-[10px] font-bold uppercase tracking-wide text-gray-500">{label}</p>
            <p className={`text-lg font-black ${tone}`}>{Number(value || 0).toLocaleString()}</p>
        </div>
    );
}

function CampaignDetail({ campaignId }) {
    const [state, setState] = useState({ loading: true, data: null, error: '' });
    React.useEffect(() => {
        let cancelled = false;
        getMailCampaign(campaignId)
            .then((data) => { if (!cancelled) setState({ loading: false, data, error: '' }); })
            .catch((failure) => { if (!cancelled) setState({ loading: false, data: null, error: mailErrorMessage(failure) }); });
        return () => { cancelled = true; };
    }, [campaignId]);

    if (state.loading) return <p className="flex items-center gap-2 px-3 py-3 text-xs text-gray-400"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading tracking…</p>;
    if (state.error) return <p role="alert" className="px-3 py-3 text-xs text-red-300">{state.error}</p>;
    const { summary, problems, expected_delivery: expected, campaign } = state.data;
    return (
        <div className="space-y-3 px-3 pb-3">
            <div className="grid grid-cols-2 gap-2 md:grid-cols-6">
                <Tile label="Sent to print" value={summary.accepted} />
                <Tile label="In transit" value={summary.in_transit} />
                <Tile label="Delivered" value={summary.delivered} tone="text-green-300" />
                <Tile label="Returned" value={summary.returned} tone={summary.returned ? 'text-yellow-300' : 'text-white'} />
                <Tile label="Not mailed" value={summary.not_mailed} tone={summary.not_mailed ? 'text-yellow-300' : 'text-white'} />
                <Tile label="Waiting" value={summary.pending + summary.needs_review} />
            </div>
            <p className="text-[11px] text-gray-400">
                {expected ? `Expected in mailboxes ${expected.first === expected.last ? format(new Date(`${expected.first}T12:00:00`), 'MMM d') : `${format(new Date(`${expected.first}T12:00:00`), 'MMM d')} to ${format(new Date(`${expected.last}T12:00:00`), 'MMM d')}`}. ` : ''}
                {campaign.lob_mode === 'test' ? 'Test mode cards are never printed, so they do not move past "sent to print". ' : 'Delivery scans arrive from USPS as each card moves. '}
                {campaign.promo_code ? `Promo code on the card: ${campaign.promo_code}. ` : ''}
                {campaign.refunded_cents > 0 ? `${formatCents(campaign.refunded_cents)} refunded for cards that could not be mailed.` : ''}
            </p>
            {problems.length > 0 && (
                <details>
                    <summary className="cursor-pointer text-xs font-bold text-yellow-200">{problems.length.toLocaleString()} {problems.length === 1 ? 'card needs' : 'cards need'} a look</summary>
                    <ul className="mt-1 max-h-48 space-y-1 overflow-y-auto text-[11px] text-gray-300">
                        {problems.map((problem, index) => (
                            <li key={`${problem.address}-${index}`}>
                                <span className="text-white">{problem.address}</span> · {MAIL_PIECE_STATUS_LABELS[problem.status] || problem.status}{problem.message ? ` · ${problem.message}` : ''}
                            </li>
                        ))}
                    </ul>
                </details>
            )}
        </div>
    );
}

// Every mailing this workspace has started, newest first, with tracking for
// the ones that went out and a way back into the ones that did not finish.
export default function MailCampaignList({ campaigns = [], onOpen }) {
    const [openId, setOpenId] = useState('');
    if (campaigns.length === 0) return null;
    return (
        <section className={card} aria-labelledby="mail-campaigns">
            <h3 id="mail-campaigns" className="mb-2 text-sm font-black text-white">Your mailings</h3>
            <ul className="divide-y divide-white/[0.04]">
                {campaigns.map((campaign) => {
                    const status = STATUS[campaign.status] || STATUS.building;
                    const expanded = openId === campaign.id;
                    const trackable = ['sending', 'sent'].includes(campaign.status);
                    // A sent mailing with a refund still owed is opened to settle it.
                    const action = ACTION[campaign.status] || (campaign.status === 'sent' && campaign.last_error ? 'Settle refund' : '');
                    return (
                        <li key={campaign.id}>
                            <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 py-2.5">
                                <button
                                    type="button"
                                    disabled={!trackable}
                                    aria-expanded={trackable ? expanded : undefined}
                                    onClick={() => setOpenId(expanded ? '' : campaign.id)}
                                    className="flex min-w-0 basis-full items-center gap-2 text-left disabled:cursor-default md:flex-1 md:basis-auto"
                                >
                                    {trackable ? (expanded ? <ChevronDown className="h-4 w-4 shrink-0 text-gray-500" /> : <ChevronRight className="h-4 w-4 shrink-0 text-gray-500" />) : <span className="w-4 shrink-0" />}
                                    <span className="min-w-0">
                                        <span className="block truncate text-sm font-bold text-white">{campaign.name}</span>
                                        <span className="block text-[11px] text-gray-500">
                                            {campaign.created_date ? format(new Date(campaign.created_date), 'MMM d, yyyy') : ''} · {campaign.size} · {SOURCE[campaign.audience?.source] || 'Audience'}
                                        </span>
                                    </span>
                                </button>
                                <ModeBadge mode={campaign.lob_mode === 'test' ? 'test' : null} />
                                <span className={`rounded-md border px-2 py-0.5 text-[10px] font-black uppercase tracking-wide ${status.tone}`}>{status.label}</span>
                                <span className="ml-auto w-28 text-right text-xs font-bold text-white md:ml-0">
                                    {Number(campaign.status === 'sent' ? campaign.submitted_count : campaign.piece_count).toLocaleString()} cards
                                    {campaign.amount_cents > 0 && <span className="block text-[11px] font-normal text-gray-500">{formatCents(campaign.amount_cents - (campaign.refunded_cents || 0))}</span>}
                                </span>
                                <span className={`justify-end md:flex md:w-36 ${action ? 'flex' : 'hidden'}`}>
                                    {action && (
                                        <button type="button" className={quietButton} onClick={() => onOpen(campaign)}>{action}</button>
                                    )}
                                </span>
                            </div>
                            {expanded && trackable && <CampaignDetail campaignId={campaign.id} />}
                        </li>
                    );
                })}
            </ul>
        </section>
    );
}
