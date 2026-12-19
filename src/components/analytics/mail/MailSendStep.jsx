import React, { useEffect, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, CreditCard, Loader2, Send, X } from 'lucide-react';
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
import {
    addMailRecipients,
    cancelMailCampaign,
    confirmMailPayment,
    createMailCampaign,
    finalizeMailRecipients,
    mailErrorMessage,
    sendMailChunk,
    startMailCheckout,
} from '@/api/newMoverMail';
import { addRecipientsInChunks, mailCheckoutReturnUrls, sendCampaignInChunks } from '@/lib/mailCampaignFlow';
import { formatCents } from '../../../../base44/shared/newMoverMail.js';
import PostcardPreview from '@/components/analytics/mail/PostcardPreview';
import { card, Field, fieldClass, ModeBadge, primaryButton, quietButton, StepTitle } from '@/components/analytics/mail/mailUi';

function ProgressBar({ done, total }) {
    const percent = total ? Math.min(100, Math.round((done / total) * 100)) : 0;
    return (
        <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-white/[0.06]" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
            <div className="h-full rounded-full bg-yellow-400 transition-all" style={{ width: `${percent}%` }} />
        </div>
    );
}

// Review, pay and send. The server enforces the order (list final -> paid ->
// submitted once); this screen walks the manager through it and can pick a
// mailing back up at any point.
//
//   new mailing:      audience + design given, no campaign yet
//   resumed mailing:  campaign given (after Checkout, or from the list)
export default function MailSendStep({ capability, audience, design, campaign: initialCampaign = null, paymentReturn = null, onCampaign, onFinished }) {
    const [campaign, setCampaign] = useState(initialCampaign);
    const [name, setName] = useState('');
    const [phase, setPhase] = useState('idle');
    const [progress, setProgress] = useState({ done: 0, total: 0 });
    const [sendTotals, setSendTotals] = useState({ submitted: 0, failed: 0, skipped: 0 });
    const [result, setResult] = useState(null);
    const [notice, setNotice] = useState('');
    const [error, setError] = useState('');
    const [confirmOpen, setConfirmOpen] = useState(false);
    const [confirmResumeOpen, setConfirmResumeOpen] = useState(false);
    const cancelRef = useRef(false);
    const startedRef = useRef(false);

    const lobMode = campaign?.lob_mode || capability?.lob_mode || null;
    const testMode = lobMode === 'test';
    const size = campaign?.size || design?.size || '6x9';
    const pricePerCard = campaign?.price_per_card_cents || capability?.prices?.[size] || 0;
    const count = campaign?.piece_count || audience?.count || 0;
    const total = campaign?.amount_cents || pricePerCard * count;
    const paymentRequired = campaign ? campaign.payment_required : capability?.payment_required === true;
    const busy = ['building', 'redirecting', 'sending', 'confirming', 'cancelling'].includes(phase);

    const keep = (next) => {
        if (!next) return;
        setCampaign(next);
        onCampaign?.(next);
    };

    const fail = (failure) => {
        setError(mailErrorMessage(failure));
        setPhase('idle');
    };

    const sendAll = async (target) => {
        setPhase('sending');
        setError('');
        setNotice('');
        cancelRef.current = false;
        setSendTotals({ submitted: 0, failed: 0, skipped: 0 });
        const outcome = await sendCampaignInChunks({
            sendChunk: () => sendMailChunk(target.id),
            onProgress: (update) => {
                setSendTotals({ submitted: update.submitted, failed: update.failed, skipped: update.skipped });
                if (update.campaign) keep(update.campaign);
            },
            shouldContinue: () => !cancelRef.current,
        });
        if (outcome.campaign) keep(outcome.campaign);
        if (outcome.error) { fail(outcome.error); return; }
        if (outcome.done) {
            setResult(outcome);
            setPhase('done');
            return;
        }
        setNotice(outcome.stalled
            ? 'Lob is slow to accept cards right now. Nothing is lost: choose Resume sending in a few minutes.'
            : 'Paused. Cards already sent stay sent; choose Resume sending to finish.');
        setPhase('idle');
    };

    const pay = async (target) => {
        setPhase('redirecting');
        setError('');
        try {
            const response = await startMailCheckout(target.id, mailCheckoutReturnUrls(window.location, target.id));
            keep(response.campaign);
            if (response.paid) { await sendAll(response.campaign); return; }
            if (!response.url) throw new Error('Checkout did not open. Try again.');
            window.location.assign(response.url);
        } catch (failure) {
            fail(failure);
        }
    };

    const createAndContinue = async () => {
        setConfirmOpen(false);
        setPhase('building');
        setError('');
        setNotice('');
        cancelRef.current = false;
        setProgress({ done: 0, total: audience.recipients.length });
        try {
            const created = (await createMailCampaign({
                name: name.trim(),
                design_id: design.id,
                audience: audience.audience,
                recipient_mode: audience.recipientMode,
            })).campaign;
            keep(created);
            const added = await addRecipientsInChunks({
                recipients: audience.recipients,
                addChunk: (chunk) => addMailRecipients(created.id, chunk),
                onProgress: setProgress,
                shouldContinue: () => !cancelRef.current,
            });
            if (added.error) throw added.error;
            if (added.stopped) {
                await cancelMailCampaign(created.id).then((response) => keep(response.campaign)).catch(() => {});
                setNotice('Stopped. The mailing was cancelled and nothing was sent.');
                setPhase('idle');
                return;
            }
            const priced = (await finalizeMailRecipients(created.id)).campaign;
            keep(priced);
            if (priced.status === 'awaiting_payment') await pay(priced);
            else await sendAll(priced);
        } catch (failure) {
            fail(failure);
        }
    };

    const confirmPayment = async () => {
        setPhase('confirming');
        setError('');
        try {
            const response = await confirmMailPayment(campaign.id);
            keep(response.campaign);
            if (response.paid) await sendAll(response.campaign);
            else {
                setNotice('The payment has not come through yet. If you finished Checkout, give it a moment and check again.');
                setPhase('idle');
            }
        } catch (failure) {
            fail(failure);
        }
    };

    const cancel = async () => {
        setPhase('cancelling');
        setError('');
        try {
            keep((await cancelMailCampaign(campaign.id)).campaign);
            setNotice('Mailing cancelled. Nothing was sent or charged.');
            setPhase('idle');
        } catch (failure) {
            fail(failure);
        }
    };

    // Back from Stripe: confirm the payment with the server and carry on.
    // Opening a sent mailing that still owes a refund settles it (the server
    // recounts what could not be mailed and refunds only what is outstanding).
    useEffect(() => {
        if (startedRef.current || !initialCampaign) return;
        startedRef.current = true;
        if (initialCampaign.status === 'sent' && initialCampaign.last_error) {
            sendMailChunk(initialCampaign.id).then((response) => keep(response.campaign)).catch((failure) => setError(mailErrorMessage(failure)));
            return;
        }
        if (!paymentReturn) return;
        if (paymentReturn === 'success') confirmPayment();
        else setNotice('Checkout was closed before paying. The mailing is saved; pay when you are ready or cancel it.');
        // Runs once for the mailing this screen was opened on.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    const status = campaign?.status || 'new';
    const finished = status === 'sent' || phase === 'done';

    return (
        <section className={card} aria-labelledby="mail-send">
            <div className="flex items-start justify-between gap-3">
                {initialCampaign
                    ? <h3 id="mail-send" className="mb-3 text-sm font-black text-white">{campaign?.name || 'Mailing'}</h3>
                    : <StepTitle number={3} title={<span id="mail-send">{campaign ? campaign.name : 'Review and send'}</span>} />}
                <ModeBadge mode={lobMode} />
            </div>

            <div className="grid grid-cols-1 gap-4 md:grid-cols-[minmax(0,2fr),minmax(0,3fr)]">
                <div>
                    {design?.design && <PostcardPreview design={design.design} side="front" />}
                    {!design?.design && campaign?.headline && (
                        <p className="rounded-lg border border-white/[0.06] bg-white/[0.02] p-3 text-xs text-gray-300">&ldquo;{campaign.headline}&rdquo;</p>
                    )}
                </div>
                <div>
                    <dl className="grid grid-cols-2 gap-x-4 gap-y-3 text-xs">
                        <div>
                            <dt className="text-[10px] font-bold uppercase tracking-wide text-gray-500">Postcards</dt>
                            <dd className="text-xl font-black text-white">{count.toLocaleString()}</dd>
                        </div>
                        <div>
                            <dt className="text-[10px] font-bold uppercase tracking-wide text-gray-500">{size} card, all-in</dt>
                            <dd className="text-xl font-black text-white">{formatCents(pricePerCard)} <span className="text-xs font-bold text-gray-400">each</span></dd>
                        </div>
                        <div>
                            <dt className="text-[10px] font-bold uppercase tracking-wide text-gray-500">{paymentRequired ? 'Total' : 'Value'}</dt>
                            <dd className="text-xl font-black text-white">{formatCents(total)}</dd>
                        </div>
                        <div>
                            <dt className="text-[10px] font-bold uppercase tracking-wide text-gray-500">Payment</dt>
                            <dd className="pt-1 text-sm font-bold text-white">
                                {!paymentRequired ? 'Not charged in the app' : campaign?.payment_status === 'paid' ? 'Paid' : 'Card, before sending'}
                            </dd>
                        </div>
                    </dl>

                    {testMode && (
                        <p className="mt-3 flex items-start gap-2 rounded-lg border border-yellow-400/20 bg-yellow-400/[0.05] p-2.5 text-[11px] text-yellow-200">
                            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                            Lob is in test mode: cards are created in Lob&rsquo;s test environment and nothing is printed or mailed.
                            {paymentRequired ? ' Stripe is in test mode too, so use a test card.' : ' No payment is taken.'}
                        </p>
                    )}

                    {!campaign && (
                        <div className="mt-4">
                            <Field label="Name this mailing" hint="Only you see this.">
                                <input className={fieldClass} value={name} maxLength={80} onChange={(event) => setName(event.target.value)} placeholder="Mesilla Park new movers, December" />
                            </Field>
                            <p className="mt-3 text-[11px] leading-relaxed text-gray-400">
                                Every card covers the address list, printing, first-class postage and delivery tracking.
                                A home you have already mailed is never mailed again, and any card that cannot be mailed is refunded.
                            </p>
                            <button type="button" className={`${primaryButton} mt-3 w-full`} disabled={busy || !count || !design?.approved} onClick={() => setConfirmOpen(true)}>
                                {paymentRequired ? <CreditCard className="h-4 w-4" /> : <Send className="h-4 w-4" />}
                                {paymentRequired ? `Continue to payment · ${formatCents(total)}` : `Send ${count.toLocaleString()} postcards`}
                            </button>
                            {!design?.approved && <p className="mt-2 text-[11px] text-yellow-300">Approve a print proof of the card first.</p>}
                        </div>
                    )}

                    {campaign && !finished && !busy && (
                        <div className="mt-4 flex flex-wrap gap-2">
                            {status === 'awaiting_payment' && (
                                <>
                                    <button type="button" className={primaryButton} onClick={() => pay(campaign)}><CreditCard className="h-4 w-4" /> Pay {formatCents(total)}</button>
                                    <button type="button" className={quietButton} onClick={confirmPayment}>I already paid</button>
                                </>
                            )}
                            {status === 'sending' && (
                                <button type="button" className={primaryButton} onClick={() => sendAll(campaign)}><Send className="h-4 w-4" /> Resume sending</button>
                            )}
                            {status === 'ready' && (
                                // Nothing has gone to print yet, so starting from here asks first.
                                <button type="button" className={primaryButton} onClick={() => (testMode ? sendAll(campaign) : setConfirmResumeOpen(true))}>
                                    <Send className="h-4 w-4" /> Send {count.toLocaleString()} postcards
                                </button>
                            )}
                            {(status === 'building' || status === 'awaiting_payment' || (status === 'ready' && campaign.payment_status !== 'paid')) && (
                                <button type="button" className={quietButton} onClick={cancel}>Cancel mailing</button>
                            )}
                            {status === 'building' && <p className="w-full text-[11px] text-yellow-300">This mailing&rsquo;s list was not finished. Cancel it and start a new one.</p>}
                            {status === 'cancelled' && <p className="text-xs text-gray-400">This mailing was cancelled.</p>}
                        </div>
                    )}

                    {phase === 'building' && (
                        <div className="mt-4" role="status" aria-live="polite">
                            <div className="flex items-center justify-between text-xs text-gray-300">
                                <span className="flex items-center gap-2"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Checking addresses… {progress.done.toLocaleString()} of {progress.total.toLocaleString()}</span>
                                <button type="button" onClick={() => { cancelRef.current = true; }} className="flex items-center gap-1 text-gray-400 hover:text-white"><X className="h-3.5 w-3.5" /> Stop</button>
                            </div>
                            <ProgressBar done={progress.done} total={progress.total} />
                        </div>
                    )}
                    {(phase === 'redirecting' || phase === 'confirming' || phase === 'cancelling') && (
                        <p className="mt-4 flex items-center gap-2 text-xs text-gray-300" role="status">
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            {phase === 'redirecting' ? 'Opening secure checkout…' : phase === 'confirming' ? 'Confirming your payment…' : 'Cancelling…'}
                        </p>
                    )}
                    {phase === 'sending' && (
                        <div className="mt-4" role="status" aria-live="polite">
                            <div className="flex items-center justify-between text-xs text-gray-300">
                                <span className="flex items-center gap-2">
                                    <Loader2 className="h-3.5 w-3.5 animate-spin" /> Sending to print… {(sendTotals.submitted + sendTotals.failed + sendTotals.skipped).toLocaleString()} of {count.toLocaleString()}
                                </span>
                                <button type="button" onClick={() => { cancelRef.current = true; }} className="flex items-center gap-1 text-gray-400 hover:text-white"><X className="h-3.5 w-3.5" /> Pause</button>
                            </div>
                            <ProgressBar done={sendTotals.submitted + sendTotals.failed + sendTotals.skipped} total={count} />
                            <p className="mt-1.5 text-[11px] text-gray-500">Keep this tab open until it finishes. If it closes, come back and choose Resume sending.</p>
                        </div>
                    )}

                    {finished && campaign && (
                        <div className="mt-4 rounded-lg border border-green-500/20 bg-green-500/[0.05] p-3" role="status">
                            <p className="flex items-center gap-2 text-sm font-black text-white">
                                <CheckCircle2 className="h-4 w-4 text-green-400" />
                                {Number(campaign.submitted_count || 0).toLocaleString()} {campaign.submitted_count === 1 ? 'postcard' : 'postcards'} {testMode ? 'created in Lob\u2019s test environment (not printed)' : 'sent to print'}
                            </p>
                            {campaign.not_mailed_count > 0 && (
                                <p className="mt-1 text-xs text-gray-300">
                                    {campaign.not_mailed_count.toLocaleString()} could not be mailed
                                    {campaign.refunded_cents > 0 ? ` and ${formatCents(campaign.refunded_cents)} was refunded to your card.` : '.'}
                                </p>
                            )}
                            {campaign.needs_review_count > 0 && (
                                <p className="mt-1 text-xs text-yellow-300">{campaign.needs_review_count.toLocaleString()} could not be confirmed with Lob and need a look before they are sent again.</p>
                            )}
                            {campaign.last_error && <p className="mt-1 text-xs text-yellow-300">{campaign.last_error}</p>}
                            {campaign.promo_code && <p className="mt-1 text-[11px] text-gray-400">Promo code for this mailing: <span className="font-bold text-white">{campaign.promo_code}</span></p>}
                            {onFinished && <button type="button" className={`${quietButton} mt-3`} onClick={onFinished}>See all mailings</button>}
                        </div>
                    )}

                    {notice && <p className="mt-3 text-xs text-yellow-300" role="status">{notice}</p>}
                    {error && <p role="alert" className="mt-3 text-xs text-red-300">{error}</p>}
                </div>
            </div>

            <AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
                <AlertDialogContent className="border-white/10 bg-[#111113] text-white">
                    <AlertDialogHeader>
                        <AlertDialogTitle>Mail {count.toLocaleString()} postcards?</AlertDialogTitle>
                        <AlertDialogDescription className="text-gray-400">
                            {testMode
                                ? 'Lob is in test mode, so nothing is printed or mailed.'
                                : paymentRequired
                                    ? `You will pay ${formatCents(total)} on the next screen. Once paid, the cards go to print and cannot be recalled.`
                                    : 'These go to print right away and cannot be recalled.'}
                            {' '}Homes are checked one more time, so the final count can be slightly lower.
                        </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                        <AlertDialogCancel className="border-white/10 bg-transparent text-white hover:bg-white/10 hover:text-white">Not yet</AlertDialogCancel>
                        <AlertDialogAction onClick={createAndContinue} className="bg-yellow-400 text-black hover:bg-yellow-300">
                            {paymentRequired ? 'Continue to payment' : 'Send postcards'}
                        </AlertDialogAction>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>

            <AlertDialog open={confirmResumeOpen} onOpenChange={setConfirmResumeOpen}>
                <AlertDialogContent className="border-white/10 bg-[#111113] text-white">
                    <AlertDialogHeader>
                        <AlertDialogTitle>Send {count.toLocaleString()} postcards to print?</AlertDialogTitle>
                        <AlertDialogDescription className="text-gray-400">
                            {campaign?.payment_status === 'paid' ? 'This mailing is paid for. ' : ''}
                            Once sent, the cards are printed and mailed and cannot be recalled.
                        </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                        <AlertDialogCancel className="border-white/10 bg-transparent text-white hover:bg-white/10 hover:text-white">Not yet</AlertDialogCancel>
                        <AlertDialogAction onClick={() => { setConfirmResumeOpen(false); sendAll(campaign); }} className="bg-yellow-400 text-black hover:bg-yellow-300">Send postcards</AlertDialogAction>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>
        </section>
    );
}
