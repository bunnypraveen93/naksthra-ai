/**
 * Encodes Float32 PCM chunks from AudioContext into a clean 16 kHz mono 16-bit WAV Blob.
 * Includes exact fractional resampling (fixes 8kHz Bluetooth & 44.1kHz jitter),
 * 100Hz rumble/DC removal, safe voice normalization, and outer silence trimming.
 */
export function encodePCMToWav16k(chunks, inputSampleRate, options = {}) {
  if (!Array.isArray(chunks) || chunks.length === 0) {
    return new Blob([], { type: 'audio/wav' });
  }

  let totalLen = 0;
  for (const c of chunks) {
    if (c && c.length) totalLen += c.length;
  }
  if (totalLen === 0) {
    return new Blob([], { type: 'audio/wav' });
  }

  const safeInputRate =
    Number.isFinite(inputSampleRate) && inputSampleRate >= 4000 ? inputSampleRate : 48000;

  const merged = new Float32Array(totalLen);
  let offset = 0;
  for (const c of chunks) {
    if (!c || !c.length) continue;
    merged.set(c, offset);
    offset += c.length;
  }

  const targetRate = 16000;
  let samples;

  if (safeInputRate === targetRate) {
    // Fast path: already 16kHz
    samples = merged;
  } else if (safeInputRate > targetRate) {
    // Exact fractional-area box downsampling (prevents 44.1kHz -> 16kHz bucket jitter)
    const ratio = safeInputRate / targetRate;
    const newLength = Math.max(1, Math.floor(merged.length / ratio));
    samples = new Float32Array(newLength);

    for (let i = 0; i < newLength; i++) {
      const pos0 = i * ratio;
      const pos1 = Math.min(merged.length, (i + 1) * ratio);
      const idx0 = Math.floor(pos0);
      const idx1 = Math.floor(pos1);
      const span = pos1 - pos0;

      if (span <= 0) {
        samples[i] = 0;
        continue;
      }
      if (idx0 === idx1) {
        samples[i] = merged[idx0];
        continue;
      }

      let sum = merged[idx0] * (idx0 + 1 - pos0);
      for (let j = idx0 + 1; j < idx1; j++) {
        sum += merged[j];
      }
      if (idx1 < merged.length && pos1 > idx1) {
        sum += merged[idx1] * (pos1 - idx1);
      }
      samples[i] = sum / span;
    }
  } else {
    // Linear interpolation upsampling (fixes 8kHz Bluetooth HFP zero-insertion distortion)
    const ratio = safeInputRate / targetRate;
    const newLength = Math.max(1, Math.floor(merged.length / ratio));
    samples = new Float32Array(newLength);

    for (let i = 0; i < newLength; i++) {
      const pos = i * ratio;
      const i0 = Math.floor(pos);
      const i1 = Math.min(merged.length - 1, i0 + 1);
      const frac = pos - i0;
      samples[i] = merged[i0] * (1 - frac) + merged[i1] * frac;
    }
  }

  // 1. Lightweight 100Hz 1st-order high-pass filter: strips DC offset & fan/AC/traffic rumble
  if (options.highPass !== false) {
    const alpha = 0.962; // ~100Hz cutoff at 16kHz
    let prevX = 0;
    let prevY = 0;
    for (let i = 0; i < samples.length; i++) {
      const x = Number.isFinite(samples[i]) ? samples[i] : 0;
      const y = alpha * (prevY + x - prevX);
      prevX = x;
      prevY = y;
      samples[i] = y;
    }
  }

  // 2. Conservative outer silence trim (keeps 120ms natural padding, cuts hotspot upload size)
  if (options.trimSilence !== false && samples.length > targetRate * 0.6) {
    const frameSize = 320; // 20ms at 16kHz
    const numFrames = Math.floor(samples.length / frameSize);
    const frameRms = new Float32Array(numFrames);
    let maxRms = 0;

    for (let f = 0; f < numFrames; f++) {
      let sq = 0;
      const base = f * frameSize;
      for (let j = 0; j < frameSize; j++) {
        const v = samples[base + j];
        sq += v * v;
      }
      const rms = Math.sqrt(sq / frameSize);
      frameRms[f] = rms;
      if (rms > maxRms) maxRms = rms;
    }

    if (maxRms >= 0.015) {
      const thresh = Math.max(0.006, maxRms * 0.08);
      let firstActive = -1;
      let lastActive = -1;
      for (let f = 0; f < numFrames; f++) {
        if (frameRms[f] >= thresh) {
          if (firstActive === -1) firstActive = f;
          lastActive = f;
        }
      }
      if (firstActive !== -1 && lastActive >= firstActive) {
        const padFrames = 6; // 120ms safe padding so start/end consonants never clip
        const startSample = Math.max(0, (firstActive - padFrames) * frameSize);
        const endSample = Math.min(samples.length, (lastActive + padFrames + 1) * frameSize);
        if (endSample - startSample >= targetRate * 0.25) {
          samples = samples.subarray(startSample, endSample);
        }
      }
    }
  }

  // 3. Gentle peak normalization: boosts quiet speech for accurate STT without amplifying pure silence
  if (options.normalize !== false) {
    let peak = 0;
    for (let i = 0; i < samples.length; i++) {
      const a = Math.abs(samples[i]);
      if (a > peak) peak = a;
    }
    if (peak >= 0.025 && peak < 0.65) {
      const gain = Math.min(3.5, 0.85 / peak);
      for (let i = 0; i < samples.length; i++) {
        samples[i] *= gain;
      }
    }
  }

  const dataByteLength = samples.length * 2;
  const buffer = new ArrayBuffer(44 + dataByteLength);
  const view = new DataView(buffer);
  const writeStr = (p, s) => {
    for (let i = 0; i < s.length; i++) view.setUint8(p + i, s.charCodeAt(i));
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataByteLength, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // Mono
  view.setUint32(24, targetRate, true);
  view.setUint32(28, targetRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, dataByteLength, true);

  let idx = 44;
  for (let i = 0; i < samples.length; i++) {
    const raw = Number.isFinite(samples[i]) ? samples[i] : 0;
    const s = Math.max(-1, Math.min(1, raw));
    const int16 = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
    view.setInt16(idx, Math.max(-32768, Math.min(32767, int16)), true);
    idx += 2;
  }

  return new Blob([buffer], { type: 'audio/wav' });
}

export function base64ToArrayBuffer(b64) {
  if (!b64 || typeof b64 !== 'string') return new ArrayBuffer(0);

  // Handles standard & complex data URLs (e.g. data:audio/x-wav;codecs=1;base64,) + URL-safe base64
  let clean = b64
    .replace(/^data:[^,]*;base64,/i, '')
    .replace(/[\r\n\s]/g, '')
    .replace(/-/g, '+')
    .replace(/_/g, '/');

  if (!clean) return new ArrayBuffer(0);
  const pad = clean.length % 4;
  if (pad) clean += '='.repeat(4 - pad);

  const atobFn = typeof globalThis !== 'undefined' && globalThis.atob ? globalThis.atob : window.atob;
  const bin = atobFn(clean);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes.buffer;
}