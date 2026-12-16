import { API_ENDPOINTS } from '../config/endpoints';
import { base64ToArrayBuffer } from '../utils/audioWav';
import { detectVoiceMoodProfile } from '../utils/textCleaners';

const SARVAM_COOLDOWN_MS = 2 * 60 * 1000;
const SARVAM_TIMEOUT_COOLDOWN_MS = 25 * 1000;
const STT_OVERALL_TIMEOUT_MS = 9000;
const SARVAM_STT_FAST_TIMEOUT_MS = 3000;
const SARVAM_STT_HEDGE_DELAY_AUTO_MS = 1500;
const SARVAM_STT_HEDGE_DELAY_TE_MS = 1900;
const SARVAM_TTS_TIMEOUT_MS = 8500;
const ELEVENLABS_TTS_TIMEOUT_MS = 6500;

let sarvamSttCooldownUntil = 0;
let sarvamTtsCooldownUntil = 0;
let sarvamStreamUnsupported = false;

const WHISPER_LANG_MAP = {
  english: 'en-IN',
  en: 'en-IN',
  telugu: 'te-IN',
  te: 'te-IN',
  hindi: 'hi-IN',
  hi: 'hi-IN',
  tamil: 'ta-IN',
  ta: 'ta-IN',
  kannada: 'kn-IN',
  kn: 'kn-IN',
  malayalam: 'ml-IN',
  ml: 'ml-IN',
  marathi: 'mr-IN',
  mr: 'mr-IN',
  bengali: 'bn-IN',
  bn: 'bn-IN',
  gujarati: 'gu-IN',
  gu: 'gu-IN',
  punjabi: 'pa-IN',
  pa: 'pa-IN',
  odia: 'od-IN',
  oriya: 'od-IN',
  or: 'od-IN',
  spanish: 'es-ES',
  es: 'es-ES',
  french: 'fr-FR',
  fr: 'fr-FR',
  german: 'de-DE',
  de: 'de-DE',
  arabic: 'ar-SA',
  ar: 'ar-SA',
  japanese: 'ja-JP',
  ja: 'ja-JP',
  korean: 'ko-KR',
  ko: 'ko-KR',
  chinese: 'zh-CN',
  zh: 'zh-CN'
};

function linkAbortSignal(parentSignal, childController) {
  if (!parentSignal) return () => { };
  if (parentSignal.aborted) {
    childController.abort();
    return () => { };
  }
  const onAbort = () => childController.abort();
  parentSignal.addEventListener('abort', onAbort, { once: true });
  return () => parentSignal.removeEventListener('abort', onAbort);
}

