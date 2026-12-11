import { useCallback, useMemo, useRef } from 'react';
import { classifyMicError, LiveAudioEngine } from '../audio/liveAudioEngine';
import { LANG_NAME_MAP, TELUGU_LIVE_STATUS_TEXT } from '../config/prompts';
import { trackAnalyticsEvent } from '../services/analytics';
import { callLiveChatModel, streamLiveChatModel } from '../services/chatApi';
import { fetchSTTWithMeta, fetchTtsChunkAudio } from '../services/speechApi';
import { encodePCMToWav16k } from '../utils/audioWav';
import { analyzeLanguageSignal, isLiveReplyLanguageMismatch, resolveTtsVoice } from '../utils/language';
import { cleanTeluguOutput, sanitizeForSpeech, splitSpeechChunks } from '../utils/textCleaners';

const SILENCE_HANG_SHORT_MS = 400;
const SILENCE_HANG_LONG_MS = 520;
const MAX_UTTERANCE_MS = 12000;
const BARGE_IN_MIN_RMS = 0.045;
const BARGE_IN_SPEAKING_MS = 260;
const BARGE_IN_THINKING_MS = 200;
const BARGE_IN_GRACE_MS = 650;
const AFTER_AI_COOLDOWN_MS = 160;
const LIVE_HISTORY_TURNS = 6;

