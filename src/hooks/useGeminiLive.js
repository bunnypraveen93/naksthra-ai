import { useCallback, useMemo, useRef } from 'react';
import { classifyMicError, LiveAudioEngine } from '../audio/liveAudioEngine';
import { trackAnalyticsEvent } from '../services/analytics';
import { GeminiLiveClient } from '../services/geminiLiveClient';
import { analyzeLanguageSignal } from '../utils/language';

const TOOL_STATUS_LABELS = {
  search_realtime_info: 'Checking live info...',
  calculate_math: 'Calculating...'
};

export function useGeminiLive({
  conversationHistoryRef,
  currentLanguageRef,
  beginLiveTurn,
  updateLiveTurnCaptions,
  finalizeLiveTurn,
  onStateChange,
  onCaptionsChange,
  onAudioBlockedChange,
  onMicErrorChange,
  onConnectionErrorChange,
  onOrbLevels
}) {
  const engineRef = useRef(null);
  const clientRef = useRef(null);
  const sessionIdRef = useRef(0);
  const activeTurnRef = useRef(null);
  const userTranscriptRef = useRef('');
  const aiTranscriptRef = useRef('');
  const modelSpeakingRef = useRef(false);
  const turnCompleteReceivedRef = useRef(false);
  const interruptedTimerRef = useRef(null);
  const isMutedRef = useRef(false);
  const chimesEnabledRef = useRef(true);
  const langModeRef = useRef('auto');
  const voiceRef = useRef('Aoede');

  const clearInterruptedTimer = () => {
    if (interruptedTimerRef.current) {
      clearTimeout(interruptedTimerRef.current);
      interruptedTimerRef.current = null;
    }
  };

  const stop = useCallback(async () => {
    sessionIdRef.current += 1;
    clearInterruptedTimer();
    modelSpeakingRef.current = false;
    turnCompleteReceivedRef.current = false;

    if (activeTurnRef.current) {
      const u = userTranscriptRef.current;
      const a = aiTranscriptRef.current;
      finalizeLiveTurn(activeTurnRef.current, { userText: u, aiText: a, interrupted: Boolean(a), lang: currentLanguageRef.current });
      activeTurnRef.current = null;
    }
    userTranscriptRef.current = '';
    aiTranscriptRef.current = '';

    if (clientRef.current) {
      clientRef.current.close();
      clientRef.current = null;
    }
    if (engineRef.current) {
      const eng = engineRef.current;
      engineRef.current = null;
      await eng.dispose();
    }
    onOrbLevels?.({ mic: 0, ai: 0, analyser: null });
  }, [currentLanguageRef, finalizeLiveTurn, onOrbLevels]);

  const commitTurnIfReady = useCallback(
    (interrupted = false) => {
      const u = userTranscriptRef.current.trim();
      const a = aiTranscriptRef.current.trim();
      if (activeTurnRef.current && (u || a)) {
        const sig = analyzeLanguageSignal(u || a, true, null, currentLanguageRef.current, 'auto');
        const resolvedLang = sig.lang || currentLanguageRef.current;
        finalizeLiveTurn(activeTurnRef.current, {
          userText: u,
          aiText: a,
          interrupted,
          lang: resolvedLang
        });
        trackAnalyticsEvent('live_turn', {
          page: '/chat.html#live',
          mode: 'gemini_live',
          lang: resolvedLang
        });
      } else if (activeTurnRef.current) {
        finalizeLiveTurn(activeTurnRef.current, { userText: '', aiText: '', interrupted: false });
      }
      activeTurnRef.current = null;
      userTranscriptRef.current = '';
      aiTranscriptRef.current = '';
    },
    [currentLanguageRef, finalizeLiveTurn]
  );

  const ensureTurnStarted = useCallback(() => {
    if (!activeTurnRef.current) {
      activeTurnRef.current = beginLiveTurn();
      userTranscriptRef.current = '';
      aiTranscriptRef.current = '';
    }
    return activeTurnRef.current;
  }, [beginLiveTurn]);

  const start = useCallback(
    async ({ voiceName = 'Aoede', language = 'auto', muted = false, chimesEnabled = true } = {}) => {
      await stop();
      const mySession = sessionIdRef.current;
      isMutedRef.current = Boolean(muted);
      chimesEnabledRef.current = Boolean(chimesEnabled);
      langModeRef.current = language;
      voiceRef.current = voiceName;

      onMicErrorChange?.('');
      onConnectionErrorChange?.('');
      onAudioBlockedChange?.(false);
      onCaptionsChange?.({ user: '', ai: '' });
      onStateChange?.('connecting', 'Connecting...');

      const engine = new LiveAudioEngine();
      engine.chimesEnabled = Boolean(chimesEnabled);
      engineRef.current = engine;
      engine.unlockPlaybackSync();

      try {
        await engine.start({ muted: Boolean(muted), frameSamples: 512 });
      } catch (err) {
        if (mySession !== sessionIdRef.current) return false;
        await engine.dispose();
        if (engineRef.current === engine) engineRef.current = null;
        onMicErrorChange?.(classifyMicError(err));
        onStateChange?.('error', 'Microphone access needed');
        return false;
      }

      if (mySession !== sessionIdRef.current) {
        await engine.dispose();
        return false;
      }

      engine.onAudioSuspended = () => {
        if (mySession !== sessionIdRef.current) return;
        onAudioBlockedChange?.(true);
        onStateChange?.('paused_audio', 'Tap to resume audio');
      };

      engine.onMicLost = () => {
        if (mySession !== sessionIdRef.current) return;
        onMicErrorChange?.('Microphone disconnected. Tap retry.');
        onStateChange?.('error', 'Microphone disconnected');
      };

      engine.onMicLevel = (rms) => {
        if (mySession !== sessionIdRef.current) return;
        onOrbLevels?.({ mic: isMutedRef.current ? 0 : rms, analyser: engine.analyser });
      };

      engine.onPlaybackLevel = (rms) => {
        if (mySession !== sessionIdRef.current) return;
        onOrbLevels?.({ ai: rms, analyser: engine.analyser });
      };

      engine.onPlaybackDrained = () => {
        if (mySession !== sessionIdRef.current) return;
        modelSpeakingRef.current = false;
        if (turnCompleteReceivedRef.current) {
          turnCompleteReceivedRef.current = false;
          commitTurnIfReady(false);
          onStateChange?.('listening', isMutedRef.current ? 'Muted' : 'Listening');
        }
      };

      const client = new GeminiLiveClient({
        onSetupComplete: () => {
          if (mySession !== sessionIdRef.current) return;
          engine.playSoftChime('connect');
          engine.haptic(12);
          onStateChange?.('listening', isMutedRef.current ? 'Muted' : 'Listening');
        },
        onInputTranscription: (delta) => {
          if (mySession !== sessionIdRef.current) return;
          const turn = ensureTurnStarted();
          userTranscriptRef.current += delta;
          onCaptionsChange?.({ user: userTranscriptRef.current.trim(), ai: aiTranscriptRef.current.trim() });
          updateLiveTurnCaptions(turn, { userText: userTranscriptRef.current.trim() });
        },
        onOutputTranscription: (delta) => {
          if (mySession !== sessionIdRef.current) return;
          const turn = ensureTurnStarted();
          aiTranscriptRef.current += delta;
          onCaptionsChange?.({ user: userTranscriptRef.current.trim(), ai: aiTranscriptRef.current.trim() });
          updateLiveTurnCaptions(turn, { aiText: aiTranscriptRef.current.trim() });
        },
        onAudioChunk: (int16Buf) => {
          if (mySession !== sessionIdRef.current) return;
          clearInterruptedTimer();
          turnCompleteReceivedRef.current = false;
          if (!modelSpeakingRef.current) {
            modelSpeakingRef.current = true;
            engine.stopToolCue();
            onStateChange?.('speaking', 'Speaking');
          }
          engine.enqueuePcm24k(int16Buf);
        },
        onToolStart: (call) => {
          if (mySession !== sessionIdRef.current) return;
          const label = TOOL_STATUS_LABELS[call?.name] || 'Checking live info...';
          onStateChange?.('tool_calling', label);
          engine.startToolCue();
        },
        onToolEnd: () => {
          if (mySession !== sessionIdRef.current) return;
          engine.stopToolCue();
          if (!modelSpeakingRef.current) {
            onStateChange?.('thinking', 'Thinking');
          }
        },
        onToolCancelled: () => {
          if (mySession !== sessionIdRef.current) return;
          engine.stopToolCue();
        },
        onInterrupted: () => {
          if (mySession !== sessionIdRef.current) return;
          modelSpeakingRef.current = false;
          turnCompleteReceivedRef.current = false;
          engine.flushPlayback();
          engine.haptic(10);
          commitTurnIfReady(true);
          onStateChange?.('interrupted', 'Listening');
          clearInterruptedTimer();
          interruptedTimerRef.current = setTimeout(() => {
            if (mySession === sessionIdRef.current && !modelSpeakingRef.current) {
              onStateChange?.('listening', isMutedRef.current ? 'Muted' : 'Listening');
            }
          }, 320);
        },
        onTurnComplete: () => {
          if (mySession !== sessionIdRef.current) return;
          engine.stopToolCue();
          turnCompleteReceivedRef.current = true;
          if (modelSpeakingRef.current) {
            engine.markTurnComplete();
          } else {
            turnCompleteReceivedRef.current = false;
            commitTurnIfReady(false);
            onStateChange?.('listening', isMutedRef.current ? 'Muted' : 'Listening');
          }
        },
        onReconnecting: () => {
          if (mySession !== sessionIdRef.current) return;
          onStateChange?.('reconnecting', 'Reconnecting...');
        },
        onClose: ({ expected, code, reason }) => {
          if (mySession !== sessionIdRef.current || expected) return;
          const msg = reason
            ? `Gemini Live disconnected (${code}: ${reason}).`
            : 'Gemini Live connection lost. Tap retry to reconnect.';
          stop().then(() => {
            onConnectionErrorChange?.(msg);
            onStateChange?.('error', 'Connection lost');
          });
        }
      });

      clientRef.current = client;
      engine.onPcmFrame = (buf) => {
        if (mySession === sessionIdRef.current && !isMutedRef.current) {
          client.sendAudioPcm16k(buf);
        }
      };

      try {
        await client.connect({
          voiceName,
          language,
          history: conversationHistoryRef.current.slice(-8)
        });
        return true;
      } catch (err) {
        if (mySession !== sessionIdRef.current) return false;
        await stop();
        onConnectionErrorChange?.(err?.message || 'Unable to connect to Gemini Live. Please retry.');
        onStateChange?.('error', 'Connection failed');
        return false;
      }
    },
    [
      commitTurnIfReady,
      conversationHistoryRef,
      ensureTurnStarted,
      onAudioBlockedChange,
      onCaptionsChange,
      onConnectionErrorChange,
      onMicErrorChange,
      onOrbLevels,
      onStateChange,
      stop,
      updateLiveTurnCaptions
    ]
  );

  const setMuted = useCallback((muted) => {
    isMutedRef.current = Boolean(muted);
    engineRef.current?.setMuted(Boolean(muted));
    if (muted) {
      clientRef.current?.sendAudioStreamEnd();
      onStateChange?.('listening', 'Muted');
    } else {
      onStateChange?.('listening', 'Listening');
    }
  }, [onStateChange]);

  const setChimesEnabled = useCallback((enabled) => {
    chimesEnabledRef.current = Boolean(enabled);
    if (engineRef.current) {
      engineRef.current.chimesEnabled = Boolean(enabled);
      if (!enabled) engineRef.current.stopToolCue();
    }
  }, []);

  const interrupt = useCallback(() => {
    if (!engineRef.current) return;
    engineRef.current.flushPlayback();
    engineRef.current.haptic(10);
    modelSpeakingRef.current = false;
    turnCompleteReceivedRef.current = false;
    commitTurnIfReady(true);
    onStateChange?.('listening', isMutedRef.current ? 'Muted' : 'Listening');
  }, [commitTurnIfReady, onStateChange]);

  const resumeAudio = useCallback(async () => {
    if (!engineRef.current) return false;
    const ok = await engineRef.current.resumeAudio();
    if (ok) {
      onAudioBlockedChange?.(false);
      onStateChange?.(modelSpeakingRef.current ? 'speaking' : 'listening', isMutedRef.current ? 'Muted' : 'Listening');
    }
    return ok;
  }, [onAudioBlockedChange, onStateChange]);

  return useMemo(
    () => ({
      start,
      stop,
      setMuted,
      setChimesEnabled,
      interrupt,
      resumeAudio
    }),
    [start, stop, setMuted, setChimesEnabled, interrupt, resumeAudio]
  );
}
