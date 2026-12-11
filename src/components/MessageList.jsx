import React from 'react';
import { MessageItem } from './MessageItem';

export function MessageList({ messages, speakingMsgId, onToggleSpeak, onContinue }) {
  return (
    <div className="chat-container" id="chatContainer">
      {messages.map((msg) => (
        <MessageItem
          key={msg.id}
          message={msg}
          isSpeaking={speakingMsgId === msg.id}
          onToggleSpeak={onToggleSpeak}
          onContinue={onContinue}
        />
      ))}
    </div>
  );
}
