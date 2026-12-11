import { useCallback, useEffect, useRef, useState } from 'react';
import { continueChatCompletion, sendChatCompletion } from '../services/chatApi';
import { trackAnalyticsEvent } from '../services/analytics';
import { detectLanguage } from '../utils/language';
import {
  classifyPromptComplexity,
  cleanTeluguOutput,
  isReplyCutOff,
  manageConversationHistory
} from '../utils/textCleaners';

let nextMsgCounter = 1;
function makeId(prefix = 'msg') {
  return `${prefix}-${Date.now()}-${nextMsgCounter++}`;
}

export function useChatSession({ showErrorToast, ensurePlaybackUnlocked }) {
  const [messages, setMessages] = useState([]);
  const [recentChats, setRecentChats] = useState([{ id: 'welcome', title: 'Welcome Chat' }]);
  const [activeChatId, setActiveChatId] = useState(null);
  const [isSendingMessage, setIsSendingMessage] = useState(false);
  const [greetingVariant, setGreetingVariant] = useState(() => Math.floor(Math.random() * 3));

  const conversationHistoryRef = useRef([]);
  const currentLanguageRef = useRef('en');
  const activeChatSessionRef = useRef(0);
  const activeAbortRef = useRef(null);
  const typingTimerRef = useRef(null);
  const typingRafRef = useRef(null);
  const isSendingRef = useRef(false);
  const currentSessionIdRef = useRef(null);
  const savedSessionsRef = useRef(new Map());
  const messagesRef = useRef([]);

  messagesRef.current = messages;
  const isChatActive = messages.length > 0;

  const stopTypingAnimation = useCallback(() => {
    if (typingTimerRef.current) {
      clearTimeout(typingTimerRef.current);
      typingTimerRef.current = null;
    }
    if (typingRafRef.current) {
      cancelAnimationFrame(typingRafRef.current);
      typingRafRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      stopTypingAnimation();
      if (activeAbortRef.current) {
        try {
          activeAbortRef.current.abort();
        } catch {}
      }
    };
  }, [stopTypingAnimation]);

  const syncSavedSession = useCallback((chatId, nextMessages, nextHistory) => {
    if (!chatId) return;
    savedSessionsRef.current.set(chatId, {
      messages: nextMessages,
      history: [...nextHistory],
      lang: currentLanguageRef.current
    });
  }, []);

  const ensureRecentChatForPrompt = useCallback((firstPromptText) => {
    if (currentSessionIdRef.current) return currentSessionIdRef.current;
    const chatId = makeId('chat');
    currentSessionIdRef.current = chatId;
    setActiveChatId(chatId);
    const title = String(firstPromptText || '').trim().substring(0, 28) || 'New chat';
    setRecentChats((r) => [{ id: chatId, title }, ...r]);
    return chatId;
  }, []);

  const abortActiveChat = useCallback(() => {
    stopTypingAnimation();
    if (activeAbortRef.current) {
      try {
        activeAbortRef.current.abort();
      } catch {}
      activeAbortRef.current = null;
    }
    if (isSendingRef.current) {
      isSendingRef.current = false;
      setIsSendingMessage(false);
    }
  }, [stopTypingAnimation]);

  const beginLiveTurn = useCallback(() => {
    abortActiveChat();
    const chatId = currentSessionIdRef.current;
    return {
      chatId,
      userMsgId: makeId('live-user'),
      aiMsgId: makeId('live-ai')
    };
  }, [abortActiveChat]);

  const updateLiveTurnCaptions = useCallback((turnToken, { userText = '', aiText = '' } = {}) => {
    if (!turnToken) return;
    const uText = String(userText || '').trim();
    const aText = String(aiText || '').trim();
    if (!uText && !aText) return;

    let chatId = turnToken.chatId || currentSessionIdRef.current;
    if (!chatId) {
      chatId = ensureRecentChatForPrompt(uText || aText);
      turnToken.chatId = chatId;
    }
    if (currentSessionIdRef.current !== chatId) return;

    setMessages((prev) => {
      const next = [...prev];
      if (uText) {
        const uIdx = next.findIndex((m) => m.id === turnToken.userMsgId);
        if (uIdx >= 0) next[uIdx] = { ...next[uIdx], content: uText };
        else next.push({ id: turnToken.userMsgId, role: 'user', content: uText });
      }
      if (aText) {
        const aIdx = next.findIndex((m) => m.id === turnToken.aiMsgId);
        const aiObj = {
          id: turnToken.aiMsgId,
          role: 'assistant',
          content: aText,
          fullContent: aText,
          isLoading: false,
          isTyping: true,
          isCutOff: false,
          isContinuing: false,
          continueRetry: false,
          isError: false
        };
        if (aIdx >= 0) next[aIdx] = aiObj;
        else next.push(aiObj);
      }
      return next;
    });
  }, [ensureRecentChatForPrompt]);

  const finalizeLiveTurn = useCallback(
    (turnToken, { userText = '', aiText = '', interrupted = false, lang = null } = {}) => {
      if (!turnToken) return;
      const uText = String(userText || '').trim();
      const cleanedAi = cleanTeluguOutput(String(aiText || '').trim(), 'live');
      const finalAi = interrupted && cleanedAi ? `${cleanedAi}...` : cleanedAi;

      if (!uText && !finalAi) {
        // Empty/aborted noise turn -> remove any placeholder bubbles
        setMessages((prev) => prev.filter((m) => m.id !== turnToken.userMsgId && m.id !== turnToken.aiMsgId));
        return;
      }

      if (lang) currentLanguageRef.current = lang;
      let chatId = turnToken.chatId || currentSessionIdRef.current;
      if (!chatId) {
        chatId = ensureRecentChatForPrompt(uText || finalAi);
        turnToken.chatId = chatId;
      }

      if (uText && finalAi) {
        conversationHistoryRef.current.push({ role: 'user', content: uText });
        conversationHistoryRef.current.push({ role: 'assistant', content: finalAi });
        conversationHistoryRef.current = manageConversationHistory(conversationHistoryRef.current, 8);
      } else if (uText && !interrupted) {
        conversationHistoryRef.current.push({ role: 'user', content: uText });
        conversationHistoryRef.current = manageConversationHistory(conversationHistoryRef.current, 8);
      }

      const updateTarget = (list) => {
        const next = [...list];
        if (uText) {
          const uIdx = next.findIndex((m) => m.id === turnToken.userMsgId);
          if (uIdx >= 0) next[uIdx] = { ...next[uIdx], content: uText };
          else next.push({ id: turnToken.userMsgId, role: 'user', content: uText });
        }
        if (finalAi) {
          const aIdx = next.findIndex((m) => m.id === turnToken.aiMsgId);
          const aiObj = {
            id: turnToken.aiMsgId,
            role: 'assistant',
            content: finalAi,
            fullContent: finalAi,
            isLoading: false,
            isTyping: false,
            isCutOff: false,
            isContinuing: false,
            continueRetry: false,
            isError: false
          };
          if (aIdx >= 0) next[aIdx] = aiObj;
          else next.push(aiObj);
        }
        return next;
      };

      if (currentSessionIdRef.current === chatId) {
        setMessages((prev) => {
          const next = updateTarget(prev);
          syncSavedSession(chatId, next, conversationHistoryRef.current);
          return next;
        });
      } else {
        const saved = savedSessionsRef.current.get(chatId);
        if (saved) {
          savedSessionsRef.current.set(chatId, {
            ...saved,
            messages: updateTarget(saved.messages),
            history: [...conversationHistoryRef.current]
          });
        }
      }
    },
    [ensureRecentChatForPrompt, syncSavedSession]
  );

  const animateAIReplyReveal = useCallback(
    (aiMsgId, fullText, sessionId, chatId) => {
      return new Promise((resolve) => {
        stopTypingAnimation();
        const text = String(fullText || '');
        const reduceMotion =
          typeof window !== 'undefined' &&
          window.matchMedia &&
          window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        const tokens = text.match(/\S+\s*/g);

        if (reduceMotion || !tokens || tokens.length <= 2) {
          setMessages((prev) => {
            const next = prev.map((m) =>
              m.id === aiMsgId
                ? {
                    ...m,
                    content: text,
                    fullContent: text,
                    isLoading: false,
                    isTyping: false,
                    isCutOff: isReplyCutOff(text) && text.length > 60
                  }
                : m
            );
            syncSavedSession(chatId, next, conversationHistoryRef.current);
            return next;
          });
          resolve();
          return;
        }

        const total = tokens.length;
        const step = total > 180 ? 7 : total > 75 ? 4 : 2;
        const intervalMs = total > 180 ? 34 : total > 75 ? 36 : 40;
        let idx = 0;

        const tick = () => {
          if (sessionId !== activeChatSessionRef.current) {
            resolve();
            return;
          }
          idx = Math.min(total, idx + step);
          const isDone = idx >= total;
          const slice = isDone ? text : tokens.slice(0, idx).join('');

          setMessages((prev) => {
            const next = prev.map((m) =>
              m.id === aiMsgId
                ? {
                    ...m,
                    content: slice,
                    fullContent: text,
                    isLoading: false,
                    isTyping: !isDone,
                    isCutOff: isDone ? isReplyCutOff(text) && text.length > 60 : false
                  }
                : m
            );
            if (isDone) syncSavedSession(chatId, next, conversationHistoryRef.current);
            return next;
          });

          if (isDone) {
            resolve();
          } else {
            typingTimerRef.current = setTimeout(() => {
              typingRafRef.current = requestAnimationFrame(tick);
            }, intervalMs);
          }
        };

        typingRafRef.current = requestAnimationFrame(tick);
      });
    },
    [stopTypingAnimation, syncSavedSession]
  );

  const startNewChat = useCallback(() => {
    if (currentSessionIdRef.current && messagesRef.current.length > 0) {
      syncSavedSession(currentSessionIdRef.current, messagesRef.current, conversationHistoryRef.current);
    }
    stopTypingAnimation();
    if (activeAbortRef.current) {
      try {
        activeAbortRef.current.abort();
      } catch {}
      activeAbortRef.current = null;
    }
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      window.speechSynthesis.cancel();
    }
    activeChatSessionRef.current += 1;
    currentSessionIdRef.current = null;
    setActiveChatId(null);
    isSendingRef.current = false;
    setIsSendingMessage(false);
    setMessages([]);
    conversationHistoryRef.current = [];
    setGreetingVariant((v) => (v + 1) % 3);
  }, [stopTypingAnimation, syncSavedSession]);

  const selectRecentChat = useCallback(
    (chatId) => {
      if (chatId === 'welcome') {
        startNewChat();
        return;
      }
      if (currentSessionIdRef.current === chatId) return;
      if (currentSessionIdRef.current && messagesRef.current.length > 0) {
        syncSavedSession(currentSessionIdRef.current, messagesRef.current, conversationHistoryRef.current);
      }
      const saved = savedSessionsRef.current.get(chatId);
      if (!saved) return;

      stopTypingAnimation();
      if (activeAbortRef.current) {
        try {
          activeAbortRef.current.abort();
        } catch {}
        activeAbortRef.current = null;
      }
      if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
        window.speechSynthesis.cancel();
      }
      activeChatSessionRef.current += 1;
      isSendingRef.current = false;
      setIsSendingMessage(false);
      currentSessionIdRef.current = chatId;
      setActiveChatId(chatId);
      conversationHistoryRef.current = [...saved.history];
      currentLanguageRef.current = saved.lang || 'en';
      setMessages(saved.messages);
    },
    [startNewChat, stopTypingAnimation, syncSavedSession]
  );

  const sendMessage = useCallback(
    async (rawText) => {
      const text = String(rawText || '').trim();
      if (!text || isSendingRef.current) return false;

      isSendingRef.current = true;
      setIsSendingMessage(true);
      const sessionId = activeChatSessionRef.current;
      ensurePlaybackUnlocked?.();

      const chatId = ensureRecentChatForPrompt(text);
      if (messagesRef.current.length === 0) {
        trackAnalyticsEvent('chat_start', { page: '/chat.html', mode: 'chat' });
      }
      const userId = makeId('user');
      const aiMsgId = makeId('ai');

      conversationHistoryRef.current.push({ role: 'user', content: text });
      conversationHistoryRef.current = manageConversationHistory(conversationHistoryRef.current, 8);

      setMessages((prev) => {
        const next = [
          ...prev,
          { id: userId, role: 'user', content: text },
          {
            id: aiMsgId,
            role: 'assistant',
            content: '',
            fullContent: '',
            isLoading: true,
            isTyping: false,
            isCutOff: false,
            isContinuing: false,
            continueRetry: false,
            isError: false
          }
        ];
        syncSavedSession(chatId, next, conversationHistoryRef.current);
        return next;
      });

      const controller = new AbortController();
      activeAbortRef.current = controller;
      const timeoutId = setTimeout(() => controller.abort(), 45000);

      try {
        const detected = detectLanguage(text, false, null, currentLanguageRef.current);
        if (detected) currentLanguageRef.current = detected;

        const complexity = classifyPromptComplexity(text);
        const isDeep = complexity.isDeep;
        const isHowTo = complexity.isHowTo;

        const data = await sendChatCompletion({
          messages: conversationHistoryRef.current.slice(-6),
          isDeep,
          isHowTo,
          language: currentLanguageRef.current,
          signal: controller.signal
        });

        if (sessionId !== activeChatSessionRef.current) return true;

        const fallback = currentLanguageRef.current === 'en' ? "Hey, what's on your mind?" : 'హాయ్! ఏంటి విశేషాలు?';
        let aiReply = cleanTeluguOutput(data.response || data.reply || data.choices?.[0]?.message?.content) || fallback;
        const userWasGreeting = /^(hi|hello|hey|namaste|హాయ్|హలో|హేయ్|నమస్తే|vanakkam|kaisa hai|ela unnav|bagunnava)\b[!.?\s]*$/i.test(
          text
        );
        if (!userWasGreeting && aiReply.length > 35) {
          aiReply = aiReply.replace(/^(?:hi|hello|hey|హాయ్|హలో|హేయ్)(?:\s+there)?[!.,:]+\s+/i, '').trim();
        }

        conversationHistoryRef.current.push({ role: 'assistant', content: aiReply });
        conversationHistoryRef.current = manageConversationHistory(conversationHistoryRef.current, 8);

        await animateAIReplyReveal(aiMsgId, aiReply, sessionId, chatId);
        return true;
      } catch (error) {
        console.error('Chat error:', error);
        if (sessionId !== activeChatSessionRef.current) return true;
        const errMsg =
          error?.name === 'AbortError'
            ? 'Request timed out. Please try again.'
            : error?.message || 'Server connection error. Please check your network.';
        showErrorToast(errMsg);
        setMessages((prev) => {
          const next = prev.map((m) =>
            m.id === aiMsgId
              ? {
                  ...m,
                  content: errMsg,
                  fullContent: errMsg,
                  isLoading: false,
                  isTyping: false,
                  isCutOff: false,
                  isError: true
                }
              : m
          );
          syncSavedSession(chatId, next, conversationHistoryRef.current);
          return next;
        });
        return true;
      } finally {
        clearTimeout(timeoutId);
        if (activeAbortRef.current === controller) activeAbortRef.current = null;
        if (sessionId === activeChatSessionRef.current) {
          isSendingRef.current = false;
          setIsSendingMessage(false);
        }
      }
    },
    [animateAIReplyReveal, ensurePlaybackUnlocked, ensureRecentChatForPrompt, showErrorToast, syncSavedSession]
  );

  const continueMessage = useCallback(
    async (aiMsgId, currentReplyText) => {
      const chatId = currentSessionIdRef.current;
      setMessages((prev) => prev.map((m) => (m.id === aiMsgId ? { ...m, isContinuing: true } : m)));
      try {
        const cont = await continueChatCompletion({
          historySlice: conversationHistoryRef.current.slice(-5),
          currentReplyText,
          currentLanguage: currentLanguageRef.current
        });
        if (cont) {
          const merged = currentReplyText.trimEnd() + '\n\n' + cont.trimStart();
          if (
            conversationHistoryRef.current.length &&
            conversationHistoryRef.current[conversationHistoryRef.current.length - 1].role === 'assistant'
          ) {
            conversationHistoryRef.current[conversationHistoryRef.current.length - 1].content = merged;
          }
          setMessages((prev) => {
            const next = prev.map((m) =>
              m.id === aiMsgId
                ? {
                    ...m,
                    content: merged,
                    fullContent: merged,
                    isContinuing: false,
                    isCutOff: false
                  }
                : m
            );
            syncSavedSession(chatId, next, conversationHistoryRef.current);
            return next;
          });
        } else {
          setMessages((prev) =>
            prev.map((m) => (m.id === aiMsgId ? { ...m, isContinuing: false, isCutOff: false } : m))
          );
        }
      } catch {
        setMessages((prev) =>
          prev.map((m) => (m.id === aiMsgId ? { ...m, isContinuing: false, continueRetry: true } : m))
        );
      }
    },
    [syncSavedSession]
  );

  return {
    messages,
    recentChats,
    activeChatId,
    isSendingMessage,
    isChatActive,
    greetingVariant,
    conversationHistoryRef,
    currentLanguageRef,
    abortActiveChat,
    beginLiveTurn,
    updateLiveTurnCaptions,
    finalizeLiveTurn,
    startNewChat,
    selectRecentChat,
    sendMessage,
    continueMessage
  };
}
