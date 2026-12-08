import { useEffect, useRef } from 'react';
import MessageBubble from './MessageBubble.jsx';

export default function MessageList({ messages, pending, stageText }) {
  const listRef = useRef(null);

  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, pending, stageText]);

  return (
    <div className="chat__messages" ref={listRef}>
      {messages.map((m) => (
        <MessageBubble key={m.id} role={m.role} content={m.content} error={m.error} />
      ))}
      {pending && (
        <div className="msg msg--bot">
          <div className="msg__avatar">承</div>
          {stageText ? (
            <div className="msg__bubble">{stageText}</div>
          ) : (
            <div className="msg__bubble msg__bubble--loading">
              <span></span>
              <span></span>
              <span></span>
            </div>
          )}
        </div>
      )}
      {!pending && stageText && (
        <div className="msg msg--bot">
          <div className="msg__avatar">承</div>
          <div className="msg__bubble">{stageText}</div>
        </div>
      )}
    </div>
  );
}
