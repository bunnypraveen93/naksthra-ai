import { useCallback, useEffect, useRef, useState } from 'react';
import { classifyMicError, loadWorkletModule } from '../audio/liveAudioEngine';
import { fetchSTTTranscript } from '../services/speechApi';
import { encodePCMToWav16k } from '../utils/audioWav';

const DICTATION_WORKLET_FALLBACK = `
class NakshatraPcmCaptureProcessor extends AudioWorkletProcessor {
  constructor(options){super();const o=options?.processorOptions||{};this.targetRate=o.targetRate||16000;this.frameSamples=o.frameSamples||512;this.muted=Boolean(o.muted);this.outBuffer=new Int16Array(this.frameSamples);this.outIdx=0;this.phase=0;this.prevSample=0;this.hasPrev=false;this.rmsAccum=0;this.rmsCount=0;this.rmsIntervalSamples=Math.max(256,Math.round(sampleRate/30));this.port.onmessage=(e)=>{const m=e.data;if(!m)return;if(m.type==='setMuted'){this.muted=Boolean(m.muted);if(this.muted)this.outIdx=0;}else if(m.type==='reset'){this.outIdx=0;this.phase=0;this.hasPrev=false;}};}
  process(inputs){const input=inputs[0]?.[0];if(!input||!input.length)return true;const len=input.length;for(let i=0;i<len;i++){this.rmsAccum+=input[i]*input[i];this.rmsCount++;}if(this.rmsCount>=this.rmsIntervalSamples){this.port.postMessage({type:'rms',value:Math.sqrt(this.rmsAccum/this.rmsCount)});this.rmsAccum=0;this.rmsCount=0;}if(this.muted){this.prevSample=input[len-1];this.hasPrev=true;return true;}const ratio=sampleRate/this.targetRate;if(!this.hasPrev){this.prevSample=input[0];this.hasPrev=true;}while(this.phase<len){const i0=Math.floor(this.phase),f=this.phase-i0,s0=i0<0?this.prevSample:input[i0],s1=i0+1<len?input[i0+1]:input[len-1];let s=s0+(s1-s0)*f;if(ratio>1.5){const sp=i0>0?input[i0-1]:this.prevSample;s=sp*0.2+s*0.6+s1*0.2;}const c=s<-1?-1:s>1?1:s;this.outBuffer[this.outIdx++]=c<0?c*0x8000:c*0x7fff;if(this.outIdx>=this.frameSamples){const cp=new Int16Array(this.outBuffer);this.port.postMessage({type:'pcm',buffer:cp.buffer},[cp.buffer]);this.outIdx=0;}this.phase+=ratio;}this.phase-=len;this.prevSample=input[len-1];return true;}
}
registerProcessor('nakshatra-pcm-capture',NakshatraPcmCaptureProcessor);
`;

const SR_LOCALE_MAP = {
  te: 'te-IN',
  hi: 'hi-IN',
  mr: 'mr-IN',
  ta: 'ta-IN',
  ml: 'ml-IN',
  kn: 'kn-IN',
  bn: 'bn-IN',
  gu: 'gu-IN',
  pa: 'pa-IN',
  or: 'or-IN',
  es: 'es-ES',
  fr: 'fr-FR',
  de: 'de-DE',
  ar: 'ar-SA',
  ja: 'ja-JP',
  ko: 'ko-KR',
  zh: 'zh-CN',
  en: 'en-IN'
};

