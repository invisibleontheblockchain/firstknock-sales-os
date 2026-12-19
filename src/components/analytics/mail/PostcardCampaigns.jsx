import React, { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, ArrowLeft, ArrowRight, Loader2, MailPlus, Paintbrush } from 'lucide-react';
import { getMailCampaign, getMailCapability, getStudioState, listMailCampaigns, mailErrorMessage } from '@/api/newMoverMail';
import { readMailCheckoutReturn } from '@/lib/mailCampaignFlow';
import { formatCents } from '../../../../base44/shared/newMoverMail.js';
import MailAudienceStep from '@/components/analytics/mail/MailAudienceStep';
import MailCampaignList from '@/components/analytics/mail/MailCampaignList';
import MailSendStep from '@/components/analytics/mail/MailSendStep';
import PostcardDesigner from '@/components/analytics/mail/PostcardDesigner';
import { card, chip, primaryButton, quietButton } from '@/components/analytics/mail/mailUi';

const STEPS = [
    { id: 1, label: 'Audience' },
    { id: 2, label: 'Postcard' },
    { id: 3, label: 'Review and send', short: 'Send' },
];

function clearCheckoutReturn() {
    if (typeof window === 'undefined') return;
    const url = new URL(window.location.href);
    url.searchParams.delete('mail_campaign');
    url.searchParams.delete('mail_payment');
    window.history.replaceState(window.history.state, '', url.toString());
}

