import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, BadgeCheck, CheckCircle2, ExternalLink, FileCheck2, Loader2, Palette, Plus, Send, Sparkles, Undo2 } from 'lucide-react';
import {
    approveDesign,
    chatWithDesigner,
    createDesign,
    editDesign,
    getDesign,
    mailErrorMessage,
    proofDesign,
    undoDesign,
} from '@/api/newMoverMail';
import { brandOperationFromKit, draftFromDesign, operationsFromDraft } from '@/lib/postcardEdits';
import {
    POSTCARD_BODY_FONTS,
    POSTCARD_FRONT_LAYOUTS,
    POSTCARD_HEADING_FONTS,
    POSTCARD_LIMITS,
    POSTCARD_OFFER_STYLES,
    POSTCARD_SIZES,
    applyPostcardOperations,
    validatePostcardDesign,
} from '../../../../base44/shared/postcardDesign.js';
import { formatCents } from '../../../../base44/shared/newMoverMail.js';
import BrandKitForm from '@/components/analytics/mail/BrandKitForm';
import PostcardPreview from '@/components/analytics/mail/PostcardPreview';
import { card, chip, Field, fieldBase, fieldClass, primaryButton, quietButton, StepTitle } from '@/components/analytics/mail/mailUi';

const LAYOUT_LABELS = { hero_photo: 'Photo or color, offer on the right', bold_offer: 'One big offer', split_photo: 'Words left, photo right' };
const OFFER_LABELS = { burst: 'Burst', ribbon: 'Ribbon', coupon: 'Coupon', none: 'No offer block' };

function brandKitReady(kit) {
    return !!kit && !!(kit.business_name || kit.logo_asset_id) && !!(kit.phone || kit.website) && kit.return_address_ready === true;
}

