/**
 * Encodes Float32 PCM chunks from AudioContext into a 16 kHz mono 16-bit WAV Blob
 * using anti-aliased linear interpolation resampling.
 */
export function encodePCMToWav16k(chunks, inputSampleRate) {
  const safeRate = Number(inputSampleRate) > 0 ? Number(inputSampleRate) : 16000;
  const totalLen = Array.isArray(chunks) ? chunks.reduce((acc, c) => acc + (c?.length || 0), 0) : 0;
  const targetRate = 16000;

  let samples;
  if (totalLen === 0) {
    samples = new Float32Array(0);
  } else {
    const merged = new Float32Array(totalLen);
    let offset = 0;
    for (const c of chunks) {
      if (!c || !c.length) continue;
      merged.set(c, offset);
      offset += c.length;
    }

    if (Math.abs(safeRate - targetRate) < 1) {
      samples = merged;
    } else {
      const ratio = safeRate / targetRate;
      const newLength = Math.max(1, Math.floor(merged.length / ratio));
      samples = new Float32Array(newLength);
      for (let i = 0; i < newLength; i++) {
        const pos = i * ratio;
        const idx0 = Math.floor(pos);
        const frac = pos - idx0;
        const s0 = merged[idx0] || 0;
        const s1 = merged[Math.min(merged.length - 1, idx0 + 1)] || s0;
        let v = s0 + (s1 - s0) * frac;
        if (ratio > 1.5 && idx0 > 0) {
          const sp = merged[idx0 - 1];
          v = sp * 0.2 + v * 0.6 + s1 * 0.2;
        }
        samples[i] = v;
      }
    }
  }

  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);
  const writeStr = (p, s) => {
    for (let i = 0; i < s.length; i++) view.setUint8(p + i, s.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, targetRate, true);
  view.setUint32(28, targetRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, samples.length * 2, true);

  let idx = 44;
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(idx, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    idx += 2;
  }
  return new Blob([buffer], { type: 'audio/wav' });
}

export function base64ToArrayBuffer(b64) {
  const raw = String(b64 || '')
    .replace(/^data:[^;]+;base64,/i, '')
    .replace(/-/g, '+')
    .replace(/_/g, '/')
    .replace(/[\r\n\s]/g, '');
  const padded = raw + '==='.slice((raw.length + 3) % 4);
  const bin = window.atob(padded);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}

export function int16BufferToBase64(arrayBuffer) {
  const bytes = new Uint8Array(arrayBuffer);
  let bin = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return window.btoa(bin);
}

export function base64ToInt16Buffer(b64) {
  const buf = base64ToArrayBuffer(b64);
  // Ensure even byte length for Int16Array alignment
  if (buf.byteLength % 2 !== 0) {
    return buf.slice(0, buf.byteLength - 1);
  }
  return buf;
}