export function useVoiceDictation({
  currentLanguageRef,
  showErrorToast,
  onTranscript,
  isLiveActiveRef,
  closeLiveMode
}) {
  const [dictationState, setDictationState] = useState('idle'); // 'idle' | 'listening' | 'transcribing'

  const isDictatingRef = useRef(false);
  const isTranscribingRef = useRef(false);
  const sessionIdRef = useRef(0);
  const sttAbortRef = useRef(null);
  const streamRef = useRef(null);
  const ctxRef = useRef(null);
  const sourceRef = useRef(null);
  const workletRef = useRef(null);
  const gainRef = useRef(null);
  const preBufferRef = useRef([]);
  const pcm16ChunksRef = useRef([]);
  const totalSamplesRef = useRef(0);
  const noiseFloorRef = useRef(0.006);
  const speechStartedRef = useRef(false);
  const startTimeRef = useRef(0);
  const lastSpeechTimeRef = useRef(0);
  const speechStartTimeRef = useRef(0);
  const recognitionRef = useRef(null);
  const srStopTimerRef = useRef(null);

  const releaseDictationAudio = useCallback(() => {
    try {
      workletRef.current?.port?.postMessage?.({ type: 'reset' });
      workletRef.current?.disconnect();
      sourceRef.current?.disconnect();
      gainRef.current?.disconnect();
    } catch {}
    workletRef.current = null;
    sourceRef.current = null;
    gainRef.current = null;

    if (ctxRef.current) {
      const oldCtx = ctxRef.current;
      ctxRef.current = null;
      if (oldCtx.state !== 'closed') {
        oldCtx.close().catch(() => {});
      }
    }

    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => {
        t.onended = null;
        t.stop();
      });
      streamRef.current = null;
    }
    if (srStopTimerRef.current) {
      clearTimeout(srStopTimerRef.current);
      srStopTimerRef.current = null;
    }
    if (recognitionRef.current) {
      try {
        recognitionRef.current.abort();
      } catch {}
      recognitionRef.current = null;
    }
  }, []);

  const cancelVoiceDictation = useCallback(() => {
    sessionIdRef.current += 1;
    isDictatingRef.current = false;
    isTranscribingRef.current = false;
    if (sttAbortRef.current) {
      try { sttAbortRef.current.abort(); } catch {}
      sttAbortRef.current = null;
    }
    preBufferRef.current = [];
    pcm16ChunksRef.current = [];
    totalSamplesRef.current = 0;
    speechStartedRef.current = false;
    releaseDictationAudio();
    setDictationState('idle');
  }, [releaseDictationAudio]);

  const finishVoiceDictation = useCallback(
    async (manualStop = false) => {
      if (!isDictatingRef.current) return;
      const session = ++sessionIdRef.current;
      isDictatingRef.current = false;

      const capturedInt16 = [...pcm16ChunksRef.current];
      const totalSamples = totalSamplesRef.current;
      const hadSpeech = speechStartedRef.current;
      const durationSec = totalSamples / 16000;

      preBufferRef.current = [];
      pcm16ChunksRef.current = [];
      totalSamplesRef.current = 0;
      speechStartedRef.current = false;
      releaseDictationAudio();

      if (!capturedInt16.length || durationSec < 0.28 || (!hadSpeech && !manualStop)) {
        setDictationState('idle');
        if (manualStop) showErrorToast('No speech detected. Try speaking closer to the mic.');
        return;
      }

      // Convert Int16 16kHz frames to Float32 for encodePCMToWav16k(chunks, 16000)
      const floatChunks = capturedInt16.map((buf) => {
        const i16 = new Int16Array(buf);
        const f32 = new Float32Array(i16.length);
        for (let i = 0; i < i16.length; i++) f32[i] = i16[i] / 32768;
        return f32;
      });

      const controller = new AbortController();
      sttAbortRef.current = controller;
      isTranscribingRef.current = true;
      setDictationState('transcribing');
      try {
        const wavBlob = encodePCMToWav16k(floatChunks, 16000);
        const transcript = await fetchSTTTranscript(wavBlob, 'auto', true, controller.signal);
        if (session !== sessionIdRef.current) return;
        if (!onTranscript(transcript)) {
          showErrorToast("Didn't catch that. Please try speaking again.");
        }
      } catch (err) {
        if (session !== sessionIdRef.current || err?.name === 'AbortError') return;
        showErrorToast('Speech-to-text error. Please try again.');
      } finally {
        if (sttAbortRef.current === controller) sttAbortRef.current = null;
        if (session === sessionIdRef.current) {
          isTranscribingRef.current = false;
          setDictationState('idle');
        }
      }
    },
    [onTranscript, releaseDictationAudio, showErrorToast]
  );

  const startBrowserSpeechFallback = useCallback(
    (session) => {
      const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
      if (!SR) {
        showErrorToast('Microphone is not supported in this browser.');
        cancelVoiceDictation();
        return;
      }
      const rec = new SR();
      recognitionRef.current = rec;
      const lang = currentLanguageRef.current;
      rec.lang = SR_LOCALE_MAP[lang] || 'en-IN';
      rec.interimResults = false;
      rec.maxAlternatives = 1;
      let gotResult = false;
      rec.onresult = (event) => {
        if (session !== sessionIdRef.current) return;
        const transcript = Array.from(event.results || [])
          .map((r) => r[0]?.transcript || '')
          .join(' ')
          .trim();
        if (onTranscript(transcript)) gotResult = true;
      };
      rec.onerror = (ev) => {
        if (session !== sessionIdRef.current) return;
        const msg = ev?.error === 'no-speech'
          ? 'No speech detected. Please try again.'
          : 'Microphone permission denied or unavailable.';
        showErrorToast(msg);
        cancelVoiceDictation();
      };
      rec.onend = () => {
        if (session !== sessionIdRef.current) return;
        if (srStopTimerRef.current) {
          clearTimeout(srStopTimerRef.current);
          srStopTimerRef.current = null;
        }
        isDictatingRef.current = false;
        recognitionRef.current = null;
        setDictationState('idle');
        if (!gotResult) showErrorToast('No speech detected. Please try again.');
      };
      try {
        rec.start();
      } catch {
        showErrorToast('Unable to start speech recognition.');
        cancelVoiceDictation();
      }
    },
    [cancelVoiceDictation, currentLanguageRef, onTranscript, showErrorToast]
  );

  const toggleVoiceDictation = useCallback(async () => {
    if (isTranscribingRef.current) return;
    if (isDictatingRef.current) {
      if (recognitionRef.current) {
        try {
          recognitionRef.current.stop();
          srStopTimerRef.current = setTimeout(() => {
            if (recognitionRef.current) cancelVoiceDictation();
          }, 2500);
        } catch {
          cancelVoiceDictation();
        }
      } else {
        await finishVoiceDictation(true);
      }
      return;
    }

    if (isLiveActiveRef?.current) closeLiveMode?.();

    const session = ++sessionIdRef.current;
    isDictatingRef.current = true;
    preBufferRef.current = [];
    pcm16ChunksRef.current = [];
    totalSamplesRef.current = 0;
    noiseFloorRef.current = 0.006;
    speechStartedRef.current = false;
    startTimeRef.current = Date.now();
    setDictationState('listening');

    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
      startBrowserSpeechFallback(session);
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 }
      });
      if (session !== sessionIdRef.current || !isDictatingRef.current) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      streamRef.current = stream;
      stream.getAudioTracks().forEach((track) => {
        track.onended = () => {
          if (session === sessionIdRef.current && isDictatingRef.current) {
            finishVoiceDictation(true);
          }
        };
      });

      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) throw new Error('Web Audio unsupported');
      const ctx = new AC({ latencyHint: 'interactive' });
      ctxRef.current = ctx;
      if (ctx.state === 'suspended' || ctx.state === 'interrupted') {
        await Promise.race([ctx.resume(), new Promise((r) => setTimeout(r, 1200))]).catch(() => {});
      }
      if (session !== sessionIdRef.current || !isDictatingRef.current) {
        releaseDictationAudio();
        return;
      }

      await loadWorkletModule(ctx, '/worklets/pcm-capture.worklet.js', DICTATION_WORKLET_FALLBACK);
      if (session !== sessionIdRef.current || !isDictatingRef.current) {
        releaseDictationAudio();
        return;
      }

      const source = ctx.createMediaStreamSource(stream);
      const worklet = new AudioWorkletNode(ctx, 'nakshatra-pcm-capture', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        channelCount: 1,
        processorOptions: { targetRate: 16000, frameSamples: 512, muted: false }
      });
      const gain = ctx.createGain();
      gain.gain.value = 0;

      source.connect(worklet);
      worklet.connect(gain);
      gain.connect(ctx.destination);

      sourceRef.current = source;
      workletRef.current = worklet;
      gainRef.current = gain;

      let latestRms = 0;
      worklet.port.onmessage = (event) => {
        if (!isDictatingRef.current || session !== sessionIdRef.current) return;
        const msg = event.data;
        if (!msg) return;
        if (msg.type === 'rms') {
          latestRms = msg.value;
          return;
        }
        if (msg.type !== 'pcm' || !msg.buffer) return;

        const now = Date.now();
        const threshold = Math.max(0.012, Math.min(0.042, noiseFloorRef.current * 2.6));

        if (latestRms > threshold) {
          if (!speechStartedRef.current) {
            speechStartedRef.current = true;
            speechStartTimeRef.current = now;
            for (const pre of preBufferRef.current) {
              pcm16ChunksRef.current.push(pre);
              totalSamplesRef.current += pre.byteLength / 2;
            }
            preBufferRef.current = [];
          }
          lastSpeechTimeRef.current = now;
          pcm16ChunksRef.current.push(msg.buffer);
          totalSamplesRef.current += msg.buffer.byteLength / 2;
        } else if (speechStartedRef.current) {
          pcm16ChunksRef.current.push(msg.buffer);
          totalSamplesRef.current += msg.buffer.byteLength / 2;
          if (now - lastSpeechTimeRef.current > 1450 || now - speechStartTimeRef.current > 30000) {
            finishVoiceDictation(false);
          }
        } else {
          noiseFloorRef.current = noiseFloorRef.current * 0.92 + latestRms * 0.08;
          preBufferRef.current.push(msg.buffer);
          // Keep ~320ms pre-speech buffer (10 frames * 32ms)
          while (preBufferRef.current.length > 10) preBufferRef.current.shift();
          if (now - startTimeRef.current > 20000) {
            finishVoiceDictation(false);
          }
        }
      };
    } catch (err) {
      if (session !== sessionIdRef.current) return;
      showErrorToast(classifyMicError(err));
      cancelVoiceDictation();
    }
  }, [cancelVoiceDictation, closeLiveMode, finishVoiceDictation, isLiveActiveRef, releaseDictationAudio, showErrorToast, startBrowserSpeechFallback]);

  useEffect(() => {
    return () => cancelVoiceDictation();
  }, [cancelVoiceDictation]);

  return {
    dictationState,
    toggleVoiceDictation,
    cancelVoiceDictation
  };
}
