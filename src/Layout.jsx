import { usePendingRouteSaves } from '@/hooks/usePendingRouteSaves';
import React from 'react';
import { Link } from 'react-router-dom';
import { createPageUrl } from '@/utils';
import { Map, Upload, Navigation, LogIn, Users, HelpCircle, Sparkles, Smartphone, MoreVertical, LogOut, TrendingUp, Gift, Calendar, Mail, Plug } from 'lucide-react';
import { base44 } from '@/api/base44Client';
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from
"@/components/ui/dropdown-menu";
import FirstAreaWalkthrough from '@/components/onboarding/FirstAreaWalkthrough';
import { ThemeProvider, useTheme } from '@/components/theme/ThemeProvider';
import { getAppRole, isManagerAccount, isRepAccount } from '@/lib/roles';
import { TEAM_LEAD_DENIED_EVENT, isTeamLeadUser, setTeamLeadRouteMode } from '@/lib/teamLeadMode';
import { toast } from 'sonner';
import { clearFieldRoutesInspectionQueue } from '@/components/fieldroutes/fieldRoutesInspectionQueue';
import { claimDeviceAreaStorage, clearDeviceAreaStorage, deviceAreaAccountId } from '@/lib/deviceAreaStorage';
import localforage from 'localforage';
import { clearRouteMapPinCache } from '@/lib/routeMapPinCache';
import { preloadPage } from '@/lib/pagePreload';
import { teamRosterQueryOptions } from '@/lib/teamRosterQuery';
import RepLocationSharing from '@/components/team/RepLocationSharing';
import { AutoDrivingStatus } from '@/components/team/AutoDrivingTracking';
import GlobalSearchLauncher from '@/components/search/GlobalSearchLauncher';
import GlobalSearchBar from '@/components/search/GlobalSearchBar';

class ErrorBoundary extends React.Component {
  constructor(props) {super(props);this.state = { hasError: false, error: null };}
  static getDerivedStateFromError(error) {return { hasError: true, error };}
  componentDidCatch(error, errorInfo) {console.error("Layout Error Boundary caught error:", error, errorInfo);}
  render() {
    if (this.state.hasError) {
      return (
        <div className="flex h-screen items-center justify-center bg-black text-white p-6 text-center">
            <div>
              <h2 className="text-xl font-bold text-red-500 mb-2">Something went wrong</h2>
              <pre className="text-xs text-gray-500 bg-gray-900 p-4 rounded text-left overflow-auto max-w-lg mx-auto">{this.state.error?.toString()}</pre>
              <button onClick={() => window.location.reload()} className="mt-6 bg-yellow-500 text-black font-bold px-6 py-2 rounded-full">Reload App</button>
            </div>
          </div>);

    }
    return this.props.children;
  }
}

// These overlays pulled the assistant's markdown renderer and the animation
// library into the first download of every page. They now load only for an
// account and page where they can actually appear; each still applies its own
// full visibility rules after loading.
const AiAssistant = React.lazy(() => import('@/components/help/AiAssistant'));
const OnboardingWizard = React.lazy(() => import('@/components/onboarding/OnboardingWizard'));
const MarketOnboarding = React.lazy(() => import('@/components/onboarding/MarketOnboarding'));

const isAssistantHiddenPath = (path) => path.endsWith('Home') || path === '/' || path.endsWith('RepHome');
const mayShowOnboardingWizard = (user) => !!user && !user.has_seen_onboarding && !!user.app_role && user.app_role !== 'manager';
const mayShowMarketOnboarding = (user) => user?.app_role === 'manager'
  && !(user.has_pulled_data || user.has_defined_market || user.territory_zip_codes?.length > 0 || user.area_pulls_count > 0);

