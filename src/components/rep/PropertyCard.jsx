import React from 'react';
import { Navigation, User, DollarSign, Ruler } from 'lucide-react';
import { formatPropertyAge } from '@/utils';
import { buildFullAddress, openInMaps } from '@/components/logic/navigation';
import { isNewConstruction } from '@/lib/newConstruction';
import NewBuildBadge from '@/components/rep/NewBuildBadge';
import { formatRunRouteAge, outcomeBorder, outcomeColor, outcomeTint } from '@/components/logic/outcomeStatus';
import { useOutcomeVocabulary } from '@/lib/workspaceFeatures';
import { uploadAgeLabel } from '@/lib/routeUploadAge';

const formatMoney = (value) => {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  return n >= 1000000 ? `$${(n / 1000000).toFixed(1)}M` : `$${Math.round(n / 1000)}k`;
};

const formatNumber = (value) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n.toLocaleString() : null;
};

function PropertyCard({
  property,
  index,
  onSelect,
  navigationApp = 'apple',
  selectable = false,
  selected = false,
  onToggleSelect,
}) {
  const { label: outcomeLabel, shortLabel: outcomeShortLabel } = useOutcomeVocabulary();
  const hasOutcome = property.effective_status && property.effective_status !== 'ELIGIBLE';
  const statusColor = outcomeColor(property.effective_status);
  const soldDate = property.sold_date || property.soldDate || property.lastSoldDate || property.last_sold_date || property.saleDate || property.sale_date;
  const age = formatPropertyAge(soldDate);
  const ownerName = property.owner_full_name || property.owner_name || property.ownerFullName;
  const valueLabel = formatMoney(
    property.price ??
    property.estimated_value ??
    property.estimatedValue ??
    property.sale_price ??
    property.last_sale_price ??
    property.lastSoldPrice ??
    property.last_sold_price ??
    property.sale_amount ??
    property.saleAmount ??
    property.assessed_value ??
    property.assessedValue ??
    property.market_value ??
    property.marketValue
  );
  const sqftLabel = formatNumber(property.sqft || property.squareFootage);
  const yearBuilt = Number(property.year_built || property.yearBuilt) || null;
  const addressLabel = `${property.house_number || ''} ${property.street_name || ''}`.trim() || 'route stop';
  const isReKnock = property.workflow_bucket === 'RE_KNOCK' && !hasOutcome;
  const isNewBuild = isNewConstruction(property);
  const hasStopNumber = Number.isInteger(index) && index >= 0;

  return (
    <div
      data-route-stop-hash={property.address_hash || property.id}
      className={`relative w-full overflow-hidden rounded-xl border px-2.5 py-2 text-left transition-[border-color,background-color,box-shadow,transform] duration-300 active:scale-[0.985] group cursor-pointer hover:-translate-y-0.5 hover:shadow-[0_14px_42px_rgba(0,0,0,0.46)] ${selected ? 'shadow-[0_0_0_1px_rgba(57,255,74,0.16)]' : ''}`}
      style={{
        background: selected
          ? 'linear-gradient(135deg, rgba(46,235,87,0.18), rgba(255,255,255,0.045))'
          : hasOutcome
            ? `linear-gradient(135deg, ${outcomeTint(statusColor, '28')}, ${outcomeTint(statusColor, '0D')})`
            : 'linear-gradient(135deg, rgba(255,255,255,0.095), rgba(46,235,87,0.045), rgba(255,255,255,0.025))',
        borderColor: selected ? 'rgba(57,255,74,0.6)' : hasOutcome ? outcomeBorder(statusColor, '70') : 'rgba(255,255,255,0.13)',
        boxShadow: 'inset 0 1px 0 rgba(255,255,255,0.08), 0 12px 35px rgba(0,0,0,0.28)',
        contentVisibility: 'auto',
        contain: 'layout paint style',
        containIntrinsicSize: '84px'
      }}>
      
            <div className="pointer-events-none absolute inset-x-0 top-0 z-20 h-px bg-gradient-to-r from-transparent via-white/20 to-transparent" />
            <button
              type="button"
              onClick={() => onSelect(property, index)}
              aria-label={`Open details for ${addressLabel}`}
              className="absolute inset-0 z-0 rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#39FF4A]"
            />

            <div className="pointer-events-none relative z-10 flex items-start gap-2">
                {selectable &&
                <input
                  type="checkbox"
                  checked={selected}
                  onChange={() => onToggleSelect?.(property)}
                  aria-label={`Select ${addressLabel}`}
                  className="pointer-events-auto mt-1 h-4 w-4 shrink-0 cursor-pointer accent-[#39FF4A]"
                />
                }
                {/* Number / Check */}
                <div
                    className="flex h-7 w-7 shrink-0 items-center justify-center gap-1 transition-all duration-300"
                    style={{ color: hasOutcome ? statusColor : '#FFFFFF' }}
                >
                    {hasStopNumber
                      ? <span className="text-[18px] font-black leading-none tracking-[-0.08em]">{index + 1}</span>
                      // Kept on file: on the route, but not a numbered stop in the walking order.
                      : <span className="text-[10px] font-black leading-none tracking-[0.04em]">{outcomeShortLabel(property.effective_status)}</span>}
                </div>

                {/* Address */}
                <div className="flex-1 min-w-0">
                <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                        <p className="text-[13px] font-extrabold leading-tight tracking-tight break-words text-white transition-all duration-300 group-hover:text-[#39FF4A]">
                            {property.house_number} {property.street_name}
                        </p>
                        {property.city &&
              <p className="mt-0.5 text-[9px] leading-tight break-words text-white/40 transition-colors duration-300 group-hover:text-white/60">
                                {property.city}, {property.state} {property.zip_code}
                            </p>
              }
                            {(ownerName || valueLabel || sqftLabel || yearBuilt) &&
              <div className="mt-1 flex flex-wrap items-center gap-1 text-[8.5px] font-bold leading-tight text-white/45">
                                    {ownerName &&
                <span className="inline-flex max-w-full items-start gap-1 rounded-full bg-white/5 px-1.5 py-0.5">
                                            <User className="mt-px h-2.5 w-2.5 shrink-0 text-[#39FF4A]" />
                                            <span className="break-words leading-tight">{ownerName}</span>
                                        </span>
                }
                                    {valueLabel &&
                <span className="inline-flex items-center gap-1 rounded-full bg-[#2EEB57]/10 px-1.5 py-0.5 text-[#39FF4A]">
                                            <DollarSign className="h-2.5 w-2.5" />{valueLabel}
                                        </span>
                }
                                    {sqftLabel &&
                <span className="inline-flex items-center gap-1 rounded-full bg-white/5 px-1.5 py-0.5">
                                            <Ruler className="h-2.5 w-2.5" />{sqftLabel} sqft
                                        </span>
                }
                                    {yearBuilt && <span className="rounded-full bg-white/5 px-1.5 py-0.5">Built {yearBuilt}</span>}
                                </div>
              }
                        </div>

                        {/* Navigate shortcut */}
                        <button
              type="button"
              aria-label={`Navigate to ${addressLabel}`}
              onClick={() => {
                openInMaps(property.lat, property.lng, buildFullAddress(property), navigationApp);
              }}
              className="pointer-events-auto group/nav w-7 h-7 rounded-lg flex items-center justify-center shrink-0 transition-all active:scale-95 bg-[#2EEB57]/12 border border-[#2EEB57]/25 hover:bg-[#2EEB57] hover:shadow-[0_0_18px_rgba(46,235,87,0.32)]">
              
                                <Navigation className="w-3 h-3 text-[#39FF4A] transition-colors group-hover/nav:text-black" />
                            </button>
                    </div>

                    <div className="mt-1.5 flex flex-wrap items-center gap-1 min-h-[16px]">
                        {age &&
            <span className="text-[9px] font-black text-[#39FF4A] shrink-0 rounded-full bg-[#2EEB57]/10 border border-[#2EEB57]/20 px-1.5 py-0.5 tracking-wide">
                                {formatRunRouteAge(age)}
                            </span>
            }
                        {isNewBuild && <NewBuildBadge className="shrink-0 text-[9px] tracking-wide" />}
                        {property.uploaded_age_days != null &&
            <span className={`text-[9px] font-black shrink-0 rounded-full border px-1.5 py-0.5 tracking-wide ${property.uploaded_age_days === 0 ? 'text-sky-300 bg-sky-400/10 border-sky-400/30' : 'text-white/55 bg-white/[0.04] border-white/10'}`}>
                                {uploadAgeLabel(property.uploaded_age_days)}
                            </span>
            }
                        <span className="text-[9px] font-black px-1.5 py-0.5 rounded-full shrink-0 tracking-wide border"
            style={{ background: outcomeTint(statusColor, '20'), color: statusColor, borderColor: outcomeBorder(statusColor, '45') }}>
                                Status: {outcomeLabel(property.effective_status || 'ELIGIBLE')}
                            </span>
                        {isReKnock &&
            <span className="shrink-0 rounded-full border border-amber-400/30 bg-amber-400/10 px-1.5 py-0.5 text-[9px] font-black tracking-wide text-amber-300">
                                RE-KNOCK
                            </span>
            }
                    </div>
                </div>
            </div>
        </div>);

}

export default React.memo(PropertyCard);