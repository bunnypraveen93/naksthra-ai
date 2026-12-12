import { API_ENDPOINTS } from '../config/endpoints';
import { base64ToArrayBuffer } from '../utils/audioWav';

const SARVAM_COOLDOWN_MS = 2 * 60 * 1000;
const SARVAM_STT_FAST_TIMEOUT_MS = 4500;
let sarvamSttCooldownUntil = 0;
let sarvamTtsCooldownUntil = 0;

export async function fetchSTTWithMeta(wavBlob, mode = 'auto', allowFallback = false, signal = null) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 14000);
  const onAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }

  const cleanSttNoise = (txt, isWhisper = false) => {
    const t = (txt || '').trim();
    if (!t || /^[\s.,!?…\-–—~"'`।]+$/u.test(t)) return '';
    if (
      isWhisper &&
      /^(thank you|thanks|thanks for watching|bye|you|subtitle[s]?|amara\.org)[.!\s]*$/i.test(t) &&
      wavBlob.size < 22000
    ) {
      return '';
    }
    if (wavBlob.size < 14000 && t.length === 1 && !/^[iaok]$/i.test(t) && !/[\u0900-\u0DFF]/.test(t)) return '';
    return t;
  };

  try {
    if (mode === 'en') {
      const fd = new FormData();
      fd.append('file', wavBlob, 'recording.wav');
      fd.append('model', 'whisper-large-v3-turbo');
      fd.append('language', 'en');
      const res = await fetch(API_ENDPOINTS.GROQ_STT, { method: 'POST', body: fd, signal: controller.signal });
      if (!res.ok) throw new Error(`STT HTTP ${res.status}`);
      return {
        text: cleanSttNoise((await res.json()).text, true),
        languageCode: 'en-IN',
        languageProbability: 1.0
      };
    }

    if (Date.now() >= sarvamSttCooldownUntil || !allowFallback) {
      const sttCtrl = new AbortController();
      const sttTimeoutId = allowFallback ? setTimeout(() => sttCtrl.abort(), SARVAM_STT_FAST_TIMEOUT_MS) : null;
      const forwardAbort = () => sttCtrl.abort();
      controller.signal.addEventListener('abort', forwardAbort, { once: true });
      try {
        const fd = new FormData();
        fd.append('file', wavBlob, 'recording.wav');
        fd.append('model', 'saaras:v4');
        fd.append('mode', 'codemix');
        fd.append('language_code', mode === 'te' ? 'te-IN' : 'unknown');
        const res = await fetch(API_ENDPOINTS.SARVAM_STT, { method: 'POST', body: fd, signal: sttCtrl.signal });
        if (res.ok) {
          const data = await res.json();
          const txt = cleanSttNoise(data.transcript || data.text || '', false);
          if (txt || !allowFallback) {
            return {
              text: txt,
              languageCode: data.language_code || (mode === 'te' ? 'te-IN' : null),
              languageProbability: data.language_probability || 0
            };
          }
        } else {
          if (res.status === 402 || res.status === 429 || res.status === 503) {
            sarvamSttCooldownUntil = Date.now() + SARVAM_COOLDOWN_MS;
          }
          if (!allowFallback) {
            throw new Error(`STT HTTP ${res.status}`);
          }
        }
      } catch (e) {
        if (controller.signal.aborted || !allowFallback) throw e;
        console.warn('[Live] Sarvam STT fast-failover to Groq Whisper:', e?.message || e);
      } finally {
        if (sttTimeoutId) clearTimeout(sttTimeoutId);
        controller.signal.removeEventListener('abort', forwardAbort);
      }
    }

    const fallbackFd = new FormData();
    fallbackFd.append('file', wavBlob, 'recording.wav');
    fallbackFd.append('model', 'whisper-large-v3-turbo');
    const fbRes = await fetch(API_ENDPOINTS.GROQ_STT, { method: 'POST', body: fallbackFd, signal: controller.signal });
    if (!fbRes.ok) throw new Error(`STT HTTP ${fbRes.status}`);
    return {
      text: cleanSttNoise((await fbRes.json()).text, true),
      languageCode: null,
      languageProbability: 0
    };
  } finally {
    clearTimeout(timeoutId);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

export async function fetchSTTTranscript(wavBlob, mode = 'auto', allowFallback = false, signal = null) {
  const res = await fetchSTTWithMeta(wavBlob, mode, allowFallback, signal);
  return res?.text || '';
}

async function callElevenLabsTts(chunkText, targetLang, signal) {
  // eleven_v3 supports Telugu and regional Indic scripts; eleven_multilingual_v2 handles global/en/hi with low-latency streaming
  const needsV3 = /^(te|ta|kn|ml|mr|bn|gu|pa|od|or)-/i.test(targetLang) || /[\u0C00-\u0C7F\u0B80-\u0DFF\u0980-\u0B7F]/.test(chunkText);
  const elUrl = needsV3
    ? `${API_ENDPOINTS.ELEVENLABS_TTS}?voice_id=EXAVITQu4vr4xnSDxMaL&output_format=mp3_22050_32`
    : `${API_ENDPOINTS.ELEVENLABS_TTS}?voice_id=EXAVITQu4vr4xnSDxMaL&optimize_streaming_latency=3&output_format=mp3_22050_32`;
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

  const elRes = await fetch(elUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal,
    body: JSON.stringify(payload)
  });
  if (!elRes.ok) throw new Error(`ElevenLabs HTTP ${elRes.status}`);
  const buf = await elRes.arrayBuffer();
  if (!buf || buf.byteLength <= 256) throw new Error('ElevenLabs empty audio');
  return { arrayBuffer: buf, mimeType: 'audio/mpeg', provider: 'elevenlabs' };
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
      pace: 1.03,
      enable_preprocessing: true,
      speech_sample_rate: 24000,
      output_audio_codec: 'mp3'
    };
    if (sarvamModel === 'bulbul:v3') {
      body.temperature = 0.65;
    } else {
      body.pitch = 0.0;
      body.loudness = 1.15;
    }

    const sRes = await fetch(API_ENDPOINTS.SARVAM_TTS, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal,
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
    const bytes = new Uint8Array(buf);
    const mimeType =
      (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0) || (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33)
        ? 'audio/mpeg'
        : 'audio/wav';
    return { arrayBuffer: buf, mimeType, base64Audio: audioBase64, provider: 'sarvam' };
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
