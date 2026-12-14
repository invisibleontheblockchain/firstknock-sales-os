import React, { useEffect, useState } from 'react';
import { Loader2, LocateFixed } from 'lucide-react';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { geocodeAddress } from '@/lib/geocoding';
import { createLeadFromAddress } from './internalSearchClient';
import { leadAddressDraft, leadAddressProblem, needsAddressEntry } from './leadAddress';

const fieldLabel = 'text-[10px] font-black uppercase tracking-[0.14em] text-white/50';
const fieldInput = 'border-white/10 bg-black/50 text-white';

const matchedZip = (address) => String(address || '').match(/\b(\d{5})(?:-\d{4})?\s*$/)?.[1] || '';

function currentPosition() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) {
      reject(new Error('This device cannot share its location.'));
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (position) => resolve({ lat: position.coords.latitude, lng: position.coords.longitude }),
      (error) => reject(new Error(error?.code === 1
        ? 'Location is blocked. Allow location access for FirstKnock in your phone settings, then try again.'
        : 'Your location could not be read. Check that location services are on, then try again.')),
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 30000 },
    );
  });
}

/**
 * Manual lead entry for an address that is not in FirstKnock yet.
 * The record is only created when this form is submitted — the temporary
 * search marker never writes to the database on its own.
 *
 * When a rep has a route open (`routeOption`), the form also offers to put the
 * new lead straight onto that route — on by default, since a rep searching an
 * address mid-route is almost always adding the house they just knocked.
 *
 * An address the map lookup found with its house number is saved as found. Any
 * other address (typed by hand, or found without a house number) is shown in
 * editable fields and placed by the address lookup imports use; if that cannot
 * find the house either, the person standing at it can add it at their phone's
 * location. A new house is never a dead end.
 */
