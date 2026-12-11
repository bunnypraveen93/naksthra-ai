import { useCallback, useEffect, useRef, useState } from 'react';
import { detectLanguage } from '../utils/language';
import { sanitizeForSpeech, splitSpeechChunks } from '../utils/textCleaners';

const SPEECH_LOCALE_MAP = {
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

/**
 * Global single-coordinator browser `window.speechSynthesis` hook for chat "Listen" buttons.
 * Keeps zero TTS API cost while fixing markdown/code readout, multi-message desync,
 * per-message language locale, Chrome 15s cutoff chunking, and unmount cleanup.
 */
export function useMessageTTS({ currentLanguageRef }) {
  const [speakingMsgId, setSpeakingMsgId] = useState(null);
  const sessionRef = useRef(0);
  const resumeTimerRef = useRef(null);

  const stopSpeaking = useCallback(() => {
    sessionRef.current += 1;
    if (resumeTimerRef.current) {
      clearTimeout(resumeTimerRef.current);
      resumeTimerRef.current = null;
    }
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      try {
        window.speechSynthesis.cancel();
      } catch {}
    }
    setSpeakingMsgId(null);
  }, []);

  const toggleSpeakMessage = useCallback(
    (message) => {
      if (!message || typeof window === 'undefined' || !('speechSynthesis' in window)) return;
      if (speakingMsgId === message.id) {
        stopSpeaking();
        return;
      }

      stopSpeaking();
      const mySession = sessionRef.current;
      const cleanText = sanitizeForSpeech(message.content || '');
      if (!cleanText) return;

      const msgLang = detectLanguage(cleanText, false, null, currentLanguageRef?.current || 'en');
      const locale = SPEECH_LOCALE_MAP[msgLang] || 'en-IN';
      // Keep <= 180 chars per utterance to prevent Chrome's 15-second long-utterance cutoff
      const chunks = splitSpeechChunks(cleanText, 180);
      if (!chunks.length) return;

      setSpeakingMsgId(message.id);

      const speakChunk = (idx) => {
        if (mySession !== sessionRef.current) return;
        if (idx >= chunks.length) {
          setSpeakingMsgId(null);
          return;
        }
        const utter = new SpeechSynthesisUtterance(chunks[idx]);
        utter.lang = locale;
        utter.onend = () => {
          if (mySession === sessionRef.current) speakChunk(idx + 1);
        };
        utter.onerror = () => {
          if (mySession === sessionRef.current) setSpeakingMsgId(null);
        };
        window.speechSynthesis.speak(utter);
      };

      // Brief 20ms yield avoids Chrome swallowing speak() immediately after cancel()
      resumeTimerRef.current = setTimeout(() => {
        resumeTimerRef.current = null;
        speakChunk(0);
      }, 20);
    },
    [currentLanguageRef, speakingMsgId, stopSpeaking]
  );

  useEffect(() => {
    return () => stopSpeaking();
  }, [stopSpeaking]);

  return {
    speakingMsgId,
    toggleSpeakMessage,
    stopSpeaking
  };
}
