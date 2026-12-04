import React, { createContext, useContext, useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { MapPin } from 'lucide-react';
import { base44 } from '@/api/base44Client';
import { useAuth } from '@/lib/AuthContext';
import { isRepAccount, getManagerIdForAccount } from '@/lib/roles';
import { startRepLocationSession } from '@/lib/repLocationSession';
import { useShiftStatus, activeShiftFor } from '@/lib/useShiftStatus';
import { LOCATION_LIVE_MS, LOCATION_PROBLEM_REPEAT_MS } from '../../../base44/shared/repLocations';
import { WORKSPACE_FEATURE, accountHasFeature } from '@/lib/workspaceFeatures';
import { locationBannerScope, locationBannerTitle } from '@/lib/fieldBannerDismissal';
import { useFieldBannerDismissal } from '@/components/team/useFieldBannerDismissal';
import FieldBannerClose from '@/components/team/FieldBannerClose';

const SharingContext = createContext(null);

// Reps share their location with their manager exactly while they are clocked in:
// clocking in starts it and clocking out stops it. There is no separate switch.
export function RepLocationProvider({ children }) {
  const { isAuthenticated } = useAuth();
  const { data: user } = useQuery({ queryKey: ['user'], queryFn: () => base44.auth.me(), enabled: isAuthenticated, retry: false });
  const eligible = isAuthenticated && isRepAccount(user) && !!getManagerIdForAccount(user);
  const status = useShiftStatus(user, isAuthenticated && !!user?.id);
  const shift = eligible ? activeShiftFor(status, user) : null;
  const sharing = !!shift;
  const [state, setState] = useState({ error: '', problem: null, lastPublished: null });
  const [now, setNow] = useState(Date.now());
  const sessionRef = useRef(null);
  const sessionIdRef = useRef(null);
  const sentProblemRef = useRef({ problem: null, at: 0 });
  // Workspaces with location diagnostics tell their manager why this phone is
  // not sending a location (blocked, no GPS fix), so a missing rep is explained.
  const reportProblems = sharing && accountHasFeature(user, WORKSPACE_FEATURE.LOCATION_DIAGNOSTICS);

  useEffect(() => {
    if (!sharing) return undefined;
    let mounted = true;
    setState({ error: '', problem: null, lastPublished: null });
    const sessionId = crypto.randomUUID();
    sessionIdRef.current = sessionId;
    sentProblemRef.current = { problem: null, at: 0 };
    const session = startRepLocationSession({
      geolocation: navigator.geolocation,
      sessionId,
      invoke: async (body) => {
        const response = await base44.functions.invoke('repLocations', body);
        if (!response.data?.success) throw new Error('Location update failed.');
      },
      onState: (update) => { if (mounted) setState(previous => ({ ...previous, ...update })); },
    });
    sessionRef.current = session;
    // Browsers pause GPS while the phone is locked or the app is in the background;
    // send a fresh position the moment the rep comes back.
    const resume = () => { if (document.visibilityState === 'visible') session.refresh(); };
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('pageshow', resume);
    const tick = setInterval(() => setNow(Date.now()), 5000);
    return () => {
      mounted = false;
      clearInterval(tick);
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('pageshow', resume);
      if (sessionRef.current === session) sessionRef.current = null;
      session.stop().catch(() => {});
    };
  }, [sharing, shift?.id, user?.id, user?.team_manager_id, user?.data?.team_manager_id]);

  useEffect(() => {
    const problem = state.problem;
    const sent = sentProblemRef.current;
    if (!reportProblems || !problem || !sessionIdRef.current) return;
    if (sent.problem === problem && now - sent.at < LOCATION_PROBLEM_REPEAT_MS) return;
    sentProblemRef.current = { problem, at: now };
    base44.functions.invoke('repLocations', { action: 'signal', session_id: sessionIdRef.current, problem })
      .catch(() => { sentProblemRef.current = { problem: null, at: 0 }; });
  }, [reportProblems, state.problem, now]);

  const live = sharing && !state.error && state.lastPublished && now - state.lastPublished <= LOCATION_LIVE_MS;
  return <SharingContext.Provider value={{ eligible, sharing, live, state, verificationError: status.isError,
    userId: user?.id || null, shiftId: shift?.id || null, reportProblems }}>{children}</SharingContext.Provider>;
}

export default function RepLocationSharing() {
  const context = useContext(SharingContext);
  const { eligible, sharing, live, state, verificationError, userId, shiftId, reportProblems } = context || {};
  // Closing the notice hides it, never the sharing itself: that still follows the time clock.
  const [dismissed, dismiss] = useFieldBannerDismissal('location', userId,
    locationBannerScope({ sharing, shiftId, verificationError }));
  // A rep whose location is blocked cannot hide the notice: their manager can't
  // see them until they allow location access.
  const blocked = !!reportProblems && state?.problem === 'permission_denied';
  if (!eligible || (dismissed && !blocked)) return null;
  const title = locationBannerTitle({ sharing, live, error: state?.error, verificationError });
  const detail = verificationError ? 'Check your connection. Sharing resumes once your shift is confirmed.'
    : !sharing ? 'Your manager sees where you are only while you are clocked in. Clocking out stops it.'
      : state.error || 'Keep FirstKnock open while you canvass. Updates pause while your phone is locked or the app is closed, and resume when you come back.';
  return (
    <div className={`flex items-start gap-3 border-b px-4 py-2 text-white ${blocked ? 'border-red-500/40 bg-red-950/60' : 'border-white/10 bg-[#111]'}`}>
      <div className="min-w-0 flex-1">
        <p className="flex items-center gap-2 text-xs font-semibold"><MapPin className={`h-3.5 w-3.5 ${live ? 'text-green-400' : blocked ? 'text-red-400' : 'text-gray-400'}`} />{title}</p>
        <p className={`mt-1 text-[10px] ${sharing && state.error ? 'text-amber-300' : 'text-gray-400'}`} role={sharing && state.error ? 'alert' : undefined}>{detail}</p>
      </div>
      {!blocked && <FieldBannerClose label="Hide location notice" onClose={dismiss} />}
    </div>
  );
}
