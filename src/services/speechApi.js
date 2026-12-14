import { API_ENDPOINTS } from '../config/endpoints';
import { base64ToArrayBuffer } from '../utils/audioWav';

const SARVAM_COOLDOWN_MS = 2 * 60 * 1000;
const SARVAM_STT_TE_TIMEOUT_MS = 8500;
const SARVAM_STT_AUTO_TIMEOUT_MS = 4500;
const TTS_CHUNK_TIMEOUT_MS = 9000;
let sarvamSttCooldownUntil = 0;
let sarvamTtsCooldownUntil = 0;
let sarvamStreamUnsupported = false;

const INDIC_SCRIPT_RE = /[\u0900-\u0DFF]/;
const INDIC_LANG_CODE_RE = /^(?:te|hi|ta|kn|ml|mr|bn|gu|pa|od|or)(?:-|$)/i;

function linkAbortSignal(parentSignal, childController) {
  if (!parentSignal) return () => {};
  if (parentSignal.aborted) {
    childController.abort();
    return () => {};
  }
  const onAbort = () => childController.abort();
  parentSignal.addEventListener('abort', onAbort, { once: true });
  return () => parentSignal.removeEventListener('abort', onAbort);
}

export async function fetchSTTWithMeta(wavBlob, mode = 'auto', allowFallback = false, signal = null, hintLang = 'en') {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 12000);
  const unlinkMain = linkAbortSignal(signal, controller);

  const cleanSttNoise = (txt, isWhisper = false) => {
    const t = (txt || '').trim();
    if (!t || /^[\s.,!?…\-–—~"'`।]+$/u.test(t)) return '';
    if (
      isWhisper &&
      /^(thank you|thanks|thanks for watching|bye|you|subtitle[s]?|amara\.org|mbc|okay|ok)[.!\s]*$/i.test(t) &&
      wavBlob.size < 26000
    ) {
      return '';
    }
    if (wavBlob.size < 14000 && t.length === 1 && !/^[iaok]$/i.test(t) && !INDIC_SCRIPT_RE.test(t)) return '';
    return t;
  };

  const runGroqWhisper = async (languageHint, reqSignal, preferHighAccuracy = true) => {
    const primaryModel = preferHighAccuracy && languageHint === 'en' ? 'whisper-large-v3' : 'whisper-large-v3-turbo';
    const postWhisper = async (modelId) => {
      const fd = new FormData();
      fd.append('file', wavBlob, 'recording.wav');
      fd.append('model', modelId);
      fd.append('temperature', '0');
      if (languageHint) fd.append('language', languageHint);
      return fetch(API_ENDPOINTS.GROQ_STT, { method: 'POST', body: fd, signal: reqSignal });
    };

    let res = await postWhisper(primaryModel);
    if (!res.ok && primaryModel !== 'whisper-large-v3-turbo' && !reqSignal?.aborted) {
      res = await postWhisper('whisper-large-v3-turbo');
    }
    if (!res.ok) throw new Error(`STT HTTP ${res.status}`);
    const data = await res.json();
    return {
      text: cleanSttNoise(data.text, true),
      languageCode: languageHint === 'en' ? 'en-IN' : null,
      languageProbability: languageHint === 'en' ? 1.0 : 0,
      provider: 'whisper'
    };
  };

  const runSarvamStt = async (langCodeHint, reqSignal) => {
    const fd = new FormData();
    fd.append('file', wavBlob, 'recording.wav');
    fd.append('model', 'saaras:v4');
    fd.append('mode', 'transcribe');
    fd.append('language_code', langCodeHint);
    const res = await fetch(API_ENDPOINTS.SARVAM_STT, { method: 'POST', body: fd, signal: reqSignal });
    if (!res.ok) {
      if (res.status === 400 || res.status === 402 || res.status === 404 || res.status === 429 || res.status >= 500) {
        sarvamSttCooldownUntil = Date.now() + SARVAM_COOLDOWN_MS;
      }
      throw new Error(`STT HTTP ${res.status}`);
    }
    const data = await res.json();
    return {
      text: cleanSttNoise(data.transcript || data.text || '', false),
      languageCode: data.language_code || (langCodeHint !== 'unknown' ? langCodeHint : null),
      languageProbability: data.language_probability || 0,
      provider: 'sarvam'
    };
  };

  try {
    // 1. Explicit English -> Groq Whisper ONLY
    if (mode === 'en') {
      return await runGroqWhisper('en', controller.signal, true);
    }

    // 2. Explicit Telugu -> Sarvam STT ONLY (no Whisper racing or hijacking Telugu speech)
    if (mode === 'te') {
      const teCtrl = new AbortController();
      const teTimer = setTimeout(() => teCtrl.abort(), SARVAM_STT_TE_TIMEOUT_MS);
      const unlinkTe = linkAbortSignal(controller.signal, teCtrl);
      try {
        return await runSarvamStt('te-IN', teCtrl.signal);
      } catch (err) {
        if (!allowFallback || controller.signal.aborted) throw err;
        return await runGroqWhisper(null, controller.signal, false);
      } finally {
        clearTimeout(teTimer);
        unlinkTe();
      }
    }

    // 3. Auto mode: route Telugu/Indic -> Sarvam, English -> Whisper
    if (Date.now() < sarvamSttCooldownUntil) {
      return await runGroqWhisper(hintLang === 'en' ? 'en' : null, controller.signal, hintLang === 'en');
    }

    const sarvamCtrl = new AbortController();
    const whisperCtrl = new AbortController();
    const unlinkSarvam = linkAbortSignal(controller.signal, sarvamCtrl);
    const unlinkWhisper = linkAbortSignal(controller.signal, whisperCtrl);
    const sarvamTimer = setTimeout(() => sarvamCtrl.abort(), SARVAM_STT_AUTO_TIMEOUT_MS);

    // Run Whisper ('en') in parallel so if Sarvam detects English, Whisper's crisp English transcript is already ready
    const whisperPromise = runGroqWhisper('en', whisperCtrl.signal, false).catch(() => null);

    try {
      const sarvamRes = await runSarvamStt('unknown', sarvamCtrl.signal);
      const sarvamText = sarvamRes?.text || '';
      const acCode = String(sarvamRes?.languageCode || '');
      const isIndicResult = INDIC_SCRIPT_RE.test(sarvamText) || INDIC_LANG_CODE_RE.test(acCode);

      if (isIndicResult && sarvamText) {
        whisperCtrl.abort();
        return sarvamRes;
      }

      // Sarvam detected English (or returned Latin English text): prefer Whisper for English accuracy
      const whisperRes = await whisperPromise;
      if (whisperRes?.text) {
        return whisperRes;
      }
      return sarvamRes;
    } catch (err) {
      if (controller.signal.aborted) throw err;
      if (err?.name === 'AbortError') {
        sarvamSttCooldownUntil = Date.now() + 30000;
      }
      if (!allowFallback) throw err;
      if (hintLang === 'en') {
        const wRes = await whisperPromise;
        if (wRes) return wRes;
      }
      whisperCtrl.abort();
      return await runGroqWhisper(null, controller.signal, false);
    } finally {
      clearTimeout(sarvamTimer);
      unlinkSarvam();
      unlinkWhisper();
    }
  } finally {
    clearTimeout(timeoutId);
    unlinkMain();
  }
}

export async function fetchSTTTranscript(wavBlob, mode = 'auto', allowFallback = false, signal = null, hintLang = 'en') {
  const res = await fetchSTTWithMeta(wavBlob, mode, allowFallback, signal, hintLang);
  return res?.text || '';
}

async function callElevenLabsTts(chunkText, targetLang, signal) {
  // eleven_v3 supports Telugu and regional Indic scripts; eleven_multilingual_v2 handles global/en/hi with low-latency streaming
  const needsV3 = /^(te|ta|kn|ml|mr|bn|gu|pa|od|or)-/i.test(targetLang) || /[\u0C00-\u0C7F\u0B80-\u0DFF\u0980-\u0B7F]/.test(chunkText);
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
  const elTimer = setTimeout(() => elCtrl.abort(), TTS_CHUNK_TIMEOUT_MS);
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
    if (!buf || buf.byteLength <= 256) throw new Error('ElevenLabs empty audio');
    return { arrayBuffer: buf, mimeType: 'audio/mpeg', provider: 'elevenlabs' };
  } finally {
    clearTimeout(elTimer);
    unlink();
  }
}

