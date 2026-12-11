/**
 * Nakshatra AI — Unified AudioWorklet Engine
 * Single shared AudioContext for lock-step WebRTC AEC, 16 kHz capture, 24 kHz playback,
 * AnalyserNode 60fps telemetry, soft chimes, and mobile Safari/Android lifecycle resilience.
 */

const CAPTURE_WORKLET_FALLBACK = `
class NakshatraPcmCaptureProcessor extends AudioWorkletProcessor {
  constructor(options){super();const o=options?.processorOptions||{};this.targetRate=o.targetRate||16000;this.frameSamples=o.frameSamples||512;this.muted=Boolean(o.muted);this.outBuffer=new Int16Array(this.frameSamples);this.outIdx=0;this.phase=0;this.prevSample=0;this.hasPrev=false;this.rmsAccum=0;this.rmsCount=0;this.rmsIntervalSamples=Math.max(256,Math.round(sampleRate/30));this.port.onmessage=(e)=>{const m=e.data;if(!m)return;if(m.type==='setMuted'){this.muted=Boolean(m.muted);if(this.muted)this.outIdx=0;}else if(m.type==='reset'){this.outIdx=0;this.phase=0;this.hasPrev=false;}};}
  process(inputs){const input=inputs[0]?.[0];if(!input||!input.length)return true;const len=input.length;for(let i=0;i<len;i++){this.rmsAccum+=input[i]*input[i];this.rmsCount++;}if(this.rmsCount>=this.rmsIntervalSamples){this.port.postMessage({type:'rms',value:Math.sqrt(this.rmsAccum/this.rmsCount)});this.rmsAccum=0;this.rmsCount=0;}if(this.muted){this.prevSample=input[len-1];this.hasPrev=true;return true;}const ratio=sampleRate/this.targetRate;if(!this.hasPrev){this.prevSample=input[0];this.hasPrev=true;}while(this.phase<len){const i0=Math.floor(this.phase),f=this.phase-i0,s0=i0<0?this.prevSample:input[i0],s1=i0+1<len?input[i0+1]:input[len-1];let s=s0+(s1-s0)*f;if(ratio>1.5){const sp=i0>0?input[i0-1]:this.prevSample;s=sp*0.2+s*0.6+s1*0.2;}const c=s<-1?-1:s>1?1:s;this.outBuffer[this.outIdx++]=c<0?c*0x8000:c*0x7fff;if(this.outIdx>=this.frameSamples){const cp=new Int16Array(this.outBuffer);this.port.postMessage({type:'pcm',buffer:cp.buffer},[cp.buffer]);this.outIdx=0;}this.phase+=ratio;}this.phase-=len;this.prevSample=input[len-1];return true;}
}
registerProcessor('nakshatra-pcm-capture',NakshatraPcmCaptureProcessor);
`;

