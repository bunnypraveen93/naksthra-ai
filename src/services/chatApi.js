import { API_ENDPOINTS } from '../config/endpoints';
import { buildChatSystemPrompt } from '../config/prompts';
import { getLangDirective } from '../utils/language';
import { cleanTeluguOutput } from '../utils/textCleaners';
import { getClientMeta } from './analytics';
import {
  nakshatraClientLocation,
  getClientLocationPayload,
  getClientTimezone,
  warmNakshatraLocation
} from './locationService';

export async function sendChatCompletion({
  messages,
  combinedSystem,
  isDeep,
  isHowTo,
  signal,
  language = null
}) {
  await Promise.race([warmNakshatraLocation(), new Promise((r) => setTimeout(r, 350))]);

  const cleanMessages = (Array.isArray(messages) ? messages : []).filter((m) => m && m.role !== 'system');

  const response = await fetch(API_ENDPOINTS.GROQ_CHAT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal,
    body: JSON.stringify({
      model: 'openai/gpt-oss-120b',
      mode: 'chat',
      reasoning_effort: isDeep ? 'high' : 'medium',
      temperature: isDeep ? 0.15 : isHowTo ? 0.2 : 0.38,
      max_tokens: isDeep || isHowTo ? 2400 : 1800,
      ...(language ? { language } : {}),
      ...(combinedSystem ? { system_prompt: String(combinedSystem).trim() } : {}),
      city: nakshatraClientLocation.city || null,
      location: getClientLocationPayload(),
      timezone: getClientTimezone(),
      client_meta: getClientMeta('/chat.html'),
      messages: cleanMessages
    })
  });

  if (!response.ok) {
    const errBody = await response.json().catch(() => null);
    throw new Error(errBody?.error || `HTTP ${response.status}`);
  }
  return response.json();
}

export async function continueChatCompletion({
  historySlice,
  currentReplyText,
  currentLanguage,
  combinedSystem = null
}) {
  const cleanHistory = (Array.isArray(historySlice) ? historySlice : []).filter((m) => m && m.role !== 'system');
  const systemPrompt =
    combinedSystem ||
    buildChatSystemPrompt({
      lang: currentLanguage || 'en',
      langDirective: currentLanguage ? getLangDirective(currentLanguage, 'chat') : ''
    });

  const res = await fetch(API_ENDPOINTS.GROQ_CHAT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'openai/gpt-oss-120b',
      mode: 'chat',
      language: currentLanguage || undefined,
      system_prompt: String(systemPrompt).trim(),
      max_tokens: 2000,
      client_meta: getClientMeta('/chat.html'),
      messages: [
        ...cleanHistory,
        { role: 'assistant', content: currentReplyText },
        {
          role: 'user',
          content: 'Continue exactly where you stopped using the same clean headings and bullets. Do not repeat.'
        }
      ]
    })
  });
  if (!res.ok) {
    const errBody = await res.json().catch(() => null);
    throw new Error(errBody?.error || `HTTP ${res.status}`);
  }
  const data = await res.json();
  return cleanTeluguOutput(data.response || data.reply || data.choices?.[0]?.message?.content || '', 'chat');
}

function buildLiveRequestPayload({
  model,
  effort,
  maxTokens,
  systemPrompt,
  extraDirective,
  historyMsgs,
  turnLang,
  prevLang,
  sttMeta,
  stream
}) {
  const cleanHistory = (Array.isArray(historyMsgs) ? historyMsgs : []).filter((m) => m && m.role !== 'system');

  return {
    model,
    mode: 'live',
    ...(stream ? { stream: true } : {}),
    reasoning_effort: effort || 'low',
    temperature: 0.42,
    max_tokens: maxTokens,
    language: turnLang,
    prev_language: prevLang || turnLang,
    script_preference: 'native',
    ...(systemPrompt ? { system_prompt: String(systemPrompt).trim() } : {}),
    ...(extraDirective ? { extra_directive: String(extraDirective).trim() } : {}),
    city: nakshatraClientLocation.city || null,
    location: getClientLocationPayload(),
    stt_meta: sttMeta
      ? {
        languageCode: sttMeta.languageCode || null,
        languageProbability: Number(sttMeta.languageProbability || 0)
      }
      : null,
    timezone: getClientTimezone(),
    client_meta: getClientMeta('/chat.html#live'),
    messages: cleanHistory
  };
}

export async function callLiveChatModel(
  model,
  effort,
  maxTokens,
  systemPrompt,
  historyMsgs,
  signal,
  turnLang,
  prevLang,
  sttMeta = null,
  extraDirective = ''
) {
  const res = await fetch(API_ENDPOINTS.GROQ_CHAT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal,
    body: JSON.stringify(
      buildLiveRequestPayload({
        model,
        effort,
        maxTokens,
        systemPrompt,
        extraDirective,
        historyMsgs,
        turnLang,
        prevLang,
        sttMeta,
        stream: false
      })
    )
  });
  if (!res.ok) {
    const errBody = await res.json().catch(() => null);
    throw new Error(errBody?.error || `HTTP ${res.status}`);
  }
  const data = await res.json();
  return cleanTeluguOutput(data.response || data.choices?.[0]?.message?.content || '', 'live');
}

export async function streamLiveChatModel(
  model,
  effort,
  maxTokens,
  systemPrompt,
  historyMsgs,
  signal,
  turnLang,
  prevLang,
  sttMeta,
  onDelta,
  extraDirective = ''
) {
  const res = await fetch(API_ENDPOINTS.GROQ_CHAT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal,
    body: JSON.stringify(
      buildLiveRequestPayload({
        model,
        effort,
        maxTokens,
        systemPrompt,
        extraDirective,
        historyMsgs,
        turnLang,
        prevLang,
        sttMeta,
        stream: true
      })
    )
  });
  if (!res.ok) {
    const errBody = await res.json().catch(() => null);
    throw new Error(errBody?.error || `HTTP ${res.status}`);
  }
  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  if (contentType.includes('application/json') || !res.body) {
    const jsonData = await res.json().catch(() => null);
    const full = cleanTeluguOutput(jsonData?.response || jsonData?.choices?.[0]?.message?.content || '', 'live');
    if (full) onDelta(full);
    return full;
  }

  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let acc = '';
  let carry = '';
  let inThink = false;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    carry += dec.decode(value, { stream: true });
    const lines = carry.split('\n');
    carry = lines.pop();

    for (const ln of lines) {
      const s = ln.trim();
      if (!s.startsWith('data:')) continue;
      const p = s.slice(5).trim();
      if (p === '[DONE]') continue;
      try {
        let d = JSON.parse(p).choices?.[0]?.delta?.content || '';
        if (!d) continue;

        let visible = '';
        let rest = d;
        while (rest.length > 0) {
          if (inThink) {
            const closeIdx = rest.indexOf('</think>');
            if (closeIdx === -1) {
              rest = '';
            } else {
              inThink = false;
              rest = rest.slice(closeIdx + 8);
            }
          } else {
            const openIdx = rest.indexOf('<think>');
            if (openIdx === -1) {
              visible += rest;
              rest = '';
            } else {
              visible += rest.slice(0, openIdx);
              inThink = true;
              rest = rest.slice(openIdx + 7);
            }
          }
        }

        if (visible) {
          acc += visible;
          onDelta(visible);
        }
      } catch { }
    }
  }
  return cleanTeluguOutput(acc, 'live');
}