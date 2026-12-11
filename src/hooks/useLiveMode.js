import { useCallback, useEffect, useRef, useState } from 'react';
import { API_ENDPOINTS } from '../config/endpoints';
import { trackAnalyticsEvent } from '../services/analytics';
import { warmNakshatraLocation } from '../services/locationService';
import { useGeminiLive } from './useGeminiLive';

const AVAILABLE_VOICES = ['Aoede', 'Kore', 'Puck', 'Zephyr'];

export function useLiveMode({
  conversationHistoryRef,
  currentLanguageRef,
  beginLiveTurn,
  updateLiveTurnCaptions,
  finalizeLiveTurn,
  showErrorToast,
  onBeforeOpen
}) {
  const [isLiveActive, setIsLiveActive] = useState(false);
  const [liveState, setLiveState] = useState('listening');
  const [liveStatusText, setLiveStatusText] = useState('Listening');
  const [tapBlink, setTapBlink] = useState(false);
  const [liveVoice, setLiveVoiceState] = useState('Aoede');
  const [isMuted, setIsMuted] = useState(false);
  const [chimesEnabled, setChimesEnabledState] = useState(true);
  const [audioBlocked, setAudioBlocked] = useState(false);
  const [micError, setMicError] = useState('');
  const [connectionError, setConnectionError] = useState('');

  const liveOrbGlowRef = useRef(null);
  const liveMicRingRef = useRef(null);
  const isLiveActiveRef = useRef(false);
  const liveVoiceRef = useRef('Aoede');
  const isMutedRef = useRef(false);
  const chimesEnabledRef = useRef(true);
  const liveStateRef = useRef('listening');
  const tapBlinkTimerRef = useRef(null);

  const micLevelRef = useRef(0);
  const aiLevelRef = useRef(0);
  const analyserRef = useRef(null);
  const orbRafRef = useRef(null);

  const stopOrbLoop = useCallback(() => {
    if (orbRafRef.current) {
      cancelAnimationFrame(orbRafRef.current);
      orbRafRef.current = null;
    }
    if (liveOrbGlowRef.current) {
      liveOrbGlowRef.current.style.transform = '';
      liveOrbGlowRef.current.style.opacity = '';
    }
    if (liveMicRingRef.current) {
      liveMicRingRef.current.style.transform = '';
      liveMicRingRef.current.style.opacity = '';
    }
  }, []);

  const startOrbLoop = useCallback(() => {
    stopOrbLoop();
    let timeBuf = null;
    const tick = () => {
      if (!isLiveActiveRef.current) {
        stopOrbLoop();
        return;
      }
      let aiRms = aiLevelRef.current;
      const analyser = analyserRef.current;
      if (analyser && liveStateRef.current === 'speaking') {
        if (!timeBuf || timeBuf.length !== analyser.frequencyBinCount) {
          timeBuf = new Uint8Array(analyser.frequencyBinCount);
        }
        analyser.getByteTimeDomainData(timeBuf);
        let sum = 0;
        for (let i = 0; i < timeBuf.length; i++) {
          const v = (timeBuf[i] - 128) / 128;
          sum += v * v;
        }
        aiRms = Math.max(aiRms, Math.min(1, Math.sqrt(sum / timeBuf.length) * 3.4));
      }

      const glow = liveOrbGlowRef.current;
      if (glow) {
        const s = 1 + Math.min(0.32, aiRms * 0.34);
        const o = Math.min(1, 0.78 + aiRms * 0.22);
        glow.style.transform = `scale(${s.toFixed(3)})`;
        glow.style.opacity = o.toFixed(3);
      }

      const micRing = liveMicRingRef.current;
      if (micRing) {
        const m = Math.min(1, micLevelRef.current * 4.5);
        const ms = 1 + m * 0.24;
        const mo = isMutedRef.current ? 0.12 : Math.min(0.95, 0.22 + m * 0.72);
        micRing.style.transform = `scale(${ms.toFixed(3)})`;
        micRing.style.opacity = mo.toFixed(3);
      }

      orbRafRef.current = requestAnimationFrame(tick);
    };
    orbRafRef.current = requestAnimationFrame(tick);
  }, [stopOrbLoop]);

  const handleStateChange = useCallback((nextState, statusLabel) => {
    liveStateRef.current = nextState || 'listening';
    setLiveState(liveStateRef.current);
    setLiveStatusText(statusLabel || 'Listening');
  }, []);

  const handleOrbLevels = useCallback(({ mic, ai, analyser }) => {
    if (typeof mic === 'number') micLevelRef.current = mic;
    if (typeof ai === 'number') aiLevelRef.current = ai;
    if (analyser !== undefined) analyserRef.current = analyser;
  }, []);

  const gemini = useGeminiLive({
    conversationHistoryRef,
    currentLanguageRef,
    beginLiveTurn,
    updateLiveTurnCaptions,
    finalizeLiveTurn,
    onStateChange: handleStateChange,
    onAudioBlockedChange: setAudioBlocked,
    onMicErrorChange: setMicError,
    onConnectionErrorChange: setConnectionError,
    onOrbLevels: handleOrbLevels
  });

  const startGeminiLive = useCallback(async () => {
    if (!isLiveActiveRef.current) return;
    await gemini.start({
      voiceName: liveVoiceRef.current,
      language: 'auto',
      muted: isMutedRef.current,
      chimesEnabled: chimesEnabledRef.current
    });
  }, [gemini]);

  const openLiveMode = useCallback(async () => {
    try {
      onBeforeOpen?.();
      fetch(API_ENDPOINTS.HEALTH).catch(() => {});
      warmNakshatraLocation().catch(() => {});
      trackAnalyticsEvent('live_start', { page: '/chat.html#live', mode: 'gemini_live' });
      isLiveActiveRef.current = true;
      setIsLiveActive(true);
      setAudioBlocked(false);
      setMicError('');
      setConnectionError('');
      startOrbLoop();
      await startGeminiLive();
    } catch (err) {
      const msg = err?.message || 'Unable to start Live Mode.';
      showErrorToast?.(msg);
      setConnectionError(msg);
    }
  }, [onBeforeOpen, showErrorToast, startGeminiLive, startOrbLoop]);

  const closeLiveMode = useCallback(async () => {
    isLiveActiveRef.current = false;
    setIsLiveActive(false);
    stopOrbLoop();
    await gemini.stop();
  }, [gemini, stopOrbLoop]);

  const closeLiveModeRef = useRef(closeLiveMode);
  closeLiveModeRef.current = closeLiveMode;

  const interruptAI = useCallback(() => {
    gemini.interrupt();
  }, [gemini]);

  const handleOrbTap = useCallback(() => {
    if (tapBlinkTimerRef.current) clearTimeout(tapBlinkTimerRef.current);
    setTapBlink(false);
    requestAnimationFrame(() => {
      setTapBlink(true);
      tapBlinkTimerRef.current = setTimeout(() => setTapBlink(false), 260);
    });
    interruptAI();
  }, [interruptAI]);

  const toggleMute = useCallback(() => {
    const next = !isMutedRef.current;
    isMutedRef.current = next;
    setIsMuted(next);
    gemini.setMuted(next);
  }, [gemini]);

  const toggleChimes = useCallback(() => {
    const next = !chimesEnabledRef.current;
    chimesEnabledRef.current = next;
    setChimesEnabledState(next);
    gemini.setChimesEnabled(next);
  }, [gemini]);

  const cycleLiveVoice = useCallback(() => {
    const idx = AVAILABLE_VOICES.indexOf(liveVoiceRef.current);
    const next = AVAILABLE_VOICES[(idx + 1) % AVAILABLE_VOICES.length];
    liveVoiceRef.current = next;
    setLiveVoiceState(next);
    if (isLiveActiveRef.current) {
      startGeminiLive();
    }
  }, [startGeminiLive]);

  const resumeBlockedAudio = useCallback(async () => {
    return gemini.resumeAudio();
  }, [gemini]);

  const retryMic = useCallback(async () => {
    if (isLiveActiveRef.current) {
      setMicError('');
      await startGeminiLive();
    }
  }, [startGeminiLive]);

  const retryConnection = useCallback(async () => {
    if (isLiveActiveRef.current) {
      setConnectionError('');
      await startGeminiLive();
    }
  }, [startGeminiLive]);

  const ensurePlaybackUnlocked = useCallback(() => {
    // No-op stub for text chat; LiveAudioEngine unlocks synchronously inside openLiveMode gesture
  }, []);

  useEffect(() => {
    if (!isLiveActive) return;
    const onKeyDown = (e) => {
      if (e.key === 'Escape' && isLiveActiveRef.current) closeLiveMode();
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible' && isLiveActiveRef.current) {
        resumeBlockedAudio();
      }
    };
    const onPageHide = () => {
      if (isLiveActiveRef.current) closeLiveMode();
    };
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('pagehide', onPageHide);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('pagehide', onPageHide);
    };
  }, [closeLiveMode, isLiveActive, resumeBlockedAudio]);

  useEffect(() => {
    return () => {
      if (tapBlinkTimerRef.current) clearTimeout(tapBlinkTimerRef.current);
      closeLiveModeRef.current?.();
    };
  }, []);

  return {
    isLiveActive,
    isLiveActiveRef,
    liveState,
    liveStatusText,
    tapBlink,
    liveVoice,
    isMuted,
    chimesEnabled,
    audioBlocked,
    micError,
    connectionError,
    liveOrbGlowRef,
    liveMicRingRef,
    openLiveMode,
    closeLiveMode,
    handleOrbTap,
    interruptAI,
    toggleMute,
    toggleChimes,
    cycleLiveVoice,
    resumeBlockedAudio,
    retryMic,
    retryConnection,
    ensurePlaybackUnlocked
  };
}