const PLAYBACK_WORKLET_FALLBACK = `
class NakshatraPcmPlaybackProcessor extends AudioWorkletProcessor {
  constructor(options){super();const o=options?.processorOptions||{};this.inputRate=o.inputRate||24000;this.capacity=this.inputRate*24;this.ring=new Float32Array(this.capacity);this.readPos=0;this.writePos=0;this.buffered=0;this.fracPos=0;this.prebufferSamples=Math.round(this.inputRate*0.035);this.isPriming=true;this.turnComplete=false;this.wasPlaying=false;this.fadeSamplesTotal=Math.max(128,Math.round(sampleRate*0.035));this.fadeRemaining=0;this.isFadingOut=false;this.levelAccum=0;this.levelCount=0;this.levelInterval=Math.max(256,Math.round(sampleRate/30));this.port.onmessage=(e)=>{const m=e.data;if(!m)return;if(m.type==='enqueue'&&m.buffer){const p=new Int16Array(m.buffer);if(this.isFadingOut){this.isFadingOut=false;this.fadeRemaining=0;this.readPos=0;this.writePos=0;this.buffered=0;this.fracPos=0;this.isPriming=true;}this.turnComplete=false;for(let i=0;i<p.length;i++){if(this.buffered>=this.capacity){this.readPos=(this.readPos+1)%this.capacity;this.buffered--;}this.ring[this.writePos]=p[i]/32768;this.writePos=(this.writePos+1)%this.capacity;this.buffered++;}}else if(m.type==='turnComplete'){this.turnComplete=true;this.isPriming=false;if(this.buffered===0&&!this.isFadingOut){this.wasPlaying=false;this.port.postMessage({type:'drained'});}}else if(m.type==='flush'){if(this.buffered>0&&!this.isPriming){const keep=Math.min(this.buffered,Math.ceil((this.fadeSamplesTotal*this.inputRate)/sampleRate)+16);this.buffered=keep;this.writePos=(this.readPos+keep)%this.capacity;this.isFadingOut=true;this.fadeRemaining=this.fadeSamplesTotal;}else{this.readPos=0;this.writePos=0;this.buffered=0;this.fracPos=0;this.isPriming=true;this.isFadingOut=false;this.fadeRemaining=0;}this.turnComplete=false;this.wasPlaying=false;}};}
  process(_i,outputs){const out=outputs[0]?.[0];if(!out)return true;const len=out.length;if(this.isPriming&&!this.turnComplete){if(this.buffered<this.prebufferSamples){out.fill(0);return true;}this.isPriming=false;}const step=this.inputRate/sampleRate;let prod=false;for(let i=0;i<len;i++){if(this.buffered<=0){out[i]=0;if(this.isFadingOut){this.isFadingOut=false;this.fadeRemaining=0;this.readPos=0;this.writePos=0;this.fracPos=0;this.isPriming=true;}continue;}prod=true;const s0=this.ring[this.readPos],ni=(this.readPos+1)%this.capacity,s1=this.buffered>1?this.ring[ni]:s0;let s=s0+(s1-s0)*this.fracPos;if(this.isFadingOut){const g=this.fadeRemaining>0?this.fadeRemaining/this.fadeSamplesTotal:0;s*=g;this.fadeRemaining=Math.max(0,this.fadeRemaining-1);if(this.fadeRemaining===0){this.isFadingOut=false;this.buffered=0;this.readPos=0;this.writePos=0;this.fracPos=0;this.isPriming=true;}}out[i]=s;this.levelAccum+=s*s;this.levelCount++;if(this.buffered>0){this.fracPos+=step;while(this.fracPos>=1&&this.buffered>0){this.fracPos--;this.readPos=(this.readPos+1)%this.capacity;this.buffered--;}}}if(prod)this.wasPlaying=true;if(this.levelCount>=this.levelInterval){this.port.postMessage({type:'level',rms:Math.sqrt(this.levelAccum/this.levelCount)});this.levelAccum=0;this.levelCount=0;}if(this.buffered===0&&!this.isFadingOut&&this.turnComplete){this.wasPlaying=false;this.turnComplete=false;this.isPriming=true;this.port.postMessage({type:'drained'});}return true;}
}
registerProcessor('nakshatra-pcm-playback',NakshatraPcmPlaybackProcessor);
`;

export function classifyMicError(err) {
  if (typeof window !== 'undefined' && !window.isSecureContext) {
    return 'Microphone requires HTTPS or localhost.';
  }
  const name = err?.name || '';
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
    return 'Microphone permission denied. Please allow mic access.';
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return 'No microphone detected on this device.';
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return 'Microphone is busy in another app. Close other audio apps and retry.';
  }
  return 'Unable to access microphone. Please retry.';
}

export async function acquireMicStream() {
  const attempts = [
    { audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } },
    { audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } },
    { audio: true }
  ];
  let lastErr = null;
  for (const constraints of attempts) {
    try {
      return await navigator.mediaDevices.getUserMedia(constraints);
    } catch (err) {
      lastErr = err;
      const name = err?.name || '';
      if (name !== 'OverconstrainedError' && name !== 'NotSupportedError' && name !== 'TypeError') {
        throw err;
      }
    }
  }
  throw lastErr;
}

export async function loadWorkletModule(ctx, url, fallbackSource) {
  try {
    await ctx.audioWorklet.addModule(url);
    return;
  } catch {
    const blob = new Blob([fallbackSource], { type: 'application/javascript' });
    const blobUrl = URL.createObjectURL(blob);
    try {
      await ctx.audioWorklet.addModule(blobUrl);
    } finally {
      URL.revokeObjectURL(blobUrl);
    }
  }
}

