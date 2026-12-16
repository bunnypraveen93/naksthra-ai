import { useCallback, useEffect, useRef, useState } from 'react';
import { API_ENDPOINTS } from '../config/endpoints';
import { buildLiveSystemPrompt, LANG_NAME_MAP, TELUGU_LIVE_STATUS_TEXT } from '../config/prompts';
import { callLiveChatModel, streamLiveChatModel } from '../services/chatApi';
import { trackAnalyticsEvent } from '../services/analytics';
import { warmNakshatraLocation } from '../services/locationService';
import { fetchSTTWithMeta, fetchTtsChunkAudio } from '../services/speechApi';
import { encodePCMToWav16k } from '../utils/audioWav';
import {
  analyzeLanguageSignal,
  getLangDirective,
  isLiveReplyLanguageMismatch,
  resolveTtsVoice
} from '../utils/language';
import { cleanTeluguOutput, sanitizeForSpeech, splitSpeechChunks } from '../utils/textCleaners';

/* ------------------------------------------------------------------ */
/* LATENCY, NOISE GUARD & CALL-FEEL TUNING KNOBS                      */
/* ------------------------------------------------------------------ */
const FRAME_SIZE = 1024;
const VAD_POLL_MS = 20;

// Adaptive end-of-speech endpointing (fast turnaround + consonant tail preservation)
const SILENCE_HANG_SHORT_MS = 350;
const SILENCE_HANG_LONG_MS = 470;
const TAIL_PAD_MS = 150;
const MAX_UTTERANCE_MS = 12000;
const MIN_UTTERANCE_MS = 220;
const LISTEN_ONSET_MS = 95;

// Smart Barge-in (duck first, interrupt only on sustained primary-user human speech)
const BARGE_IN_ENABLED = true;
const BARGE_IN_GRACE_MS = 300;
const BARGE_IN_DUCK_MS = 150;
const BARGE_IN_SPEAKING_MS = 300;
const BARGE_IN_THINKING_MS = 270;
const BARGE_IN_FADE_SEC = 0.035;

const RESTART_LISTEN_DELAY_MS = 15;
const AFTER_AI_COOLDOWN_MS = 210;
const LIVE_HISTORY_TURNS = 6;
const MAX_TTS_PREFETCH = 2;
const MAX_PROFILE_FRAMES = 120;

const GENERIC_PLACEHOLDERS_RE =
  /^(Connecting\.\.\.|Listening\.\.\.|Thinking\.\.\.|కనెక్ట్ అవుతోంది\.\.\.|ఏంటి విశేషాలు\?|వింటున్నాను\.\.\.|ఆలోచిస్తున్నాను\.\.\.)$/i;

const CAPTURE_WORKLET_CODE = `
class LivePcmCaptureProcessor extends AudioWorkletProcessor {
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch && ch.length) {
      this.port.postMessage(new Float32Array(ch));
    }
    return true;
  }
}
registerProcessor('live-pcm-capture', LivePcmCaptureProcessor);
`;

function createAudioContext(targetSampleRate = null) {
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return null;
  try {
    const opts = { latencyHint: 'interactive' };
    if (targetSampleRate) opts.sampleRate = targetSampleRate;
    return new AC(opts);
  } catch {
    try {
      return new AC({ latencyHint: 'interactive' });
    } catch {
      return new AC();
    }
  }
}

function linkAbortSignal(parentSignal, childCtrl) {
  if (!parentSignal) return () => { };
  if (parentSignal.aborted) {
    childCtrl.abort();
    return () => { };
  }
  const onAbort = () => childCtrl.abort();
  parentSignal.addEventListener('abort', onAbort, { once: true });
  return () => parentSignal.removeEventListener('abort', onAbort);
}

function resolveSttMode(sessionLang, liveLangMode) {
  if (liveLangMode === 'en' || liveLangMode === 'te') return liveLangMode;
  if (sessionLang === 'en') return 'en';
  if (sessionLang === 'te') return 'te';
  return 'auto';
}

function prewarmWorkerOrigins() {
  const urls = [
    API_ENDPOINTS.HEALTH,
    API_ENDPOINTS.SARVAM_STT,
    API_ENDPOINTS.GROQ_STT,
    API_ENDPOINTS.SARVAM_TTS_STREAM
  ].filter(Boolean);
  const origins = [
    ...new Set(
      urls
        .map((u) => {
          try {
            return new URL(u, window.location.origin).origin;
          } catch {
            return null;
          }
        })
        .filter(Boolean)
    )
  ];
  for (const origin of origins) {
    fetch(`${origin}/health`, { method: 'GET', mode: 'cors', cache: 'no-store' }).catch(() => { });
  }
}

// Removes ellipses, dashes, and repeated punctuation that cause slow-stretch & rush lag
function normalizeForSteadyProsody(text, langHint = null) {
  const clean = sanitizeForSpeech(text, langHint);
  if (!clean) return '';
  return clean
    .replace(/\.{2,}|…+/g, ', ')
    .replace(/\u2011/g, ' ')
    .replace(/\s*[—–]+\s*/g, ', ')
    .replace(/([!?]){2,}/g, '$1')
    .replace(/,\s*,+/g, ',')
    .replace(/^[,.\s]+/, '')
    .replace(/[,;:\s]+$/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function cosineSimilarity(a, b) {
  if (!a || !b || a.length !== b.length) return 1;
  let dot = 0;
  let magA = 0;
  let magB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    magA += a[i] * a[i];
    magB += b[i] * b[i];
  }
  const denom = Math.sqrt(magA) * Math.sqrt(magB);
  return denom > 1e-8 ? dot / denom : 0;
}

// First-peak autocorrelation human pitch (75Hz-340Hz) + ZCR (eliminates octave-halving self-rejection)
function analyzeTimeDomain(timeData, sampleRate) {
  const n = timeData.length;
  let energy = 0;
  let zeroCrossings = 0;
  for (let i = 0; i < n; i++) {
    const x = timeData[i];
    energy += x * x;
    if (i > 0 && ((x >= 0 && timeData[i - 1] < 0) || (x < 0 && timeData[i - 1] >= 0))) {
      zeroCrossings += 1;
    }
  }
  const rms = Math.sqrt(energy / n);
  const zcr = zeroCrossings / n;
  if (rms < 0.008) return { voiced: false, pitchHz: 0, clarity: 0, rms, zcr };

  const minLag = Math.max(2, Math.floor(sampleRate / 340));
  const maxLag = Math.min(Math.floor(sampleRate / 75), Math.floor(n / 2));
  const lagStep = sampleRate <= 24000 ? 1 : 2;
  const sampleStep = sampleRate <= 24000 ? 2 : 4;

  const lagCount = Math.floor((maxLag - minLag) / lagStep) + 1;
  const corrs = new Float32Array(lagCount);
  let maxCorr = 0;
  let maxIdx = -1;

  for (let idx = 0, lag = minLag; lag <= maxLag; lag += lagStep, idx++) {
    let sum = 0;
    let normA = 0;
    let normB = 0;
    const limit = n - lag;
    for (let i = 0; i < limit; i += sampleStep) {
      const x = timeData[i];
      const y = timeData[i + lag];
      sum += x * y;
      normA += x * x;
      normB += y * y;
    }
    const denom = Math.sqrt(normA * normB);
    const corr = denom > 1e-8 ? sum / denom : 0;
    corrs[idx] = corr;
    if (corr > maxCorr) {
      maxCorr = corr;
      maxIdx = idx;
    }
  }

  if (maxCorr < 0.52 || maxIdx < 0) {
    return { voiced: false, pitchHz: 0, clarity: maxCorr, rms, zcr };
  }

  let chosenIdx = maxIdx;
  const peakFloor = maxCorr * 0.9;
  for (let idx = 1; idx < lagCount - 1; idx++) {
    if (corrs[idx] >= peakFloor && corrs[idx] >= corrs[idx - 1] && corrs[idx] >= corrs[idx + 1]) {
      chosenIdx = idx;
      break;
    }
  }

  const chosenLag = minLag + chosenIdx * lagStep;
  const voiced = corrs[chosenIdx] >= 0.52 && zcr <= 0.25;
  return {
    voiced,
    pitchHz: chosenLag > 0 ? sampleRate / chosenLag : 0,
    clarity: corrs[chosenIdx],
    rms,
    zcr
  };
}

// 8-band vocal envelope (140Hz-3400Hz) + full-band vocalRatio vs >3600Hz hiss/claps
function extractVocalFeatures(freqData, sampleRate, fftSize) {
  const binHz = sampleRate / fftSize;
  const edges = [140, 280, 460, 700, 1020, 1450, 2000, 2650, 3400];
  const bands = new Float32Array(edges.length - 1);
  let vocalPowerSum = 0;
  let totalPowerSum = 0;
  let logPowerSum = 0;
  let vocalBinCount = 0;

  const minBin = Math.max(1, Math.floor(110 / binHz));
  const maxBin = Math.min(freqData.length - 1, Math.ceil(6800 / binHz));
  for (let b = minBin; b <= maxBin; b++) {
    const db = Number.isFinite(freqData[b]) ? Math.max(-100, freqData[b]) : -100;
    totalPowerSum += Math.pow(10, db / 10);
  }

  for (let k = 0; k < bands.length; k++) {
    const startBin = Math.max(1, Math.floor(edges[k] / binHz));
    const endBin = Math.min(freqData.length - 1, Math.ceil(edges[k + 1] / binHz));
    let bandSum = 0;
    for (let b = startBin; b <= endBin; b++) {
      const db = Number.isFinite(freqData[b]) ? Math.max(-100, freqData[b]) : -100;
      const p = Math.pow(10, db / 10);
      bandSum += p;
      logPowerSum += Math.log(Math.max(1e-12, p));
      vocalBinCount += 1;
    }
    bands[k] = bandSum;
    vocalPowerSum += bandSum;
  }

  let mag = 0;
  for (let k = 0; k < bands.length; k++) mag += bands[k] * bands[k];
  mag = Math.sqrt(mag) || 1;
  for (let k = 0; k < bands.length; k++) bands[k] /= mag;

  const meanVocalPower = vocalBinCount > 0 ? vocalPowerSum / vocalBinCount : 1e-12;
  const geoMean = vocalBinCount > 0 ? Math.exp(logPowerSum / vocalBinCount) : 1e-12;
  const spectralFlatness = Math.min(1, geoMean / Math.max(1e-12, meanVocalPower));

  const vocalRatio = totalPowerSum > 1e-12 ? vocalPowerSum / totalPowerSum : 0;
  const vocalDb = 10 * Math.log10(Math.max(1e-12, meanVocalPower));
  return { bands, vocalRatio, vocalDb, spectralFlatness };
}

function buildVoiceSnapshot(frames) {
  if (!frames || frames.length < 4) return null;
  const avgBands = new Float32Array(frames[0].bands.length);
  let pitchSum = 0;
  let rmsSum = 0;
  for (const f of frames) {
    for (let i = 0; i < avgBands.length; i++) avgBands[i] += f.bands[i];
    pitchSum += f.pitchHz;
    rmsSum += f.rms;
  }
  for (let i = 0; i < avgBands.length; i++) avgBands[i] /= frames.length;
  return {
    bands: avgBands,
    pitchHz: pitchSum / frames.length,
    rms: rmsSum / frames.length,
    count: frames.length
  };
}

// Balanced silence trim: removes dead TTS lead/tail while keeping natural 16ms/28ms breath cushion
function trimAudioBufferSilence(ctx, buffer, threshold = 0.004) {
  if (!ctx || !buffer || buffer.length < 256) return buffer;
  const ch0 = buffer.getChannelData(0);
  const sr = buffer.sampleRate;
  const leadPad = Math.floor(sr * 0.016);
  const tailPad = Math.floor(sr * 0.028);
  let start = 0;
  while (start < ch0.length && Math.abs(ch0[start]) < threshold) start += 4;
  let end = ch0.length - 1;
  while (end > start && Math.abs(ch0[end]) < threshold) end -= 4;
  if (end <= start) return buffer;
  const sIdx = Math.max(0, start - leadPad);
  const eIdx = Math.min(ch0.length, end + tailPad);
  const trimmedLen = eIdx - sIdx;
  if (trimmedLen <= 0 || trimmedLen >= buffer.length * 0.96) return buffer;
  const out = ctx.createBuffer(buffer.numberOfChannels, trimmedLen, sr);
  const fadeSamples = Math.min(Math.floor(sr * 0.004), Math.floor(trimmedLen / 4));
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    const dest = out.getChannelData(c);
    dest.set(buffer.getChannelData(c).subarray(sIdx, eIdx));
    for (let i = 0; i < fadeSamples; i++) {
      const g = i / fadeSamples;
      dest[i] *= g;
      dest[trimmedLen - 1 - i] *= g;
    }
  }
  return out;
}

