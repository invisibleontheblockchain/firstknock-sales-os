import React, { useRef, useState } from 'react';
import { CheckCircle2, ImagePlus, Loader2, Trash2, Upload } from 'lucide-react';
import { base44 } from '@/api/base44Client';
import { addStudioAsset, mailErrorMessage, removeStudioAsset, saveBrandKit } from '@/api/newMoverMail';
import { readImageSize } from '@/lib/postcardEdits';
import { POSTCARD_BODY_FONTS, POSTCARD_HEADING_FONTS } from '../../../../base44/shared/postcardDesign.js';
import { Field, fieldClass, primaryButton, quietButton } from '@/components/analytics/mail/mailUi';

const MAX_UPLOAD_BYTES = 12 * 1024 * 1024;
const IMAGE_TYPES = ['image/png', 'image/jpeg'];

function draftFromKit(kit) {
    return {
        business_name: kit?.business_name || '',
        services: kit?.services || '',
        phone: kit?.phone || '',
        website: kit?.website || '',
        primary: kit?.primary || '#14532D',
        accent: kit?.accent || '#FACC15',
        font_heading: kit?.font_heading || POSTCARD_HEADING_FONTS[0],
        font_body: kit?.font_body || POSTCARD_BODY_FONTS[0],
        logo_asset_id: kit?.logo_asset_id || '',
        return_address: {
            line1: kit?.return_address?.line1 || '',
            line2: kit?.return_address?.line2 || '',
            city: kit?.return_address?.city || '',
            state: kit?.return_address?.state || '',
            zip: kit?.return_address?.zip || '',
        },
    };
}