// Optional helper: call once when Live Mode opens to remove Turn 1 TLS handshake delay
export function prewarmLiveEndpoints() {
  const baseOrigin = typeof window !== 'undefined' ? window.location.origin : 'https://localhost';
  const urls = [
    API_ENDPOINTS.SARVAM_STT,
    API_ENDPOINTS.GROQ_STT,
    API_ENDPOINTS.SARVAM_TTS_STREAM
  ].filter(Boolean);

  const origins = [
    ...new Set(
      urls
        .map((u) => {
          try {
            return new URL(u, baseOrigin).origin;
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

// Optional helper: locked English -> Groq Whisper ('en'), locked Telugu -> Sarvam ('te'), Turn 1 -> 'auto'
export function getSttModeForSession(sessionLang = null, liveLangMode = 'auto') {
  if (liveLangMode === 'en' || liveLangMode === 'te') return liveLangMode;
  if (sessionLang === 'en') return 'en';
  if (sessionLang === 'te') return 'te';
  return 'auto';
}

function getWhisperNoSpeechStats(segments) {
  if (!Array.isArray(segments) || segments.length === 0) {
    return { allNoSpeech: false, avgNoSpeech: 0 };
  }
  let sum = 0;
  let allNoSpeech = true;
  for (const seg of segments) {
    const p = Number(seg?.no_speech_prob ?? 0);
    sum += p;
    if (p < 0.82) allNoSpeech = false;
  }
  return { allNoSpeech, avgNoSpeech: sum / segments.length };
}

export async function fetchSTTWithMeta(wavBlob, mode = 'auto', allowFallback = false, signal = null) {
  const blobSize = wavBlob?.size || 0;
  if (!wavBlob || blobSize < 44) {
    return { text: '', languageCode: null, languageProbability: 0, provider: 'none' };
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), STT_OVERALL_TIMEOUT_MS);
  const unlinkMain = linkAbortSignal(signal, controller);

  const cleanSttNoise = (txt, isWhisper = false, whisperStats = null) => {
    const t = String(txt || '').trim();
    if (!t || /^[\s.,!?…\-–—~"'`।]+$/u.test(t)) return '';

    if (isWhisper) {
      if (whisperStats?.allNoSpeech && t.length < 48) return '';
      if (
        /^(thanks for watching|thank you for watching|please subscribe|subscribe|subtitle[s]?(?:\s+by.*)?|amara\.org|mbc\s*뉴스.*)[.!\s]*$/i.test(
          t
        ) &&
        blobSize < 36000
      ) {
        return '';
      }
      if (
        /^(thank you|thanks|bye|you)[.!\s]*$/i.test(t) &&
        (blobSize < 12000 || (whisperStats?.avgNoSpeech || 0) >= 0.6)
      ) {
        return '';
      }
    }

    if (blobSize < 14000 && t.length === 1 && !/^[iaok]$/i.test(t) && !/[\u0900-\u0DFF]/.test(t)) {
      return '';
    }
    return t;
  };

  const runGroqWhisper = async (languageHint, reqSignal) => {
    const fd = new FormData();
    fd.append('file', wavBlob, 'recording.wav');
    fd.append('model', 'whisper-large-v3-turbo');
    fd.append('response_format', 'verbose_json');
    if (languageHint) fd.append('language', languageHint);

    const res = await fetch(API_ENDPOINTS.GROQ_STT, { method: 'POST', body: fd, signal: reqSignal });
    if (!res.ok) throw new Error(`STT HTTP ${res.status}`);
    const data = await res.json();

    const stats = getWhisperNoSpeechStats(data?.segments);
    const cleaned = cleanSttNoise(data?.text, true, stats);
    const detectedWhisperLang = data?.language
      ? WHISPER_LANG_MAP[String(data.language).toLowerCase()] || null
      : null;

    let languageCode = detectedWhisperLang;
    if (!languageCode && languageHint) {
      languageCode = WHISPER_LANG_MAP[String(languageHint).toLowerCase()] || null;
    }

    let languageProbability = 0;
    if (cleaned) {
      if (languageHint === 'en') {
        languageProbability = 0.95;
      } else if (languageHint === 'te') {
        languageProbability = 0.85;
      } else if (detectedWhisperLang) {
        languageProbability = Math.max(0.55, Math.min(0.85, 1 - stats.avgNoSpeech));
      }
    }

    return {
      text: cleaned,
      languageCode,
      languageProbability,
      provider: 'groq'
    };
  };

  const runSarvamStt = async (reqSignal, forcedLangCode = null) => {
    const reqLang = forcedLangCode || (mode === 'te' ? 'te-IN' : mode === 'en' ? 'en-IN' : 'unknown');
    const fd = new FormData();
    fd.append('file', wavBlob, 'recording.wav');
    fd.append('model', 'saaras:v4');
    fd.append('mode', 'codemix');
    fd.append('language_code', reqLang);

    const res = await fetch(API_ENDPOINTS.SARVAM_STT, { method: 'POST', body: fd, signal: reqSignal });
    if (!res.ok) {
      // Do not globally ban Sarvam on HTTP 400 (single malformed/tiny audio clip)
      if (res.status === 402 || res.status === 404 || res.status === 429 || res.status >= 500) {
        sarvamSttCooldownUntil = Date.now() + SARVAM_COOLDOWN_MS;
      }
      throw new Error(`STT HTTP ${res.status}`);
    }
    const data = await res.json();
    const cleaned = cleanSttNoise(data?.transcript || data?.text || '', false);
    return {
      text: cleaned,
      languageCode: data?.language_code || (reqLang !== 'unknown' ? reqLang : null),
      languageProbability: Number(
        data?.language_probability || (cleaned && reqLang !== 'unknown' ? 0.85 : 0)
      ),
      provider: 'sarvam'
    };
  };

  try {
    const sarvamReady = Date.now() >= sarvamSttCooldownUntil;

    // English mode: Groq Whisper primary, optional Sarvam en-IN fallback
    if (mode === 'en') {
      try {
        return await runGroqWhisper('en', controller.signal);
      } catch (err) {
        if (!allowFallback || controller.signal.aborted || !sarvamReady) throw err;
        console.warn('[Live] Groq English STT failed -> falling back to Sarvam en-IN:', err?.message || err);
        return await runSarvamStt(controller.signal, 'en-IN');
      }
    }

    const groqFallbackHint = mode === 'te' ? 'te' : null;

    if (!sarvamReady && allowFallback) {
      return await runGroqWhisper(groqFallbackHint, controller.signal);
    }

    if (!allowFallback) {
      return await runSarvamStt(controller.signal);
    }

    // Hedged race: give Sarvam head start for Indic accuracy, then race Groq Whisper in parallel
    const sarvamCtrl = new AbortController();
    const groqCtrl = new AbortController();
    const unlinkSarvam = linkAbortSignal(controller.signal, sarvamCtrl);
    const unlinkGroq = linkAbortSignal(controller.signal, groqCtrl);

    let sarvamTimedOut = false;
    const sarvamTimeoutId = setTimeout(() => {
      sarvamTimedOut = true;
      sarvamCtrl.abort();
    }, SARVAM_STT_FAST_TIMEOUT_MS);

    const hedgeDelayMs = mode === 'te' ? SARVAM_STT_HEDGE_DELAY_TE_MS : SARVAM_STT_HEDGE_DELAY_AUTO_MS;
    let hedgeTimer = null;

    try {
      return await new Promise((resolve, reject) => {
        let settled = false;
        let sarvamDone = false;
        let groqStarted = false;
        let groqDone = false;
        let hasCleanEmpty = false;
        let lastErr = null;

        const cleanupTimers = () => {
          controller.signal.removeEventListener('abort', onMainAbort);
          clearTimeout(sarvamTimeoutId);
          if (hedgeTimer) clearTimeout(hedgeTimer);
        };

        const onMainAbort = () => {
          if (settled) return;
          settled = true;
          cleanupTimers();
          sarvamCtrl.abort();
          groqCtrl.abort();
          reject(new DOMException('Aborted', 'AbortError'));
        };

        if (controller.signal.aborted) {
          onMainAbort();
          return;
        }
        controller.signal.addEventListener('abort', onMainAbort, { once: true });

        const finish = (result) => {
          if (settled) return;
          settled = true;
          cleanupTimers();
          sarvamCtrl.abort();
          groqCtrl.abort();
          resolve(result);
        };

        const maybeFail = () => {
          if (settled) return;
          if (controller.signal.aborted) {
            onMainAbort();
            return;
          }
          if (sarvamDone && groqDone) {
            settled = true;
            cleanupTimers();
            if (hasCleanEmpty || !lastErr) {
              resolve({ text: '', languageCode: null, languageProbability: 0, provider: 'none' });
            } else {
              reject(lastErr);
            }
          }
        };

        const startGroq = () => {
          if (settled || groqStarted || controller.signal.aborted) return;
          groqStarted = true;
          runGroqWhisper(groqFallbackHint, groqCtrl.signal)
            .then((res) => {
              groqDone = true;
              if (res?.text) {
                finish(res);
              } else {
                hasCleanEmpty = true;
                if (sarvamDone) finish(res);
                else maybeFail();
              }
            })
            .catch((err) => {
              groqDone = true;
              if (!settled && !controller.signal.aborted) lastErr = err;
              maybeFail();
            });
        };

        hedgeTimer = setTimeout(() => {
          if (!settled && !sarvamDone) {
            console.warn('[Live] Sarvam STT slow hedge -> racing Groq Whisper');
            startGroq();
          }
        }, hedgeDelayMs);

        runSarvamStt(sarvamCtrl.signal)
          .then((res) => {
            sarvamDone = true;
            if (res?.text) {
              finish(res);
            } else {
              hasCleanEmpty = true;
              startGroq();
              maybeFail();
            }
          })
          .catch((err) => {
            sarvamDone = true;
            // Only cooldown Sarvam on genuine timeout, never when aborted because Groq won the race
            if (!settled && sarvamTimedOut && !controller.signal.aborted) {
              sarvamSttCooldownUntil = Date.now() + SARVAM_TIMEOUT_COOLDOWN_MS;
            }
            if (!settled && !controller.signal.aborted) lastErr = err;
            startGroq();
            maybeFail();
          });
      });
    } finally {
      clearTimeout(sarvamTimeoutId);
      if (hedgeTimer) clearTimeout(hedgeTimer);
      unlinkSarvam();
      unlinkGroq();
    }
  } finally {
    clearTimeout(timeoutId);
    unlinkMain();
  }
}

export async function fetchSTTTranscript(wavBlob, mode = 'auto', allowFallback = false, signal = null) {
  const res = await fetchSTTWithMeta(wavBlob, mode, allowFallback, signal);
  return res?.text || '';
}

function detectAudioMime(buf) {
  if (!buf || buf.byteLength < 128) return null;
  const b = new Uint8Array(buf);
  // MP3 frame sync or ID3 header
  if ((b[0] === 0xff && (b[1] & 0xe0) === 0xe0) || (b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33)) {
    return 'audio/mpeg';
  }
  // WAV RIFF header
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46) {
    return 'audio/wav';
  }
  // OGG / Opus
  if (b[0] === 0x4f && b[1] === 0x67 && b[2] === 0x67 && b[3] === 0x53) {
    return 'audio/ogg';
  }
  // FLAC
  if (b[0] === 0x66 && b[1] === 0x4c && b[2] === 0x61 && b[3] === 0x43) {
    return 'audio/flac';
  }
  return null;
}

async function callElevenLabsTts(chunkText, targetLang, signal) {
  const safeLang = String(targetLang || 'en-IN');
  const needsV3 =
    /^(te|ta|kn|ml|mr|bn|gu|pa|od|or)-/i.test(safeLang) ||
    /[\u0C00-\u0C7F\u0B80-\u0DFF\u0980-\u0B7F]/.test(chunkText);

  const elUrl = needsV3
    ? `${API_ENDPOINTS.ELEVENLABS_TTS}?voice_id=EXAVITQu4vr4xnSDxMaL&stream=1&output_format=mp3_22050_32`
    : `${API_ENDPOINTS.ELEVENLABS_TTS}?voice_id=EXAVITQu4vr4xnSDxMaL&stream=1&optimize_streaming_latency=4&output_format=mp3_22050_32`;

  const payload = needsV3
    ? {
      text: chunkText,
      model_id: 'eleven_v3',
      voice_settings: {
        stability: 0.5,
        similarity_boost: 0.8
      }
    }
    : {
      text: chunkText,
      model_id: 'eleven_multilingual_v2',
      voice_settings: {
        stability: 0.28,
        similarity_boost: 0.78,
        style: 0.52,
        use_speaker_boost: true,
        speed: 1.02
      }
    };

  const elCtrl = new AbortController();
  const elTimer = setTimeout(() => elCtrl.abort(), ELEVENLABS_TTS_TIMEOUT_MS);
  const unlink = linkAbortSignal(signal, elCtrl);
  try {
    const elRes = await fetch(elUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: elCtrl.signal,
      body: JSON.stringify(payload)
    });
    if (!elRes.ok) throw new Error(`ElevenLabs HTTP ${elRes.status}`);
    const buf = await elRes.arrayBuffer();
    const mimeType = detectAudioMime(buf);
    if (!mimeType || buf.byteLength <= 256) throw new Error('ElevenLabs invalid or empty audio');
    return { arrayBuffer: buf, mimeType, provider: 'elevenlabs' };
  } finally {
    clearTimeout(elTimer);
    unlink();
  }
}

export async function fetchTtsChunkAudio(
  chunkText,
  targetLang,
  speaker,
  preferElevenLabs,
  signal,
  sarvamModel = 'bulbul:v4-flash',
  voiceConfig = null
) {
  const cleanText = String(chunkText || '').trim();
  if (!cleanText || !/[\p{L}\p{N}]/u.test(cleanText)) {
    return null;
  }

  const resolvedVoice = voiceConfig || {
    targetLang: String(targetLang || 'en-IN'),
    target_language_code: String(targetLang || 'en-IN'),
    model: sarvamModel,
    speaker,
    speech_sample_rate: 24000,
    enable_preprocessing: true,
    output_audio_codec: 'mp3'
  };
  const safeLang = String(resolvedVoice.target_language_code || resolvedVoice.targetLang || targetLang || 'en-IN');

  const decodeSarvamJson = (ttsData) => {
    const audioBase64 = ttsData?.audios?.[0] || ttsData?.audio || ttsData?.audio_content;
    if (!audioBase64) throw new Error('Sarvam empty base64 audio');
    const buf = base64ToArrayBuffer(audioBase64);
    const mimeType = detectAudioMime(buf);
    if (!mimeType) throw new Error('Sarvam invalid audio buffer');
    return { arrayBuffer: buf, mimeType, base64Audio: audioBase64, provider: 'sarvam' };
  };

  const callSarvamTts = async (bypassCooldown = false) => {
    if (!bypassCooldown && Date.now() < sarvamTtsCooldownUntil) {
      throw new Error('Sarvam TTS cooldown');
    }
    const activeModel = resolvedVoice.model || sarvamModel;
    const mood = detectVoiceMoodProfile(cleanText, activeModel);
    const body = {
      text: cleanText,
      target_language_code: safeLang,
      model: activeModel,
      speaker: resolvedVoice.speaker || speaker,
      pace: mood.pace,
      enable_preprocessing: resolvedVoice.enable_preprocessing ?? true,
      speech_sample_rate: resolvedVoice.speech_sample_rate || 24000,
      output_audio_codec: resolvedVoice.output_audio_codec || 'mp3'
    };
    if (activeModel === 'bulbul:v3' || activeModel === 'bulbul:v4-flash') {
      body.temperature = mood.temperature;
    } else {
      body.pitch = 0.0;
      body.loudness = 1.0;
    }

    const ttsCtrl = new AbortController();
    let sarvamTtsTimedOut = false;
    const ttsTimer = setTimeout(() => {
      sarvamTtsTimedOut = true;
      ttsCtrl.abort();
    }, SARVAM_TTS_TIMEOUT_MS);
    const unlink = linkAbortSignal(signal, ttsCtrl);

    const recordSarvamCooldown = (status) => {
      if (status === 402 || status === 429 || status >= 500) {
        sarvamTtsCooldownUntil = Date.now() + SARVAM_COOLDOWN_MS;
      }
    };

    try {
      if (!sarvamStreamUnsupported) {
        const streamRes = await fetch(API_ENDPOINTS.SARVAM_TTS_STREAM, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: ttsCtrl.signal,
          body: JSON.stringify(body)
        });
        if (streamRes.status === 404 || streamRes.status === 405) {
          sarvamStreamUnsupported = true;
        } else if (!streamRes.ok) {
          recordSarvamCooldown(streamRes.status);
          throw new Error(`Sarvam HTTP ${streamRes.status}`);
        } else {
          const ct = (streamRes.headers.get('content-type') || '').toLowerCase();
          if (ct.includes('application/json')) {
            return decodeSarvamJson(await streamRes.json());
          }
          const buf = await streamRes.arrayBuffer();
          const mimeType = detectAudioMime(buf);
          if (!mimeType) throw new Error('Sarvam stream invalid or empty audio');
          return { arrayBuffer: buf, mimeType, provider: 'sarvam' };
        }
      }

      const sRes = await fetch(API_ENDPOINTS.SARVAM_TTS, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: ttsCtrl.signal,
        body: JSON.stringify(body)
      });
      if (!sRes.ok) {
        recordSarvamCooldown(sRes.status);
        throw new Error(`Sarvam HTTP ${sRes.status}`);
      }
      return decodeSarvamJson(await sRes.json());
    } catch (err) {
      // Short cooldown on genuine Sarvam TTS timeout so remaining chunks in the same reply don't stall
      if (sarvamTtsTimedOut && !signal?.aborted) {
        sarvamTtsCooldownUntil = Date.now() + SARVAM_TIMEOUT_COOLDOWN_MS;
      }
      throw err;
    } finally {
      clearTimeout(ttsTimer);
      unlink();
    }
  };

  if (preferElevenLabs || Date.now() < sarvamTtsCooldownUntil) {
    try {
      return await callElevenLabsTts(cleanText, safeLang, signal);
    } catch (e) {
      if (signal?.aborted) throw e;
      console.warn('[Live] ElevenLabs fallback to Sarvam:', e?.message || e);
      return await callSarvamTts(true);
    }
  }

  try {
    return await callSarvamTts(false);
  } catch (e) {
    if (signal?.aborted) throw e;
    console.warn('[Live] Sarvam TTS failed, failing over to ElevenLabs:', e?.message || e);
    return await callElevenLabsTts(cleanText, safeLang, signal);
  }
}
