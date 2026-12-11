import { API_ENDPOINTS } from '../config/endpoints';
import { getClientMeta } from './analytics';
import { getClientLocationPayload, getClientTimezone, nakshatraClientLocation } from './locationService';
import { base64ToInt16Buffer, int16BufferToBase64 } from '../utils/audioWav';

/**
 * Lightweight, zero-dependency WebSocket client for Gemini Live API
 * (`BidiGenerateContentConstrained`) with ephemeral tokens, 1007 retry guard,
 * session resumption, tool execution/cancellation, and Classic fallback signaling.
 */
export class GeminiLiveClient {
  constructor(handlers = {}) {
    this.handlers = handlers;
    this.ws = null;
    this.toolToken = '';
    this.resumeHandle = null;
    this.setupComplete = false;
    this.closedByClient = false;
    this.stripOptionalUsed = false;
    this.reconnectCount = 0;
    this.maxReconnects = 2;
    this.pendingTools = new Map();
    this.sessionParams = null;
  }

  async connect(params = {}) {
    this.closedByClient = false;
    this.setupComplete = false;
    this.sessionParams = params;
    await this._openWithToken({
      ...params,
      resumeHandle: params.resumeHandle || this.resumeHandle || null,
      stripOptionalSetupFields: Boolean(params.stripOptionalSetupFields || this.stripOptionalUsed)
    });
  }

