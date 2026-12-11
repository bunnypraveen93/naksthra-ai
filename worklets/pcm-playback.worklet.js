/* eslint-disable no-undef */
/**
 * Nakshatra AI — 24 kHz PCM Jitter Ring-Buffer Playback Worklet
 * - Upsamples 24 kHz Int16 PCM -> hardware AudioContext sampleRate
 * - 35 ms jitter pre-buffer on turn start for low latency without clicks/stutter
 * - 35 ms smooth gain fade-out on `flush` (interrupted barge-in)
 * - Emits `drained` once `turnComplete` empties the ring buffer
 */
class NakshatraPcmPlaybackProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = options?.processorOptions || {};
    this.inputRate = opts.inputRate || 24000;
    this.capacity = this.inputRate * 24; // 24 seconds ring capacity
    this.ring = new Float32Array(this.capacity);
    this.readPos = 0;
    this.writePos = 0;
    this.buffered = 0;
    this.fracPos = 0;

    this.prebufferSamples = Math.round(this.inputRate * 0.035); // 35 ms jitter buffer
    this.isPriming = true;
    this.turnComplete = false;
    this.wasPlaying = false;

    // Smooth 35 ms fade-out on barge-in (within 30-50 ms spec)
    this.fadeSamplesTotal = Math.max(128, Math.round(sampleRate * 0.035));
    this.fadeRemaining = 0;
    this.isFadingOut = false;

    this.levelAccum = 0;
    this.levelCount = 0;
    this.levelInterval = Math.max(256, Math.round(sampleRate / 30));

    this.port.onmessage = (event) => {
      const msg = event.data;
      if (!msg || typeof msg !== 'object') return;

      if (msg.type === 'enqueue' && msg.buffer) {
        const pcm = new Int16Array(msg.buffer);
        if (this.isFadingOut) {
          // New turn audio arrived after flush; reset fade state cleanly
          this.isFadingOut = false;
          this.fadeRemaining = 0;
          this.readPos = 0;
          this.writePos = 0;
          this.buffered = 0;
          this.fracPos = 0;
          this.isPriming = true;
        }
        this.turnComplete = false;
        for (let i = 0; i < pcm.length; i++) {
          if (this.buffered >= this.capacity) {
            // Drop oldest sample on overflow to prevent ring corruption
            this.readPos = (this.readPos + 1) % this.capacity;
            this.buffered -= 1;
          }
          this.ring[this.writePos] = pcm[i] / 32768;
          this.writePos = (this.writePos + 1) % this.capacity;
          this.buffered += 1;
        }
      } else if (msg.type === 'turnComplete') {
        this.turnComplete = true;
        this.isPriming = false;
        if (this.buffered === 0 && !this.isFadingOut) {
          this.wasPlaying = false;
          this.port.postMessage({ type: 'drained' });
        }
      } else if (msg.type === 'flush') {
        if (this.buffered > 0 && !this.isPriming) {
          // Keep just enough samples for a 35 ms smooth gain fade-out, drop rest immediately
          const keepIn = Math.min(this.buffered, Math.ceil((this.fadeSamplesTotal * this.inputRate) / sampleRate) + 16);
          this.buffered = keepIn;
          this.writePos = (this.readPos + keepIn) % this.capacity;
          this.isFadingOut = true;
          this.fadeRemaining = this.fadeSamplesTotal;
        } else {
          this.readPos = 0;
          this.writePos = 0;
          this.buffered = 0;
          this.fracPos = 0;
          this.isPriming = true;
          this.isFadingOut = false;
          this.fadeRemaining = 0;
        }
        this.turnComplete = false;
        this.wasPlaying = false;
      }
    };
  }

  process(_inputs, outputs) {
    const out = outputs[0]?.[0];
    if (!out) return true;

    const len = out.length;

    if (this.isPriming && !this.turnComplete) {
      if (this.buffered < this.prebufferSamples) {
        out.fill(0);
        return true;
      }
      this.isPriming = false;
    }

    const step = this.inputRate / sampleRate;
    let producedAudio = false;

    for (let i = 0; i < len; i++) {
      if (this.buffered <= 0) {
        out[i] = 0;
        if (this.isFadingOut) {
          this.isFadingOut = false;
          this.fadeRemaining = 0;
          this.readPos = 0;
          this.writePos = 0;
          this.fracPos = 0;
          this.isPriming = true;
        }
        continue;
      }

      producedAudio = true;
      const s0 = this.ring[this.readPos];
      const nextIdx = (this.readPos + 1) % this.capacity;
      const s1 = this.buffered > 1 ? this.ring[nextIdx] : s0;
      let sample = s0 + (s1 - s0) * this.fracPos;

      if (this.isFadingOut) {
        const gain = this.fadeRemaining > 0 ? this.fadeRemaining / this.fadeSamplesTotal : 0;
        sample *= gain;
        this.fadeRemaining = Math.max(0, this.fadeRemaining - 1);
        if (this.fadeRemaining === 0) {
          this.isFadingOut = false;
          this.buffered = 0;
          this.readPos = 0;
          this.writePos = 0;
          this.fracPos = 0;
          this.isPriming = true;
        }
      }

      out[i] = sample;
      this.levelAccum += sample * sample;
      this.levelCount += 1;

      if (this.buffered > 0) {
        this.fracPos += step;
        while (this.fracPos >= 1 && this.buffered > 0) {
          this.fracPos -= 1;
          this.readPos = (this.readPos + 1) % this.capacity;
          this.buffered -= 1;
        }
      }
    }

    if (producedAudio) this.wasPlaying = true;

    if (this.levelCount >= this.levelInterval) {
      const rms = Math.sqrt(this.levelAccum / this.levelCount);
      this.port.postMessage({ type: 'level', rms });
      this.levelAccum = 0;
      this.levelCount = 0;
    }

    if (this.buffered === 0 && !this.isFadingOut) {
      if (this.turnComplete && this.wasPlaying) {
        this.wasPlaying = false;
        this.turnComplete = false;
        this.isPriming = true;
        this.port.postMessage({ type: 'drained' });
      } else if (this.turnComplete) {
        this.turnComplete = false;
        this.isPriming = true;
        this.port.postMessage({ type: 'drained' });
      }
    }

    return true;
  }
}

registerProcessor('nakshatra-pcm-playback', NakshatraPcmPlaybackProcessor);
