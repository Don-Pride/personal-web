export default function MessageBubble({ role, content, error }) {
  return (
    <div className={'msg msg--' + role}>
      <div className="msg__avatar">{role === 'bot' ? '承' : '我'}</div>
      <div className={'msg__bubble' + (error ? ' msg__bubble--fallback' : '')}>{content}</div>
    </div>
  );
}
