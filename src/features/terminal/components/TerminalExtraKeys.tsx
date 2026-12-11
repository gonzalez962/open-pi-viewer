import React, { useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { translate, type SupportedLocale } from '@shared/i18n';

const ESC = '\x1b';
const modifiers = { Shift: 1, Alt: 2, Ctrl: 4 } as const;
type Modifier = keyof typeof modifiers;

const arrows = [
  ['←', 'D', 'terminal.key_left'],
  ['↑', 'A', 'terminal.key_up'],
  ['↓', 'B', 'terminal.key_down'],
  ['→', 'C', 'terminal.key_right'],
] as const;

interface TerminalExtraKeysProps {
  locale: SupportedLocale;
  applicationCursorKeys: () => boolean;
  onInput: (data: string, refocus: boolean) => void;
  onRefocus: () => void;
}

export function TerminalExtraKeys({ locale, applicationCursorKeys, onInput, onRefocus }: TerminalExtraKeysProps) {
  const [latched, setLatched] = useState(0);
  const [letter, setLetter] = useState('');
  const letterRef = useRef<HTMLInputElement>(null);
  const validLetter = /^[a-z]$/i.test(letter);

  const reset = () => {
    setLatched(0);
    setLetter('');
  };
  const cancel = () => {
    reset();
    onRefocus();
  };
  const send = (data: string, event: React.MouseEvent<HTMLButtonElement>) => {
    reset();
    onInput(data, latched !== 0 || event.detail !== 0);
  };
  const toggleModifier = (label: Modifier) => {
    const next = latched ^ modifiers[label];
    if (!next) {
      cancel();
      return;
    }
    if (!latched) {
      // Mount before focus, within the same tap, for mobile IME activation.
      flushSync(() => setLatched(next));
    } else {
      setLatched(next);
    }
    letterRef.current?.focus();
  };
  const sendLetter = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!latched || !validLetter) return;
    const char = latched & modifiers.Shift ? letter.toUpperCase() : letter;
    const data = latched & modifiers.Ctrl ? String.fromCharCode(char.charCodeAt(0) & 0x1f) : char;
    reset();
    onInput(latched & modifiers.Alt ? ESC + data : data, true);
  };
  const tab = (shift: boolean) => shift || (latched & modifiers.Shift) ? `${ESC}[Z` : '\t';
  const arrow = (suffix: string) => latched
    ? `${ESC}[1;${1 + latched}${suffix}`
    : `${ESC}${applicationCursorKeys() ? 'O' : '['}${suffix}`;

  return (
    <div className="terminal-extra-keys" role="group" aria-label={translate(locale, 'terminal.extra_keys')}
      onMouseDown={(event) => {
        if (event.button === 0 && (event.target as HTMLElement).closest('button')) event.preventDefault();
      }}>
      <div className="terminal-key-row">
        <button type="button" onClick={(event) => send(latched & modifiers.Alt ? ESC + ESC : ESC, event)}>Esc</button>
        <button type="button" onClick={(event) => send(tab(false), event)}>Tab</button>
        <button type="button" onClick={(event) => send(tab(true), event)}>Shift+Tab</button>
        {arrows.map(([glyph, suffix, label]) => (
          <button type="button" key={suffix} aria-label={translate(locale, label)}
            onClick={(event) => send(arrow(suffix), event)}>{glyph}</button>
        ))}
      </div>
      <div className="terminal-key-row">
        {(['Ctrl', 'Alt', 'Shift'] as const).map((label: Modifier) => (
          <button type="button" key={label} aria-pressed={Boolean(latched & modifiers[label])}
            onClick={() => toggleModifier(label)}>{label}</button>
        ))}
        <button type="button" onClick={(event) => send('\x03', event)}>Ctrl+C</button>
        <button type="button" onClick={(event) => send('\x04', event)}>Ctrl+D</button>
        <button type="button" onClick={(event) => send('\x0c', event)}>Ctrl+L</button>
      </div>
      {latched !== 0 && (
        <form className="terminal-key-row terminal-shortcut-form" onSubmit={sendLetter} onKeyDown={(event) => {
          if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
            event.preventDefault();
            event.stopPropagation();
            cancel();
          }
        }}>
          <input
            ref={letterRef}
            type="text"
            aria-label={translate(locale, 'terminal.shortcut_letter')}
            placeholder="A–Z"
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            enterKeyHint="send"
            value={letter}
            onChange={(event) => setLetter(event.currentTarget.value)}
          />
          <button type="submit" aria-label={translate(locale, 'terminal.shortcut_send')} disabled={!validLetter}>
            {translate(locale, 'terminal.shortcut_send_short')}
          </button>
          <button type="button" aria-label={translate(locale, 'terminal.shortcut_cancel')} onClick={cancel}>
            {translate(locale, 'terminal.cancel')}
          </button>
        </form>
      )}
    </div>
  );
}
