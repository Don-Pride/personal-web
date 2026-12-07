import { useState } from 'react';

export default function Composer({ onSend, disabled }) {
  const [value, setValue] = useState('');

  function handleSubmit(e) {
    e.preventDefault();
    const question = value.trim();
    if (!question) return;
    onSend(question);
    setValue('');
  }

  return (
    <form className="chat__form" onSubmit={handleSubmit}>
      <input
        className="chat__input"
        type="text"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        placeholder="试试问我：想找什么岗位、做过什么项目…"
        maxLength={1000}
        autoComplete="off"
        disabled={disabled}
        aria-label="输入你的问题"
      />
      <button className="chat__send" type="submit" disabled={disabled}>
        {disabled ? '回复中…' : '发送'}
      </button>
    </form>
  );
}