function computeTailEndIndex(chunks, lastActiveIdx, sampleRate, tailPadMs) {
  const needSamples = Math.floor((sampleRate * tailPadMs) / 1000);
  let added = 0;
  let endIdx = Math.min(chunks.length, Math.max(1, lastActiveIdx));
  while (endIdx < chunks.length && added < needSamples) {
    added += chunks[endIdx].length;
    endIdx += 1;
  }
  return endIdx;
}

export function useLiveMode({
  conversationHistoryRef,
  currentLanguageRef,
  appendUserMessage,
  appendCompletedAIMessage,
  showErrorToast,
  onBeforeOpen
}) {
  const [isLiveActive, setIsLiveActive] = useState(false);
  const [liveState, setLiveState] = useState('listening'); // 'listening' | 'thinking' | 'speaking'
  const [liveStatusText, setLiveStatusText] = useState('Listening');
  const [liveTranscript, setLiveTranscript] = useState('');
  const [tapBlink, setTapBlink] = useState(false);
  const [liveLangMode, setLiveLangMode] = useState('auto');

  const liveOrbGlowRef = useRef(null);
  const livePlayerRef = useRef(null);

  const isLiveActiveRef = useRef(false);
  const isAITalkingRef = useRef(false);
  const isProcessingTurnRef = useRef(false);
  const liveLangModeRef = useRef('auto');

  // Playback audio state
  const currentAudioSourceRef = useRef(null);
  const currentBlobUrlRef = useRef(null);
  const activeAudioSourcesRef = useRef([]);
  const currentTurnGainRef = useRef(null);
  const currentTurnGainSessionRef = useRef(0);
  const isDuckedRef = useRef(false);
  const aiPlaybackRmsRef = useRef(0);
  const liveTurnAbortCtrlRef = useRef(null);
  const livePlaybackSessionRef = useRef(0);
  const liveAnalyserNodeRef = useRef(null);
  const livePulseRafIdRef = useRef(null);
  const playbackAudioCtxRef = useRef(null);
  const keepAliveOscRef = useRef(null);
  const keepAliveGainRef = useRef(null);

  // Mic capture & hardware bandpass filter chain
  const mediaStreamRef = useRef(null);
  const recorderCtxRef = useRef(null);
  const micSourceNodeRef = useRef(null);
  const highpassNodeRef = useRef(null);
  const lowpassNodeRef = useRef(null);
  const micAnalyserNodeRef = useRef(null);
  const processorNodeRef = useRef(null);
  const silentGainNodeRef = useRef(null);
  const workletUrlRef = useRef(null);
  const vadLoopTimerRef = useRef(null);
  const lastVadTickAtRef = useRef(0);
  const micTimeDataRef = useRef(null);
  const micFreqDataRef = useRef(null);

  // Adaptive mean-bin noise floor & Primary User Voice Profile
  const noiseFloorDbRef = useRef(-68);
  const calibrationFramesRef = useRef(0);
  const userVoiceProfileRef = useRef(null);
  const manualOverrideBoostRef = useRef(false);
  const pendingVoiceFramesRef = useRef([]);
  const onsetMsRef = useRef(0);

  const preSpeechBufferRef = useRef([]);
  const preSpeechSamplesRef = useRef(0);
  const pcmChunksRef = useRef([]);
  const speechStartedRef = useRef(false);
  const lastSpeechTimeRef = useRef(0);
  const speechStartTimeRef = useRef(0);
  const activeSpeechFramesRef = useRef(0);
  const lastSpeechChunkIdxRef = useRef(0);

  const bargeMsRef = useRef(0);
  const aiSpeechStartedAtRef = useRef(0);
  const lastAIEndAtRef = useRef(0);

  // Sticky session language lock
  const sessionLangRef = useRef(null);
  const lastLiveTurnLangRef = useRef(null);
  const tapBlinkTimerRef = useRef(null);

  const updateLiveDisplay = useCallback((state, badgeText, transcriptText) => {
    setLiveState(state || 'listening');
    const upper = String(badgeText || '').toUpperCase();
    if (upper === 'CONNECTING...') setLiveStatusText('Connecting...');
    else if (upper === 'MIC BLOCKED') setLiveStatusText('Microphone access needed');
    else if (state === 'thinking') setLiveStatusText('Thinking');
    else if (state === 'speaking') setLiveStatusText('Speaking');
    else setLiveStatusText('Listening');

    const raw = String(transcriptText || '').trim();
    setLiveTranscript(GENERIC_PLACEHOLDERS_RE.test(raw) ? '' : raw);
  }, []);

  const getPlaybackAudioContext = useCallback(() => {
    if (!playbackAudioCtxRef.current || playbackAudioCtxRef.current.state === 'closed') {
      const ctx = createAudioContext();
      if (ctx) playbackAudioCtxRef.current = ctx;
      liveAnalyserNodeRef.current = null;
      keepAliveOscRef.current = null;
      keepAliveGainRef.current = null;
    }
    return playbackAudioCtxRef.current;
  }, []);

  const ensurePlaybackUnlocked = useCallback(() => {
    try {
      const ctx = getPlaybackAudioContext();
      if (!ctx) return;
      if (ctx.state === 'suspended') ctx.resume().catch(() => { });
      if (!keepAliveOscRef.current) {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        gain.gain.value = 0.00001;
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start();
        keepAliveOscRef.current = osc;
        keepAliveGainRef.current = gain;
      }
    } catch { }
  }, [getPlaybackAudioContext]);

  const ensureLivePlaybackNodes = useCallback((ctx) => {
    if (!liveAnalyserNodeRef.current || liveAnalyserNodeRef.current.context !== ctx) {
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      analyser.connect(ctx.destination);
      liveAnalyserNodeRef.current = analyser;
    }
    return liveAnalyserNodeRef.current;
  }, []);

  const getOrCreateTurnGain = useCallback(
    (ctx, sessionId) => {
      if (
        currentTurnGainRef.current &&
        currentTurnGainRef.current.context === ctx &&
        currentTurnGainSessionRef.current === sessionId
      ) {
        return currentTurnGainRef.current;
      }
      const gain = ctx.createGain();
      gain.gain.value = 1.0;
      gain.connect(ensureLivePlaybackNodes(ctx));
      currentTurnGainRef.current = gain;
      currentTurnGainSessionRef.current = sessionId;
      isDuckedRef.current = false;
      return gain;
    },
    [ensureLivePlaybackNodes]
  );

  const setPlaybackDucked = useCallback((ducked) => {
    const next = Boolean(ducked);
    if (isDuckedRef.current === next) return;
    isDuckedRef.current = next;

    const ctx = playbackAudioCtxRef.current;
    const gainNode = currentTurnGainRef.current;
    if (ctx && gainNode) {
      const now = ctx.currentTime;
      gainNode.gain.cancelScheduledValues(now);
      gainNode.gain.setValueAtTime(Math.max(0.0001, gainNode.gain.value), now);
      gainNode.gain.linearRampToValueAtTime(next ? 0.28 : 1.0, now + (next ? 0.055 : 0.1));
    }

    const player = livePlayerRef.current;
    if (player) {
      player.volume = next ? 0.28 : 1.0;
    }
  }, []);

  const pauseMicForAI = useCallback(() => {
    aiSpeechStartedAtRef.current = Date.now();
    isProcessingTurnRef.current = false;
    bargeMsRef.current = 0;
    onsetMsRef.current = 0;
    pendingVoiceFramesRef.current = [];
    if (BARGE_IN_ENABLED) return;
    if (mediaStreamRef.current) mediaStreamRef.current.getAudioTracks().forEach((t) => (t.enabled = false));
    if (recorderCtxRef.current?.state === 'running') recorderCtxRef.current.suspend().catch(() => { });
  }, []);

  const stopOrbVoicePulse = useCallback(() => {
    aiPlaybackRmsRef.current = 0;
    if (livePulseRafIdRef.current) {
      cancelAnimationFrame(livePulseRafIdRef.current);
      livePulseRafIdRef.current = null;
    }
    const glow = liveOrbGlowRef.current;
    if (glow) {
      glow.style.transform = '';
      glow.style.opacity = '';
    }
  }, []);

  const startOrbVoicePulse = useCallback(
    (analyser) => {
      stopOrbVoicePulse();
      if (!analyser) return;
      const buf = new Uint8Array(analyser.frequencyBinCount);
      const tick = () => {
        if (!isAITalkingRef.current || !isLiveActiveRef.current) {
          stopOrbVoicePulse();
          return;
        }
        analyser.getByteTimeDomainData(buf);
        let sum = 0;
        for (let i = 0; i < buf.length; i++) {
          const v = (buf[i] - 128) / 128;
          sum += v * v;
        }
        const rawRms = Math.sqrt(sum / buf.length);
        aiPlaybackRmsRef.current = rawRms;

        const glow = liveOrbGlowRef.current;
        if (glow) {
          const scaled = Math.min(1, rawRms * 3.4);
          glow.style.transform = `scale(${(1.12 + scaled * 0.28).toFixed(3)})`;
          glow.style.opacity = `${(0.86 + scaled * 0.14).toFixed(3)}`;
        }
        livePulseRafIdRef.current = requestAnimationFrame(tick);
      };
      livePulseRafIdRef.current = requestAnimationFrame(tick);
    },
    [stopOrbVoicePulse]
  );

  const stopAudioPlayback = useCallback(
    (fadeSec = 0) => {
      livePlaybackSessionRef.current += 1;
      lastAIEndAtRef.current = Date.now();
      isDuckedRef.current = false;
      aiPlaybackRmsRef.current = 0;
      stopOrbVoicePulse();

      const dyingGain = currentTurnGainRef.current;
      const dyingSources = activeAudioSourcesRef.current;
      currentTurnGainRef.current = null;
      currentTurnGainSessionRef.current = 0;
      activeAudioSourcesRef.current = [];

      const ctx = playbackAudioCtxRef.current;
      if (fadeSec > 0 && ctx && dyingGain && dyingSources.length > 0) {
        try {
          const now = ctx.currentTime;
          dyingGain.gain.cancelScheduledValues(now);
          dyingGain.gain.setValueAtTime(Math.max(0.0001, dyingGain.gain.value), now);
          dyingGain.gain.linearRampToValueAtTime(0.0001, now + fadeSec);
        } catch { }
        setTimeout(() => {
          for (const src of dyingSources) {
            try {
              src.onended = null;
              src.stop();
              src.disconnect();
            } catch { }
          }
          try {
            dyingGain.disconnect();
          } catch { }
        }, Math.ceil(fadeSec * 1000) + 12);
      } else {
        for (const src of dyingSources) {
          try {
            src.onended = null;
            src.stop();
            src.disconnect();
          } catch { }
        }
        if (dyingGain) {
          try {
            dyingGain.disconnect();
          } catch { }
        }
      }

      try {
        currentAudioSourceRef.current?.stop();
      } catch { }
      currentAudioSourceRef.current = null;

      const player = livePlayerRef.current;
      if (player) {
        player.pause();
        player.currentTime = 0;
        player.volume = 1.0;
        player.onended = null;
        player.onerror = null;
      }
      if (currentBlobUrlRef.current) {
        URL.revokeObjectURL(currentBlobUrlRef.current);
        currentBlobUrlRef.current = null;
      }
      if ('speechSynthesis' in window) window.speechSynthesis.cancel();
      isAITalkingRef.current = false;
    },
    [stopOrbVoicePulse]
  );

  const confirmPrimaryUserProfile = useCallback((snapshot) => {
    if (!snapshot || snapshot.count < 4) return;
    if (!userVoiceProfileRef.current) {
      userVoiceProfileRef.current = {
        bands: new Float32Array(snapshot.bands),
        pitchHz: snapshot.pitchHz,
        loudnessRms: snapshot.rms,
        turns: 1
      };
      manualOverrideBoostRef.current = false;
      return;
    }

    const alpha = manualOverrideBoostRef.current ? 0.35 : 0.16;
    manualOverrideBoostRef.current = false;
    const p = userVoiceProfileRef.current;
    for (let i = 0; i < p.bands.length; i++) {
      p.bands[i] = p.bands[i] * (1 - alpha) + snapshot.bands[i] * alpha;
    }
    p.pitchHz = p.pitchHz * (1 - alpha) + snapshot.pitchHz * alpha;
    p.loudnessRms = p.loudnessRms * (1 - alpha) + snapshot.rms * alpha;
    p.turns += 1;
  }, []);

  const resolveLiveTurnLanguage = useCallback(
    (transcript, sttMeta = null) => {
      if (liveLangModeRef.current === 'te' || liveLangModeRef.current === 'en') {
        sessionLangRef.current = liveLangModeRef.current;
        return { lang: liveLangModeRef.current, locked: true };
      }

      const currentLocked = sessionLangRef.current;
      const sig = analyzeLanguageSignal(transcript, true, sttMeta, currentLocked, liveLangModeRef.current);

      if (sig.strength === 'explicit') {
        sessionLangRef.current = sig.lang;
        return { lang: sig.lang, locked: true };
      }

      if (currentLocked) {
        return { lang: currentLocked, locked: true };
      }

      if (
        sig.isBackchannel ||
        sig.strength === 'neutral' ||
        sig.strength === 'weak' ||
        sig.strength === 'weak_noise'
      ) {
        return { lang: currentLanguageRef.current || 'en', locked: false };
      }

      sessionLangRef.current = sig.lang;
      return { lang: sig.lang, locked: true };
    },
    [currentLanguageRef]
  );

  const startContinuousListeningRef = useRef(null);

  const resumeIdleListening = useCallback(() => {
    if (!isLiveActiveRef.current || isAITalkingRef.current) return;
    isProcessingTurnRef.current = false;
    if (speechStartedRef.current) return;

    const micAlive =
      recorderCtxRef.current &&
      recorderCtxRef.current.state !== 'closed' &&
      mediaStreamRef.current &&
      mediaStreamRef.current.getTracks().some((t) => t.readyState === 'live');

    if (micAlive && vadLoopTimerRef.current) {
      mediaStreamRef.current.getAudioTracks().forEach((t) => (t.enabled = true));
      if (recorderCtxRef.current.state === 'suspended') {
        recorderCtxRef.current.resume().catch(() => { });
      }
      updateLiveDisplay(
        'listening',
        'LISTENING',
        currentLanguageRef.current === 'te' ? TELUGU_LIVE_STATUS_TEXT.listeningIdle : 'Listening...'
      );
      return;
    }

    startContinuousListeningRef.current?.();
  }, [currentLanguageRef, updateLiveDisplay]);

  const scheduleListenRestart = useCallback(
    (delay = RESTART_LISTEN_DELAY_MS) => {
      lastAIEndAtRef.current = Date.now();
      isProcessingTurnRef.current = false;
      if (!isLiveActiveRef.current) return;
      setTimeout(() => {
        if (isLiveActiveRef.current && !isAITalkingRef.current) resumeIdleListening();
      }, delay);
    },
    [resumeIdleListening]
  );

  const fallbackBrowserSpeech = useCallback(
    (text, lang = currentLanguageRef.current) => {
      return new Promise((resolve) => {
        const done = () => {
          isAITalkingRef.current = false;
          scheduleListenRestart();
          resolve();
        };
        if ('speechSynthesis' in window) {
          const localeMap = {
            en: 'en-IN',
            te: 'te-IN',
            hi: 'hi-IN',
            mr: 'mr-IN',
            ta: 'ta-IN',
            ml: 'ml-IN',
            kn: 'kn-IN',
            bn: 'bn-IN',
            gu: 'gu-IN',
            pa: 'pa-IN',
            or: 'or-IN',
            es: 'es-ES',
            fr: 'fr-FR',
            de: 'de-DE',
            ar: 'ar-SA',
            ja: 'ja-JP',
            ko: 'ko-KR',
            zh: 'zh-CN'
          };
          const steadyText = normalizeForSteadyProsody(text, lang);
          const u = new SpeechSynthesisUtterance(steadyText);
          u.lang = localeMap[lang] || 'en-IN';
          u.rate = 1.0;
          isAITalkingRef.current = true;
          pauseMicForAI();
          updateLiveDisplay('speaking', 'SPEAKING', `"${steadyText}"`);
          u.onend = u.onerror = done;
          window.speechSynthesis.speak(u);
        } else {
          done();
        }
      });
    },
    [currentLanguageRef, pauseMicForAI, scheduleListenRestart, updateLiveDisplay]
  );

  const playAudioBuffersSequentialWithElement = useCallback(
    async (items, displayText, signal) => {
      stopAudioPlayback();
      const mySession = livePlaybackSessionRef.current;
      isAITalkingRef.current = true;
      pauseMicForAI();
      updateLiveDisplay('speaking', 'SPEAKING', `"${displayText}"`);

      const player = livePlayerRef.current;
      for (const item of items) {
        if (mySession !== livePlaybackSessionRef.current || !isLiveActiveRef.current || (signal && signal.aborted)) {
          return;
        }
        await new Promise(async (resolve) => {
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            if (currentBlobUrlRef.current) {
              URL.revokeObjectURL(currentBlobUrlRef.current);
              currentBlobUrlRef.current = null;
            }
            resolve();
          };
          try {
            if (!player) {
              finish();
              return;
            }
            player.volume = isDuckedRef.current ? 0.28 : 1.0;
            player.playbackRate = 1.0;
            currentBlobUrlRef.current = URL.createObjectURL(
              new Blob([item.arrayBuffer], { type: item.mimeType || 'audio/mpeg' })
            );
            player.src = currentBlobUrlRef.current;
            player.onended = finish;
            player.onerror = finish;
            await player.play();
          } catch (err) {
            console.warn('Live element playback error:', err);
            finish();
          }
        });
      }

      if (mySession === livePlaybackSessionRef.current) {
        isAITalkingRef.current = false;
        scheduleListenRestart();
      }
    },
    [pauseMicForAI, scheduleListenRestart, stopAudioPlayback, updateLiveDisplay]
  );

  const playPipelinedChunksWebAudio = useCallback(
    async (chunkPromises, firstAudio, displayText, signal) => {
      const ctx = getPlaybackAudioContext();
      if (!ctx || typeof ctx.decodeAudioData !== 'function') return false;

      stopAudioPlayback();
      const mySession = livePlaybackSessionRef.current;
      isAITalkingRef.current = true;
      pauseMicForAI();
      updateLiveDisplay('speaking', 'SPEAKING', `"${displayText}"`);
      if (ctx.state === 'suspended') await ctx.resume().catch(() => { });

      const turnGain = getOrCreateTurnGain(ctx, mySession);
      startOrbVoicePulse(liveAnalyserNodeRef.current);

      const decodedPromises = chunkPromises.map((p, idx) =>
        (idx === 0 ? Promise.resolve(firstAudio) : p).then(async (item) => {
          if (!item || !item.arrayBuffer) return null;
          const decoded = await ctx.decodeAudioData(item.arrayBuffer.slice(0));
          return trimAudioBufferSilence(ctx, decoded);
        })
      );

      let nextScheduleTime = ctx.currentTime + 0.01;
      let lastSource = null;
      let scheduledCount = 0;

      for (let i = 0; i < decodedPromises.length; i++) {
        if (mySession !== livePlaybackSessionRef.current || !isLiveActiveRef.current || (signal && signal.aborted)) {
          return true;
        }
        let decoded = null;
        try {
          decoded = await decodedPromises[i];
        } catch (err) {
          if (err?.name === 'AbortError') return true;
          console.warn(`[Live] Chunk ${i + 1} fetch/decode error:`, err);
          if (scheduledCount === 0) {
            stopAudioPlayback();
            return false;
          }
          continue;
        }
        if (mySession !== livePlaybackSessionRef.current || !isLiveActiveRef.current || (signal && signal.aborted)) {
          return true;
        }
        if (!decoded) continue;

        const src = ctx.createBufferSource();
        src.buffer = decoded;
        src.playbackRate.value = 1.0;
        src.connect(turnGain);
        // Clean sequential scheduling (no negative overlap rushing between sentences)
        const startAt = Math.max(ctx.currentTime + 0.008, nextScheduleTime);
        src.start(startAt);
        nextScheduleTime = startAt + decoded.duration;
        activeAudioSourcesRef.current.push(src);
        lastSource = src;
        scheduledCount++;
      }

      if (!scheduledCount || !lastSource) {
        stopAudioPlayback();
        return false;
      }

      await new Promise((resolve) => {
        let settled = false;
        let safetyTimer = null;
        const finish = () => {
          if (settled) return;
          settled = true;
          if (safetyTimer) clearTimeout(safetyTimer);
          if (mySession === livePlaybackSessionRef.current) {
            stopOrbVoicePulse();
            activeAudioSourcesRef.current = [];
            isAITalkingRef.current = false;
            scheduleListenRestart();
          }
          resolve();
        };
        lastSource.onended = finish;
        const remainMs = Math.max(150, Math.ceil((nextScheduleTime - ctx.currentTime) * 1000) + 150);
        safetyTimer = setTimeout(finish, remainMs);
      });
      return true;
    },
    [
      getOrCreateTurnGain,
      getPlaybackAudioContext,
      pauseMicForAI,
      scheduleListenRestart,
      startOrbVoicePulse,
      stopAudioPlayback,
      stopOrbVoicePulse,
      updateLiveDisplay
    ]
  );

  const speakAIResponse = useCallback(
    async (text, signal = null, hintLang = null) => {
      if (!isLiveActiveRef.current) return;
      const cleanText = normalizeForSteadyProsody(text, hintLang);
      if (!cleanText) {
        resumeIdleListening();
        return;
      }

      const baseLang = hintLang || sessionLangRef.current || currentLanguageRef.current || 'en';
      const voice = resolveTtsVoice(cleanText, baseLang);
      const resolvedLang = voice.lang;
      const chunks = splitSpeechChunks(cleanText).map((ch) => normalizeForSteadyProsody(ch, resolvedLang)).filter(Boolean);
      if (chunks.length === 0) {
        resumeIdleListening();
        return;
      }
      const ttsT0 = performance.now();

      const firstPromise = fetchTtsChunkAudio(
        chunks[0],
        voice.targetLang,
        voice.speaker,
        voice.useEl,
        signal,
        voice.model,
        voice
      );

      try {
        const firstAudio = await firstPromise;
        console.log(
          `[Live] TTS chunk-1 (${firstAudio?.provider || 'none'}, lang=${resolvedLang}, ${chunks.length} chunks): ${(
            performance.now() - ttsT0
          ).toFixed(0)}ms`
        );
        if ((signal && signal.aborted) || !isLiveActiveRef.current) return;

        if (!firstAudio) {
          await fallbackBrowserSpeech(cleanText, resolvedLang);
          return;
        }

        const chunkPromises = [
          Promise.resolve(firstAudio),
          ...chunks
            .slice(1)
            .map((ch) =>
              fetchTtsChunkAudio(ch, voice.targetLang, voice.speaker, voice.useEl, signal, voice.model, voice)
            )
        ];

        const playedViaWebAudio = await playPipelinedChunksWebAudio(chunkPromises, firstAudio, cleanText, signal);
        if (!playedViaWebAudio && !(signal && signal.aborted) && isLiveActiveRef.current) {
          const resolvedItems = (await Promise.all(chunkPromises.map((p) => p.catch(() => null)))).filter(
            (x) => x && x.arrayBuffer
          );
          if (resolvedItems.length > 0) {
            await playAudioBuffersSequentialWithElement(resolvedItems, cleanText, signal);
          } else {
            await fallbackBrowserSpeech(cleanText, resolvedLang);
          }
        }
      } catch (err) {
        if (err?.name === 'AbortError' || !isLiveActiveRef.current) return;
        console.warn('[Live] TTS pipeline fallback:', err);
        await fallbackBrowserSpeech(cleanText, resolvedLang);
      }
    },
    [
      currentLanguageRef,
      fallbackBrowserSpeech,
      playAudioBuffersSequentialWithElement,
      playPipelinedChunksWebAudio,
      resumeIdleListening
    ]
  );

  // Streaming speaker: balanced chunk lengths + steady prosody cleanup (fixes slow/fast TTS speed jumps)
  const createLiveSpeaker = useCallback(
    (signal, hintLang, onEarlyMismatch = null) => {
      const ctx = getPlaybackAudioContext();
      stopAudioPlayback();
      const mySession = livePlaybackSessionRef.current;

      let buf = '';
      let count = 0;
      let emittedCount = 0;
      let cancelled = false;
      let mismatched = false;
      let began = false;
      const spoken = new Set();

      let nextTime = 0;
      let lastSource = null;
      let scheduled = 0;
      const fetchedByIndex = [];

      const queue = [];
      let inFlight = 0;
      let firstChunkSettled = false;
      let drainChain = Promise.resolve();

      const dead = () =>
        cancelled ||
        mismatched ||
        mySession !== livePlaybackSessionRef.current ||
        !isLiveActiveRef.current ||
        (signal && signal.aborted);

      const flushQueuedPromises = () => {
        for (const item of queue) {
          if (!item.started) {
            item.started = true;
            item.resolveFetch(Promise.resolve(null));
          }
        }
      };

      const onSignalAbort = () => {
        cancelled = true;
        flushQueuedPromises();
      };
      if (signal) {
        if (signal.aborted) onSignalAbort();
        else signal.addEventListener('abort', onSignalAbort, { once: true });
      }
      const detachAbort = () => {
        if (signal) signal.removeEventListener('abort', onSignalAbort);
      };

      function begin() {
        if (began) return;
        began = true;
        isAITalkingRef.current = true;
        pauseMicForAI();
        updateLiveDisplay('speaking', 'SPEAKING', '');
        getOrCreateTurnGain(ctx, mySession);
        startOrbVoicePulse(liveAnalyserNodeRef.current);
        nextTime = ctx.currentTime + 0.014;
      }

      function pumpFetches() {
        if (dead()) {
          flushQueuedPromises();
          return;
        }
        const limit = firstChunkSettled ? MAX_TTS_PREFETCH : 1;
        for (const item of queue) {
          if (inFlight >= limit) break;
          if (item.started) continue;
          item.started = true;
          inFlight += 1;

          const p = fetchTtsChunkAudio(
            item.clean,
            item.voice.targetLang,
            item.voice.speaker,
            item.voice.useEl,
            signal,
            item.voice.model,
            item.voice
          )
            .then(async (audio) => {
              if (!audio || !audio.arrayBuffer || dead()) return null;
              fetchedByIndex[item.idx] = audio;
              if (!ctx) return { item: audio, decoded: null };
              try {
                const rawDecoded = await ctx.decodeAudioData(audio.arrayBuffer.slice(0));
                const decoded = trimAudioBufferSilence(ctx, rawDecoded);
                return { item: audio, decoded };
              } catch {
                return { item: audio, decoded: null };
              }
            })
            .catch(() => null)
            .finally(() => {
              inFlight = Math.max(0, inFlight - 1);
              if (!firstChunkSettled) firstChunkSettled = true;
              pumpFetches();
            });

          item.resolveFetch(p);
        }
      }

      function emit(seg, isFinalFlush = false) {
        const clean = normalizeForSteadyProsody(seg, hintLang);
        if (!clean || dead()) return;
        const spokenKey = clean.toLowerCase().replace(/\s+/g, ' ');
        if (spoken.has(spokenKey)) return;

        if (onEarlyMismatch && emittedCount === 0) {
          const latinWords = (clean.match(/[a-zA-Z]+/g) || []).length;
          const substantive = isFinalFlush || clean.length >= 28 || latinWords >= 5;
          if (substantive && isLiveReplyLanguageMismatch(clean, hintLang)) {
            mismatched = true;
            cancelled = true;
            flushQueuedPromises();
            onEarlyMismatch();
            return;
          }
        }

        const chunkIdx = emittedCount;
        emittedCount += 1;
        spoken.add(spokenKey);
        const voice = resolveTtsVoice(clean, hintLang);

        let resolveFetch;
        const fetchReady = new Promise((res) => {
          resolveFetch = res;
        });

        queue.push({ idx: chunkIdx, clean, voice, started: false, resolveFetch });
        pumpFetches();

        drainChain = drainChain.then(async () => {
          if (dead()) return;
          const resultPromise = await fetchReady;
          const entry = await resultPromise;
          if (!entry || !entry.decoded || dead()) return;
          if (ctx.state === 'suspended') await ctx.resume().catch(() => { });
          begin();

          const turnGain = getOrCreateTurnGain(ctx, mySession);
          const src = ctx.createBufferSource();
          src.buffer = entry.decoded;
          src.playbackRate.value = 1.0;
          src.connect(turnGain);
          // Clean sequential scheduling keeps natural rhythm between sentences without rushing
          const startAt = Math.max(ctx.currentTime + 0.008, nextTime);
          src.start(startAt);
          nextTime = startAt + entry.decoded.duration;
          activeAudioSourcesRef.current.push(src);
          lastSource = src;
          scheduled++;
        });
      }

      // Balanced UTF-16 chunk windows: keeps Telugu syllables intact without tiny isolated trailing words
      function drain(final) {
        while (!dead()) {
          const minSent = count === 0 ? 32 : 52;
          const re = /[.!?\u0964]+["')\]]*(?=\s)/g;
          let m;
          let cut = -1;
          while ((m = re.exec(buf))) {
            const matchText = m[0];
            // Never split mid-ellipsis ("...") or after abbreviations / numbered prefixes ("1.", "Dr.")
            if (/^\.{2,}/.test(matchText)) continue;
            const prefix = buf.slice(Math.max(0, m.index - 6), m.index + 1);
            if (/(?:\b(?:Dr|Mr|Mrs|Ms|Rs)|\d)\.$/i.test(prefix)) continue;
            const end = m.index + matchText.length;
            if (end >= minSent) {
              cut = end;
              break;
            }
          }
          const minClause = count === 0 ? 75 : 135;
          if (cut < 0 && !final && buf.length >= minClause) {
            const clauseRe = /[,;\u2014\u2013]+(?=\s)/g;
            let cm;
            while ((cm = clauseRe.exec(buf))) {
              const cEnd = cm.index + cm[0].length;
              if (cEnd >= (count === 0 ? 38 : 55)) {
                cut = cEnd;
                break;
              }
            }
          }
          const maxBeforeSpace = count === 0 ? 115 : 175;
          if (cut < 0 && !final && buf.length >= maxBeforeSpace) {
            const sp = buf.lastIndexOf(' ', maxBeforeSpace);
            if (sp >= (count === 0 ? 48 : 80)) cut = sp;
          }
          if (cut < 0) break;
          emit(buf.slice(0, cut), false);
          buf = buf.slice(cut).replace(/^\s+/, '');
          count++;
        }
        if (final && !dead() && buf.trim()) {
          emit(buf, true);
          buf = '';
          count++;
        }
      }

      return {
        push(d) {
          if (dead()) return;
          buf += d;
          drain(false);
        },
        end() {
          drain(true);
        },
        cancel() {
          cancelled = true;
          flushQueuedPromises();
          detachAbort();
        },
        didMismatch() {
          return mismatched;
        },
        hasStartedPlayback() {
          return began;
        },
        async finish(fullText) {
          await drainChain;
          detachAbort();
          if (dead()) return;
          if (!scheduled || !lastSource) {
            const orderedItems = fetchedByIndex.filter(Boolean);
            const cleanFull = normalizeForSteadyProsody(fullText, hintLang);
            if (orderedItems.length > 0) {
              await playAudioBuffersSequentialWithElement(orderedItems, cleanFull, signal);
              return;
            }
            stopAudioPlayback();
            await fallbackBrowserSpeech(cleanFull, hintLang);
            return;
          }
          await new Promise((resolve) => {
            let settled = false;
            let safetyTimer = null;
            const done = () => {
              if (settled) return;
              settled = true;
              if (safetyTimer) clearTimeout(safetyTimer);
              if (mySession === livePlaybackSessionRef.current) {
                stopOrbVoicePulse();
                activeAudioSourcesRef.current = [];
                isAITalkingRef.current = false;
                scheduleListenRestart(RESTART_LISTEN_DELAY_MS);
              }
              resolve();
            };
            lastSource.onended = done;
            const remainMs = Math.ceil((nextTime - ctx.currentTime) * 1000);
            safetyTimer = setTimeout(done, remainMs <= 0 ? 30 : remainMs + 120);
          });
        }
      };
    },
    [
      fallbackBrowserSpeech,
      getOrCreateTurnGain,
      getPlaybackAudioContext,
      pauseMicForAI,
      playAudioBuffersSequentialWithElement,
      scheduleListenRestart,
      startOrbVoicePulse,
      stopAudioPlayback,
      stopOrbVoicePulse,
      updateLiveDisplay
    ]
  );

  const processLiveUserVoice = useCallback(
    async (userVoiceText, signal = null, turnLang = null, prevLang = null, sttMeta = null) => {
      const roundTripT0 = performance.now();
      const previousTurnLang = prevLang || sessionLangRef.current || currentLanguageRef.current || 'en';
      const resolvedTurnLang = turnLang || resolveLiveTurnLanguage(userVoiceText, sttMeta).lang;
      currentLanguageRef.current = resolvedTurnLang;
      lastLiveTurnLangRef.current = sessionLangRef.current;

      updateLiveDisplay('thinking', 'THINKING', `"${userVoiceText}"`);

      const userHistoryEntry = { role: 'user', content: userVoiceText };
      conversationHistoryRef.current.push(userHistoryEntry);
      appendUserMessage(userVoiceText);

      let assistantCommitted = false;
      const rollbackUserHistoryIfAborted = () => {
        if (!assistantCommitted) {
          const hist = conversationHistoryRef.current;
          if (hist.length > 0 && hist[hist.length - 1] === userHistoryEntry) {
            hist.pop();
          }
        }
      };

      const targetLangName = LANG_NAME_MAP[resolvedTurnLang] || 'the user language';
      const liveSystemPrompt = buildLiveSystemPrompt({
        resolvedTurnLang,
        previousTurnLang,
        targetLangName,
        langDirective: getLangDirective(resolvedTurnLang, 'live')
      });
      const turnHistory =
        resolvedTurnLang !== previousTurnLang
          ? conversationHistoryRef.current.slice(-1)
          : conversationHistoryRef.current.slice(-LIVE_HISTORY_TURNS);

      try {
        const llmT0 = performance.now();
        const primaryLiveModel = resolvedTurnLang === 'en' ? 'openai/gpt-oss-20b' : 'openai/gpt-oss-120b';
        const primaryLiveEffort = 'low';

        const streamAbortCtrl = new AbortController();
        const unlinkStream = linkAbortSignal(signal, streamAbortCtrl);

        let activeSpeaker = createLiveSpeaker(streamAbortCtrl.signal, resolvedTurnLang, () => {
          streamAbortCtrl.abort();
        });

        let aiText = '';
        let firstTokenLogged = false;
        try {
          aiText = await streamLiveChatModel(
            primaryLiveModel,
            primaryLiveEffort,
            340,
            liveSystemPrompt,
            turnHistory,
            streamAbortCtrl.signal,
            resolvedTurnLang,
            previousTurnLang,
            sttMeta,
            (d) => {
              if (!firstTokenLogged) {
                firstTokenLogged = true;
                console.log(`[Live] LLM first token (${primaryLiveModel}): ${(performance.now() - llmT0).toFixed(0)}ms`);
              }
              activeSpeaker.push(d);
            }
          );
        } catch (e) {
          if (signal?.aborted) throw e;
          if (!activeSpeaker.didMismatch() && e?.name === 'AbortError') throw e;
          aiText = '';
        } finally {
          unlinkStream();
        }

        aiText = cleanTeluguOutput(aiText, 'live', resolvedTurnLang);
        let streamed = Boolean(aiText) && !activeSpeaker.didMismatch();
        if (streamed) {
          activeSpeaker.end();
        } else {
          activeSpeaker.cancel();
          if (activeSpeaker.hasStartedPlayback()) {
            stopAudioPlayback(BARGE_IN_FADE_SEC);
          }
        }

        if (activeSpeaker.didMismatch()) {
          streamed = false;
          aiText = '';
          stopAudioPlayback();
        }

        if (!streamed && activeSpeaker.didMismatch() && !(signal && signal.aborted)) {
          const retryPrompt = `CRITICAL: Reply ONLY in ${targetLangName} (${getLangDirective(
            resolvedTurnLang,
            'live'
          )}). Output 1-2 warm spoken sentences with zero markdown.`;
          const retrySpeaker = createLiveSpeaker(signal, resolvedTurnLang, null);
          try {
            const retried = await streamLiveChatModel(
              'openai/gpt-oss-120b',
              'low',
              360,
              liveSystemPrompt,
              [{ role: 'user', content: userVoiceText }],
              signal,
              resolvedTurnLang,
              previousTurnLang,
              sttMeta,
              (d) => retrySpeaker.push(d),
              retryPrompt
            );
            aiText = cleanTeluguOutput(retried, 'live', resolvedTurnLang);
            if (aiText) {
              retrySpeaker.end();
              activeSpeaker = retrySpeaker;
              streamed = true;
            } else {
              retrySpeaker.cancel();
              if (retrySpeaker.hasStartedPlayback()) stopAudioPlayback(BARGE_IN_FADE_SEC);
            }
          } catch (e) {
            retrySpeaker.cancel();
            if (retrySpeaker.hasStartedPlayback()) stopAudioPlayback(BARGE_IN_FADE_SEC);
            if (signal?.aborted || e?.name === 'AbortError') throw e;
            aiText = '';
          }
        }

        if (!aiText && !(signal && signal.aborted)) {
          aiText = await callLiveChatModel(
            primaryLiveModel,
            primaryLiveEffort,
            280,
            liveSystemPrompt,
            turnHistory,
            signal,
            resolvedTurnLang,
            previousTurnLang,
            sttMeta
          ).catch(() => '');
        }
        if (!aiText && !(signal && signal.aborted)) {
          const backupLiveModel =
            primaryLiveModel === 'openai/gpt-oss-120b' ? 'openai/gpt-oss-20b' : 'openai/gpt-oss-120b';
          aiText = await callLiveChatModel(
            backupLiveModel,
            'low',
            360,
            liveSystemPrompt,
            turnHistory,
            signal,
            resolvedTurnLang,
            previousTurnLang,
            sttMeta
          );
        }
        if (aiText && !streamed && isLiveReplyLanguageMismatch(aiText, resolvedTurnLang) && !(signal && signal.aborted)) {
          const retryPrompt = `CRITICAL: Reply ONLY in ${targetLangName} (${getLangDirective(
            resolvedTurnLang,
            'live'
          )}). Output 1-2 warm spoken sentences with zero markdown.`;
          const retried = await callLiveChatModel(
            'openai/gpt-oss-120b',
            'low',
            420,
            liveSystemPrompt,
            [{ role: 'user', content: userVoiceText }],
            signal,
            resolvedTurnLang,
            previousTurnLang,
            sttMeta,
            retryPrompt
          ).catch(() => '');
          if (retried && !isLiveReplyLanguageMismatch(retried, resolvedTurnLang)) {
            aiText = cleanTeluguOutput(retried, 'live', resolvedTurnLang);
          }
        }

        if ((signal && signal.aborted) || !isLiveActiveRef.current) {
          rollbackUserHistoryIfAborted();
          return;
        }
        if (!aiText) {
          const fallbackReplies = {
            en: 'Hey, say that again?',
            te: 'మళ్ళీ ఒకసారి చెప్తారా అండి?',
            hi: 'जी, फिर से कहिएगा?',
            ta: 'மறுபடியும் சொல்லுங்க?',
            es: '¿Puedes repetir eso, por favor?',
            fr: "Tu peux répéter, s'il te plaît ?",
            de: 'Kannst du das bitte wiederholen?'
          };
          aiText = fallbackReplies[resolvedTurnLang] || 'Hey, say that again?';
        }

        console.log(`[Live] LLM: ${(performance.now() - llmT0).toFixed(0)}ms`);
        conversationHistoryRef.current.push({ role: 'assistant', content: aiText });
        assistantCommitted = true;
        appendCompletedAIMessage(aiText);
        console.log(`[Live] STT+LLM total before TTS: ${(performance.now() - roundTripT0).toFixed(0)}ms`);

        if (streamed) {
          updateLiveDisplay('speaking', 'SPEAKING', `"${normalizeForSteadyProsody(aiText, resolvedTurnLang)}"`);
          await activeSpeaker.finish(aiText);
        } else {
          await speakAIResponse(aiText, signal, resolvedTurnLang);
        }
      } catch (err) {
        rollbackUserHistoryIfAborted();
        if (err?.name === 'AbortError' || signal?.aborted || !isLiveActiveRef.current) return;
        console.warn('[Live] LLM error:', err);
        showErrorToast(err?.message || 'Voice response error. Please try again.');
        isProcessingTurnRef.current = false;
        if (isLiveActiveRef.current) setTimeout(() => resumeIdleListening(), 250);
      }
    },
    [
      appendCompletedAIMessage,
      appendUserMessage,
      conversationHistoryRef,
      createLiveSpeaker,
      currentLanguageRef,
      resolveLiveTurnLanguage,
      resumeIdleListening,
      showErrorToast,
      speakAIResponse,
      stopAudioPlayback,
      updateLiveDisplay
    ]
  );

  const processWavWithSTT = useCallback(
    async (wavBlob, voiceSnapshot = null) => {
      if (!isLiveActiveRef.current) return;
      if (liveTurnAbortCtrlRef.current) {
        try {
          liveTurnAbortCtrlRef.current.abort();
        } catch { }
      }
      liveTurnAbortCtrlRef.current = new AbortController();
      const signal = liveTurnAbortCtrlRef.current.signal;

      updateLiveDisplay(
        'thinking',
        'THINKING',
        currentLanguageRef.current === 'te' ? TELUGU_LIVE_STATUS_TEXT.thinking : 'Thinking...'
      );
      try {
        const sttT0 = performance.now();
        const sttMode = resolveSttMode(sessionLangRef.current, liveLangModeRef.current);
        const sttResult = await fetchSTTWithMeta(wavBlob, sttMode, true, signal);
        const transcript = (sttResult?.text || '').trim();
        console.log(
          `[Live] STT [mode=${sttMode}] (${sttResult?.languageCode || 'auto'} ${sttResult?.languageProbability || ''}): ${(
            performance.now() - sttT0
          ).toFixed(0)}ms`
        );
        if (signal.aborted || !isLiveActiveRef.current) return;
        if (!transcript || /^[\s.,!?…\-–—~"'`।]+$/u.test(transcript)) {
          resumeIdleListening();
          return;
        }

        confirmPrimaryUserProfile(voiceSnapshot);

        const prevLang = sessionLangRef.current || currentLanguageRef.current || 'en';
        const langOutcome = resolveLiveTurnLanguage(transcript, sttResult);
        const turnLang = langOutcome.lang;
        currentLanguageRef.current = turnLang;
        lastLiveTurnLangRef.current = sessionLangRef.current;

        console.log(
          `[Live] Language resolved: prev=${prevLang} -> turn=${turnLang} (locked=${langOutcome.locked}, session=${sessionLangRef.current})`
        );
        await processLiveUserVoice(transcript, signal, turnLang, prevLang, sttResult);
      } catch (err) {
        if (err?.name === 'AbortError' || signal.aborted || !isLiveActiveRef.current) return;
        isProcessingTurnRef.current = false;
        showErrorToast('Voice error. Retrying...');
        if (isLiveActiveRef.current) setTimeout(() => resumeIdleListening(), 250);
      } finally {
        if (!signal.aborted && !isAITalkingRef.current && !speechStartedRef.current) {
          isProcessingTurnRef.current = false;
        }
      }
    },
    [
      confirmPrimaryUserProfile,
      currentLanguageRef,
      processLiveUserVoice,
      resolveLiveTurnLanguage,
      resumeIdleListening,
      showErrorToast,
      updateLiveDisplay
    ]
  );

  const triggerBargeIn = useCallback(
    (now, elapsedBargeMs = 280) => {
      if (liveTurnAbortCtrlRef.current) {
        try {
          liveTurnAbortCtrlRef.current.abort();
        } catch { }
        liveTurnAbortCtrlRef.current = null;
      }
      isDuckedRef.current = false;
      stopAudioPlayback(BARGE_IN_FADE_SEC);
      isProcessingTurnRef.current = false;
      bargeMsRef.current = 0;
      onsetMsRef.current = 0;

      pcmChunksRef.current = [...preSpeechBufferRef.current];
      preSpeechBufferRef.current = [];
      preSpeechSamplesRef.current = 0;
      speechStartedRef.current = true;
      speechStartTimeRef.current = now - Math.min(400, elapsedBargeMs);
      lastSpeechTimeRef.current = now;
      activeSpeechFramesRef.current = Math.max(5, Math.ceil(elapsedBargeMs / VAD_POLL_MS));
      lastSpeechChunkIdxRef.current = pcmChunksRef.current.length;
      updateLiveDisplay(
        'listening',
        'LISTENING',
        currentLanguageRef.current === 'te' ? TELUGU_LIVE_STATUS_TEXT.listeningActive : 'Listening...'
      );
    },
    [currentLanguageRef, stopAudioPlayback, updateLiveDisplay]
  );

  const matchesPrimaryUser = useCallback((td, feat, strictGuard, snrDb = 0) => {
    const profile = userVoiceProfileRef.current;
    if (!profile) {
      return strictGuard ? td.rms >= 0.03 : td.rms >= 0.013;
    }

    const sim = cosineSimilarity(profile.bands, feat.bands);
    const rmsRatio = td.rms / Math.max(0.014, profile.loudnessRms);
    const pitchDiffRatio =
      td.pitchHz > 0 && profile.pitchHz > 0
        ? Math.abs(td.pitchHz - profile.pitchHz) / profile.pitchHz
        : 0;

    if (strictGuard) {
      return sim >= 0.7 && rmsRatio >= 0.42 && pitchDiffRatio <= 0.42;
    }

    const quietTimbreMatch = snrDb >= 14 && sim >= 0.64 && pitchDiffRatio <= 0.5 && td.rms >= 0.012;
    const normalMatch = sim >= 0.6 && rmsRatio >= 0.22 && pitchDiffRatio <= 0.52;
    return quietTimbreMatch || normalMatch;
  }, []);

  const handleIncomingPcmChunk = useCallback((chunk) => {
    if (!isLiveActiveRef.current || !recorderCtxRef.current) return;
    const sr = recorderCtxRef.current.sampleRate || 16000;

    if (speechStartedRef.current && !isProcessingTurnRef.current && !isAITalkingRef.current) {
      pcmChunksRef.current.push(chunk);
      return;
    }

    const aiBusyOrThinking = isAITalkingRef.current || isProcessingTurnRef.current;
    const maxPreMs = aiBusyOrThinking ? 520 : 250;
    const maxSamples = Math.floor((sr * maxPreMs) / 1000);

    preSpeechBufferRef.current.push(chunk);
    preSpeechSamplesRef.current += chunk.length;
    while (preSpeechSamplesRef.current > maxSamples && preSpeechBufferRef.current.length > 1) {
      const removed = preSpeechBufferRef.current.shift();
      preSpeechSamplesRef.current -= removed.length;
    }
  }, []);

  const pushVoiceFrame = useCallback((feat, td) => {
    if (pendingVoiceFramesRef.current.length < MAX_PROFILE_FRAMES) {
      pendingVoiceFramesRef.current.push({ bands: feat.bands, pitchHz: td.pitchHz, rms: td.rms });
    }
  }, []);

  const runVadTick = useCallback(() => {
    if (!isLiveActiveRef.current || !micAnalyserNodeRef.current || !recorderCtxRef.current) return;

    const analyser = micAnalyserNodeRef.current;
    const sr = recorderCtxRef.current.sampleRate || 16000;
    const timeData = micTimeDataRef.current;
    const freqData = micFreqDataRef.current;
    if (!timeData || !freqData) return;

    const now = Date.now();
    const dtMs =
      lastVadTickAtRef.current > 0
        ? Math.min(60, Math.max(10, now - lastVadTickAtRef.current))
        : VAD_POLL_MS;
    lastVadTickAtRef.current = now;

    analyser.getFloatTimeDomainData(timeData);
    analyser.getFloatFrequencyData(freqData);

    const td = analyzeTimeDomain(timeData, sr);
    const feat = extractVocalFeatures(freqData, sr, analyser.fftSize);

    if (calibrationFramesRef.current < 14) {
      calibrationFramesRef.current += 1;
      const safeDb = td.rms < 0.045 ? Math.min(-36, feat.vocalDb) : -62;
      noiseFloorDbRef.current =
        calibrationFramesRef.current === 1
          ? safeDb
          : noiseFloorDbRef.current * 0.72 + safeDb * 0.28;
      return;
    }

    if (
      !speechStartedRef.current &&
      (!td.voiced || feat.spectralFlatness > 0.45 || feat.vocalDb < noiseFloorDbRef.current + 6)
    ) {
      const alpha = feat.vocalDb < noiseFloorDbRef.current ? 0.16 : 0.03;
      noiseFloorDbRef.current = Math.min(
        -34,
        noiseFloorDbRef.current * (1 - alpha) + feat.vocalDb * alpha
      );
    }

    const aiBusy = isAITalkingRef.current;
    const thinking = isProcessingTurnRef.current && !aiBusy;
    const inPostEchoGuard = !aiBusy && now - lastAIEndAtRef.current < AFTER_AI_COOLDOWN_MS;
    const strictGuard = aiBusy || thinking || inPostEchoGuard;

    const echoBoostDb = aiBusy && aiPlaybackRmsRef.current > 0.06 ? 2.5 : 0;
    const snrDb = feat.vocalDb - noiseFloorDbRef.current;
    const minSnr = (strictGuard ? 13.0 : 8.5) + echoBoostDb;
    const minVocalRatio = strictGuard ? 0.56 : 0.46;
    const maxFlatness = strictGuard ? 0.36 : 0.45;

    const isPrimaryHumanSpeech =
      td.voiced &&
      snrDb >= minSnr &&
      feat.vocalRatio >= minVocalRatio &&
      feat.spectralFlatness <= maxFlatness &&
      matchesPrimaryUser(td, feat, strictGuard, snrDb);

    /* ---- Case A: AI Speaking or Thinking -> Duck first, confirm primary-user barge-in ---- */
    if (aiBusy || thinking) {
      if (!BARGE_IN_ENABLED) return;

      if (aiBusy && now - aiSpeechStartedAtRef.current < BARGE_IN_GRACE_MS) {
        bargeMsRef.current = 0;
        pendingVoiceFramesRef.current = [];
        return;
      }

      if (isPrimaryHumanSpeech) {
        bargeMsRef.current += dtMs;
        pushVoiceFrame(feat, td);

        if (aiBusy && bargeMsRef.current >= BARGE_IN_DUCK_MS) {
          setPlaybackDucked(true);
        }

        const needMs = aiBusy ? BARGE_IN_SPEAKING_MS : BARGE_IN_THINKING_MS;
        if (bargeMsRef.current >= needMs) {
          const elapsed = bargeMsRef.current;
          triggerBargeIn(now, elapsed);
        }
      } else {
        bargeMsRef.current = Math.max(0, bargeMsRef.current - dtMs * 2);
        if (bargeMsRef.current === 0) {
          pendingVoiceFramesRef.current = [];
          if (isDuckedRef.current) setPlaybackDucked(false);
        }
      }
      return;
    }

    /* ---- Case B: Idle Listening -> clean onset for primary human user ---- */
    if (!speechStartedRef.current) {
      if (isPrimaryHumanSpeech) {
        onsetMsRef.current += dtMs;
        pushVoiceFrame(feat, td);
        if (onsetMsRef.current >= LISTEN_ONSET_MS) {
          speechStartedRef.current = true;
          speechStartTimeRef.current = now - onsetMsRef.current;
          lastSpeechTimeRef.current = now;
          activeSpeechFramesRef.current = Math.max(4, Math.ceil(onsetMsRef.current / VAD_POLL_MS));
          onsetMsRef.current = 0;

          pcmChunksRef.current = [...preSpeechBufferRef.current];
          preSpeechBufferRef.current = [];
          preSpeechSamplesRef.current = 0;
          lastSpeechChunkIdxRef.current = pcmChunksRef.current.length;

          updateLiveDisplay(
            'listening',
            'LISTENING',
            currentLanguageRef.current === 'te' ? TELUGU_LIVE_STATUS_TEXT.listeningActive : 'Listening...'
          );
        }
      } else {
        onsetMsRef.current = Math.max(0, onsetMsRef.current - dtMs * 2);
        if (onsetMsRef.current === 0) pendingVoiceFramesRef.current = [];
      }
      return;
    }

    /* ---- Case C: Active Capture -> Primary-user keep-alive + Unvoiced consonant bridge ---- */
    const keepAliveSpeech =
      td.voiced &&
      snrDb >= 6.8 &&
      feat.vocalRatio >= 0.38 &&
      feat.spectralFlatness <= 0.48 &&
      matchesPrimaryUser(td, feat, false, snrDb);

    const isTrailingConsonant =
      !td.voiced &&
      snrDb >= 8.5 &&
      feat.vocalRatio >= 0.34 &&
      td.zcr <= 0.44 &&
      td.rms >= 0.014 &&
      now - lastSpeechTimeRef.current < 160;

    if (keepAliveSpeech) {
      activeSpeechFramesRef.current += 1;
      lastSpeechTimeRef.current = now;
      lastSpeechChunkIdxRef.current = pcmChunksRef.current.length;
      pushVoiceFrame(feat, td);
    } else if (isTrailingConsonant) {
      lastSpeechChunkIdxRef.current = pcmChunksRef.current.length;
    }

    const speechDur = now - speechStartTimeRef.current;
    const silenceMs = now - lastSpeechTimeRef.current;
    const silenceHangMs = speechDur < 1400 ? SILENCE_HANG_SHORT_MS : SILENCE_HANG_LONG_MS;

    if (silenceMs >= silenceHangMs || speechDur >= MAX_UTTERANCE_MS) {
      isProcessingTurnRef.current = true;
      bargeMsRef.current = 0;
      onsetMsRef.current = 0;

      const trimEnd = computeTailEndIndex(
        pcmChunksRef.current,
        lastSpeechChunkIdxRef.current,
        sr,
        TAIL_PAD_MS
      );
      const captured = pcmChunksRef.current.slice(0, trimEnd);
      const voicedFrames = activeSpeechFramesRef.current;
      const snapshot = buildVoiceSnapshot(pendingVoiceFramesRef.current);

      pcmChunksRef.current = [];
      preSpeechBufferRef.current = [];
      preSpeechSamplesRef.current = 0;
      pendingVoiceFramesRef.current = [];
      speechStartedRef.current = false;
      activeSpeechFramesRef.current = 0;

      const totalDurSec = captured.reduce((a, c) => a + c.length, 0) / sr;
      const voicedDurationMs = voicedFrames * VAD_POLL_MS;

      if (totalDurSec < MIN_UTTERANCE_MS / 1000 || voicedFrames < 4 || voicedDurationMs < 100) {
        isProcessingTurnRef.current = false;
        return;
      }

      processWavWithSTT(encodePCMToWav16k(captured, sr, { highPass: false }), snapshot);
    }
  }, [
    currentLanguageRef,
    matchesPrimaryUser,
    processWavWithSTT,
    pushVoiceFrame,
    setPlaybackDucked,
    triggerBargeIn,
    updateLiveDisplay
  ]);

  const runVadTickRef = useRef(runVadTick);
  useEffect(() => {
    runVadTickRef.current = runVadTick;
  }, [runVadTick]);

  const handleIncomingPcmChunkRef = useRef(handleIncomingPcmChunk);
  useEffect(() => {
    handleIncomingPcmChunkRef.current = handleIncomingPcmChunk;
  }, [handleIncomingPcmChunk]);

  const startContinuousListening = useCallback(async () => {
    if (!isLiveActiveRef.current || isAITalkingRef.current) return;
    if (speechStartedRef.current && !isProcessingTurnRef.current) return;

    isProcessingTurnRef.current = false;
    pcmChunksRef.current = [];
    preSpeechBufferRef.current = [];
    preSpeechSamplesRef.current = 0;
    pendingVoiceFramesRef.current = [];
    speechStartedRef.current = false;
    activeSpeechFramesRef.current = 0;
    lastSpeechChunkIdxRef.current = 0;
    bargeMsRef.current = 0;
    onsetMsRef.current = 0;
    lastVadTickAtRef.current = 0;

    if (!mediaStreamRef.current || mediaStreamRef.current.getTracks().every((t) => t.readyState === 'ended')) {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            channelCount: 1,
            sampleRate: 16000,
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true
          }
        });
        if (!isLiveActiveRef.current) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        mediaStreamRef.current = stream;
      } catch {
        if (!isLiveActiveRef.current) return;
        showErrorToast('Microphone permission denied.');
        updateLiveDisplay('listening', 'MIC BLOCKED', 'Please allow microphone access.');
        return;
      }
    } else {
      mediaStreamRef.current.getAudioTracks().forEach((t) => (t.enabled = true));
    }

    if (!recorderCtxRef.current || recorderCtxRef.current.state === 'closed') {
      const recCtx = createAudioContext(16000);
      const micSrc = recCtx.createMediaStreamSource(mediaStreamRef.current);

      const highpass = recCtx.createBiquadFilter();
      highpass.type = 'highpass';
      highpass.frequency.value = 115;
      highpass.Q.value = 0.707;

      const lowpass = recCtx.createBiquadFilter();
      lowpass.type = 'lowpass';
      lowpass.frequency.value = 3600;
      lowpass.Q.value = 0.707;

      const micAnalyser = recCtx.createAnalyser();
      micAnalyser.fftSize = recCtx.sampleRate <= 24000 ? 512 : 2048;
      micAnalyser.smoothingTimeConstant = 0.2;

      const silentGain = recCtx.createGain();
      silentGain.gain.value = 0;
      silentGain.connect(recCtx.destination);

      micSrc.connect(highpass);
      highpass.connect(micAnalyser);
      highpass.connect(lowpass);

      let captureNode = null;
      if (recCtx.audioWorklet) {
        try {
          const blob = new Blob([CAPTURE_WORKLET_CODE], { type: 'application/javascript' });
          const url = URL.createObjectURL(blob);
          workletUrlRef.current = url;
          await recCtx.audioWorklet.addModule(url);

          if (!isLiveActiveRef.current) {
            URL.revokeObjectURL(url);
            workletUrlRef.current = null;
            recCtx.close().catch(() => { });
            return;
          }

          const workletNode = new AudioWorkletNode(recCtx, 'live-pcm-capture');
          workletNode.port.onmessage = (e) => handleIncomingPcmChunkRef.current?.(e.data);
          lowpass.connect(workletNode);
          workletNode.connect(silentGain);
          captureNode = workletNode;
        } catch {
          if (workletUrlRef.current) {
            URL.revokeObjectURL(workletUrlRef.current);
            workletUrlRef.current = null;
          }
          if (!isLiveActiveRef.current) {
            recCtx.close().catch(() => { });
            return;
          }
        }
      }

      if (!captureNode) {
        const proc = recCtx.createScriptProcessor(FRAME_SIZE, 1, 1);
        proc.onaudioprocess = (event) => {
          handleIncomingPcmChunkRef.current?.(new Float32Array(event.inputBuffer.getChannelData(0)));
        };
        lowpass.connect(proc);
        proc.connect(silentGain);
        captureNode = proc;
      }

      recorderCtxRef.current = recCtx;
      micSourceNodeRef.current = micSrc;
      highpassNodeRef.current = highpass;
      lowpassNodeRef.current = lowpass;
      micAnalyserNodeRef.current = micAnalyser;
      processorNodeRef.current = captureNode;
      silentGainNodeRef.current = silentGain;
      micTimeDataRef.current = new Float32Array(micAnalyser.fftSize);
      micFreqDataRef.current = new Float32Array(micAnalyser.frequencyBinCount);
      calibrationFramesRef.current = 0;
    } else if (recorderCtxRef.current.state === 'suspended') {
      await recorderCtxRef.current.resume().catch(() => { });
    }

    if (!isLiveActiveRef.current) return;

    if (!vadLoopTimerRef.current) {
      vadLoopTimerRef.current = setInterval(() => runVadTickRef.current?.(), VAD_POLL_MS);
    }

    updateLiveDisplay(
      'listening',
      'LISTENING',
      currentLanguageRef.current === 'te' ? TELUGU_LIVE_STATUS_TEXT.listeningIdle : 'Listening...'
    );
  }, [currentLanguageRef, showErrorToast, updateLiveDisplay]);

  useEffect(() => {
    startContinuousListeningRef.current = startContinuousListening;
  }, [startContinuousListening]);

  const openLiveMode = useCallback(async () => {
    onBeforeOpen?.();
    ensurePlaybackUnlocked();
    prewarmWorkerOrigins();
    warmNakshatraLocation().catch(() => { });
    trackAnalyticsEvent('live_start', { page: '/chat.html#live', mode: 'live' });

    isLiveActiveRef.current = true;
    isAITalkingRef.current = false;
    isProcessingTurnRef.current = false;
    speechStartedRef.current = false;
    isDuckedRef.current = false;
    aiPlaybackRmsRef.current = 0;
    sessionLangRef.current =
      liveLangModeRef.current === 'te' || liveLangModeRef.current === 'en' ? liveLangModeRef.current : null;
    lastLiveTurnLangRef.current = sessionLangRef.current;
    userVoiceProfileRef.current = null;
    manualOverrideBoostRef.current = false;
    calibrationFramesRef.current = 0;
    lastVadTickAtRef.current = 0;

    setIsLiveActive(true);
    updateLiveDisplay(
      'listening',
      'CONNECTING...',
      currentLanguageRef.current === 'te' ? TELUGU_LIVE_STATUS_TEXT.connecting : 'Connecting...'
    );
    await startContinuousListening();
  }, [currentLanguageRef, ensurePlaybackUnlocked, onBeforeOpen, startContinuousListening, updateLiveDisplay]);

  const closeLiveMode = useCallback(() => {
    isLiveActiveRef.current = false;
    isProcessingTurnRef.current = false;
    speechStartedRef.current = false;
    isDuckedRef.current = false;
    aiPlaybackRmsRef.current = 0;
    sessionLangRef.current = null;
    lastLiveTurnLangRef.current = null;
    userVoiceProfileRef.current = null;
    manualOverrideBoostRef.current = false;

    if (vadLoopTimerRef.current) {
      clearInterval(vadLoopTimerRef.current);
      vadLoopTimerRef.current = null;
    }

    if (liveTurnAbortCtrlRef.current) {
      try {
        liveTurnAbortCtrlRef.current.abort();
      } catch { }
      liveTurnAbortCtrlRef.current = null;
    }

    setIsLiveActive(false);
    stopAudioPlayback(0);

    try {
      if (processorNodeRef.current) {
        if ('onaudioprocess' in processorNodeRef.current) processorNodeRef.current.onaudioprocess = null;
        if (processorNodeRef.current.port) processorNodeRef.current.port.onmessage = null;
        processorNodeRef.current.disconnect();
      }
      micAnalyserNodeRef.current?.disconnect();
      lowpassNodeRef.current?.disconnect();
      highpassNodeRef.current?.disconnect();
      micSourceNodeRef.current?.disconnect();
      silentGainNodeRef.current?.disconnect();
      recorderCtxRef.current?.close().catch(() => { });
    } catch { }

    if (workletUrlRef.current) {
      URL.revokeObjectURL(workletUrlRef.current);
      workletUrlRef.current = null;
    }

    processorNodeRef.current = null;
    micAnalyserNodeRef.current = null;
    lowpassNodeRef.current = null;
    highpassNodeRef.current = null;
    micSourceNodeRef.current = null;
    silentGainNodeRef.current = null;
    recorderCtxRef.current = null;
    micTimeDataRef.current = null;
    micFreqDataRef.current = null;

    if (mediaStreamRef.current) {
      mediaStreamRef.current.getTracks().forEach((t) => t.stop());
      mediaStreamRef.current = null;
    }

    try {
      keepAliveOscRef.current?.stop();
      keepAliveOscRef.current?.disconnect();
      keepAliveGainRef.current?.disconnect();
      liveAnalyserNodeRef.current?.disconnect();
      playbackAudioCtxRef.current?.close().catch(() => { });
    } catch { }
    keepAliveOscRef.current = null;
    keepAliveGainRef.current = null;
    liveAnalyserNodeRef.current = null;
    playbackAudioCtxRef.current = null;
  }, [stopAudioPlayback]);

  const interruptAI = useCallback(() => {
    manualOverrideBoostRef.current = true;
    if (isAITalkingRef.current || isProcessingTurnRef.current) {
      if (liveTurnAbortCtrlRef.current) {
        try {
          liveTurnAbortCtrlRef.current.abort();
        } catch { }
        liveTurnAbortCtrlRef.current = null;
      }
      stopAudioPlayback(BARGE_IN_FADE_SEC);
      isProcessingTurnRef.current = false;
      speechStartedRef.current = false;
      resumeIdleListening();
    }
  }, [resumeIdleListening, stopAudioPlayback]);

  const handleOrbTap = useCallback(() => {
    if (tapBlinkTimerRef.current) clearTimeout(tapBlinkTimerRef.current);
    setTapBlink(false);
    requestAnimationFrame(() => {
      setTapBlink(true);
      tapBlinkTimerRef.current = setTimeout(() => setTapBlink(false), 260);
    });
    interruptAI();
  }, [interruptAI]);

  const cycleLiveLangMode = useCallback(() => {
    setLiveLangMode((prev) => {
      const next = prev === 'auto' ? 'te' : prev === 'te' ? 'en' : 'auto';
      liveLangModeRef.current = next;
      if (next === 'te' || next === 'en') {
        currentLanguageRef.current = next;
        sessionLangRef.current = next;
        lastLiveTurnLangRef.current = next;
      } else {
        sessionLangRef.current = null;
        lastLiveTurnLangRef.current = null;
      }
      return next;
    });
  }, [currentLanguageRef]);

  useEffect(() => {
    if (!isLiveActive) return;
    const onKeyDown = (e) => {
      if (e.key === 'Escape' && isLiveActiveRef.current) closeLiveMode();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [closeLiveMode, isLiveActive]);

  useEffect(() => {
    if (!isLiveActive) return;
    const onVisible = () => {
      if (document.visibilityState !== 'visible' || !isLiveActiveRef.current) return;
      playbackAudioCtxRef.current?.resume?.().catch(() => { });
      recorderCtxRef.current?.resume?.().catch(() => { });
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [isLiveActive]);

  useEffect(() => {
    return () => {
      if (tapBlinkTimerRef.current) clearTimeout(tapBlinkTimerRef.current);
      closeLiveMode();
    };
  }, [closeLiveMode]);

  return {
    isLiveActive,
    isLiveActiveRef,
    liveState,
    liveStatusText,
    liveTranscript,
    tapBlink,
    liveLangMode,
    liveOrbGlowRef,
    livePlayerRef,
    openLiveMode,
    closeLiveMode,
    handleOrbTap,
    interruptAI,
    ensurePlaybackUnlocked,
    cycleLiveLangMode
  };
}