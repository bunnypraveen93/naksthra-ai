import { API_ENDPOINTS } from '../config/endpoints';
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
  isDeep,
  isHowTo,
  language,
  signal
}) {
  await Promise.race([warmNakshatraLocation(), new Promise((r) => setTimeout(r, 250))]);

  const response = await fetch(API_ENDPOINTS.GROQ_CHAT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal,
    body: JSON.stringify({
      model: 'auto',
      mode: 'chat',
      language: language || null,
      reasoning_effort: isDeep ? 'high' : 'medium',
      temperature: isDeep ? 0.15 : isHowTo ? 0.2 : 0.4,
      max_tokens: isDeep || isHowTo ? 2400 : 1800,
      city: nakshatraClientLocation.city || null,
      location: getClientLocationPayload(),
      timezone: getClientTimezone(),
      client_meta: getClientMeta('/chat.html'),
      messages
    })
  });

  if (!response.ok) {
    const errBody = await response.json().catch(() => null);
    throw new Error(errBody?.error || `HTTP ${response.status}`);
  }
  return response.json();
}

export async function continueChatCompletion({ historySlice, currentReplyText, currentLanguage }) {
  const res = await fetch(API_ENDPOINTS.GROQ_CHAT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'auto',
      mode: 'chat',
      language: currentLanguage || null,
      max_tokens: 2000,
      city: nakshatraClientLocation.city || null,
      location: getClientLocationPayload(),
      timezone: getClientTimezone(),
      client_meta: getClientMeta('/chat.html'),
      messages: [
        ...historySlice,
        { role: 'assistant', content: currentReplyText },
        { role: 'user', content: 'Continue exactly where you stopped using the same clean headings and bullets. Do not repeat.' }
      ]
    })
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  return cleanTeluguOutput(data.response || data.reply || data.choices?.[0]?.message?.content || '', 'chat');
}

export async function callLiveChatModel(
  model,
  effort,
  maxTokens,
  _systemPrompt,
  historyMsgs,
  signal,
  turnLang,
  prevLang,
  sttMeta = null
) {
  const res = await fetch(API_ENDPOINTS.GROQ_CHAT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal,
    body: JSON.stringify({
      model: model || 'auto',
      mode: 'live',
      reasoning_effort: effort,
      temperature: 0.65,
      max_tokens: maxTokens,
      language: turnLang,
      prev_language: prevLang || turnLang,
      script_preference: 'native',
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
      messages: historyMsgs
    })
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
  _systemPrompt,
  historyMsgs,
  signal,
  turnLang,
  prevLang,
  sttMeta,
  onDelta
) {
  const res = await fetch(API_ENDPOINTS.GROQ_CHAT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal,
    body: JSON.stringify({
      model: model || 'auto',
      mode: 'live',
      stream: true,
      reasoning_effort: effort,
      temperature: 0.65,
      max_tokens: maxTokens,
      language: turnLang,
      prev_language: prevLang || turnLang,
      script_preference: 'native',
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
      messages: historyMsgs
    })
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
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
  let thinkTail = '';

  const stripThink = (delta) => {
    let input = thinkTail + delta;
    thinkTail = '';
    let out = '';
    while (input.length > 0) {
      if (inThink) {
        const endIdx = input.indexOf('</think>');
        if (endIdx >= 0) {
          inThink = false;
          input = input.slice(endIdx + 8);
        } else {
          thinkTail = input.slice(-7);
          input = '';
        }
      } else {
        const startIdx = input.indexOf('<think>');
        if (startIdx >= 0) {
          out += input.slice(0, startIdx);
          inThink = true;
          input = input.slice(startIdx + 7);
        } else {
          const partialIdx = input.lastIndexOf('<');
          if (partialIdx >= 0 && input.length - partialIdx < 7 && '<think>'.startsWith(input.slice(partialIdx))) {
            out += input.slice(0, partialIdx);
            thinkTail = input.slice(partialIdx);
          } else {
            out += input;
          }
          input = '';
        }
      }
    }
    return out;
  };

  const processLine = (ln) => {
    const s = ln.trim();
    if (!s.startsWith('data:')) return;
    const p = s.slice(5).trim();
    if (p === '[DONE]') return;
    try {
      const raw = JSON.parse(p).choices?.[0]?.delta?.content || '';
      if (!raw) return;
      const d = stripThink(raw);
      if (d) {
        acc += d;
        onDelta(d);
      }
    } catch {}
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    carry += dec.decode(value, { stream: true });
    const lines = carry.split('\n');
    carry = lines.pop() || '';
    for (const ln of lines) processLine(ln);
  }
  if (carry.trim()) processLine(carry);
  if (!inThink && thinkTail) {
    acc += thinkTail;
    onDelta(thinkTail);
  }

  return cleanTeluguOutput(acc, 'live');
}
