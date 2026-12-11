/* eslint-disable no-undef */
/**
 * Nakshatra AI — 16 kHz Mono Int16 PCM Capture Worklet
 * Emits 32 ms frames (512 samples = 1024 bytes) via zero-copy transferable ArrayBuffer.
 */
class NakshatraPcmCaptureProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = options?.processorOptions || {};
    this.targetRate = opts.targetRate || 16000;
    this.frameSamples = opts.frameSamples || 512; // 32 ms @ 16kHz (within 20-40ms spec)
    this.muted = Boolean(opts.muted);
    this.outBuffer = new Int16Array(this.frameSamples);
    this.outIdx = 0;
    this.phase = 0;
    this.prevSample = 0;
    this.hasPrev = false;
    this.rmsAccum = 0;
    this.rmsCount = 0;
    this.rmsIntervalSamples = Math.max(256, Math.round(sampleRate / 30)); // ~30fps

    this.port.onmessage = (event) => {
      const msg = event.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'setMuted') {
        this.muted = Boolean(msg.muted);
        if (this.muted) this.outIdx = 0;
      } else if (msg.type === 'reset') {
        this.outIdx = 0;
        this.phase = 0;
        this.hasPrev = false;
      }
    };
  }

  process(inputs) {
    const input = inputs[0]?.[0];
    if (!input || input.length === 0) return true;

    const len = input.length;
    for (let i = 0; i < len; i++) {
      const s = input[i];
      this.rmsAccum += s * s;
      this.rmsCount += 1;
    }

    if (this.rmsCount >= this.rmsIntervalSamples) {
      const rms = Math.sqrt(this.rmsAccum / this.rmsCount);
      this.port.postMessage({ type: 'rms', value: rms });
      this.rmsAccum = 0;
      this.rmsCount = 0;
    }

    if (this.muted) {
      this.prevSample = input[len - 1];
      this.hasPrev = true;
      return true;
    }

    const ratio = sampleRate / this.targetRate;
    if (!this.hasPrev) {
      this.prevSample = input[0];
      this.hasPrev = true;
    }

    // Linear interpolation resampling with simple 2-tap anti-alias smoothing when downsampling
    while (this.phase < len) {
      const idx0 = Math.floor(this.phase);
      const frac = this.phase - idx0;
      const s0 = idx0 < 0 ? this.prevSample : input[idx0];
      const s1 = idx0 + 1 < len ? input[idx0 + 1] : input[len - 1];
      let sample = s0 + (s1 - s0) * frac;
      if (ratio > 1.5) {
        const sPrev = idx0 > 0 ? input[idx0 - 1] : this.prevSample;
        sample = (sPrev * 0.2 + sample * 0.6 + s1 * 0.2);
      }
      const clamped = sample < -1 ? -1 : sample > 1 ? 1 : sample;
      this.outBuffer[this.outIdx++] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;

      if (this.outIdx >= this.frameSamples) {
        const copy = new Int16Array(this.outBuffer);
        this.port.postMessage({ type: 'pcm', buffer: copy.buffer }, [copy.buffer]);
        this.outIdx = 0;
      }
      this.phase += ratio;
    }

    this.phase -= len;
    this.prevSample = input[len - 1];
    return true;
  }
}

registerProcessor('nakshatra-pcm-capture', NakshatraPcmCaptureProcessor);