export class LiveAudioEngine {
  constructor() {
    this.ctx = null;
    this.analyser = null;
    this.mediaStream = null;
    this.micSource = null;
    this.captureNode = null;
    this.captureSilentGain = null;
    this.playbackNode = null;
    this.wakeLock = null;
    this.toolCueTimer = null;
    this.chimesEnabled = true;

    this.onPcmFrame = null;
    this.onMicLevel = null;
    this.onPlaybackLevel = null;
    this.onPlaybackDrained = null;
    this.onAudioSuspended = null;
    this.onMicLost = null;
    this.disposed = false;
  }

  ensureContext() {
    if (!this.ctx || this.ctx.state === 'closed') {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) throw new Error('Web Audio API is not supported in this browser.');
      try {
        this.ctx = new AC({ latencyHint: 'interactive' });
      } catch {
        this.ctx = new AC();
      }
      this.analyser = this.ctx.createAnalyser();
      this.analyser.fftSize = 256;
      this.analyser.smoothingTimeConstant = 0.72;
      this.analyser.connect(this.ctx.destination);

      this.ctx.onstatechange = () => {
        if (!this.ctx || this.disposed) return;
        if (this.ctx.state === 'suspended' || this.ctx.state === 'interrupted') {
          this.onAudioSuspended?.(this.ctx.state);
        }
      };
    }
    return this.ctx;
  }

  unlockPlaybackSync() {
    try {
      const ctx = this.ensureContext();
      if (ctx.state === 'suspended' || ctx.state === 'interrupted') {
        ctx.resume().catch(() => {});
      }
      // One-shot 1-sample silent buffer unlocks iOS Safari audio without leaking an oscillator
      const buf = ctx.createBuffer(1, 1, ctx.sampleRate);
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(ctx.destination);
      src.start(0);
    } catch {}
  }

  async resumeAudio() {
    if (!this.ctx || this.disposed) return false;
    try {
      if (this.ctx.state === 'suspended' || this.ctx.state === 'interrupted') {
        await Promise.race([this.ctx.resume(), new Promise((_, r) => setTimeout(() => r(new Error('timeout')), 1500))]);
      }
      return this.ctx.state === 'running';
    } catch {
      return false;
    }
  }

  async start({ muted = false, frameSamples = 512 } = {}) {
    this.disposed = false;
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
      throw new Error('Microphone requires a secure HTTPS connection.');
    }
    const ctx = this.ensureContext();
    await this.resumeAudio();

    const stream = await acquireMicStream();
    if (this.disposed) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    this.mediaStream = stream;
    stream.getAudioTracks().forEach((track) => {
      track.onended = () => {
        if (!this.disposed) this.onMicLost?.();
      };
    });

    await loadWorkletModule(ctx, '/worklets/pcm-capture.worklet.js', CAPTURE_WORKLET_FALLBACK);
    await loadWorkletModule(ctx, '/worklets/pcm-playback.worklet.js', PLAYBACK_WORKLET_FALLBACK);
    if (this.disposed) return;

    await this.resumeAudio();
    if (this.disposed) return;

    this.micSource = ctx.createMediaStreamSource(stream);
    this.captureNode = new AudioWorkletNode(ctx, 'nakshatra-pcm-capture', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      channelCount: 1,
      processorOptions: { targetRate: 16000, frameSamples, muted }
    });
    this.captureSilentGain = ctx.createGain();
    this.captureSilentGain.gain.value = 0;

    this.captureNode.port.onmessage = (event) => {
      const msg = event.data;
      if (!msg || this.disposed) return;
      if (msg.type === 'pcm' && msg.buffer) {
        this.onPcmFrame?.(msg.buffer);
      } else if (msg.type === 'rms') {
        this.onMicLevel?.(msg.value);
      }
    };

    this.micSource.connect(this.captureNode);
    this.captureNode.connect(this.captureSilentGain);
    this.captureSilentGain.connect(ctx.destination);

    this.playbackNode = new AudioWorkletNode(ctx, 'nakshatra-pcm-playback', {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      processorOptions: { inputRate: 24000 }
    });
    this.playbackNode.port.onmessage = (event) => {
      const msg = event.data;
      if (!msg || this.disposed) return;
      if (msg.type === 'level') {
        this.onPlaybackLevel?.(msg.rms);
      } else if (msg.type === 'drained') {
        this.onPlaybackDrained?.();
      }
    };
    this.playbackNode.connect(this.analyser);

    this.acquireWakeLock();
  }

  setMuted(muted) {
    this.captureNode?.port.postMessage({ type: 'setMuted', muted: Boolean(muted) });
    if (this.mediaStream) {
      this.mediaStream.getAudioTracks().forEach((t) => {
        t.enabled = !muted;
      });
    }
  }

  enqueuePcm24k(int16Buffer) {
    if (!this.playbackNode || this.disposed || !int16Buffer) return;
    if (this.ctx?.state === 'suspended' || this.ctx?.state === 'interrupted') {
      this.ctx.resume().catch(() => {});
    }
    this.playbackNode.port.postMessage({ type: 'enqueue', buffer: int16Buffer }, [int16Buffer]);
  }

  markTurnComplete() {
    this.playbackNode?.port.postMessage({ type: 'turnComplete' });
  }

  flushPlayback() {
    this.stopToolCue();
    this.playbackNode?.port.postMessage({ type: 'flush' });
  }

  playSoftChime(kind = 'connect') {
    if (!this.chimesEnabled || !this.ctx || this.ctx.state !== 'running' || this.disposed) return;
    try {
      const now = this.ctx.currentTime;
      const osc = this.ctx.createOscillator();
      const gain = this.ctx.createGain();
      osc.type = 'sine';
      if (kind === 'connect') {
        osc.frequency.setValueAtTime(523.25, now);
        osc.frequency.exponentialRampToValueAtTime(659.25, now + 0.14);
        gain.gain.setValueAtTime(0.0001, now);
        gain.gain.exponentialRampToValueAtTime(0.035, now + 0.03);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.22);
      } else {
        osc.frequency.setValueAtTime(440, now);
        osc.frequency.exponentialRampToValueAtTime(554.37, now + 0.1);
        gain.gain.setValueAtTime(0.0001, now);
        gain.gain.exponentialRampToValueAtTime(0.022, now + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.16);
      }
      osc.connect(gain);
      gain.connect(this.ctx.destination);
      osc.start(now);
      osc.stop(now + 0.24);
    } catch {}
  }

  startToolCue() {
    this.stopToolCue();
    if (!this.chimesEnabled) return;
    this.playSoftChime('tool');
    this.toolCueTimer = setInterval(() => {
      if (!this.disposed) this.playSoftChime('tool');
    }, 1800);
  }

  stopToolCue() {
    if (this.toolCueTimer) {
      clearInterval(this.toolCueTimer);
      this.toolCueTimer = null;
    }
  }

  haptic(ms = 12) {
    try {
      if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
        navigator.vibrate(ms);
      }
    } catch {}
  }

  async acquireWakeLock() {
    try {
      if (typeof navigator !== 'undefined' && navigator.wakeLock?.request && !this.wakeLock) {
        this.wakeLock = await navigator.wakeLock.request('screen');
        this.wakeLock.addEventListener?.('release', () => {
          this.wakeLock = null;
        });
      }
    } catch {}
  }

  async dispose() {
    this.disposed = true;
    this.stopToolCue();
    try {
      this.captureNode?.port.postMessage({ type: 'reset' });
      this.captureNode?.disconnect();
      this.micSource?.disconnect();
      this.captureSilentGain?.disconnect();
      this.playbackNode?.disconnect();
      this.analyser?.disconnect();
    } catch {}
    this.captureNode = null;
    this.micSource = null;
    this.captureSilentGain = null;
    this.playbackNode = null;
    this.analyser = null;

    if (this.mediaStream) {
      this.mediaStream.getTracks().forEach((t) => {
        t.onended = null;
        t.stop();
      });
      this.mediaStream = null;
    }

    if (this.ctx) {
      this.ctx.onstatechange = null;
      const old = this.ctx;
      this.ctx = null;
      if (old.state !== 'closed') {
        await old.close().catch(() => {});
      }
    }

    if (this.wakeLock) {
      try {
        await this.wakeLock.release();
      } catch {}
      this.wakeLock = null;
    }
  }
}
