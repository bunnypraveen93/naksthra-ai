import { API_ENDPOINTS } from '../config/endpoints';
import { base64ToArrayBuffer } from '../utils/audioWav';

const SARVAM_COOLDOWN_MS = 2 * 60 * 1000;
const SARVAM_STT_FAST_TIMEOUT_MS = 3200;
const SARVAM_STT_HEDGE_DELAY_AUTO_MS = 2300;
const SARVAM_STT_HEDGE_DELAY_TE_MS = 2600;
const TTS_CHUNK_TIMEOUT_MS = 9000;
let sarvamSttCooldownUntil = 0;
let sarvamTtsCooldownUntil = 0;
let sarvamStreamUnsupported = false;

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

export async function fetchSTTWithMeta(wavBlob, mode = 'auto', allowFallback = false, signal = null) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 11000);
  const unlinkMain = linkAbortSignal(signal, controller);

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

  const runGroqWhisper = async (languageHint, reqSignal) => {
    const fd = new FormData();
    fd.append('file', wavBlob, 'recording.wav');
    fd.append('model', 'whisper-large-v3-turbo');
    if (languageHint) fd.append('language', languageHint);
    const res = await fetch(API_ENDPOINTS.GROQ_STT, { method: 'POST', body: fd, signal: reqSignal });
    if (!res.ok) throw new Error(`STT HTTP ${res.status}`);
    const data = await res.json();
    return {
      text: cleanSttNoise(data.text, true),
      languageCode: languageHint === 'en' ? 'en-IN' : null,
      languageProbability: languageHint === 'en' ? 1.0 : 0
    };
  };

  const runSarvamStt = async (reqSignal) => {
    const fd = new FormData();
    fd.append('file', wavBlob, 'recording.wav');
    fd.append('model', 'saaras:v4');
    fd.append('mode', 'codemix');
    fd.append('language_code', mode === 'te' ? 'te-IN' : 'unknown');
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
      languageCode: data.language_code || (mode === 'te' ? 'te-IN' : null),
      languageProbability: data.language_probability || 0
    };
  };

  try {
    if (mode === 'en') {
      return await runGroqWhisper('en', controller.signal);
    }

    const sarvamReady = Date.now() >= sarvamSttCooldownUntil || !allowFallback;
    if (!sarvamReady) {
      return await runGroqWhisper(null, controller.signal);
    }

    if (!allowFallback) {
      return await runSarvamStt(controller.signal);
    }

    // Hedged race: give Sarvam a short head start for Indic accuracy, then launch Groq Whisper in parallel
    // so worst-case STT never stalls behind a slow 4.5s timeout before fallback even starts.
    const sarvamCtrl = new AbortController();
    const groqCtrl = new AbortController();
    const unlinkSarvam = linkAbortSignal(controller.signal, sarvamCtrl);
    const unlinkGroq = linkAbortSignal(controller.signal, groqCtrl);

    const sarvamTimeoutId = setTimeout(() => sarvamCtrl.abort(), SARVAM_STT_FAST_TIMEOUT_MS);
    const hedgeDelayMs = mode === 'te' ? SARVAM_STT_HEDGE_DELAY_TE_MS : SARVAM_STT_HEDGE_DELAY_AUTO_MS;

    let hedgeTimer = null;
    try {
      return await new Promise((resolve, reject) => {
        let settled = false;
        let sarvamDone = false;
        let groqStarted = false;
        let groqDone = false;
        let lastErr = null;

        const finish = (result) => {
          if (settled) return;
          settled = true;
          if (hedgeTimer) clearTimeout(hedgeTimer);
          sarvamCtrl.abort();
          groqCtrl.abort();
          resolve(result);
        };

        const maybeFail = () => {
          if (settled) return;
          if (controller.signal.aborted) {
            settled = true;
            if (hedgeTimer) clearTimeout(hedgeTimer);
            reject(new DOMException('Aborted', 'AbortError'));
            return;
          }
          if (sarvamDone && groqDone) {
            settled = true;
            if (hedgeTimer) clearTimeout(hedgeTimer);
            if (lastErr) reject(lastErr);
            else resolve({ text: '', languageCode: null, languageProbability: 0 });
          }
        };

        const startGroq = () => {
          if (settled || groqStarted || controller.signal.aborted) return;
          groqStarted = true;
          runGroqWhisper(null, groqCtrl.signal)
            .then((res) => {
              groqDone = true;
              if (res?.text || sarvamDone) {
                finish(res);
              } else {
                maybeFail();
              }
            })
            .catch((err) => {
              groqDone = true;
              if (!controller.signal.aborted) lastErr = err;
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
              startGroq();
              maybeFail();
            }
          })
          .catch((err) => {
            sarvamDone = true;
            if (err?.name === 'AbortError' && !controller.signal.aborted) {
              sarvamSttCooldownUntil = Date.now() + 30000;
            }
            if (!controller.signal.aborted) lastErr = err;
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
      pace: 1.0,
      enable_preprocessing: true,
      speech_sample_rate: 24000,
      output_audio_codec: 'mp3'
    };
    if (sarvamModel === 'bulbul:v3') {
      body.temperature = 0.65;
    } else {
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
