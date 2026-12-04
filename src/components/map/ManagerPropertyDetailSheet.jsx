import React from 'react';
import { ScrollArea } from "@/components/ui/scroll-area";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { X, Home as HomeIcon, Shield, DollarSign, Calendar, Ruler, User, Navigation } from 'lucide-react';
import { format } from 'date-fns';
import { DarkRoomClient } from '@/components/logic/neonClient';
import PropertyHistory from '@/components/rep/PropertyHistory';
import QuickMarkButtons from '@/components/rep/QuickMarkButtons';
import { buildFullAddress, openInMaps } from '@/components/logic/navigation';
import { parseOptionalSaleAmount } from '@/components/analytics/salesManagement';
import PropertyNoteSection from './PropertyNoteSection';
import RemoveRouteStopButton from '@/components/routes/RemoveRouteStopButton';
import AddRouteStopButton from '@/components/routes/AddRouteStopButton';
import { routeCanTakeProperty } from '@/lib/routeStopAddition';
import { outcomeBorder, outcomeColor, outcomeTint, withoutHouseNotes } from '@/components/logic/outcomeStatus';
import { useOutcomeVocabulary } from '@/lib/workspaceFeatures';
import { APPROXIMATE_ACCESS_COLOR, approximateAccessStops } from '@/lib/approximateAccess';

// The badge under the address reflects the most recent logged decision, so a
// callback reads purple and a not-moved-in reads orange exactly as it does in
// the field. House notes carry no decision, so they never change it.
function latestLoggedStatus(logs = [], fallback) {
    const latest = withoutHouseNotes(logs)
        .filter((log) => log?.parsed_status)
        .sort((a, b) => new Date(b.created_date || 0) - new Date(a.created_date || 0))[0];
    return latest?.parsed_status || fallback;
}

function numberValue(...values) {
    for (const value of values) {
        if (value === undefined || value === null || value === '') continue;
        if (typeof value === 'object') {
            const nested = numberValue(value.amount, value.value, value.estimatedValue, value.total);
            if (nested !== null) return nested;
            continue;
        }
        const parsed = Number(String(value).replace(/[^0-9.-]/g, ''));
        if (Number.isFinite(parsed)) return parsed;
    }
    return null;
}

function dateValue(...values) {
    for (const value of values) {
        if (value === undefined || value === null || value === '') continue;
        if (typeof value === 'object') {
            const nested = dateValue(value.date, value.value, value.recordingDate, value.saleDate);
            if (nested) return nested;
            continue;
        }
        const parsed = new Date(value);
        if (!isNaN(parsed.getTime())) return parsed;
    }
    return null;
}