  async _openWithToken({ voiceName = 'Aoede', language = 'auto', history = [], resumeHandle = null, stripOptionalSetupFields = false }) {
    this.setupComplete = false;
    const tokenRes = await fetch(API_ENDPOINTS.LIVE_TOKEN, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        voiceName,
        language,
        history: Array.isArray(history) ? history.slice(-8) : [],
        resumeHandle,
        stripOptionalSetupFields,
        city: nakshatraClientLocation.city || null,
        location: getClientLocationPayload(),
        timezone: getClientTimezone(),
        clientMeta: getClientMeta('/chat.html#live')
      })
    });

    const tokenData = await tokenRes.json().catch(() => null);
    if (!tokenRes.ok || !tokenData?.ok || !tokenData?.wsUrl) {
      let message = tokenData?.error?.message || `Unable to start Gemini Live (HTTP ${tokenRes.status}).`;
      if (tokenRes.status === 404) {
        message = 'Live Voice backend (/live/token) not deployed yet. Please deploy worker.js.';
      } else if (tokenRes.status === 503 && !tokenData?.error?.message) {
        message = 'Gemini Live unavailable (503). Check GEMINI_API_KEY in Cloudflare Worker.';
      }
      const err = new Error(message);
      err.status = tokenRes.status;
      err.code = tokenData?.error?.code || 'TOKEN_FAILED';
      throw err;
    }

    this.toolToken = tokenData.toolToken || '';

    return new Promise((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(tokenData.wsUrl);
      this.ws = ws;

      const connectTimer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try { ws.close(4000, 'Setup timeout'); } catch {}
          const err = new Error('Gemini Live connection timed out. Please retry.');
          reject(err);
        }
      }, 8500);

      ws.onopen = () => {
        if (this.closedByClient) {
          try { ws.close(1000, 'Closed'); } catch {}
          return;
        }
        try {
          ws.send(JSON.stringify({ setup: tokenData.setupConfig }));
        } catch (e) {
          clearTimeout(connectTimer);
          if (!settled) {
            settled = true;
            reject(e);
          }
        }
      };

      ws.onmessage = async (event) => {
        let payloadText = '';
        if (typeof event.data === 'string') {
          payloadText = event.data;
        } else if (event.data instanceof Blob) {
          payloadText = await event.data.text().catch(() => '');
        }
        if (!payloadText) return;

        let msg = null;
        try {
          msg = JSON.parse(payloadText);
        } catch {
          return;
        }

        if (msg.setupComplete !== undefined) {
          this.setupComplete = true;
          this.reconnectCount = 0;
          clearTimeout(connectTimer);
          if (!settled) {
            settled = true;
            this.handlers.onSetupComplete?.(tokenData);
            resolve(tokenData);
          }
          return;
        }

        this._handleServerMessage(msg);
      };

      ws.onerror = () => {
        // Wait for ws.onclose so close code 1007 triggers the stripOptionalSetupFields retry guard cleanly.
      };

      ws.onclose = async (event) => {
        clearTimeout(connectTimer);
        if (this.ws === ws) this.ws = null;
        if (this.closedByClient) {
          this.handlers.onClose?.({ code: event.code, reason: event.reason, expected: true });
          return;
        }

        // Close-code 1007 retry guard: strip optional fields (enableAffectiveDialog / proactivity / thinkingConfig) once
        if (event.code === 1007 && !this.stripOptionalUsed) {
          this.stripOptionalUsed = true;
          try {
            await this._openWithToken({
              ...this.sessionParams,
              resumeHandle: this.resumeHandle,
              stripOptionalSetupFields: true
            });
            if (!settled) {
              settled = true;
              resolve(true);
            }
            return;
          } catch (retryErr) {
            if (!settled) {
              settled = true;
              reject(retryErr);
              return;
            }
          }
        }

        if (!settled) {
          settled = true;
          const err = new Error(`Gemini Live closed (${event.code}${event.reason ? `: ${event.reason}` : ''})`);
          err.code = event.code;
          reject(err);
          return;
        }

        // Mid-session drop -> attempt seamless resume if handle exists and within retry budget
        const canResume = this.resumeHandle && this.reconnectCount < this.maxReconnects && event.code !== 1008 && event.code !== 4003;
        if (canResume) {
          this.reconnectCount += 1;
          this.handlers.onReconnecting?.(this.reconnectCount);
          try {
            await this._openWithToken({
              ...this.sessionParams,
              resumeHandle: this.resumeHandle,
              stripOptionalSetupFields: this.stripOptionalUsed
            });
            return;
          } catch {}
        }

        this.handlers.onClose?.({ code: event.code, reason: event.reason, expected: false });
      };
    });
  }

  _handleServerMessage(msg) {
    if (msg.sessionResumptionUpdate?.resumable && msg.sessionResumptionUpdate?.newHandle) {
      this.resumeHandle = msg.sessionResumptionUpdate.newHandle;
    }

    if (msg.goAway) {
      this.handlers.onGoAway?.(msg.goAway);
    }

    if (msg.toolCallCancellation?.ids?.length) {
      for (const id of msg.toolCallCancellation.ids) {
        const ctrl = this.pendingTools.get(id);
        if (ctrl) {
          try { ctrl.abort(); } catch {}
          this.pendingTools.delete(id);
        }
      }
      this.handlers.onToolCancelled?.(msg.toolCallCancellation.ids);
    }

    if (msg.toolCall?.functionCalls?.length) {
      this._executeToolCalls(msg.toolCall.functionCalls);
    }

    const sc = msg.serverContent;
    if (!sc) return;

    if (sc.interrupted) {
      this._abortAllPendingTools();
      this.handlers.onInterrupted?.();
    }

    if (sc.inputTranscription?.text) {
      this.handlers.onInputTranscription?.(sc.inputTranscription.text);
    }

    if (sc.outputTranscription?.text) {
      this.handlers.onOutputTranscription?.(sc.outputTranscription.text);
    }

    const parts = sc.modelTurn?.parts;
    if (Array.isArray(parts)) {
      for (const part of parts) {
        if (part?.inlineData?.data && String(part.inlineData.mimeType || '').startsWith('audio/pcm')) {
          const int16Buf = base64ToInt16Buffer(part.inlineData.data);
          this.handlers.onAudioChunk?.(int16Buf);
        } else if (part?.text) {
          this.handlers.onModelText?.(part.text);
        }
      }
    }

    if (sc.turnComplete) {
      this.handlers.onTurnComplete?.();
    }
  }

  async _executeToolCalls(functionCalls) {
    for (const call of functionCalls) {
      const callId = call.id || `call_${Date.now()}`;
      const ctrl = new AbortController();
      this.pendingTools.set(callId, ctrl);
      this.handlers.onToolStart?.(call);

      (async () => {
        try {
          const res = await fetch(API_ENDPOINTS.LIVE_TOOL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            signal: ctrl.signal,
            body: JSON.stringify({
              toolToken: this.toolToken,
              callId,
              name: call.name,
              args: call.args || {},
              city: nakshatraClientLocation.city || null,
              location: getClientLocationPayload(),
              timezone: getClientTimezone(),
              language: this.sessionParams?.language || 'auto',
              clientMeta: getClientMeta('/chat.html#live')
            })
          });
          const data = await res.json().catch(() => null);
          if (ctrl.signal.aborted || this.closedByClient) return;

          const fnResponse = data?.toolResponse || {
            id: callId,
            name: call.name,
            response: {
              output: {
                status: 'unavailable',
                facts: ['Live external data is temporarily unavailable.'],
                spokenRule: 'Honestly tell the user live data is unavailable right now.'
              }
            }
          };
          this.sendJson({ toolResponse: { functionResponses: [fnResponse] } });
        } catch (err) {
          if (err?.name === 'AbortError' || this.closedByClient) return;
          this.sendJson({
            toolResponse: {
              functionResponses: [
                {
                  id: callId,
                  name: call.name,
                  response: {
                    output: {
                      status: 'unavailable',
                      facts: ['Live tool lookup failed.'],
                      spokenRule: 'Honestly say live data is unavailable without guessing.'
                    }
                  }
                }
              ]
            }
          });
        } finally {
          this.pendingTools.delete(callId);
          this.handlers.onToolEnd?.(call);
        }
      })();
    }
  }

  _abortAllPendingTools() {
    for (const ctrl of this.pendingTools.values()) {
      try { ctrl.abort(); } catch {}
    }
    this.pendingTools.clear();
  }

  sendAudioPcm16k(arrayBuffer) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.setupComplete) return;
    try {
      this.ws.send(
        JSON.stringify({
          realtimeInput: {
            audio: {
              mimeType: 'audio/pcm;rate=16000',
              data: int16BufferToBase64(arrayBuffer)
            }
          }
        })
      );
    } catch {}
  }

  sendAudioStreamEnd() {
    this.sendJson({ realtimeInput: { audioStreamEnd: true } });
  }

  sendJson(obj) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(obj));
    return true;
  }

  close() {
    this.closedByClient = true;
    this.setupComplete = false;
    this._abortAllPendingTools();
    if (this.ws) {
      const sock = this.ws;
      this.ws = null;
      try { sock.close(1000, 'Session ended'); } catch {}
    }
  }
}