function detectAudioMime(buf) {
  const bytes = new Uint8Array(buf);
  return (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0) || (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33)
    ? 'audio/mpeg'
    : 'audio/wav';
}

export async function fetchTtsChunkAudio(
  chunkText,
  targetLang,
  speaker,
  preferElevenLabs,
  signal,
  sarvamModel = 'bulbul:v4-flash'
) {
  const callSarvamTts = async () => {
    if (Date.now() < sarvamTtsCooldownUntil) {
      throw new Error('Sarvam TTS cooldown');
    }
    const body = {
      text: chunkText,
      target_language_code: targetLang,
      model: sarvamModel,
      speaker,
      pace: targetLang.startsWith('te') ? 1.03 : 1.0,
      enable_preprocessing: true,
      speech_sample_rate: 24000,
      output_audio_codec: 'mp3',
      temperature: sarvamModel === 'bulbul:v3' ? 0.55 : 0.45
    };
    if (sarvamModel !== 'bulbul:v3') {
      body.pitch = 0.0;
      body.loudness = 1.0;
    }

    const ttsCtrl = new AbortController();
    const ttsTimer = setTimeout(() => ttsCtrl.abort(), TTS_CHUNK_TIMEOUT_MS);
    const unlink = linkAbortSignal(signal, ttsCtrl);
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
          if (streamRes.status === 402 || streamRes.status === 429 || streamRes.status === 503) {
            sarvamTtsCooldownUntil = Date.now() + SARVAM_COOLDOWN_MS;
          }
          throw new Error(`Sarvam HTTP ${streamRes.status}`);
        } else {
          const ct = (streamRes.headers.get('content-type') || '').toLowerCase();
          if (ct.includes('application/json')) {
            const ttsData = await streamRes.json();
            const audioBase64 = ttsData.audios?.[0] || ttsData.audio || ttsData.audio_content;
            if (!audioBase64) return null;
            const buf = base64ToArrayBuffer(audioBase64);
            return { arrayBuffer: buf, mimeType: detectAudioMime(buf), base64Audio: audioBase64, provider: 'sarvam' };
          }
          const buf = await streamRes.arrayBuffer();
          if (!buf || buf.byteLength <= 128) return null;
          return { arrayBuffer: buf, mimeType: detectAudioMime(buf), provider: 'sarvam' };
        }
      }

      const sRes = await fetch(API_ENDPOINTS.SARVAM_TTS, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: ttsCtrl.signal,
        body: JSON.stringify(body)
      });
      if (!sRes.ok) {
        if (sRes.status === 402 || sRes.status === 429 || sRes.status === 503) {
          sarvamTtsCooldownUntil = Date.now() + SARVAM_COOLDOWN_MS;
        }
        throw new Error(`Sarvam HTTP ${sRes.status}`);
      }
      const ttsData = await sRes.json();
      const audioBase64 = ttsData.audios?.[0] || ttsData.audio || ttsData.audio_content;
      if (!audioBase64) return null;
      const buf = base64ToArrayBuffer(audioBase64);
      return { arrayBuffer: buf, mimeType: detectAudioMime(buf), base64Audio: audioBase64, provider: 'sarvam' };
    } finally {
      clearTimeout(ttsTimer);
      unlink();
    }
  };

  if (preferElevenLabs || Date.now() < sarvamTtsCooldownUntil) {
    try {
      return await callElevenLabsTts(chunkText, targetLang, signal);
    } catch (e) {
      if (e?.name === 'AbortError') throw e;
      console.warn('[Live] ElevenLabs fallback to Sarvam:', e?.message || e);
      return await callSarvamTts();
    }
  }

  try {
    return await callSarvamTts();
  } catch (e) {
    if (e?.name === 'AbortError') throw e;
    console.warn('[Live] Sarvam TTS failed, failing over to ElevenLabs:', e?.message || e);
    return await callElevenLabsTts(chunkText, targetLang, signal);
  }
}