export default function ManagerPropertyDetailSheet({
    selectedProperty,
    setSelectedProperty,
    STATUS_COLORS,
    navigationApp,
    selectedPropertyLogs,
    handleLogResult,
    onClearInteraction,
    onNoteSaved,
    route,
    onRouteUpdated,
    // Offered only when this account may add houses to the open route.
    canAddToRoute = false,
    routeIsMine = true,
    onRouteStopAdded,
    toast
}) {
    const approximateAccess = React.useMemo(() => (selectedProperty?.address_hash
        ? approximateAccessStops(route).get(selectedProperty.address_hash) || null : null), [route, selectedProperty?.address_hash]);
    const [showCallbackPrompt, setShowCallbackPrompt] = React.useState(false);
    const [callbackName, setCallbackName] = React.useState('');
    const [callbackPhone, setCallbackPhone] = React.useState('');
    const [callbackTime, setCallbackTime] = React.useState('');
    const [callbackError, setCallbackError] = React.useState('');
    const [showSaleAmount, setShowSaleAmount] = React.useState(false);
    const [saleAmount, setSaleAmount] = React.useState('');
    const [saleAmountError, setSaleAmountError] = React.useState('');
    const { appointmentSetting, label: outcomeLabel } = useOutcomeVocabulary();

    React.useEffect(() => {
        setShowCallbackPrompt(false);
        setCallbackName('');
        setCallbackPhone('');
        setCallbackTime('');
        setCallbackError('');
        setShowSaleAmount(false);
        setSaleAmount('');
        setSaleAmountError('');
    }, [selectedProperty?.address_hash]);

    if (!selectedProperty) return null;

    const estimatedValue = numberValue(selectedProperty.price, selectedProperty.estimated_value, selectedProperty.estimatedValue, selectedProperty.valuation?.estimatedValue, selectedProperty.valuation?.value);
    const builtYear = numberValue(selectedProperty.year_built, selectedProperty.yearBuilt, selectedProperty.building?.yearBuilt);
    const squareFeet = numberValue(selectedProperty.sqft, selectedProperty.squareFootage, selectedProperty.livingAreaSquareFeet, selectedProperty.building?.livingAreaSquareFeet, selectedProperty.building?.squareFeet);
    const soldDate = dateValue(selectedProperty.sold_date, selectedProperty.soldDate, selectedProperty.lastSaleDate, selectedProperty.sale?.lastSaleDate);
    const ownerName = selectedProperty.owner_full_name || selectedProperty.ownerFullName || selectedProperty.owner_name || selectedProperty.owner?.fullName || selectedProperty.owner?.ownerName || null;
    const displayStatus = latestLoggedStatus(selectedPropertyLogs, selectedProperty.effective_status);
    const beds = numberValue(selectedProperty.beds, selectedProperty.bedrooms, selectedProperty.building?.bedroomCount);
    const baths = numberValue(selectedProperty.baths, selectedProperty.bathrooms, selectedProperty.building?.bathroomCount);

    const resetCallbackForm = () => {
        setShowCallbackPrompt(false);
        setCallbackName('');
        setCallbackPhone('');
        setCallbackTime('');
        setCallbackError('');
    };

    const resetSaleForm = () => {
        setShowSaleAmount(false);
        setSaleAmount('');
        setSaleAmountError('');
    };

    const handleQuickMark = async (status, { skipSaleAmount = false } = {}) => {
        if (status === 'SOLD') {
            // An appointment-setting team records a set, not a sale: no amount.
            if (appointmentSetting) skipSaleAmount = true;
            if (!showSaleAmount && !skipSaleAmount) {
                setShowSaleAmount(true);
                setShowCallbackPrompt(false);
                setSaleAmountError('');
                return;
            }

            const parsed = parseOptionalSaleAmount(skipSaleAmount ? '' : saleAmount);
            if (parsed.error) {
                setSaleAmountError(parsed.error);
                return;
            }
            const logData = {
                address_hash: selectedProperty.address_hash,
                raw_input_text: appointmentSetting ? 'Marked as SET' : parsed.value === null ? 'Marked as SOLD' : `Marked as SOLD | Sale: $${parsed.value}`,
                parsed_status: 'SOLD'
            };
            if (parsed.value !== null) logData.sale_amount = parsed.value;
            const saved = await handleLogResult(selectedProperty, logData);
            if (saved === false) return;
            resetSaleForm();
            setSelectedProperty(null);
            toast.success(appointmentSetting ? 'Set saved' : 'Sale saved');
            return;
        }

        resetSaleForm();
        if (status === 'CALLBACK') {
            setShowCallbackPrompt(true);
            if (!callbackName.trim() || !callbackPhone.trim() || !callbackTime) {
                setCallbackError(showCallbackPrompt ? 'Name, phone number, and callback date/time are required.' : '');
                return;
            }
            const nextDate = new Date(callbackTime).toISOString();
            const saved = await handleLogResult(selectedProperty, {
                address_hash: selectedProperty.address_hash,
                raw_input_text: `Marked as CALLBACK | Contact: ${callbackName.trim()} | Phone: ${callbackPhone.trim()} | Callback: ${callbackTime}`,
                parsed_status: 'CALLBACK',
                next_eligible_date: nextDate,
                callback_contact_name: callbackName.trim(),
                callback_contact_phone: callbackPhone.trim(),
                callback_time: callbackTime
            });
            if (saved === false) return;
            resetCallbackForm();
            setSelectedProperty(null);
            toast.success('Callback saved');
            return;
        }

        const saved = await handleLogResult(selectedProperty, status);
        if (saved === false) return;
        setSelectedProperty(null);
        toast.success(`Logged as ${appointmentSetting ? outcomeLabel(status) : status}`);
    };

    return (
        <div className="fixed inset-0 z-[3000] flex flex-col justify-end sm:justify-center sm:items-center">
            <div className="absolute inset-0 bg-black/60 backdrop-blur-sm" onClick={() => setSelectedProperty(null)} />
            <div className="relative w-full max-w-md bg-[#151515] sm:rounded-2xl rounded-t-2xl border border-gray-800 shadow-2xl overflow-hidden animate-in slide-in-from-bottom duration-300 max-h-[85vh] flex flex-col">

                {/* Header */}
                <div className="px-5 py-4 border-b border-gray-800 flex items-center justify-between bg-[#0A0A0A]">
                    <div className="min-w-0">
                        <p className="text-[10px] font-bold text-gray-500 uppercase tracking-wider">PROPERTY DETAILS</p>
                        <h3 className="font-bold text-lg text-white truncate max-w-[220px] flex items-center gap-2">
                            {Number.isFinite(Number(selectedProperty.route_position)) && selectedProperty.route_position > 0 && (
                                <span className="shrink-0 inline-flex items-center rounded-full bg-[#2EEB57]/15 border border-[#2EEB57]/40 px-2 py-0.5 text-xs font-black text-[#39FF4A]">#{selectedProperty.route_position}</span>
                            )}
                            <span className="truncate">{selectedProperty.house_number} {selectedProperty.street_name}</span>
                        </h3>
                        <div className="mt-1.5 flex items-center gap-2 flex-wrap">
                            <span className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-bold"
                                style={{
                                    background: outcomeTint(outcomeColor(displayStatus), '26'),
                                    border: `1px solid ${outcomeBorder(outcomeColor(displayStatus), '70')}`,
                                    color: outcomeColor(displayStatus),
                                }}>
                                <HomeIcon className="w-3 h-3" />
                                {outcomeLabel(displayStatus)}
                            </span>
                            {approximateAccess && (
                                <span className="inline-flex items-center rounded-full px-2.5 py-0.5 text-[11px] font-bold"
                                    style={{ background: `${APPROXIMATE_ACCESS_COLOR}26`, border: `1px solid ${APPROXIMATE_ACCESS_COLOR}70`, color: APPROXIMATE_ACCESS_COLOR }}
                                    title="No road matched this address, so the route reaches it from the nearest road.">
                                    Approximate road access{Number.isFinite(approximateAccess.snapMeters) ? ` · ${approximateAccess.snapMeters} m` : ''}
                                </span>
                            )}
                            {selectedProperty.next_eligible_date && (
                                <span className="text-[10px] font-bold text-gray-400">
                                    Eligible {format(new Date(selectedProperty.next_eligible_date), 'MMM d')}
                                </span>
                            )}
                            {/* In the header, not the scrolling details: on a phone that area is only a sliver. */}
                            {canAddToRoute && routeCanTakeProperty(route, selectedProperty) && (
                                <AddRouteStopButton compact route={route} property={selectedProperty} mine={routeIsMine} onAdded={onRouteStopAdded} />
                            )}
                        </div>
                    </div>
                    <Button 
                        variant="ghost" 
                        size="icon"
                        onClick={() => setSelectedProperty(null)}
                        className="text-gray-400 hover:text-white"
                    >
                        <X className="w-5 h-5" />
                    </Button>
                </div>

                <ScrollArea className="flex-1">
                    <div className="p-6 space-y-6">
                        {/* Intel Grid */}
                        <div>
                            <h4 className="text-xs font-bold text-gray-500 uppercase mb-3 flex items-center gap-2">
                                <Shield className="w-3 h-3" /> Property Intel
                                {selectedProperty.is_dark_room && (
                                    <Badge className="ml-2 bg-purple-600 text-white text-[8px]">DARK ROOM</Badge>
                                )}
                            </h4>

                            {/* Smart Score (Dark Room) */}
                            {selectedProperty.is_dark_room && selectedProperty.smart_score > 0 && (
                                <div className="mb-3 p-3 rounded-lg border" style={{ 
                                    background: `${DarkRoomClient.getScoreColor(selectedProperty.smart_score)}15`,
                                    borderColor: DarkRoomClient.getScoreColor(selectedProperty.smart_score)
                                }}>
                                    <div className="flex items-center justify-between">
                                        <span className="text-xs font-bold text-gray-400">SMART SCORE</span>
                                        <span className="text-2xl font-bold" style={{ color: DarkRoomClient.getScoreColor(selectedProperty.smart_score) }}>
                                            {selectedProperty.smart_score.toFixed(0)}
                                        </span>
                                    </div>
                                    {selectedProperty.turnover_prob > 0 && (
                                        <p className="text-[10px] text-gray-500 mt-1">
                                            Turnover Probability: {(selectedProperty.turnover_prob * 100).toFixed(1)}%
                                        </p>
                                    )}
                                </div>
                            )}

                            <div className="grid grid-cols-2 gap-3">
                                {ownerName && (
                                    <div className="col-span-2 p-3 bg-black/40 rounded-lg border border-gray-800">
                                        <p className="text-[10px] text-gray-500 uppercase mb-1 flex items-center gap-1">
                                            <User className="w-3 h-3" /> Current Owner
                                        </p>
                                        <p className="font-bold text-white text-sm truncate">{ownerName}</p>
                                    </div>
                                )}
                                <div className="p-3 bg-black/40 rounded-lg border border-gray-800">
                                    <p className="text-[10px] text-gray-500 uppercase mb-1 flex items-center gap-1">
                                        <DollarSign className="w-3 h-3" /> Est. Value
                                    </p>
                                    <p className="font-bold text-white">{estimatedValue ? `$${(estimatedValue / 1000).toFixed(0)}k` : '-'}</p>
                                </div>
                                <div className="p-3 bg-black/40 rounded-lg border border-gray-800">
                                    <p className="text-[10px] text-gray-500 uppercase mb-1 flex items-center gap-1">
                                        <User className="w-3 h-3" /> Last Sold
                                    </p>
                                    <p className="font-bold text-white text-xs">
                                        {soldDate ? format(soldDate, 'MMM d, yyyy') : '-'}
                                    </p>
                                </div>
                                <div className="p-3 bg-black/40 rounded-lg border border-gray-800">
                                    <p className="text-[10px] text-gray-500 uppercase mb-1 flex items-center gap-1">
                                        <Ruler className="w-3 h-3" /> SqFt
                                    </p>
                                    <p className="font-bold text-white">{squareFeet ? squareFeet.toLocaleString() : '-'}</p>
                                </div>
                                <div className="p-3 bg-black/40 rounded-lg border border-gray-800">
                                    <p className="text-[10px] text-gray-500 uppercase mb-1 flex items-center gap-1">
                                        <Calendar className="w-3 h-3" /> Built
                                    </p>
                                    <p className="font-bold text-white">{builtYear || 'N/A'}</p>
                                </div>
                                {beds && (
                                    <div className="p-3 bg-black/40 rounded-lg border border-gray-800">
                                        <p className="text-[10px] text-gray-500 uppercase mb-1">Beds/Baths</p>
                                        <p className="font-bold text-white">{beds}bd / {baths || '-'}ba</p>
                                    </div>
                                )}
                                {selectedProperty.equity && (
                                    <div className="p-3 bg-black/40 rounded-lg border border-gray-800">
                                        <p className="text-[10px] text-gray-500 uppercase mb-1">Est. Equity</p>
                                        <p className="font-bold text-green-500">${(selectedProperty.equity / 1000).toFixed(0)}k</p>
                                    </div>
                                )}
                            </div>
                        </div>

                        {/* Add Details — durable house note, saved automatically */}
                        <PropertyNoteSection
                            property={selectedProperty}
                            logs={selectedPropertyLogs}
                            routeId={selectedProperty.route_id || null}
                            onSaved={onNoteSaved}
                        />

                        <RemoveRouteStopButton route={route} property={selectedProperty} onRemoved={(saved, nextStop) => {
                            onRouteUpdated?.(saved);
                            setSelectedProperty(nextStop?.property ? {
                                ...nextStop.property, route_position: nextStop.index + 1, route_id: saved.id,
                            } : null);
                        }} />

                        {/* Interaction History */}
                        <div>
                            <h4 className="text-xs font-bold text-gray-500 uppercase mb-3 flex items-center gap-2">
                                <span className="w-4 h-4 text-yellow-500">📋</span> Interaction History
                            </h4>
                            <PropertyHistory logs={selectedPropertyLogs} onClearDecision={onClearInteraction} allowDeleteAll />
                        </div>

                    </div>
                </ScrollArea>

                {/* Sticky Footer Actions */}
                <div className="p-4 border-t border-gray-800 bg-[#0A0A0A] space-y-3 z-10 shrink-0 shadow-[0_-5px_15px_-5px_rgba(0,0,0,0.5)]">
                    {/* Quick Mark Buttons */}
                    <div>
                        <h4 className="text-xs font-bold text-gray-500 uppercase mb-2">Quick Log</h4>
                        <QuickMarkButtons
                            size="large"
                            onMark={handleQuickMark}
                        />
                        {showSaleAmount && (
                            <div className="mt-3 flex flex-wrap items-center gap-2 rounded-2xl border border-[#2EEB57]/30 bg-[#2EEB57]/[0.08] p-3">
                                <div className="relative min-w-[150px] flex-1">
                                    <span className="absolute left-3 top-1/2 -translate-y-1/2 text-sm font-bold text-green-400">$</span>
                                    <input
                                        type="number"
                                        inputMode="decimal"
                                        min="0"
                                        step="0.01"
                                        value={saleAmount}
                                        onChange={(event) => { setSaleAmount(event.target.value); setSaleAmountError(''); }}
                                        placeholder="Sale amount (optional)"
                                        autoFocus
                                        aria-label="Sale amount (optional)"
                                        aria-describedby={saleAmountError ? 'manager-sale-amount-error' : undefined}
                                        className="w-full rounded-xl border border-[#2EEB57]/30 bg-black/70 py-2.5 pl-7 pr-3 text-sm text-white focus:border-[#39FF4A] focus:outline-none"
                                    />
                                </div>
                                <button
                                    type="button"
                                    onClick={() => handleQuickMark('SOLD')}
                                    className="rounded-xl bg-[#2EEB57] px-4 py-2.5 text-xs font-black text-black active:scale-95"
                                >
                                    Save
                                </button>
                                <button
                                    type="button"
                                    onClick={() => handleQuickMark('SOLD', { skipSaleAmount: true })}
                                    className="rounded-xl bg-white/5 px-3 py-2.5 text-xs font-bold text-gray-400"
                                >
                                    Skip
                                </button>
                                {saleAmountError && <p id="manager-sale-amount-error" role="alert" className="w-full text-[10px] font-bold text-red-300">{saleAmountError}</p>}
                            </div>
                        )}
                        {showCallbackPrompt && (
                            <div className="mt-3 rounded-2xl border border-[#2EEB57]/30 bg-[#2EEB57]/[0.08] p-3">
                                <p className="mb-2 text-[10px] font-black uppercase tracking-[0.18em] text-[#39FF4A]">Callback contact</p>
                                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                                    <input
                                        value={callbackName}
                                        onChange={(e) => { setCallbackName(e.target.value); setCallbackError(''); }}
                                        placeholder="Name"
                                        className="selectable-text w-full bg-black/70 border border-white/10 rounded-xl px-3 py-2.5 text-sm text-white focus:border-[#2EEB57] focus:outline-none"
                                    />
                                    <input
                                        type="tel"
                                        value={callbackPhone}
                                        onChange={(e) => { setCallbackPhone(e.target.value); setCallbackError(''); }}
                                        placeholder="Phone number"
                                        className="selectable-text w-full bg-black/70 border border-white/10 rounded-xl px-3 py-2.5 text-sm text-white focus:border-[#2EEB57] focus:outline-none"
                                    />
                                </div>
                                <div className="mt-2 flex gap-2">
                                    <input
                                        type="datetime-local"
                                        value={callbackTime}
                                        onChange={(e) => { setCallbackTime(e.target.value); setCallbackError(''); }}
                                        className="w-full bg-black/70 border border-white/10 rounded-xl px-3 py-2.5 text-sm text-white focus:border-[#2EEB57] focus:outline-none [color-scheme:dark]"
                                    />
                                    <button
                                        onClick={() => handleQuickMark('CALLBACK')}
                                        className="px-4 py-2.5 rounded-xl bg-[#2EEB57] text-black font-black text-xs active:scale-95 transition-all whitespace-nowrap"
                                    >
                                        Save
                                    </button>
                                </div>
                                {callbackError && <p className="mt-2 text-[10px] font-bold text-red-300">{callbackError}</p>}
                            </div>
                        )}
                    </div>

                    {/* Map Link */}
                    <Button 
                        onClick={() => openInMaps(selectedProperty.lat, selectedProperty.lng, buildFullAddress(selectedProperty), navigationApp)}
                        className="block w-full py-3 bg-gray-800 hover:bg-gray-700 rounded-xl text-center font-bold text-sm text-white transition-colors flex items-center justify-center gap-2 h-auto shrink-0"
                    >
                        <Navigation className="w-4 h-4 text-yellow-500" />
                        Navigate ({navigationApp === 'google' ? 'Google Maps' : 'Apple Maps'})
                    </Button>
                </div>
            </div>
        </div>
    );
}
