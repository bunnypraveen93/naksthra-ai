import { API_ENDPOINTS } from '../config/endpoints';
import { base64ToArrayBuffer } from '../utils/audioWav';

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
    // Keep genuine short replies ("thanks", "thank you", "bye", digits "2", "5"); suppress Whisper YouTube artifacts
    if (
      isWhisper &&
      /^(thanks for watching|thank you for watching|subtitle[s]?|amara\.org)[.!\s]*$/i.test(t) &&
      wavBlob.size < 26000
    ) {
      return '';
    }
    if (wavBlob.size < 14000 && t.length === 1 && !/^[iaok0-9]$/i.test(t) && !/[\u0900-\u0DFF]/.test(t)) return '';
    return t;
  };

  const callGroqStt = async (langHint = null) => {
    const fd = new FormData();
    fd.append('file', wavBlob, 'recording.wav');
    fd.append('model', 'whisper-large-v3-turbo');
    fd.append('response_format', 'verbose_json');
    if (langHint) {
      fd.append('language', langHint);
    } else {
      fd.append('prompt', 'Telugu, Tenglish, and English voice conversation: నమస్తే, ఎలా ఉన్నారు, ఏంటి విశేషాలు');
    }
    const res = await fetch(API_ENDPOINTS.GROQ_STT, { method: 'POST', body: fd, signal: controller.signal });
    if (!res.ok) throw new Error(`STT HTTP ${res.status}`);
    const data = await res.json();
    const detectedLang = data.language ? String(data.language).toLowerCase().slice(0, 2) : null;
    return {
      text: cleanSttNoise(data.text, true),
      languageCode: langHint === 'en' ? 'en-IN' : (detectedLang ? `${detectedLang}-IN` : null),
      languageProbability: langHint === 'en' ? 1.0 : (detectedLang ? 0.75 : 0)
    };
  };

  const callSarvamStt = async (langCode = 'unknown') => {
    if (Date.now() < sarvamSttCooldownUntil) {
      throw new Error('STT cooldown');
    }
    const fd = new FormData();
    fd.append('file', wavBlob, 'recording.wav');
    fd.append('model', 'saaras:v3');
    fd.append('mode', 'codemix');
    fd.append('language_code', langCode);
    const res = await fetch(API_ENDPOINTS.SARVAM_STT, { method: 'POST', body: fd, signal: controller.signal });
    if (!res.ok) {
      if (res.status === 402 || res.status === 429 || res.status === 503) {
        sarvamSttCooldownUntil = Date.now() + 5 * 60 * 1000;
      }
      throw new Error(`STT HTTP ${res.status}`);
    }
    const data = await res.json();
    return {
      text: cleanSttNoise(data.transcript || data.text || '', false),
      languageCode: data.language_code || null,
      languageProbability: data.language_probability || 0
    };
  };

  try {
    if (mode === 'en') {
      try {
        const res = await callGroqStt('en');
        if (res.text || !allowFallback) return res;
      } catch (err) {
        if (err?.name === 'AbortError' || !allowFallback) throw err;
      }
      return await callSarvamStt('en-IN');
    }

    try {
      const res = await callSarvamStt(mode === 'te' ? 'te-IN' : 'unknown');
      if (res.text || !allowFallback) return res;
    } catch (err) {
      if (err?.name === 'AbortError' || !allowFallback) throw err;
    }

    return await callGroqStt(null);
  } finally {
    clearTimeout(timeoutId);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

export async function fetchSTTTranscript(wavBlob, mode = 'auto', allowFallback = false, signal = null) {
  const res = await fetchSTTWithMeta(wavBlob, mode, allowFallback, signal);
  return res?.text || '';
}

async function callElevenLabsTts(chunkText, signal) {
  const elUrl = `${API_ENDPOINTS.ELEVENLABS_TTS}?voice_id=EXAVITQu4vr4xnSDxMaL&optimize_streaming_latency=3&output_format=mp3_22050_32`;
  const elRes = await fetch(elUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal,
    body: JSON.stringify({
      text: chunkText,
      model_id: 'eleven_multilingual_v2',
      voice_settings: {
        stability: 0.34,
        similarity_boost: 0.78,
        style: 0.38,
        use_speaker_boost: true,
        speed: 0.98
      }
    })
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
  sarvamModel = 'bulbul:v3'
) {
  const trySarvam = async () => {
    if (Date.now() < sarvamTtsCooldownUntil) {
      throw new Error('Sarvam TTS cooldown');
    }
    const body = {
      text: chunkText,
      target_language_code: targetLang,
      model: sarvamModel,
      speaker,
      pace: 1.0,
      enable_preprocessing: true,
      speech_sample_rate: 24000,
      output_audio_codec: 'mp3'
    };
    if (sarvamModel !== 'bulbul:v3') {
      body.pitch = 0.0;
      body.loudness = 1.1;
    }
    const sRes = await fetch(API_ENDPOINTS.SARVAM_TTS, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal,
      body: JSON.stringify(body)
    });
    if (!sRes.ok) {
      if (sRes.status === 402 || sRes.status === 429 || sRes.status === 503) {
        sarvamTtsCooldownUntil = Date.now() + 5 * 60 * 1000;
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
      return await callElevenLabsTts(chunkText, signal);
    } catch (e) {
      if (e?.name === 'AbortError') throw e;
      return await trySarvam();
    }
  }

  try {
    return await trySarvam();
  } catch (e) {
    if (e?.name === 'AbortError') throw e;
    return await callElevenLabsTts(chunkText, signal);
  }
}