export default function AddLeadFromAddressDialog({
  addressResult, onCancel, onCreated, routeOption = null,
  // City and state to assume for a typed address that names neither (a rep's route area).
  defaults = null,
  lookupAddress = geocodeAddress,
  locate = currentPosition,
}) {
  const [ownerName, setOwnerName] = useState('');
  const [phone, setPhone] = useState('');
  const [notes, setNotes] = useState('');
  const [saving, setSaving] = useState(false);
  const [locating, setLocating] = useState(false);
  const [error, setError] = useState('');
  const [addToRoute, setAddToRoute] = useState(true);
  const [draft, setDraft] = useState(() => leadAddressDraft(addressResult, defaults));
  // Shown once the address lookup could not place the house.
  const [offerLocation, setOfferLocation] = useState(false);
  const enterAddress = needsAddressEntry(addressResult);

  useEffect(() => {
    setDraft(leadAddressDraft(addressResult, defaults));
    setOfferLocation(false);
    setError('');
    // Only a different address resets the form; `defaults` is read once per address.
  }, [addressResult]);

  const setField = (field) => (event) => {
    setDraft((current) => ({ ...current, [field]: event.target.value }));
    setError('');
  };

  const save = async (point) => {
    const response = await createLeadFromAddress({
      address: enterAddress ? draft.street.trim() : addressResult.street || addressResult.formatted_address,
      city: enterAddress ? draft.city.trim() : addressResult.city,
      state: enterAddress ? draft.state.trim().toUpperCase() : addressResult.state,
      // The lookup's ZIP fills in one the person left out, so the same house
      // typed with and without its ZIP is one lead.
      zip: enterAddress ? draft.zip.trim() || matchedZip(point.address) : addressResult.zip,
      lat: point.lat,
      lng: point.lng,
      owner_full_name: ownerName,
      owner_phone: phone,
      notes,
    });
    if (response?.error) throw new Error(response.message || response.error);
    if (!response?.property) throw new Error('The lead could not be saved. Please try again.');
    onCreated?.(response.property, {
      duplicate: response.duplicate === true,
      addToRoute: Boolean(routeOption) && addToRoute,
    });
  };

  const submit = async (event) => {
    event.preventDefault();
    if (saving || locating || !addressResult) return;
    if (enterAddress) {
      const problem = leadAddressProblem(draft);
      if (problem) { setError(problem); return; }
    }
    setSaving(true);
    setError('');
    try {
      let point = enterAddress ? null : { lat: addressResult.lat, lng: addressResult.lng };
      if (!point) {
        try {
          point = await lookupAddress({ address: draft.street.trim(), city: draft.city.trim(), state: draft.state.trim(), zip: draft.zip.trim() });
        } catch (lookupError) {
          // The house is real even when no map knows it yet (new construction).
          setOfferLocation(true);
          setError(lookupError?.code === 'address_not_found'
            ? 'The map does not have this address yet. Check it, or add it at your current location if you are at the house.'
            : `${lookupError?.message || 'The address lookup is unavailable.'} You can also add it at your current location if you are at the house.`);
          return;
        }
      }
      await save(point);
    } catch (saveError) {
      setError(saveError?.response?.data?.message || saveError?.message || 'The lead could not be saved.');
    } finally {
      setSaving(false);
    }
  };

  const saveAtMyLocation = async () => {
    if (saving || locating) return;
    const problem = leadAddressProblem(draft, { needArea: false });
    if (problem) { setError(problem); return; }
    setLocating(true);
    setError('');
    try {
      await save(await locate());
    } catch (locationError) {
      setError(locationError?.response?.data?.message || locationError?.message || 'The lead could not be saved.');
    } finally {
      setLocating(false);
    }
  };

  const busy = saving || locating;

  return (
    <Dialog open={!!addressResult} onOpenChange={(open) => { if (!open && !busy) onCancel?.(); }}>
      <DialogContent className="z-[3000] max-h-[92dvh] max-w-md overflow-y-auto border-white/10 bg-[#050505] text-white">
        <DialogHeader>
          <DialogTitle>Add as Lead</DialogTitle>
          <DialogDescription className="text-white/55">
            {enterAddress ? 'Check the address, then save it.' : addressResult?.formatted_address}
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="space-y-3">
          {enterAddress && (
            <div className="space-y-2 rounded-xl border border-white/10 bg-white/[0.03] p-3">
              <div className="space-y-1.5">
                <Label htmlFor="lead-street" className={fieldLabel}>Street address</Label>
                <Input id="lead-street" value={draft.street} onChange={setField('street')} placeholder="123 Main St" autoComplete="off" className={fieldInput} />
              </div>
              <div className="grid grid-cols-[1fr_4.5rem_5.5rem] gap-2">
                <div className="space-y-1.5">
                  <Label htmlFor="lead-city" className={fieldLabel}>City</Label>
                  <Input id="lead-city" value={draft.city} onChange={setField('city')} autoComplete="off" className={fieldInput} />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="lead-state" className={fieldLabel}>State</Label>
                  <Input id="lead-state" value={draft.state} onChange={setField('state')} maxLength={2} autoComplete="off" className={`${fieldInput} uppercase`} />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="lead-zip" className={fieldLabel}>ZIP</Label>
                  <Input id="lead-zip" value={draft.zip} onChange={setField('zip')} inputMode="numeric" maxLength={10} autoComplete="off" className={fieldInput} />
                </div>
              </div>
            </div>
          )}
          <div className="space-y-1.5">
            <Label htmlFor="lead-owner-name" className={fieldLabel}>Customer name</Label>
            <Input id="lead-owner-name" value={ownerName} onChange={(event) => setOwnerName(event.target.value)} placeholder="Amanda Whitfield" className={fieldInput} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="lead-phone" className={fieldLabel}>Phone</Label>
            <Input id="lead-phone" value={phone} onChange={(event) => setPhone(event.target.value)} inputMode="tel" placeholder="Optional" className={fieldInput} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="lead-notes" className={fieldLabel}>Notes</Label>
            <Input id="lead-notes" value={notes} onChange={(event) => setNotes(event.target.value)} placeholder="Called in about a quote" className={fieldInput} />
          </div>
          {routeOption && (
            <div className="flex items-center justify-between gap-3 rounded-xl border border-[#39FF4A]/20 bg-[#39FF4A]/[0.06] px-3 py-2.5">
              <div className="min-w-0">
                <Label htmlFor="lead-add-to-route" className="text-xs font-bold text-white">Add to my route</Label>
                <p className="truncate text-[11px] text-white/50">{routeOption.name || 'Your current route'}</p>
              </div>
              <Switch id="lead-add-to-route" checked={addToRoute} onCheckedChange={setAddToRoute} disabled={busy} />
            </div>
          )}
          {error && <p className="rounded-lg border border-red-500/25 bg-red-500/10 px-3 py-2 text-[11px] text-red-200" aria-live="polite">{error}</p>}
          {enterAddress && offerLocation && (
            <Button type="button" variant="outline" disabled={busy} onClick={saveAtMyLocation}
              className="w-full border-[#39FF4A]/30 bg-[#39FF4A]/[0.06] text-[#39FF4A] hover:bg-[#39FF4A]/10 hover:text-[#39FF4A]">
              {locating ? <><Loader2 className="mr-2 h-4 w-4 animate-spin" />Getting your location…</> : <><LocateFixed className="mr-2 h-4 w-4" />I&apos;m at this house: use my location</>}
            </Button>
          )}
          <DialogFooter className="gap-2">
            <Button type="button" variant="outline" disabled={busy} onClick={() => onCancel?.()}>Cancel</Button>
            <Button type="submit" disabled={busy}>
              {saving ? <><Loader2 className="mr-2 h-4 w-4 animate-spin" />Saving…</> : (routeOption && addToRoute ? 'Save & Add to Route' : 'Save Lead')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
