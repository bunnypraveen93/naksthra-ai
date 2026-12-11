import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ChatContainer } from './components/ChatContainer';
import { InputBar } from './components/InputBar';
import { LiveModeOverlay } from './components/LiveModeOverlay';
import { Sidebar } from './components/Sidebar';
import { Toast } from './components/Toast';
import { TopBar } from './components/TopBar';
import { useChatSession } from './hooks/useChatSession';
import { useLiveMode } from './hooks/useLiveMode';
import { useMessageTTS } from './hooks/useMessageTTS';
import { useToast } from './hooks/useToast';
import { useVoiceDictation } from './hooks/useVoiceDictation';
import { startAnalyticsPageSession } from './services/analytics';
import { warmNakshatraLocation } from './services/locationService';
import { detectLanguage } from './utils/language';

export function App() {
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const inputBarRef = useRef(null);
  const appShellRef = useRef(null);
  const liveActiveProxyRef = useRef(false);
  const closeLiveProxyRef = useRef(() => {});

  const { toast, showErrorToast } = useToast();

  useEffect(() => {
    warmNakshatraLocation();
    return startAnalyticsPageSession('/chat.html');
  }, []);

  const {
    messages,
    recentChats,
    activeChatId,
    isSendingMessage,
    isChatActive,
    greetingVariant,
    conversationHistoryRef,
    currentLanguageRef,
    beginLiveTurn,
    updateLiveTurnCaptions,
    finalizeLiveTurn,
    startNewChat,
    selectRecentChat,
    sendMessage,
    continueMessage
  } = useChatSession({
    showErrorToast,
    ensurePlaybackUnlocked: () => {}
  });

  const { speakingMsgId, toggleSpeakMessage, stopSpeaking } = useMessageTTS({ currentLanguageRef });

  useEffect(() => {
    document.body.classList.toggle('chat-active', isChatActive);
    return () => document.body.classList.remove('chat-active');
  }, [isChatActive]);

  const handleDictatedTranscript = useCallback(
    (transcript) => {
      const ok = inputBarRef.current?.appendTranscript(transcript);
      if (!ok) return false;
      const detected = detectLanguage(transcript, false, null, currentLanguageRef.current);
      if (detected) currentLanguageRef.current = detected;
      return true;
    },
    [currentLanguageRef]
  );

  const stableCloseLive = useCallback(() => {
    closeLiveProxyRef.current?.();
  }, []);

  const { dictationState, toggleVoiceDictation, cancelVoiceDictation } = useVoiceDictation({
    currentLanguageRef,
    showErrorToast,
    onTranscript: handleDictatedTranscript,
    isLiveActiveRef: liveActiveProxyRef,
    closeLiveMode: stableCloseLive
  });

  const handleBeforeLiveOpen = useCallback(() => {
    cancelVoiceDictation();
    stopSpeaking();
  }, [cancelVoiceDictation, stopSpeaking]);

  const live = useLiveMode({
    conversationHistoryRef,
    currentLanguageRef,
    beginLiveTurn,
    updateLiveTurnCaptions,
    finalizeLiveTurn,
    showErrorToast,
    onBeforeOpen: handleBeforeLiveOpen
  });

  useEffect(() => {
    liveActiveProxyRef.current = live.isLiveActive;
  }, [live.isLiveActive]);

  useEffect(() => {
    closeLiveProxyRef.current = live.closeLiveMode;
  }, [live.closeLiveMode]);

  useEffect(() => {
    if (appShellRef.current) {
      appShellRef.current.inert = live.isLiveActive;
    }
  }, [live.isLiveActive]);

  const handleSendMessage = useCallback(
    async (text) => {
      cancelVoiceDictation();
      stopSpeaking();
      await sendMessage(text);
    },
    [cancelVoiceDictation, sendMessage, stopSpeaking]
  );

  const handleNewChat = useCallback(() => {
    cancelVoiceDictation();
    stopSpeaking();
    live.closeLiveMode();
    startNewChat();
    inputBarRef.current?.clear();
    setSidebarOpen(false);
  }, [cancelVoiceDictation, live, startNewChat, stopSpeaking]);

  const handleSelectRecent = useCallback(
    (chatId) => {
      cancelVoiceDictation();
      stopSpeaking();
      live.closeLiveMode();
      selectRecentChat(chatId);
      setSidebarOpen(false);
    },
    [cancelVoiceDictation, live, selectRecentChat, stopSpeaking]
  );

  return (
    <>
      <div ref={appShellRef} className="app-shell">
        <Toast message={toast.message} visible={toast.visible} />

        <TopBar onToggleMenu={() => setSidebarOpen((o) => !o)} onNewChat={handleNewChat} />

        <Sidebar
          isOpen={sidebarOpen}
          onClose={() => setSidebarOpen(false)}
          onNewChat={handleNewChat}
          recentChats={recentChats}
          activeChatId={activeChatId}
          onSelectChat={handleSelectRecent}
        />

        <ChatContainer
          isChatActive={isChatActive}
          greetingVariant={greetingVariant}
          messages={messages}
          speakingMsgId={speakingMsgId}
          onToggleSpeak={toggleSpeakMessage}
          onContinue={continueMessage}
        />

        <InputBar
          ref={inputBarRef}
          isChatActive={isChatActive}
          isSendingMessage={isSendingMessage}
          dictationState={dictationState}
          onToggleDictation={toggleVoiceDictation}
          onSendMessage={handleSendMessage}
          onOpenLiveMode={live.openLiveMode}
        />
      </div>

      <LiveModeOverlay
        isLiveActive={live.isLiveActive}
        liveState={live.liveState}
        liveStatusText={live.liveStatusText}
        userCaption={live.userCaption}
        aiCaption={live.aiCaption}
        tapBlink={live.tapBlink}
        liveEngine={live.liveEngine}
        liveVoice={live.liveVoice}
        liveLangMode={live.liveLangMode}
        isMuted={live.isMuted}
        chimesEnabled={live.chimesEnabled}
        audioBlocked={live.audioBlocked}
        micError={live.micError}
        liveOrbGlowRef={live.liveOrbGlowRef}
        liveMicRingRef={live.liveMicRingRef}
        onClose={live.closeLiveMode}
        onOrbTap={live.handleOrbTap}
        onInterrupt={live.interruptAI}
        onToggleMute={live.toggleMute}
        onToggleChimes={live.toggleChimes}
        onCycleLangMode={live.cycleLiveLangMode}
        onCycleVoice={live.cycleLiveVoice}
        onToggleEngine={live.toggleLiveEngine}
        onResumeAudio={live.resumeBlockedAudio}
        onRetryMic={live.retryMic}
      />
    </>
  );
}

export default App;