// The business's brand, saved once per workspace and reused on every card:
// name, contact details, colors, fonts, logo, photos and the return address
// Lob prints in the address block.
export default function BrandKitForm({ brandKit, onChange }) {
    const [draft, setDraft] = useState(() => draftFromKit(brandKit));
    const [saving, setSaving] = useState(false);
    const [saved, setSaved] = useState(false);
    const [uploading, setUploading] = useState('');
    const [error, setError] = useState('');
    const logoInput = useRef(null);
    const photoInput = useRef(null);
    const assets = brandKit?.assets || [];

    const set = (key, value) => { setSaved(false); setDraft((current) => ({ ...current, [key]: value })); };
    const setAddress = (key, value) => { setSaved(false); setDraft((current) => ({ ...current, return_address: { ...current.return_address, [key]: value } })); };

    const save = async () => {
        setSaving(true);
        setError('');
        try {
            const response = await saveBrandKit(draft);
            onChange(response.brand_kit);
            setSaved(true);
        } catch (failure) {
            setError(mailErrorMessage(failure));
        } finally {
            setSaving(false);
        }
    };

    const upload = async (kind, file) => {
        if (!file) return;
        setError('');
        if (!IMAGE_TYPES.includes(file.type)) { setError('Upload a PNG or JPG image.'); return; }
        if (file.size > MAX_UPLOAD_BYTES) { setError('That image is over 12 MB. Upload a smaller one.'); return; }
        setUploading(kind);
        try {
            const size = await readImageSize(file);
            const uploaded = await base44.integrations.Core.UploadFile({ file });
            const response = await addStudioAsset({ kind, url: uploaded?.file_url, width: size.width, height: size.height, label: file.name });
            onChange(response.brand_kit);
            if (kind === 'logo') setDraft((current) => ({ ...current, logo_asset_id: response.brand_kit.logo_asset_id || response.asset.id }));
        } catch (failure) {
            setError(mailErrorMessage(failure));
        } finally {
            setUploading('');
        }
    };

    const remove = async (assetId) => {
        setError('');
        try {
            const response = await removeStudioAsset(assetId);
            onChange(response.brand_kit);
            if (draft.logo_asset_id === assetId) setDraft((current) => ({ ...current, logo_asset_id: '' }));
        } catch (failure) {
            setError(mailErrorMessage(failure));
        }
    };

    return (
        <div className="space-y-4">
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                <Field label="Business name">
                    <input className={fieldClass} value={draft.business_name} maxLength={60} onChange={(event) => set('business_name', event.target.value)} placeholder="Greenline Pest Control" />
                </Field>
                <Field label="Phone on the card">
                    <input className={fieldClass} value={draft.phone} maxLength={24} inputMode="tel" onChange={(event) => set('phone', event.target.value)} placeholder="(575) 555-0142" />
                </Field>
                <Field label="Website">
                    <input className={fieldClass} value={draft.website} maxLength={60} onChange={(event) => set('website', event.target.value)} placeholder="greenlinepest.com" />
                </Field>
                <Field label="What you do" hint="Helps the designer write for your business.">
                    <input className={fieldClass} value={draft.services} maxLength={300} onChange={(event) => set('services', event.target.value)} placeholder="Termite, mosquito and rodent control" />
                </Field>
            </div>

            <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
                <Field label="Brand color">
                    <input type="color" className="h-9 w-full cursor-pointer rounded-lg border border-white/[0.07] bg-black/40 p-1" value={draft.primary} onChange={(event) => set('primary', event.target.value.toUpperCase())} />
                </Field>
                <Field label="Accent color">
                    <input type="color" className="h-9 w-full cursor-pointer rounded-lg border border-white/[0.07] bg-black/40 p-1" value={draft.accent} onChange={(event) => set('accent', event.target.value.toUpperCase())} />
                </Field>
                <Field label="Heading font">
                    <select className={fieldClass} value={draft.font_heading} onChange={(event) => set('font_heading', event.target.value)}>
                        {POSTCARD_HEADING_FONTS.map((font) => <option key={font} value={font}>{font}</option>)}
                    </select>
                </Field>
                <Field label="Body font">
                    <select className={fieldClass} value={draft.font_body} onChange={(event) => set('font_body', event.target.value)}>
                        {POSTCARD_BODY_FONTS.map((font) => <option key={font} value={font}>{font}</option>)}
                    </select>
                </Field>
            </div>

            <div>
                <p className="mb-1 text-[11px] font-bold text-gray-300">Return address</p>
                <p className="mb-2 text-[10px] text-gray-500">Printed in the address block, and where undeliverable cards come back.</p>
                <div className="grid grid-cols-2 gap-2 md:grid-cols-6">
                    <input className={`${fieldClass} col-span-2 md:col-span-4`} aria-label="Street address" value={draft.return_address.line1} maxLength={64} onChange={(event) => setAddress('line1', event.target.value)} placeholder="414 N Main St" />
                    <input className={`${fieldClass} col-span-2`} aria-label="Suite or unit" value={draft.return_address.line2} maxLength={64} onChange={(event) => setAddress('line2', event.target.value)} placeholder="Suite 1" />
                    <input className={`${fieldClass} col-span-2 md:col-span-3`} aria-label="City" value={draft.return_address.city} maxLength={100} onChange={(event) => setAddress('city', event.target.value)} placeholder="Las Cruces" />
                    <input className={`${fieldClass} md:col-span-1`} aria-label="State" value={draft.return_address.state} maxLength={30} onChange={(event) => setAddress('state', event.target.value)} placeholder="NM" />
                    <input className={`${fieldClass} md:col-span-2`} aria-label="ZIP code" value={draft.return_address.zip} maxLength={10} inputMode="numeric" onChange={(event) => setAddress('zip', event.target.value)} placeholder="88001" />
                </div>
                {brandKit && !brandKit.return_address_ready && brandKit.return_address_problem && (
                    <p className="mt-1.5 text-[11px] text-yellow-300">{brandKit.return_address_problem}</p>
                )}
            </div>

            <div>
                <div className="mb-2 flex flex-wrap items-center gap-2">
                    <p className="mr-auto text-[11px] font-bold text-gray-300">Logo and photos</p>
                    <input ref={logoInput} type="file" accept="image/png,image/jpeg" className="hidden" onChange={(event) => { upload('logo', event.target.files?.[0]); event.target.value = ''; }} />
                    <input ref={photoInput} type="file" accept="image/png,image/jpeg" className="hidden" onChange={(event) => { upload('photo', event.target.files?.[0]); event.target.value = ''; }} />
                    <button type="button" className={quietButton} disabled={!!uploading} onClick={() => logoInput.current?.click()}>
                        {uploading === 'logo' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Upload className="h-3.5 w-3.5" />} Upload logo
                    </button>
                    <button type="button" className={quietButton} disabled={!!uploading} onClick={() => photoInput.current?.click()}>
                        {uploading === 'photo' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ImagePlus className="h-3.5 w-3.5" />} Upload photo
                    </button>
                </div>
                {assets.length === 0 ? (
                    <p className="rounded-lg border border-dashed border-white/[0.08] p-3 text-center text-[11px] text-gray-500">
                        No images yet. A full-card photo should be at least 2775 × 1875 px for a 6x9 card so it prints sharp.
                    </p>
                ) : (
                    <ul className="grid grid-cols-2 gap-2 md:grid-cols-4">
                        {assets.map((asset) => (
                            <li key={asset.id} className={`relative overflow-hidden rounded-lg border ${draft.logo_asset_id === asset.id ? 'border-yellow-400/60' : 'border-white/[0.07]'} bg-white/[0.03]`}>
                                <div className="h-20 bg-[#1b1b1e] bg-contain bg-center bg-no-repeat" style={{ backgroundImage: `url("${asset.url}")` }} role="img" aria-label={asset.label || asset.kind} />
                                <div className="flex items-center justify-between gap-1 px-2 py-1.5">
                                    <span className="min-w-0 truncate text-[10px] text-gray-400">{asset.kind === 'logo' ? 'Logo' : 'Photo'} · {asset.width}×{asset.height}</span>
                                    <span className="flex shrink-0 items-center gap-1">
                                        {asset.kind === 'logo' && draft.logo_asset_id !== asset.id && (
                                            <button type="button" className="text-[10px] font-bold text-yellow-300 hover:text-yellow-200" onClick={() => set('logo_asset_id', asset.id)}>Use</button>
                                        )}
                                        <button type="button" aria-label={`Remove ${asset.label || asset.kind}`} className="text-gray-500 hover:text-red-300" onClick={() => remove(asset.id)}>
                                            <Trash2 className="h-3.5 w-3.5" />
                                        </button>
                                    </span>
                                </div>
                            </li>
                        ))}
                    </ul>
                )}
            </div>

            <div className="flex flex-wrap items-center gap-3">
                <button type="button" className={primaryButton} disabled={saving} onClick={save}>
                    {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : null} Save brand
                </button>
                {saved && <span className="flex items-center gap-1.5 text-xs text-green-300" role="status"><CheckCircle2 className="h-3.5 w-3.5" /> Saved</span>}
                {error && <span role="alert" className="text-xs text-red-300">{error}</span>}
            </div>
        </div>
    );
}