export function useClassicLive({
  conversationHistoryRef,
  currentLanguageRef,
  beginLiveTurn,
  updateLiveTurnCaptions,
  finalizeLiveTurn,
  onStateChange,
  onCaptionsChange,
  onAudioBlockedChange,
  onMicErrorChange,
  onOrbLevels,
  showErrorToast
}) {
  const engineRef = useRef(null);
  const activeRef = useRef(false);
  const sessionIdRef = useRef(0);
  const turnAbortRef = useRef(null);
  const playbackSessionRef = useRef(0);
  const activeSourcesRef = useRef([]);
  const isAITalkingRef = useRef(false);
  const isProcessingRef = useRef(false);
  const isMutedRef = useRef(false);
  const langModeRef = useRef('auto');
  const lastTurnLangRef = useRef(null);
  const pendingLangRef = useRef(null);
  const pendingCountRef = useRef(0);
  const noiseFloorRef = useRef(0.006);

  const preSpeechRef = useRef([]);
  const speechBufsRef = useRef([]);
  const speechStartedRef = useRef(false);
  const speechStartAtRef = useRef(0);
  const lastSpeechAtRef = useRef(0);
  const voicedFramesRef = useRef(0);
  const lastVoicedIdxRef = useRef(0);
  const bargeMsRef = useRef(0);
  const aiStartAtRef = useRef(0);
  const aiEndAtRef = useRef(0);
  const activeTurnRef = useRef(null);
  const timersRef = useRef(new Set());

  const addTimer = (fn, ms) => {
    const id = setTimeout(() => {
      timersRef.current.delete(id);
      fn();
    }, ms);
    timersRef.current.add(id);
    return id;
  };

  const clearTimers = () => {
    for (const id of timersRef.current) clearTimeout(id);
    timersRef.current.clear();
  };

  const stopPlayback = useCallback(() => {
    playbackSessionRef.current += 1;
    aiEndAtRef.current = Date.now();
    for (const src of activeSourcesRef.current) {
      try {
        src.onended = null;
        src.stop();
        src.disconnect();
      } catch {}
    }
    activeSourcesRef.current = [];
    if ('speechSynthesis' in window) window.speechSynthesis.cancel();
    isAITalkingRef.current = false;
  }, []);

  const stop = useCallback(async () => {
    activeRef.current = false;
    sessionIdRef.current += 1;
    clearTimers();
    if (turnAbortRef.current) {
      try { turnAbortRef.current.abort(); } catch {}
      turnAbortRef.current = null;
    }
    stopPlayback();
    isProcessingRef.current = false;
    speechStartedRef.current = false;
    preSpeechRef.current = [];
    speechBufsRef.current = [];
    if (activeTurnRef.current) {
      finalizeLiveTurn(activeTurnRef.current, { userText: '', aiText: '', interrupted: true });
      activeTurnRef.current = null;
    }
    if (engineRef.current) {
      const eng = engineRef.current;
      engineRef.current = null;
      await eng.dispose();
    }
    onOrbLevels?.({ mic: 0, ai: 0, analyser: null });
  }, [finalizeLiveTurn, onOrbLevels, stopPlayback]);

  const resolveTurnLanguage = useCallback(
    (transcript, sttMeta = null) => {
      const activeLang = lastTurnLangRef.current || currentLanguageRef.current || 'en';
      if (langModeRef.current === 'te' || langModeRef.current === 'en') {
        pendingLangRef.current = null;
        pendingCountRef.current = 0;
        return langModeRef.current;
      }
      const sig = analyzeLanguageSignal(transcript, true, sttMeta, activeLang, langModeRef.current);
      if (sig.strength === 'explicit' || sig.strength === 'strong' || sig.strength === 'moderate') {
        pendingLangRef.current = null;
        pendingCountRef.current = 0;
        return sig.lang;
      }
      if (sig.strength === 'neutral' || sig.strength === 'weak_noise' || sig.lang === activeLang) {
        pendingLangRef.current = null;
        pendingCountRef.current = 0;
        return activeLang;
      }
      if (sig.strength === 'weak') {
        if (pendingLangRef.current === sig.lang) pendingCountRef.current += 1;
        else {
          pendingLangRef.current = sig.lang;
          pendingCountRef.current = 1;
        }
        if (pendingCountRef.current >= 2 || !lastTurnLangRef.current) {
          pendingLangRef.current = null;
          pendingCountRef.current = 0;
          return sig.lang;
        }
      }
      return activeLang;
    },
    [currentLanguageRef]
  );

  const speakFallbackBrowser = useCallback(
    (text, lang) => {
      return new Promise((resolve) => {
        if (!('speechSynthesis' in window) || !activeRef.current) {
          isAITalkingRef.current = false;
          resolve();
          return;
        }
        const u = new SpeechSynthesisUtterance(text);
        const targetLocale = lang === 'te' ? 'te-IN' : lang === 'hi' ? 'hi-IN' : 'en-IN';
        u.lang = targetLocale;
        try {
          const voices = window.speechSynthesis.getVoices?.() || [];
          const match =
            voices.find((v) => v.lang?.toLowerCase() === targetLocale.toLowerCase()) ||
            voices.find((v) => v.lang?.toLowerCase().startsWith((lang || 'en').toLowerCase()));
          if (match) u.voice = match;
        } catch {}
        isAITalkingRef.current = true;
        aiStartAtRef.current = Date.now();
        onStateChange?.('speaking', 'Speaking');
        u.onend = u.onerror = () => {
          isAITalkingRef.current = false;
          aiEndAtRef.current = Date.now();
          resolve();
        };
        window.speechSynthesis.speak(u);
      });
    },
    [onStateChange]
  );

  const createStreamSpeaker = useCallback(
    (signal, hintLang) => {
      const engine = engineRef.current;
      const ctx = engine?.ctx;
      stopPlayback();
      const myPlaySession = playbackSessionRef.current;
      let buf = '';
      let voice = null;
      let count = 0;
      let cancelled = false;
      let began = false;
      const spoken = new Set();
      let nextTime = 0;
      let lastSource = null;
      let scheduled = 0;
      let chain = Promise.resolve();

      const dead = () => cancelled || myPlaySession !== playbackSessionRef.current || !activeRef.current || signal?.aborted;

      function emit(seg) {
        const clean = sanitizeForSpeech(seg);
        if (!clean || !ctx || dead()) return;
        const key = clean.toLowerCase().replace(/\s+/g, ' ');
        if (spoken.has(key)) return;
        spoken.add(key);
        if (!voice) voice = resolveTtsVoice(clean, hintLang);
        const v = voice;
        const p = fetchTtsChunkAudio(clean, v.targetLang, v.speaker, v.useEl, signal, v.model).catch(() => null);
        chain = chain.then(async () => {
          const item = await p;
          if (!item?.arrayBuffer || dead()) return;
          let decoded;
          try {
            decoded = await ctx.decodeAudioData(item.arrayBuffer.slice(0));
          } catch {
            return;
          }
          if (dead()) return;
          if (ctx.state === 'suspended' || ctx.state === 'interrupted') await engine.resumeAudio();
          if (!began) {
            began = true;
            isAITalkingRef.current = true;
            aiStartAtRef.current = Date.now();
            bargeMsRef.current = 0;
            onStateChange?.('speaking', 'Speaking');
            nextTime = ctx.currentTime + 0.02;
          }
          const src = ctx.createBufferSource();
          src.buffer = decoded;
          src.connect(engine.analyser || ctx.destination);
          const startAt = Math.max(ctx.currentTime + 0.01, nextTime);
          src.start(startAt);
          nextTime = startAt + decoded.duration;
          activeSourcesRef.current.push(src);
          lastSource = src;
          scheduled += 1;
        });
      }

      function drain(final) {
        while (true) {
          const minLen = count === 0 ? 16 : 42;
          const re = /[.!?\u0964\u2026]+["')\]]*(?=\s)/g;
          let m;
          let cut = -1;
          while ((m = re.exec(buf))) {
            const end = m.index + m[0].length;
            if (end >= minLen) {
              cut = end;
              break;
            }
          }
          if (cut < 0 && !final && count === 0 && buf.length >= 44) {
            const c = buf.lastIndexOf(',');
            if (c >= 18) cut = c + 1;
          }
          if (cut < 0 && !final && buf.length >= 110) {
            const sp = buf.lastIndexOf(' ', 110);
            if (sp >= 40) cut = sp;
          }
          if (cut < 0) break;
          emit(buf.slice(0, cut));
          buf = buf.slice(cut).replace(/^\s+/, '');
          count += 1;
        }
        if (final && buf.trim()) {
          emit(buf);
          buf = '';
          count += 1;
        }
      }

      return {
        push(d) {
          buf += d;
          drain(false);
        },
        end() {
          drain(true);
        },
        cancel() {
          cancelled = true;
          stopPlayback();
        },
        async finish(fullText) {
          await chain;
          if (dead()) return;
          if (!scheduled || !lastSource) {
            stopPlayback();
            await speakFallbackBrowser(sanitizeForSpeech(fullText), hintLang);
            return;
          }
          await new Promise((resolve) => {
            let settled = false;
            const done = () => {
              if (settled) return;
              settled = true;
              if (myPlaySession === playbackSessionRef.current) {
                activeSourcesRef.current = [];
                isAITalkingRef.current = false;
                aiEndAtRef.current = Date.now();
              }
              resolve();
            };
            lastSource.onended = done;
            addTimer(done, Math.max(150, Math.ceil((nextTime - ctx.currentTime) * 1000) + 180));
          });
        }
      };
    },
    [onStateChange, speakFallbackBrowser, stopPlayback]
  );

  const playChunkedTTS = useCallback(
    async (text, resolvedLang, signal) => {
      const cleanText = sanitizeForSpeech(text);
      if (!cleanText || !activeRef.current || signal?.aborted) return;
      const v = resolveTtsVoice(cleanText, resolvedLang);
      const chunks = splitSpeechChunks(cleanText, 450);
      const promises = chunks.map((ch) => fetchTtsChunkAudio(ch, v.targetLang, v.speaker, v.useEl, signal, v.model).catch(() => null));
      const engine = engineRef.current;
      const ctx = engine?.ctx;
      if (!ctx) {
        await speakFallbackBrowser(cleanText, resolvedLang);
        return;
      }

      stopPlayback();
      const myPlaySession = playbackSessionRef.current;
      isAITalkingRef.current = true;
      aiStartAtRef.current = Date.now();
      onStateChange?.('speaking', 'Speaking');
      if (ctx.state === 'suspended' || ctx.state === 'interrupted') await engine.resumeAudio();

      let nextTime = ctx.currentTime + 0.02;
      let lastSrc = null;
      let scheduled = 0;

      for (const p of promises) {
        if (myPlaySession !== playbackSessionRef.current || !activeRef.current || signal?.aborted) return;
        const item = await p;
        if (!item?.arrayBuffer || myPlaySession !== playbackSessionRef.current || signal?.aborted) continue;
        try {
          const decoded = await ctx.decodeAudioData(item.arrayBuffer.slice(0));
          const src = ctx.createBufferSource();
          src.buffer = decoded;
          src.connect(engine.analyser || ctx.destination);
          const startAt = Math.max(ctx.currentTime + 0.01, nextTime);
          src.start(startAt);
          nextTime = startAt + decoded.duration;
          activeSourcesRef.current.push(src);
          lastSrc = src;
          scheduled += 1;
        } catch {}
      }

      if (!scheduled || !lastSrc) {
        stopPlayback();
        await speakFallbackBrowser(cleanText, resolvedLang);
        return;
      }
      await new Promise((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          if (myPlaySession === playbackSessionRef.current) {
            activeSourcesRef.current = [];
            isAITalkingRef.current = false;
            aiEndAtRef.current = Date.now();
          }
          resolve();
        };
        lastSrc.onended = done;
        addTimer(done, Math.max(150, Math.ceil((nextTime - ctx.currentTime) * 1000) + 180));
      });
    },
    [onStateChange, speakFallbackBrowser, stopPlayback]
  );

  const processWavTurn = useCallback(
    async (wavBlob, mySession) => {
      if (!activeRef.current || mySession !== sessionIdRef.current) return;
      if (turnAbortRef.current) {
        try { turnAbortRef.current.abort(); } catch {}
      }
      const ctrl = new AbortController();
      turnAbortRef.current = ctrl;
      const signal = ctrl.signal;

      onStateChange?.('thinking', currentLanguageRef.current === 'te' ? TELUGU_LIVE_STATUS_TEXT.thinking : 'Thinking');
      const turn = beginLiveTurn();
      activeTurnRef.current = turn;

      let userText = '';
      let aiText = '';
      try {
        const sttResult = await fetchSTTWithMeta(wavBlob, langModeRef.current, true, signal);
        userText = (sttResult?.text || '').trim();
        if (signal.aborted || mySession !== sessionIdRef.current) return;

        if (!userText || /^[\s.,!?…\-–—~"'`।]+$/u.test(userText)) {
          finalizeLiveTurn(turn, { userText: '', aiText: '' });
          activeTurnRef.current = null;
          isProcessingRef.current = false;
          onStateChange?.('listening', isMutedRef.current ? 'Muted' : 'Listening');
          return;
        }

        const prevLang = lastTurnLangRef.current || currentLanguageRef.current || 'en';
        const turnLang = resolveTurnLanguage(userText, sttResult);
        currentLanguageRef.current = turnLang;
        lastTurnLangRef.current = turnLang;

        onCaptionsChange?.({ user: userText, ai: '' });
        updateLiveTurnCaptions(turn, { userText });

        const turnHistory = [
          ...(turnLang !== prevLang ? [] : conversationHistoryRef.current.slice(-(LIVE_HISTORY_TURNS * 2 - 1))),
          { role: 'user', content: userText }
        ];

        const speaker = createStreamSpeaker(signal, turnLang);
        let streamedAcc = '';
        try {
          aiText = await streamLiveChatModel(
            'qwen/qwen3.8-27b',
            'none',
            420,
            '',
            turnHistory,
            signal,
            turnLang,
            prevLang,
            sttResult,
            (d) => {
              streamedAcc += d;
              onCaptionsChange?.({ user: userText, ai: streamedAcc });
              updateLiveTurnCaptions(turn, { aiText: streamedAcc });
              speaker.push(d);
            }
          );
        } catch (e) {
          if (e?.name === 'AbortError') throw e;
          aiText = '';
        }

        const streamed = Boolean(aiText);
        if (streamed) speaker.end();
        else speaker.cancel();

        if (!aiText && !signal.aborted) {
          aiText = await callLiveChatModel('openai/gpt-oss-120b', 'low', 480, '', turnHistory, signal, turnLang, prevLang, sttResult).catch(() => '');
        }
        if (aiText && !streamed && isLiveReplyLanguageMismatch(aiText, turnLang) && !signal.aborted) {
          const targetName = LANG_NAME_MAP[turnLang] || 'the user language';
          const retried = await callLiveChatModel('openai/gpt-oss-120b', 'low', 480, '', [{ role: 'user', content: `${userText} (Reply in ${targetName})` }], signal, turnLang, prevLang, sttResult).catch(() => '');
          if (retried && !isLiveReplyLanguageMismatch(retried, turnLang)) aiText = retried;
        }

        if (signal.aborted || mySession !== sessionIdRef.current) return;
        if (!aiText) {
          aiText = turnLang === 'te' ? 'మళ్ళీ ఒకసారి చెప్తారా అండి?' : 'Hey, could you say that again?';
        }
        aiText = cleanTeluguOutput(aiText, 'live');
        onCaptionsChange?.({ user: userText, ai: aiText });

        if (streamed) await speaker.finish(aiText);
        else await playChunkedTTS(aiText, turnLang, signal);

        if (signal.aborted || mySession !== sessionIdRef.current) return;
        finalizeLiveTurn(turn, { userText, aiText, interrupted: false, lang: turnLang });
        activeTurnRef.current = null;
        trackAnalyticsEvent('live_turn', { page: '/chat.html#live', mode: 'classic_live', lang: turnLang });
      } catch (err) {
        if (err?.name === 'AbortError' || mySession !== sessionIdRef.current) {
          finalizeLiveTurn(turn, { userText, aiText, interrupted: true });
          activeTurnRef.current = null;
          return;
        }
        showErrorToast?.('Voice error. Retrying...');
        finalizeLiveTurn(turn, { userText, aiText: '', interrupted: true });
        activeTurnRef.current = null;
      } finally {
        if (mySession === sessionIdRef.current) {
          isProcessingRef.current = false;
          isAITalkingRef.current = false;
          if (activeRef.current) {
            onStateChange?.('listening', isMutedRef.current ? 'Muted' : 'Listening');
          }
        }
      }
    },
    [
      beginLiveTurn,
      conversationHistoryRef,
      createStreamSpeaker,
      currentLanguageRef,
      finalizeLiveTurn,
      onCaptionsChange,
      onStateChange,
      playChunkedTTS,
      resolveTurnLanguage,
      showErrorToast,
      updateLiveTurnCaptions
    ]
  );

  const start = useCallback(
    async ({ language = 'auto', muted = false, chimesEnabled = true } = {}) => {
      await stop();
      const mySession = sessionIdRef.current;
      activeRef.current = true;
      isMutedRef.current = Boolean(muted);
      langModeRef.current = language;
      lastTurnLangRef.current = null;
      pendingLangRef.current = null;
      pendingCountRef.current = 0;

      onMicErrorChange?.('');
      onAudioBlockedChange?.(false);
      onCaptionsChange?.({ user: '', ai: '' });
      onStateChange?.('connecting', 'Connecting (Classic)...');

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
        onMicErrorChange?.('Microphone disconnected.');
        onStateChange?.('error', 'Microphone disconnected');
      };

      let latestRms = 0;
      engine.onMicLevel = (rms) => {
        latestRms = isMutedRef.current ? 0 : rms;
        onOrbLevels?.({ mic: latestRms, analyser: engine.analyser });
      };

      engine.onPcmFrame = (arrayBuffer) => {
        if (!activeRef.current || mySession !== sessionIdRef.current || isMutedRef.current) return;
        const now = Date.now();
        const frameMs = 32;
        const i16 = new Int16Array(arrayBuffer);
        const f32 = new Float32Array(i16.length);
        for (let i = 0; i < i16.length; i++) f32[i] = i16[i] / 32768;

        const aiBusy = isAITalkingRef.current;
        const thinking = isProcessingRef.current && !aiBusy;

        if (aiBusy || thinking) {
          if (aiBusy && now - aiStartAtRef.current < BARGE_IN_GRACE_MS) {
            bargeMsRef.current = 0;
            return;
          }
          const thr = aiBusy ? Math.max(BARGE_IN_MIN_RMS, noiseFloorRef.current * 6) : Math.max(0.022, noiseFloorRef.current * 3.5);
          if (latestRms > thr) bargeMsRef.current += frameMs;
          else bargeMsRef.current = Math.max(0, bargeMsRef.current - frameMs * 0.5);

          if (bargeMsRef.current >= (aiBusy ? BARGE_IN_SPEAKING_MS : BARGE_IN_THINKING_MS)) {
            if (turnAbortRef.current) {
              try { turnAbortRef.current.abort(); } catch {}
              turnAbortRef.current = null;
            }
            stopPlayback();
            isProcessingRef.current = false;
            bargeMsRef.current = 0;
            speechBufsRef.current = [f32];
            speechStartedRef.current = true;
            speechStartAtRef.current = now;
            lastSpeechAtRef.current = now;
            voicedFramesRef.current = 2;
            lastVoicedIdxRef.current = 1;
            onStateChange?.('interrupted', 'Listening');
          }
          return;
        }

        const threshold = Math.max(0.015, Math.min(0.036, noiseFloorRef.current * 2.5));
        if (latestRms > threshold) {
          if (!speechStartedRef.current) {
            if (now - aiEndAtRef.current < AFTER_AI_COOLDOWN_MS) return;
            speechStartedRef.current = true;
            speechStartAtRef.current = now;
            voicedFramesRef.current = 0;
            speechBufsRef.current = [...preSpeechRef.current];
            preSpeechRef.current = [];
            onStateChange?.('listening', currentLanguageRef.current === 'te' ? TELUGU_LIVE_STATUS_TEXT.listeningActive : 'Listening...');
          }
          voicedFramesRef.current += 1;
          lastSpeechAtRef.current = now;
          speechBufsRef.current.push(f32);
          lastVoicedIdxRef.current = speechBufsRef.current.length;
        } else if (speechStartedRef.current) {
          speechBufsRef.current.push(f32);
          const dur = now - speechStartAtRef.current;
          const hangMs = dur < 1800 ? SILENCE_HANG_SHORT_MS : SILENCE_HANG_LONG_MS;
          if (now - lastSpeechAtRef.current > hangMs || dur > MAX_UTTERANCE_MS) {
            isProcessingRef.current = true;
            const trimEnd = Math.min(speechBufsRef.current.length, lastVoicedIdxRef.current + 2);
            const captured = speechBufsRef.current.slice(0, Math.max(1, trimEnd));
            const voiced = voicedFramesRef.current;
            speechBufsRef.current = [];
            preSpeechRef.current = [];
            speechStartedRef.current = false;
            voicedFramesRef.current = 0;
            if (captured.length < 7 || voiced < 3) {
              isProcessingRef.current = false;
              return;
            }
            processWavTurn(encodePCMToWav16k(captured, 16000), mySession);
          }
        } else {
          noiseFloorRef.current = noiseFloorRef.current * 0.92 + latestRms * 0.08;
          preSpeechRef.current.push(f32);
          while (preSpeechRef.current.length > 7) preSpeechRef.current.shift();
        }
      };

      engine.playSoftChime('connect');
      onStateChange?.('listening', isMutedRef.current ? 'Muted' : 'Listening');
      return true;
    },
    [currentLanguageRef, onAudioBlockedChange, onCaptionsChange, onMicErrorChange, onOrbLevels, onStateChange, processWavTurn, stop, stopPlayback]
  );

  const setMuted = useCallback((muted) => {
    isMutedRef.current = Boolean(muted);
    engineRef.current?.setMuted(Boolean(muted));
    onStateChange?.('listening', muted ? 'Muted' : 'Listening');
  }, [onStateChange]);

  const setChimesEnabled = useCallback((enabled) => {
    if (engineRef.current) engineRef.current.chimesEnabled = Boolean(enabled);
  }, []);

  const interrupt = useCallback(() => {
    if (turnAbortRef.current) {
      try { turnAbortRef.current.abort(); } catch {}
      turnAbortRef.current = null;
    }
    stopPlayback();
    isProcessingRef.current = false;
    speechStartedRef.current = false;
    onStateChange?.('listening', isMutedRef.current ? 'Muted' : 'Listening');
  }, [onStateChange, stopPlayback]);

  const resumeAudio = useCallback(async () => {
    if (!engineRef.current) return false;
    const ok = await engineRef.current.resumeAudio();
    if (ok) {
      onAudioBlockedChange?.(false);
      onStateChange?.(isAITalkingRef.current ? 'speaking' : 'listening', isMutedRef.current ? 'Muted' : 'Listening');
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