function LayoutInner({ children }) {
  const { accent } = useTheme();

  const [isOnline, setIsOnline] = React.useState(navigator.onLine);
  const [canvasDraftDirty, setCanvasDraftDirty] = React.useState(false);
  const restoringCanvasHistoryRef = React.useRef(false);
  const queryClient = useQueryClient();
  const { data: user, isLoading } = useQuery({ queryKey: ['user'], queryFn: () => base44.auth.me(), retry: false });
  const deviceAreaAccountRef = React.useRef(null);
  usePendingRouteSaves(user, queryClient);

  // The server found no Team Lead grant behind this profile's Team Lead flag
  // (turned off, or the rep was removed and added again). Drop the flag from
  // the signed-in profile so every screen goes back to the rep view, and
  // reload the route lists with ordinary rep access.
  React.useEffect(() => {
    const onTeamLeadDenied = () => {
      queryClient.setQueryData(['user'], (current) => (current ? { ...current, team_lead: false } : current));
      for (const key of ['savedRoutes', 'myRoutes', 'allRoutes', 'routeProperties']) {
        queryClient.invalidateQueries({ queryKey: [key] });
      }
      toast.info('Team Lead access is not active on this account, so you are seeing your own routes. Ask your manager if that is unexpected.', { id: 'team-lead-denied', duration: 8000 });
    };
    window.addEventListener(TEAM_LEAD_DENIED_EVENT, onTeamLeadDenied);
    return () => window.removeEventListener(TEAM_LEAD_DENIED_EVENT, onTeamLeadDenied);
  }, [queryClient]);

  React.useEffect(() => {
    const onCanvasDraftDirtyChanged = (event) => setCanvasDraftDirty(event?.detail?.dirty === true);
    window.addEventListener('fk-canvas-draft-dirty-changed', onCanvasDraftDirtyChanged);
    return () => window.removeEventListener('fk-canvas-draft-dirty-changed', onCanvasDraftDirtyChanged);
  }, []);

  const confirmCanvasNavigation = React.useCallback((action = 'Leaving this page') => (
    !canvasDraftDirty
    || window.confirm(`You have unsaved Canvas territory changes. ${action} will discard them. Continue?`)
  ), [canvasDraftDirty]);

  const guardCanvasNavigationCapture = React.useCallback((event) => {
    if (!canvasDraftDirty || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const anchor = event.target?.closest?.('a[href]');
    if (!anchor || anchor.target === '_blank' || anchor.hasAttribute('download')) return;
    try {
      const currentUrl = new URL(window.location.href);
      const targetUrl = new URL(anchor.href, currentUrl);
      if (targetUrl.origin === currentUrl.origin && targetUrl.pathname === currentUrl.pathname && targetUrl.search === currentUrl.search) return;
    } catch {
      // If the destination cannot be normalized, treat it as navigation away.
    }
    if (confirmCanvasNavigation()) return;
    event.preventDefault();
    event.stopPropagation();
  }, [canvasDraftDirty, confirmCanvasNavigation]);

  React.useEffect(() => {
    if (!canvasDraftDirty) {
      restoringCanvasHistoryRef.current = false;
      return undefined;
    }
    const protectedEntry = {
      index: Number(window.history.state?.idx),
      state: window.history.state,
      url: window.location.href,
    };
    const guardCanvasHistoryNavigation = (event) => {
      if (restoringCanvasHistoryRef.current) {
        restoringCanvasHistoryRef.current = false;
        event.stopImmediatePropagation();
        return;
      }
      if (confirmCanvasNavigation('Browser navigation')) {
        setCanvasDraftDirty(false);
        return;
      }
      event.stopImmediatePropagation();
      const nextIndex = Number(event.state?.idx);
      if (Number.isFinite(protectedEntry.index) && Number.isFinite(nextIndex) && protectedEntry.index !== nextIndex) {
        restoringCanvasHistoryRef.current = true;
        window.history.go(protectedEntry.index - nextIndex);
        return;
      }
      window.history.pushState(protectedEntry.state, '', protectedEntry.url);
    };
    window.addEventListener('popstate', guardCanvasHistoryNavigation, true);
    return () => window.removeEventListener('popstate', guardCanvasHistoryNavigation, true);
  }, [canvasDraftDirty, confirmCanvasNavigation]);

  const handleLogout = React.useCallback(async () => {
    if (!confirmCanvasNavigation('Logging out')) return;
    // FieldRoutes offline requests contain resident contact details. They must
    // never remain available to the next account using a shared device.
    await clearFieldRoutesInspectionQueue().catch(() => {});
    // Precision areas drawn or pulled on this device are this account's.
    try {clearDeviceAreaStorage(window.localStorage);} catch {}
    await clearRouteMapPinCache(localforage).catch(() => {});
    try {await base44.auth.logout(window.location.origin);} catch {window.location.reload();}
    queryClient.clear();
  }, [confirmCanvasNavigation, queryClient]);

  const warmTeamRoster = React.useCallback(() => {
    const options = teamRosterQueryOptions(user, {
      invoke: (...args) => base44.functions.invoke(...args),
    });
    if (options.enabled) queryClient.prefetchQuery(options);
  }, [queryClient, user]);

  React.useEffect(() => {
    if (typeof window !== 'undefined' && window.location.pathname === '/login') {
      window.location.replace('/SignIn');
    }
  }, []);

  React.useEffect(() => {
    const on = () => setIsOnline(true);
    const off = () => setIsOnline(false);
    window.addEventListener('online', on);
    window.addEventListener('offline', off);

    // Update App Metadata (Title & Icons) for consistency
    document.title = "FirstKnock Sales OS";

    // FirstKnock green app icon for Home Screen
    const LOGO_URL = "https://media.base44.com/images/public/695eb764b077190880be21de/147abd69b_image.png";

    const updateLink = (rel, href) => {
      // Remove any existing links of this type to ensure ours takes precedence
      const existing = document.querySelectorAll(`link[rel="${rel}"]`);
      existing.forEach((e) => e.remove());

      const link = document.createElement('link');
      link.rel = rel;
      link.href = href;
      document.head.appendChild(link);
    };

    updateLink('icon', LOGO_URL);
    updateLink('apple-touch-icon', LOGO_URL);
    updateLink('apple-touch-icon-precomposed', LOGO_URL);

    // Keep installed iOS/PWA viewport rules aligned with the startup HTML.
    const viewportMeta = document.querySelector('meta[name="viewport"]');
    if (viewportMeta) {
      viewportMeta.content = "width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no, viewport-fit=cover, interactive-widget=resizes-content";
    }

    return () => {window.removeEventListener('online', on);window.removeEventListener('offline', off);};
  }, []);

  if (typeof window !== 'undefined' && window.location.pathname === '/login') {
    return null;
  }

  if (isLoading) {
    return <div className="h-screen w-full bg-black" aria-hidden="true" />;
  }

  if (!user) {
    return (
      <div className="flex h-screen flex-col items-center justify-center relative overflow-hidden bg-[#000000] text-white p-6 text-center">
                {/* Animated Grid Background */}
                <div className="absolute inset-0 pointer-events-none" style={{
          backgroundImage: 'linear-gradient(rgba(255, 255, 255, 0.03) 1px, transparent 1px), linear-gradient(90deg, rgba(255, 255, 255, 0.03) 1px, transparent 1px)',
          backgroundSize: '40px 40px',
          maskImage: 'linear-gradient(to bottom, transparent, black, transparent)',
          WebkitMaskImage: 'linear-gradient(to bottom, transparent, black, transparent)'
        }}></div>
                {/* Green Glow */}
                <div className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[300px] h-[300px] bg-[#2EEB57]/20 blur-[120px] rounded-full pointer-events-none"></div>
                
                <div className="relative z-10 flex flex-col items-center space-y-8 max-w-sm w-full">
                    <img src="https://media.base44.com/images/public/695eb764b077190880be21de/147abd69b_image.png" alt="FirstKnock Logo" className="w-20 h-20 rounded-2xl object-cover shadow-[0_0_40px_rgba(46,235,87,0.5)] border border-white/10" />
                    
                    <div className="space-y-3">
                        <h1 className="text-4xl sm:text-5xl font-extrabold tracking-tight text-transparent bg-clip-text bg-gradient-to-r from-white to-[#39FF4A]" style={{ textShadow: '0 0 40px rgba(46,235,87,0.3)' }}>FirstKnock</h1>
                        <p className="text-[#8888A0] text-lg font-medium tracking-wide">The Door-to-Door Sales OS.</p>
                    </div>

                    <button
            onClick={() => base44.auth.redirectToLogin()}
            className="w-full h-14 rounded-xl flex items-center justify-center gap-3 font-bold text-lg transition-all duration-300 transform hover:-translate-y-1 glass-card"
            style={{
              background: 'linear-gradient(135deg, rgba(46,235,87,0.2), rgba(57,255,74,0.1))',
              boxShadow: '0 8px 32px rgba(46,235,87,0.2)',
              border: '1px solid rgba(255,255,255,0.1)'
            }}>
            
                        <LogIn className="w-5 h-5 text-[#39FF4A]" /> 
                        <span className="text-white">Sign In / Sign Up</span>
                    </button>
                </div>
            </div>);

  }

  // Precision areas kept on this device must belong to the signed-in account
  // before any page reads them; another account's are cleared here.
  const deviceAreaAccount = deviceAreaAccountId(user);
  if (deviceAreaAccountRef.current !== deviceAreaAccount) {
    deviceAreaAccountRef.current = deviceAreaAccount;
    try {
      if (claimDeviceAreaStorage(window.localStorage, user)) {
        clearRouteMapPinCache(localforage).catch(() => {});
      }
    } catch {}
  }

  const currentPath = window.location.pathname;
  const isPageActive = (pageName) => currentPath === createPageUrl(pageName) || currentPath === `/${pageName}`;
  const isRunRouteView = isPageActive('Home') && new URLSearchParams(window.location.search).get('runRoute') === '1';
  const isRoleSelectPage = currentPath.includes('RoleSelect');
  const appRole = getAppRole(user);
  // Team Leads get the manager menu (team map) but stay reps for billing,
  // seats and team admin. Their route reads/writes go through the gateway.
  const isTeamLead = isTeamLeadUser(user);
  setTeamLeadRouteMode(isTeamLead, user?.id);
  const isRepNav = isRepAccount(user) && !isTeamLead;
  const hasManagerAccess = isManagerAccount(user);
  if (!appRole && !hasManagerAccess && !isRoleSelectPage) {window.location.href = createPageUrl('RoleSelect');return null;}

  return (
    <div onClickCapture={guardCanvasNavigationCapture} className="fixed inset-0 flex flex-col font-sans overflow-hidden bg-[#000000] text-[#FFFFFF]">
            <style>{`
                @import url('https://fonts.googleapis.com/css2?family=Outfit:wght@400;500;600;700;800&family=Inter:wght@400;500;600&family=JetBrains+Mono:wght@400;500;700&display=swap');
                
                :root {
                    --bg-primary: #000000;
                    --bg-surface: #050505;
                    --bg-surface-hover: #101010;
                    --primary: #2EEB57;
                    --primary-light: #39FF4A;
                    --secondary: #2EEB57;
                    --success: #2EEB57;
                    --warning: #39FF4A;
                    --danger: #FF6B6B;
                    --text-primary: #FFFFFF;
                    --text-secondary: #8888A0;
                }

                body { font-family: 'Inter', sans-serif; background-color: var(--bg-primary); color: var(--text-primary); }
                h1, h2, h3, h4, h5, h6 { font-family: 'Outfit', sans-serif; letter-spacing: -0.02em; }
                .font-mono { font-family: 'JetBrains Mono', monospace; }
                
                /* Glassmorphism */
                .glass-card {
                    background: rgba(18, 18, 26, 0.8);
                    backdrop-filter: blur(20px);
                    -webkit-backdrop-filter: blur(20px);
                    border: 1px solid rgba(255, 255, 255, 0.05);
                }
                
                .glass-panel {
                    background: rgba(18, 18, 26, 0.95);
                    backdrop-filter: blur(10px);
                    border-top: 1px solid rgba(255, 255, 255, 0.05);
                }

                /* Scrollbar */
                ::-webkit-scrollbar { width: 6px; height: 6px; }
                ::-webkit-scrollbar-track { background: transparent; }
                ::-webkit-scrollbar-thumb { background: rgba(255, 255, 255, 0.1); border-radius: 3px; }
                ::-webkit-scrollbar-thumb:hover { background: rgba(255, 255, 255, 0.2); }

                .leaflet-container { background: #000000 !important; }
                .leaflet-control-attribution.fk-map-attribution {
                    max-width: min(72vw, 420px);
                    margin: 0 4px 4px 0 !important;
                    padding: 2px 5px !important;
                    border: 1px solid rgba(255, 255, 255, 0.08);
                    border-radius: 5px !important;
                    background: rgba(0, 0, 0, 0.82) !important;
                    color: rgba(255, 255, 255, 0.92) !important;
                    font-family: 'Inter', sans-serif !important;
                    font-size: 12px !important;
                    font-weight: 500 !important;
                    line-height: 1.2 !important;
                    box-shadow: none !important;
                    backdrop-filter: blur(6px);
                    -webkit-backdrop-filter: blur(6px);
                    transition: opacity 150ms ease;
                }
                .leaflet-control-attribution.fk-map-attribution a {
                    color: #ffffff !important;
                    text-decoration: none !important;
                    pointer-events: auto;
                }
                .leaflet-control-attribution.fk-map-attribution:hover,
                .leaflet-control-attribution.fk-map-attribution:focus-within {
                    color: rgba(255, 255, 255, 0.9) !important;
                }
                .leaflet-control-attribution.fk-map-attribution:hover a,
                .leaflet-control-attribution.fk-map-attribution:focus-within a {
                    color: #ffffff !important;
                    text-decoration: underline !important;
                }
                @media (max-width: 640px) {
                    .leaflet-control-attribution.fk-map-attribution {
                        max-width: 78vw;
                    }
                }
                .route-number-tooltip { background: transparent !important; border: none !important; box-shadow: none !important; padding: 0 !important; }
                .route-number-tooltip::before { display: none !important; }
                .zip-label-tooltip { background: rgba(0,0,0,0.75) !important; border: 1px solid rgba(255,255,255,0.15) !important; box-shadow: 0 2px 12px rgba(0,0,0,0.5) !important; padding: 4px 8px !important; border-radius: 6px !important; text-align: center !important; }
                .zip-label-tooltip::before { border-bottom-color: rgba(0,0,0,0.75) !important; }
            `}</style>

            {/* Header */}
            {!isRoleSelectPage &&
      <header className={`px-4 pt-[env(safe-area-inset-top)] pb-0 z-20 shadow-md bg-black ${isPageActive('RepHome') ? 'border-b border-transparent' : 'border-b border-slate-800'}`}>
                <div className="flex items-center w-full h-16 pt-0">
                    <Link to="/" className="flex items-center group shrink-0 text-white">
                        <span className="relative block h-12 w-[152px] overflow-hidden">
                            <img src="https://media.base44.com/images/public/695eb764b077190880be21de/80866e548_ChatGPTImageJul1202611_48_19AM.png" alt="FirstKnock" className="h-[102px] w-auto max-w-none -translate-y-[23px] object-contain" />
                        </span>
                    </Link>

                    {/* Desktop expanded search — sits ~1in right of the logo, no overlay */}
                    <div className="hidden lg:block ml-24 mr-auto w-[31rem] max-w-[38vw]">
                        <GlobalSearchBar />
                    </div>

                    {/* Desktop */}
                    <div className="hidden lg:flex items-center gap-2 ml-auto rounded-full border border-white/10 bg-white/[0.04] px-2 py-1.5 shadow-[0_10px_40px_rgba(0,0,0,0.35)] backdrop-blur-xl">
                        {!isOnline && <div className="flex items-center gap-1.5 rounded-full border border-red-500/30 bg-red-500/10 px-3 py-1.5 text-[10px] font-bold text-red-200"><div className="w-1.5 h-1.5 bg-red-500 rounded-full animate-pulse" />OFFLINE</div>}

                        <Link to="/About" className="rounded-full px-3 py-1.5 text-[10px] font-bold tracking-[0.18em] text-white/60 transition-colors hover:text-white">ABOUT</Link>
                        <Link to="/Contact" className="rounded-full px-3 py-1.5 text-[10px] font-bold tracking-[0.18em] text-white/60 transition-colors hover:text-white">CONTACT</Link>
                        <Link to={createPageUrl('Setup')} className="rounded-full px-3 py-1.5 text-[10px] font-bold tracking-[0.18em] text-white/60 transition-colors hover:text-white">SETUP</Link>
                        {hasManagerAccess && <Link to={createPageUrl('Integrations')} className={`rounded-full px-3 py-1.5 text-[10px] font-bold tracking-[0.18em] transition-colors ${isPageActive('Integrations') ? 'bg-white/10 text-[#39FF4A]' : 'text-white/60 hover:text-white'}`}>INTEGRATIONS</Link>}
                        <Link to={createPageUrl('Billing')} className={`rounded-full px-4 py-1.5 text-[10px] font-extrabold tracking-[0.18em] transition-all ${isPageActive('Billing') ? 'bg-white text-black hover:bg-[#39FF4A]' : 'text-white/60 hover:text-white hover:bg-white/10'}`}>PLANS</Link>
                        <div className="h-5 w-px bg-white/10" />
                        <Link to={createPageUrl('MobileApp')} className="flex h-8 w-8 items-center justify-center rounded-full text-white/70 transition-all hover:bg-white/10 hover:text-[#39FF4A]"><Smartphone className="w-4 h-4" /></Link>
                        <button onClick={handleLogout} className="flex h-8 w-8 items-center justify-center rounded-full text-white/45 transition-all hover:bg-white/10 hover:text-white" title="Logout"><LogOut className="w-4 h-4" /></button>
                        <span className={`mx-1 w-1.5 h-1.5 rounded-full ${isOnline ? 'bg-[#2EEB57] shadow-[0_0_10px_rgba(46,235,87,0.9)]' : 'bg-red-500'}`} />
                    </div>

                    {/* Mobile + tablet */}
                    <div className="lg:hidden flex items-center gap-1 ml-auto">
                        {!isOnline && <div className="w-2 h-2 bg-red-500 rounded-full animate-pulse mr-1" />}
                        <GlobalSearchLauncher className="h-11 w-11 text-white hover:bg-slate-800" />
                        <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                                <Button variant="ghost" size="icon" className="text-white hover:bg-slate-800 h-11 w-11 -mr-2 rounded-full"><MoreVertical className="w-6 h-6" /></Button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end" className="w-56 bg-[#0A0A0A] border-slate-800 text-white shadow-xl">
                                <DropdownMenuLabel>My Account</DropdownMenuLabel>
                                <DropdownMenuSeparator className="bg-slate-800" />
                                <DropdownMenuItem asChild className="focus:bg-slate-800 focus:text-white cursor-pointer"><Link to={createPageUrl('Setup')} className="flex items-center w-full"><Upload className="mr-2 h-4 w-4" /><span>Setup</span></Link></DropdownMenuItem>
                                {hasManagerAccess && <DropdownMenuItem asChild className="focus:bg-slate-800 focus:text-white cursor-pointer"><Link to={createPageUrl('Integrations')} className="flex items-center w-full"><Plug className="mr-2 h-4 w-4" /><span>Integrations</span></Link></DropdownMenuItem>}
                                <DropdownMenuItem asChild className="focus:bg-slate-800 focus:text-white cursor-pointer"><Link to={createPageUrl('Billing')} className="flex items-center w-full"><Sparkles className="mr-2 h-4 w-4" /><span>Plans</span></Link></DropdownMenuItem>
                                <DropdownMenuItem asChild className="focus:bg-slate-800 focus:text-white cursor-pointer"><Link to={createPageUrl('MobileApp')} className="flex items-center w-full"><Smartphone className="mr-2 h-4 w-4" /><span>Get Mobile App</span></Link></DropdownMenuItem>
                                <DropdownMenuItem asChild className="focus:bg-slate-800 focus:text-white cursor-pointer"><Link to="/About" className="flex items-center w-full"><HelpCircle className="mr-2 h-4 w-4" /><span>About</span></Link></DropdownMenuItem>
                                <DropdownMenuItem asChild className="focus:bg-slate-800 focus:text-white cursor-pointer"><Link to="/Contact" className="flex items-center w-full"><Mail className="mr-2 h-4 w-4" /><span>Contact</span></Link></DropdownMenuItem>

                                <DropdownMenuItem asChild className="focus:bg-slate-800 focus:text-white cursor-pointer"><Link to={createPageUrl('Referrals')} className="flex items-center w-full"><Gift className="mr-2 h-4 w-4" /><span>Referrals</span></Link></DropdownMenuItem>
                                <DropdownMenuSeparator className="bg-slate-800" />
                                <DropdownMenuItem onClick={handleLogout} className="focus:bg-slate-800 focus:text-white cursor-pointer"><LogOut className="mr-2 h-4 w-4" /><span>Logout</span></DropdownMenuItem>
                            </DropdownMenuContent>
                        </DropdownMenu>
                    </div>
                </div>
            </header>
      }



            {!isRoleSelectPage && <RepLocationSharing />}
            {!isRoleSelectPage && <AutoDrivingStatus />}
            <main className="flex-1 relative overflow-hidden">
                <ErrorBoundary>{children}</ErrorBoundary>
                <React.Suspense fallback={null}>
                {!isAssistantHiddenPath(window.location.pathname) && <AiAssistant />}
                {mayShowOnboardingWizard(user) && <OnboardingWizard user={user} />}
                {mayShowMarketOnboarding(user) && <MarketOnboarding
          user={user}
          onComplete={({ method, shape }) => {
            if (method === 'draw') {
              if (!confirmCanvasNavigation('Opening drawing setup')) return;
              // Navigate to Home and trigger drawing mode with chosen shape
              window.location.href = createPageUrl('Home') + '?startDraw=true&onboarding=precision' + (shape ? `&drawShape=${shape}` : '');
            }
          }} />}
                </React.Suspense>
                <FirstAreaWalkthrough user={user} />
            </main>

            {/* Bottom Nav */}
            {!isRoleSelectPage &&
      <nav className="bg-black border-t border-slate-800 z-20 shrink-0">
                {isRepNav ?
        <div className="flex justify-around items-center h-16 max-w-full mx-auto">
                        <NavItem icon={Navigation} label="Run Route" to={`${createPageUrl('Home')}?runRoute=1`} active={isRunRouteView} accent={accent} />
                        <NavItem icon={TrendingUp} label="Analytics" to={createPageUrl('List')} active={isPageActive('List')} accent={accent} />
                        <NavItem icon={Calendar} label="Appts" to={createPageUrl('Appointments')} active={isPageActive('Appointments')} accent={accent} />
                        <NavItem icon={Users} label="Team" to={createPageUrl('AdminTeam')} active={isPageActive('AdminTeam')} accent={accent} onWarm={warmTeamRoster} />
                    </div> :

        <div className="flex justify-around items-center h-16 max-w-full mx-auto">
                        <NavItem icon={Map} label="Map" to={createPageUrl('Home')} active={isPageActive('Home') && !isRunRouteView} accent={accent} />
                        <NavItem icon={Navigation} label="Run Route" to={`${createPageUrl('Home')}?runRoute=1`} active={isRunRouteView} accent={accent} />
                        <NavItem icon={TrendingUp} label="Analytics" to={createPageUrl('List')} active={isPageActive('List')} accent={accent} />
                        <NavItem icon={Calendar} label="Appts" to={createPageUrl('Appointments')} active={isPageActive('Appointments')} accent={accent} />
                        <NavItem icon={Users} label="Team" to={createPageUrl('AdminTeam')} active={isPageActive('AdminTeam')} accent={accent} onWarm={warmTeamRoster} />
                    </div>
        }
            </nav>
      }
        </div>);

}

function NavItem({ icon: Icon, label, to, active, onWarm }) {
  const warmTarget = () => {
    if (label === 'Team') {
      preloadPage('AdminTeam');
      onWarm?.();
    }
    if (label === 'Map' || label === 'Run Route') preloadPage('Home');
  };
  return (
    <Link
      to={to}
      onMouseEnter={warmTarget}
      onFocus={warmTarget}
      onTouchStart={warmTarget}
      onClick={() => {
        if (label === 'Map') window.dispatchEvent(new CustomEvent('fk-map-tab-open'));
        if (label === 'Run Route') window.dispatchEvent(new CustomEvent('fk-run-route-open'));
      }}
      className={`flex flex-col items-center justify-center w-full h-full space-y-1 transition-all duration-300 ${
      active ? 'text-[#2EEB57] drop-shadow-[0_0_10px_rgba(46,235,87,0.85)]' : 'text-[#9CA3AF] hover:text-white'}`
      }>
      
            <Icon className="w-5 h-5" />
            <span className="text-[10px] font-medium">{label}</span>
        </Link>);

}

export default function Layout({ children }) {
  return (
    <ThemeProvider>
            <LayoutInner>{children}</LayoutInner>
        </ThemeProvider>);

}