// New Mover Mail: pick who gets a postcard, design it by chatting, approve a
// proof, pay per card and send. This component only holds where the manager
// is in that flow; the functions behind it enforce the order.
export default function PostcardCampaigns({ routes = [], user }) {
    const queryClient = useQueryClient();
    const [view, setView] = useState('home');
    const [step, setStep] = useState(1);
    const [audience, setAudience] = useState(null);
    const [designId, setDesignId] = useState('');
    const [designStatus, setDesignStatus] = useState({ design: null, dirty: false });
    const [resume, setResume] = useState(null);
    const [returnError, setReturnError] = useState('');

    const { data: capability, isLoading: capabilityLoading } = useQuery({
        queryKey: ['newMoverMail', 'capability', user?.id],
        queryFn: getMailCapability,
        enabled: !!user?.id,
        staleTime: 60_000,
    });
    const { data: studio, isLoading: studioLoading, error: studioError } = useQuery({
        queryKey: ['newMoverMail', 'studio', user?.id],
        queryFn: getStudioState,
        enabled: !!user?.id && capability?.allowed === true,
        staleTime: 30_000,
    });
    const { data: campaignData } = useQuery({
        queryKey: ['newMoverMail', 'campaigns', user?.id],
        queryFn: listMailCampaigns,
        enabled: !!user?.id && capability?.allowed === true,
        staleTime: 15_000,
    });
    const campaigns = campaignData?.campaigns || [];
    const refreshCampaigns = () => queryClient.invalidateQueries({ queryKey: ['newMoverMail', 'campaigns'] });
    const refreshStudio = () => queryClient.invalidateQueries({ queryKey: ['newMoverMail', 'studio'] });
    const setBrandKit = (brandKit) => queryClient.setQueryData(['newMoverMail', 'studio', user?.id], (current) => (current ? { ...current, brand_kit: brandKit } : current));

    // Back from Stripe Checkout: reopen the mailing that was being paid for.
    useEffect(() => {
        if (typeof window === 'undefined') return;
        const back = readMailCheckoutReturn(window.location.search);
        if (!back) return;
        clearCheckoutReturn();
        getMailCampaign(back.campaignId)
            .then((response) => {
                setResume({ campaign: response.campaign, paymentReturn: back.result });
                setView('resume');
            })
            .catch((failure) => setReturnError(mailErrorMessage(failure)));
    }, []);

    if (capabilityLoading) {
        return <p className={`${card} flex items-center gap-2 text-xs text-gray-400`}><Loader2 className="h-4 w-4 animate-spin" /> Loading postcards…</p>;
    }
    if (!capability?.configured) {
        return (
            <div className={`${card} flex items-start gap-3`} role="status">
                <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-yellow-300" />
                <div>
                    <h3 className="text-sm font-black text-white">Connect Lob to mail postcards</h3>
                    <p className="mt-1 text-xs text-gray-400">
                        Add your Lob secret key as <code className="rounded bg-white/10 px-1 text-gray-200">LOB_API_KEY</code> in the Base44 secrets, then reopen this tab.
                    </p>
                </div>
            </div>
        );
    }

    const size = designStatus.design?.size || '6x9';
    const designReady = designStatus.design?.approved === true && !designStatus.dirty;
    const audienceReady = !!audience && audience.count > 0;
    const canOpen = (target) => target === 1 || target === 2 || (audienceReady && designReady);
    const goHome = () => { setView('home'); setResume(null); refreshCampaigns(); refreshStudio(); };
    const startNew = (firstStep) => {
        setAudience(null);
        setStep(firstStep);
        setView('new');
    };

    const setupNotes = [
        capability.homes_ready === false && 'The property database is not connected, so only saved routes can be mailed.',
        capability.payments_ready === false && 'Stripe is not connected, so mailings cannot be paid for yet.',
        studio?.proof_ready === false && 'Add a Lob test key (LOB_TEST_API_KEY) so print proofs can be made.',
    ].filter(Boolean);

    return (
        <div className="space-y-3">
            {view === 'home' && (
                <>
                    <section className={`${card} flex flex-col gap-3 md:flex-row md:items-center md:justify-between`}>
                        <div>
                            <h3 className="text-sm font-black text-white">New Mover Mail</h3>
                            <p className="mt-0.5 max-w-2xl text-xs text-gray-400">
                                Pick the homes, design a postcard by describing it, approve a proof, and FirstKnock prints and mails one to every home.
                                {capability.prices ? ` ${formatCents(capability.prices['4x6'])} per 4x6 card, ${formatCents(capability.prices['6x9'])} per 6x9, all-in.` : ''}
                            </p>
                        </div>
                        <div className="flex shrink-0 flex-wrap gap-2">
                            <button type="button" className={quietButton} onClick={() => startNew(2)}><Paintbrush className="h-3.5 w-3.5" /> Design a card</button>
                            <button type="button" className={primaryButton} onClick={() => startNew(1)}><MailPlus className="h-4 w-4" /> New mailing</button>
                        </div>
                    </section>
                    {setupNotes.length > 0 && (
                        <ul className={`${card} space-y-1.5`}>
                            {setupNotes.map((note) => (
                                <li key={note} className="flex items-start gap-2 text-xs text-yellow-300"><AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" /> {note}</li>
                            ))}
                        </ul>
                    )}
                    {returnError && <p role="alert" className={`${card} text-xs text-red-300`}>{returnError}</p>}
                    <MailCampaignList campaigns={campaigns} onOpen={(campaign) => { setResume({ campaign, paymentReturn: null }); setView('resume'); }} />
                    {campaigns.length === 0 && (
                        <p className={`${card} text-center text-xs text-gray-500`}>No mailings yet. Start with New mailing.</p>
                    )}
                </>
            )}

            {view === 'resume' && resume && (
                <>
                    <button type="button" className={quietButton} onClick={goHome}><ArrowLeft className="h-3.5 w-3.5" /> All mailings</button>
                    <MailSendStep
                        key={resume.campaign.id}
                        capability={capability}
                        campaign={resume.campaign}
                        paymentReturn={resume.paymentReturn}
                        onCampaign={refreshCampaigns}
                        onFinished={goHome}
                    />
                </>
            )}

            {view === 'new' && (
                <>
                    <div className="flex flex-wrap items-center gap-2">
                        <button type="button" className={quietButton} onClick={goHome}><ArrowLeft className="h-3.5 w-3.5" /> All mailings</button>
                        <ol className="ml-auto flex flex-wrap gap-1.5" aria-label="Steps">
                            {STEPS.map((entry) => (
                                <li key={entry.id}>
                                    <button
                                        type="button"
                                        aria-current={step === entry.id ? 'step' : undefined}
                                        disabled={!canOpen(entry.id)}
                                        onClick={() => setStep(entry.id)}
                                        className={`${chip(step === entry.id)} disabled:cursor-not-allowed disabled:opacity-40`}
                                    >
                                        {entry.id}. <span className={entry.short ? 'hidden sm:inline' : ''}>{entry.label}</span>
                                        {entry.short && <span className="sm:hidden">{entry.short}</span>}
                                    </button>
                                </li>
                            ))}
                        </ol>
                    </div>

                    {/* Steps stay mounted so a drawn area and an open card survive moving between them. */}
                    <div className={step === 1 ? '' : 'hidden'}>
                        <MailAudienceStep user={user} routes={routes} capability={capability} size={size} value={audience} onChange={setAudience} />
                    </div>
                    <div className={step === 2 ? '' : 'hidden'}>
                        {studioLoading && <p className={`${card} flex items-center gap-2 text-xs text-gray-400`}><Loader2 className="h-4 w-4 animate-spin" /> Opening the studio…</p>}
                        {studioError && <p role="alert" className={`${card} text-xs text-red-300`}>{mailErrorMessage(studioError)}</p>}
                        {studio && (
                            <PostcardDesigner
                                studio={studio}
                                prices={capability.prices}
                                designId={designId}
                                onDesignId={(id) => { setDesignId(id); if (!id) setDesignStatus({ design: null, dirty: false }); }}
                                onBrandKit={setBrandKit}
                                onDesignsChanged={refreshStudio}
                                onStatus={setDesignStatus}
                            />
                        )}
                    </div>
                    {step === 3 && audienceReady && designReady && (
                        <MailSendStep
                            capability={capability}
                            audience={audience}
                            design={designStatus.design}
                            onCampaign={refreshCampaigns}
                            onFinished={goHome}
                        />
                    )}

                    {step < 3 && (
                        <div className={`${card} flex flex-wrap items-center justify-between gap-3`}>
                            <p className="text-xs text-gray-400" aria-live="polite">
                                {step === 1 && (audienceReady ? `${audience.count.toLocaleString()} homes selected.` : 'Count the homes to continue.')}
                                {step === 2 && (designReady
                                    ? (audienceReady ? 'Card approved. Review the mailing next.' : 'Card approved. Choose an audience to mail it.')
                                    : designStatus.dirty ? 'Save your edits, then approve a proof to continue.' : 'Approve a print proof of the card to continue.')}
                            </p>
                            <div className="flex gap-2">
                                {step === 2 && <button type="button" className={quietButton} onClick={() => setStep(1)}><ArrowLeft className="h-3.5 w-3.5" /> Audience</button>}
                                <button
                                    type="button"
                                    className={primaryButton}
                                    disabled={step === 1 ? !audienceReady : !canOpen(3)}
                                    onClick={() => setStep(step + 1)}
                                >
                                    {step === 1 ? 'Design the postcard' : 'Review and send'} <ArrowRight className="h-4 w-4" />
                                </button>
                            </div>
                        </div>
                    )}
                </>
            )}
        </div>
    );
}