// The chat-style designer. The left side is a conversation with the AI
// designer plus a plain form for direct edits; the right side is the card
// itself, rendered from the same HTML Lob prints. Both ways of editing produce
// the same operations, and the print-spec validator runs on every change.
export default function PostcardDesigner({ studio, prices = {}, designId, onDesignId, onBrandKit, onDesignsChanged, onStatus }) {
    const brandKit = studio?.brand_kit || null;
    const designs = studio?.designs || [];
    const assets = brandKit?.assets || [];
    const [record, setRecord] = useState(null);
    const [draft, setDraft] = useState(null);
    const [loadingDesign, setLoadingDesign] = useState(false);
    const [busy, setBusy] = useState('');
    const [error, setError] = useState('');
    const [message, setMessage] = useState('');
    const [side, setSide] = useState('front');
    const [guides, setGuides] = useState(false);
    const [showBrand, setShowBrand] = useState(() => !brandKitReady(brandKit));
    const [newName, setNewName] = useState('');
    const [newSize, setNewSize] = useState('6x9');
    const [proofNonce, setProofNonce] = useState(0);
    const threadRef = useRef(null);

    const accept = (design) => {
        setRecord(design);
        setDraft(draftFromDesign(design.design));
    };

    useEffect(() => {
        let cancelled = false;
        if (!designId) { setRecord(null); setDraft(null); return undefined; }
        if (record?.id === designId) return undefined;
        setLoadingDesign(true);
        setError('');
        getDesign(designId)
            .then((response) => { if (!cancelled) accept(response.design); })
            .catch((failure) => { if (!cancelled) setError(mailErrorMessage(failure)); })
            .finally(() => { if (!cancelled) setLoadingDesign(false); });
        return () => { cancelled = true; };
        // Reload only when a different design is chosen.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [designId]);

    useEffect(() => {
        const node = threadRef.current;
        if (node) node.scrollTop = node.scrollHeight;
    }, [record?.messages?.length, busy]);

    const pendingOperations = useMemo(() => (record && draft ? operationsFromDraft(record.design, draft) : []), [record, draft]);
    // What is on screen: the saved card with any unsaved typed edits applied.
    const shown = useMemo(() => {
        if (!record) return null;
        return pendingOperations.length ? applyPostcardOperations(record.design, pendingOperations, { assets }).design : record.design;
    }, [record, pendingOperations, assets]);
    const validation = useMemo(() => (shown ? validatePostcardDesign(shown) : null), [shown]);
    const dirty = pendingOperations.length > 0;
    const hasProof = !!record?.proof && !dirty;

    // The mailing flow needs to know which card is open and whether it is safe to mail as saved.
    useEffect(() => {
        onStatus?.({ design: record, dirty });
        // Reported when the saved card or its unsaved state changes, not on every render.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [record, dirty]);
    const limits = shown ? POSTCARD_LIMITS.bySize[shown.size] : null;

    const run = async (label, action) => {
        setBusy(label);
        setError('');
        try {
            return await action();
        } catch (failure) {
            setError(mailErrorMessage(failure));
            return null;
        } finally {
            setBusy('');
        }
    };

    const saveEdits = async () => {
        if (!record || !dirty) return record;
        const response = await editDesign(record.id, pendingOperations);
        accept(response.design);
        onDesignsChanged?.();
        return response.design;
    };

    const start = () => run('create', async () => {
        const response = await createDesign({ name: newName.trim() || 'New mover postcard', size: newSize });
        accept(response.design);
        onDesignId(response.design.id);
        onDesignsChanged?.();
        setNewName('');
    });

    const send = (text) => {
        const content = String(text ?? message).trim();
        if (!content || !record || busy) return;
        setMessage('');
        // Show the manager's words straight away; the server's copy replaces them.
        setRecord((current) => ({ ...current, messages: [...(current.messages || []), { role: 'user', content, at: new Date().toISOString() }] }));
        run('chat', async () => {
            await saveEdits();
            const response = await chatWithDesigner(record.id, content);
            accept(response.design);
            onDesignsChanged?.();
        }).then((result) => {
            if (result === null) getDesign(record.id).then((response) => accept(response.design)).catch(() => {});
        });
    };

    const applyBrand = () => {
        const operation = brandOperationFromKit(brandKit || {});
        if (!operation || !record) return;
        run('brand', async () => {
            await saveEdits();
            const response = await editDesign(record.id, [operation]);
            accept(response.design);
        });
    };

    const proof = () => run('proof', async () => {
        const saved = await saveEdits();
        const response = await proofDesign(saved.id);
        accept(response.design);
        setProofNonce((value) => value + 1);
    });

    const approve = () => run('approve', async () => {
        const response = await approveDesign(record.id);
        accept(response.design);
        onDesignsChanged?.();
    });

    const setField = (key, value) => setDraft((current) => ({ ...current, [key]: value }));
    const photos = assets.filter((asset) => asset.kind === 'photo');
    const logos = assets.filter((asset) => asset.kind === 'logo');

    return (
        <div className="space-y-3">
            <section className={card} aria-labelledby="mail-brand">
                <div className="flex items-start justify-between gap-3">
                    <StepTitle number={1} title={<span id="mail-brand">Your brand</span>} detail="Saved once and reused on every card." />
                    <button type="button" className={quietButton} aria-expanded={showBrand} onClick={() => setShowBrand((current) => !current)}>
                        <Palette className="h-3.5 w-3.5" /> {showBrand ? 'Hide' : brandKitReady(brandKit) ? 'Edit brand' : 'Set up brand'}
                    </button>
                </div>
                {!showBrand && !brandKitReady(brandKit) && (
                    <p className="flex items-center gap-2 text-xs text-yellow-300"><AlertTriangle className="h-3.5 w-3.5" /> Add your business name, a phone or website, and a return address before making a proof.</p>
                )}
                {!showBrand && brandKitReady(brandKit) && (
                    <p className="text-xs text-gray-400">{brandKit.business_name || 'Logo'} · {brandKit.phone || brandKit.website} · returns to {brandKit.return_address?.city}, {brandKit.return_address?.state}</p>
                )}
                {showBrand && <BrandKitForm brandKit={brandKit} onChange={onBrandKit} />}
            </section>

            <section className={card} aria-labelledby="mail-design">
                <div className="mb-3 flex flex-wrap items-end justify-between gap-3">
                    <StepTitle number={2} title={<span id="mail-design">Design the postcard</span>} detail="Tell the designer what you want, or edit the card yourself." />
                    <div className="flex flex-wrap items-center gap-2">
                        {designs.length > 0 && (
                            <select
                                aria-label="Choose a design"
                                className={`${fieldBase} w-56 max-w-full`}
                                value={designId || ''}
                                onChange={(event) => onDesignId(event.target.value)}
                            >
                                <option value="">New design…</option>
                                {designs.map((design) => (
                                    <option key={design.id} value={design.id}>{design.name} · {design.size}{design.approved ? ' · approved' : ''}</option>
                                ))}
                            </select>
                        )}
                    </div>
                </div>

                {!designId && (
                    <div className="rounded-lg border border-white/[0.06] bg-white/[0.02] p-4">
                        <div className="grid grid-cols-1 gap-3 md:grid-cols-[1fr,auto,auto] md:items-end">
                            <Field label="Name this card">
                                <input className={fieldClass} value={newName} maxLength={80} onChange={(event) => setNewName(event.target.value)} placeholder="Spring termite special" />
                            </Field>
                            <div>
                                <span className="mb-1 block text-[11px] font-bold text-gray-300">Size</span>
                                <div className="flex gap-1.5" role="radiogroup" aria-label="Card size">
                                    {Object.values(POSTCARD_SIZES).map((size) => (
                                        <button key={size.id} type="button" role="radio" aria-checked={newSize === size.id} className={chip(newSize === size.id)} onClick={() => setNewSize(size.id)}>
                                            {size.id}{prices[size.id] ? ` · ${formatCents(prices[size.id])}` : ''}
                                        </button>
                                    ))}
                                </div>
                            </div>
                            <button type="button" className={primaryButton} disabled={busy === 'create'} onClick={start}>
                                {busy === 'create' ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />} Start designing
                            </button>
                        </div>
                        {error && <p role="alert" className="mt-2 text-xs text-red-300">{error}</p>}
                    </div>
                )}

                {designId && loadingDesign && !record && (
                    <p className="flex items-center justify-center gap-2 p-8 text-xs text-gray-400"><Loader2 className="h-4 w-4 animate-spin" /> Opening the card…</p>
                )}

                {record && draft && shown && (
                    <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,5fr),minmax(0,7fr)]">
                        {/* Conversation and direct edits */}
                        <div className="flex min-w-0 flex-col gap-3">
                            <div className="flex h-[360px] flex-col rounded-lg border border-white/[0.06] bg-black/30">
                                <div ref={threadRef} className="flex-1 space-y-2 overflow-y-auto p-3" aria-live="polite">
                                    {(record.messages || []).length === 0 && (
                                        <p className="rounded-lg bg-white/[0.04] p-3 text-xs leading-relaxed text-gray-300">
                                            <Sparkles className="mr-1.5 inline h-3.5 w-3.5 text-yellow-300" />
                                            Tell me about the offer and I will lay out the card. For example: &ldquo;Spring termite special, $50 off the first service, friendly tone.&rdquo;
                                        </p>
                                    )}
                                    {(record.messages || []).map((entry, index) => (
                                        <div key={`${entry.at}-${index}`} className={`flex ${entry.role === 'user' ? 'justify-end' : 'justify-start'}`}>
                                            <p className={`max-w-[85%] whitespace-pre-wrap rounded-lg px-3 py-2 text-xs leading-relaxed ${entry.role === 'user' ? 'bg-yellow-400 text-black' : 'bg-white/[0.06] text-gray-100'}`}>{entry.content}</p>
                                        </div>
                                    ))}
                                    {busy === 'chat' && (
                                        <p className="flex items-center gap-2 text-xs text-gray-400"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Designing…</p>
                                    )}
                                </div>
                                {(record.suggestions || []).length > 0 && busy !== 'chat' && (
                                    <div className="flex flex-wrap gap-1.5 border-t border-white/[0.05] px-3 py-2">
                                        {record.suggestions.map((suggestion) => (
                                            <button key={suggestion} type="button" className="rounded-full border border-white/[0.08] bg-white/[0.03] px-2.5 py-1 text-[11px] text-gray-300 hover:bg-white/[0.07] hover:text-white" onClick={() => send(suggestion)}>
                                                {suggestion}
                                            </button>
                                        ))}
                                    </div>
                                )}
                                <form
                                    className="flex items-end gap-2 border-t border-white/[0.05] p-2"
                                    onSubmit={(event) => { event.preventDefault(); send(); }}
                                >
                                    <textarea
                                        value={message}
                                        onChange={(event) => setMessage(event.target.value)}
                                        onKeyDown={(event) => { if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); send(); } }}
                                        rows={2}
                                        maxLength={1000}
                                        placeholder="Make the offer bigger, add our phone number…"
                                        aria-label="Message the designer"
                                        className="min-h-[2.5rem] flex-1 resize-none rounded-lg border border-white/[0.07] bg-black/40 px-2.5 py-2 text-xs text-white placeholder:text-gray-500 focus:border-white/20 focus:outline-none"
                                    />
                                    <button type="submit" aria-label="Send to the designer" disabled={!message.trim() || !!busy} className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-yellow-400 text-black hover:bg-yellow-300 disabled:opacity-40">
                                        <Send className="h-4 w-4" />
                                    </button>
                                </form>
                            </div>

                            <details className="rounded-lg border border-white/[0.06] bg-white/[0.02]">
                                <summary className="cursor-pointer px-3 py-2.5 text-xs font-black text-white">Edit the card yourself</summary>
                                <div className="space-y-3 border-t border-white/[0.05] p-3">
                                    <div className="grid grid-cols-2 gap-3">
                                        <Field label="Size">
                                            <select className={fieldClass} value={draft.size} onChange={(event) => setField('size', event.target.value)}>
                                                {Object.values(POSTCARD_SIZES).map((size) => <option key={size.id} value={size.id}>{size.label}</option>)}
                                            </select>
                                        </Field>
                                        <Field label="Front layout">
                                            <select className={fieldClass} value={draft.layout} onChange={(event) => setField('layout', event.target.value)}>
                                                {Object.keys(POSTCARD_FRONT_LAYOUTS).map((layout) => <option key={layout} value={layout}>{LAYOUT_LABELS[layout]}</option>)}
                                            </select>
                                        </Field>
                                    </div>
                                    <Field label="Headline" hint={`${POSTCARD_LIMITS.headline_words} words or fewer`}>
                                        <input className={fieldClass} value={draft.headline} onChange={(event) => setField('headline', event.target.value)} />
                                    </Field>
                                    <Field label="Subhead">
                                        <input className={fieldClass} value={draft.subhead} onChange={(event) => setField('subhead', event.target.value)} />
                                    </Field>
                                    <div className="grid grid-cols-3 gap-3">
                                        <Field label="Offer">
                                            <input className={fieldClass} value={draft.offerText} onChange={(event) => setField('offerText', event.target.value)} placeholder="$50 OFF" />
                                        </Field>
                                        <Field label="Offer detail">
                                            <input className={fieldClass} value={draft.offerDetail} onChange={(event) => setField('offerDetail', event.target.value)} placeholder="your first service" />
                                        </Field>
                                        <Field label="Offer style">
                                            <select className={fieldClass} value={draft.offerStyle} onChange={(event) => setField('offerStyle', event.target.value)}>
                                                {POSTCARD_OFFER_STYLES.map((style) => <option key={style} value={style}>{OFFER_LABELS[style]}</option>)}
                                            </select>
                                        </Field>
                                    </div>
                                    <div className="grid grid-cols-3 gap-3">
                                        <Field label="Background">
                                            <select className={fieldClass} value={draft.backgroundType} onChange={(event) => setField('backgroundType', event.target.value)}>
                                                <option value="color">Color</option>
                                                <option value="gradient">Gradient</option>
                                                <option value="photo" disabled={photos.length === 0}>Photo{photos.length === 0 ? ' (upload one)' : ''}</option>
                                            </select>
                                        </Field>
                                        {draft.backgroundType === 'photo' ? (
                                            <>
                                                <Field label="Photo">
                                                    <select className={fieldClass} value={draft.backgroundAssetId} onChange={(event) => setField('backgroundAssetId', event.target.value)}>
                                                        {!draft.backgroundAssetId && <option value="">Choose…</option>}
                                                        {photos.map((asset) => <option key={asset.id} value={asset.id}>{asset.label || asset.id}</option>)}
                                                    </select>
                                                </Field>
                                                <Field label="Darken photo">
                                                    <input type="range" min={0} max={0.8} step={0.05} value={draft.overlay} onChange={(event) => setField('overlay', Number(event.target.value))} className="h-9 w-full accent-yellow-400" />
                                                </Field>
                                            </>
                                        ) : (
                                            <>
                                                <Field label="Color">
                                                    <input type="color" className="h-9 w-full cursor-pointer rounded-lg border border-white/[0.07] bg-black/40 p-1" value={draft.backgroundColor} onChange={(event) => setField('backgroundColor', event.target.value.toUpperCase())} />
                                                </Field>
                                                {draft.backgroundType === 'gradient' && (
                                                    <Field label="Fades to">
                                                        <input type="color" className="h-9 w-full cursor-pointer rounded-lg border border-white/[0.07] bg-black/40 p-1" value={draft.backgroundColor2 || '#000000'} onChange={(event) => setField('backgroundColor2', event.target.value.toUpperCase())} />
                                                    </Field>
                                                )}
                                            </>
                                        )}
                                    </div>
                                    <Field label="Message on the back" hint={limits ? `Up to ${limits.message} characters` : ''}>
                                        <textarea rows={3} className={`${fieldClass} h-auto py-2`} value={draft.message} onChange={(event) => setField('message', event.target.value)} />
                                    </Field>
                                    <Field label="Bullet points" hint={limits ? `One per line, up to ${limits.bullets}` : ''}>
                                        <textarea rows={3} className={`${fieldClass} h-auto py-2`} value={draft.bullets} onChange={(event) => setField('bullets', event.target.value)} />
                                    </Field>
                                    <Field label="Fine print">
                                        <input className={fieldClass} value={draft.disclaimer} onChange={(event) => setField('disclaimer', event.target.value)} placeholder="New customers only. Expires 60 days after delivery." />
                                    </Field>
                                    <div className="grid grid-cols-2 gap-3">
                                        <Field label="Phone">
                                            <input className={fieldClass} value={draft.phone} onChange={(event) => setField('phone', event.target.value)} />
                                        </Field>
                                        <Field label="Website">
                                            <input className={fieldClass} value={draft.website} onChange={(event) => setField('website', event.target.value)} />
                                        </Field>
                                        <Field label="Brand color">
                                            <input type="color" className="h-9 w-full cursor-pointer rounded-lg border border-white/[0.07] bg-black/40 p-1" value={draft.primary} onChange={(event) => setField('primary', event.target.value.toUpperCase())} />
                                        </Field>
                                        <Field label="Accent color">
                                            <input type="color" className="h-9 w-full cursor-pointer rounded-lg border border-white/[0.07] bg-black/40 p-1" value={draft.accent} onChange={(event) => setField('accent', event.target.value.toUpperCase())} />
                                        </Field>
                                        <Field label="Heading font">
                                            <select className={fieldClass} value={draft.fontHeading} onChange={(event) => setField('fontHeading', event.target.value)}>
                                                {POSTCARD_HEADING_FONTS.map((font) => <option key={font} value={font}>{font}</option>)}
                                            </select>
                                        </Field>
                                        <Field label="Body font">
                                            <select className={fieldClass} value={draft.fontBody} onChange={(event) => setField('fontBody', event.target.value)}>
                                                {POSTCARD_BODY_FONTS.map((font) => <option key={font} value={font}>{font}</option>)}
                                            </select>
                                        </Field>
                                        <Field label="Logo">
                                            <select className={fieldClass} value={draft.logoAssetId} onChange={(event) => setField('logoAssetId', event.target.value)}>
                                                <option value="">Business name instead</option>
                                                {logos.map((asset) => <option key={asset.id} value={asset.id}>{asset.label || asset.id}</option>)}
                                            </select>
                                        </Field>
                                    </div>
                                    <div className="flex flex-wrap gap-x-4 gap-y-2 text-xs text-gray-300">
                                        <label className="flex items-center gap-2"><input type="checkbox" className="h-4 w-4 accent-yellow-400" checked={draft.showPhone} onChange={(event) => setField('showPhone', event.target.checked)} /> Show phone</label>
                                        <label className="flex items-center gap-2"><input type="checkbox" className="h-4 w-4 accent-yellow-400" checked={draft.showWebsite} onChange={(event) => setField('showWebsite', event.target.checked)} /> Show website</label>
                                        <label className="flex items-center gap-2"><input type="checkbox" className="h-4 w-4 accent-yellow-400" checked={draft.showPromo} onChange={(event) => setField('showPromo', event.target.checked)} /> Print a promo code for this mailing</label>
                                    </div>
                                    <div className="flex flex-wrap items-center gap-2">
                                        <button type="button" className={primaryButton} disabled={!dirty || !!busy} onClick={() => run('edit', saveEdits)}>
                                            {busy === 'edit' ? <Loader2 className="h-4 w-4 animate-spin" /> : null} Save changes
                                        </button>
                                        {dirty && <button type="button" className={quietButton} disabled={!!busy} onClick={() => setDraft(draftFromDesign(record.design))}>Discard</button>}
                                        {brandOperationFromKit(brandKit || {}) && (
                                            <button type="button" className={quietButton} disabled={!!busy} onClick={applyBrand}>Use my saved brand</button>
                                        )}
                                    </div>
                                </div>
                            </details>
                        </div>

                        {/* The card stays in view while the form beside it scrolls. */}
                        <div className="min-w-0 lg:sticky lg:top-16 lg:self-start">
                            <div className="mb-2 flex flex-wrap items-center gap-2">
                                <div className="flex gap-1.5" role="radiogroup" aria-label="Side of the card">
                                    <button type="button" role="radio" aria-checked={side === 'front'} className={chip(side === 'front')} onClick={() => setSide('front')}>Front</button>
                                    <button type="button" role="radio" aria-checked={side === 'back'} className={chip(side === 'back')} onClick={() => setSide('back')}>Back</button>
                                </div>
                                <label className="flex items-center gap-2 text-xs text-gray-300">
                                    <input type="checkbox" className="h-4 w-4 accent-yellow-400" checked={guides} onChange={(event) => setGuides(event.target.checked)} /> Print guides
                                </label>
                                <span className="ml-auto text-[11px] text-gray-500">{POSTCARD_SIZES[shown.size].label} · version {record.version}{dirty ? ' · unsaved edits' : ''}</span>
                                <button type="button" className={quietButton} disabled={!record.can_undo || !!busy || dirty} onClick={() => run('undo', async () => { const response = await undoDesign(record.id); accept(response.design); onDesignsChanged?.(); })}>
                                    <Undo2 className="h-3.5 w-3.5" /> Undo
                                </button>
                            </div>
                            <PostcardPreview design={shown} side={side} guides={guides} />

                            <div className="mt-3 space-y-1.5" aria-live="polite">
                                {validation.errors.map((problem) => (
                                    <p key={`${problem.code}-${problem.field}`} className="flex items-start gap-2 text-xs text-red-300"><AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" /> {problem.message}</p>
                                ))}
                                {validation.warnings.map((problem) => (
                                    <p key={`${problem.code}-${problem.field}`} className="flex items-start gap-2 text-xs text-yellow-300"><AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" /> {problem.message}</p>
                                ))}
                                {validation.ok && validation.warnings.length === 0 && (
                                    <p className="flex items-center gap-2 text-xs text-green-300"><CheckCircle2 className="h-3.5 w-3.5" /> Passes the print checks.</p>
                                )}
                            </div>
                            {error && <p role="alert" className="mt-2 text-xs text-red-300">{error}</p>}

                            <div className="mt-4 rounded-lg border border-white/[0.06] bg-white/[0.02] p-3">
                                <div className="flex flex-wrap items-center gap-2">
                                    <button
                                        type="button"
                                        className={record.approved && !dirty ? quietButton : primaryButton}
                                        disabled={!validation.ok || !!busy || studio?.proof_ready === false || !brandKit?.return_address_ready}
                                        onClick={proof}
                                    >
                                        {busy === 'proof' ? <Loader2 className="h-4 w-4 animate-spin" /> : <FileCheck2 className="h-4 w-4" />}
                                        {busy === 'proof' ? 'Rendering proof…' : hasProof ? 'Make a new proof' : 'Get print proof'}
                                    </button>
                                    {hasProof && !record.approved && (
                                        <button type="button" className={primaryButton} disabled={!!busy} onClick={approve}>
                                            {busy === 'approve' ? <Loader2 className="h-4 w-4 animate-spin" /> : <BadgeCheck className="h-4 w-4" />} Approve this proof
                                        </button>
                                    )}
                                    {record.approved && !dirty && (
                                        <span className="flex items-center gap-1.5 text-xs font-bold text-green-300" role="status"><BadgeCheck className="h-4 w-4" /> Approved for mailing</span>
                                    )}
                                </div>
                                {studio?.proof_ready === false && (
                                    <p className="mt-2 text-[11px] text-yellow-300">Proofs need a Lob test key. Add it as <code className="rounded bg-white/10 px-1">LOB_TEST_API_KEY</code> in the Base44 secrets.</p>
                                )}
                                {studio?.proof_ready !== false && !brandKit?.return_address_ready && (
                                    <p className="mt-2 text-[11px] text-yellow-300">Add your return address under Your brand to make a proof.</p>
                                )}
                                {!hasProof && record.proof_stale && (
                                    <p className="mt-2 text-[11px] text-gray-400">The card changed since its last proof, so it needs a new one before it can be mailed.</p>
                                )}
                                {hasProof && (
                                    <div className="mt-3">
                                        <p className="text-[11px] text-gray-400">
                                            Rendered by Lob in test mode. Nothing was printed or mailed.{' '}
                                            {record.proof.url && (
                                                <a href={record.proof.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 font-bold text-yellow-300 hover:text-yellow-200">
                                                    Open the proof PDF <ExternalLink className="h-3 w-3" />
                                                </a>
                                            )}
                                        </p>
                                        {(record.proof.front_thumbnail || record.proof.back_thumbnail) && (
                                            <div className="mt-2 grid grid-cols-2 gap-2">
                                                {[['Front', record.proof.front_thumbnail], ['Back', record.proof.back_thumbnail]].filter(([, url]) => url).map(([label, url]) => (
                                                    <figure key={`${label}-${proofNonce}`} className="overflow-hidden rounded-md border border-white/[0.07] bg-white">
                                                        <img src={url} alt={`${label} of the print proof`} className="block w-full" />
                                                    </figure>
                                                ))}
                                            </div>
                                        )}
                                        <button type="button" className="mt-2 text-[11px] font-bold text-gray-400 hover:text-white" onClick={() => setProofNonce((value) => value + 1)}>
                                            Proof images blank? Lob takes a few seconds to render them. Reload images
                                        </button>
                                    </div>
                                )}
                            </div>
                        </div>
                    </div>
                )}
            </section>
        </div>
    );
}
