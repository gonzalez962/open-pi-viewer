import React, { useEffect, useId, useRef, useState } from 'react';
import type { SpeechPreferences } from '@core/types/speech';
import type { TranslationKey } from '@shared/i18n';
import { transcribeSpeechSttPi } from '@infra/bridge';
import { convertBlobToWav16kMono } from '@infra/wav-recorder';

export interface PromptMicButtonProps {
  preferences?: SpeechPreferences;
  onTranscription: (text: string) => void;
  onRecordingChange?: (recording: boolean) => void;
  disabled?: boolean;
  t: (key: TranslationKey) => string;
}

interface Capture {
  stream?: MediaStream;
  recorder?: MediaRecorder;
  cancelled?: boolean;
}

// There is one physical input. Transcription of a completed capture does not hold it.
let microphoneOwner: Capture | undefined;

function releaseMicrophone(capture: Capture) {
  capture.stream?.getTracks().forEach(track => track.stop());
  if (microphoneOwner === capture) microphoneOwner = undefined;
}

async function audioBase64(recording: Blob) {
  const wav = await convertBlobToWav16kMono(recording).catch(() => recording);
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
    reader.readAsDataURL(wav);
  });
}

export const PromptMicButton: React.FC<PromptMicButtonProps> = ({
  preferences,
  onTranscription,
  onRecordingChange,
  disabled,
  t,
}) => {
  const [phase, setPhase] = useState<'idle' | 'starting' | 'recording' | 'transcribing'>('idle');
  const [error, setError] = useState<TranslationKey | null>(null);
  const captureRef = useRef<Capture>();
  const statusId = useId();
  const isRecording = phase === 'recording';

  useEffect(() => {
    if (!isRecording) return;
    onRecordingChange?.(true);
    return () => onRecordingChange?.(false);
  }, [isRecording, onRecordingChange]);

  useEffect(() => () => {
    const capture = captureRef.current;
    if (!capture) return;
    capture.cancelled = true;
    if (capture.recorder?.state === 'recording') capture.recorder.stop();
    releaseMicrophone(capture);
  }, []);

  if (!preferences?.sttEnabled) return null;

  const startRecording = async () => {
    if (microphoneOwner) {
      setError('prompt.voice_in_use');
      return;
    }
    const capture: Capture = {};
    captureRef.current = microphoneOwner = capture;
    setError(null);
    setPhase('starting');
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      capture.stream = stream;
      if (capture.cancelled) {
        releaseMicrophone(capture);
        return;
      }
      const recorder = new MediaRecorder(stream);
      const chunks: Blob[] = [];
      capture.recorder = recorder;
      recorder.ondataavailable = ({ data }) => {
        if (data.size > 0) chunks.push(data);
      };
      recorder.onstop = async () => {
        releaseMicrophone(capture);
        if (capture.cancelled) return;
        setPhase('transcribing');
        try {
          const recording = new Blob(chunks, { type: recorder.mimeType || 'audio/webm' });
          const audio = await audioBase64(recording);
          if (!audio || capture.cancelled) return;
          const result = await transcribeSpeechSttPi({ audioBase64: audio, preferences });
          // Use the callback from the start of recording, not the foreground composer.
          if (!capture.cancelled && result.text?.trim()) onTranscription(result.text.trim());
        } catch {
          if (!capture.cancelled) setError('prompt.voice_transcription_failed');
        } finally {
          if (!capture.cancelled) setPhase('idle');
        }
      };
      recorder.start();
      setPhase('recording');
    } catch {
      releaseMicrophone(capture);
      if (!capture.cancelled) {
        setError('prompt.voice_unavailable');
        setPhase('idle');
      }
    }
  };

  const isDisabled = !isRecording && (disabled || phase !== 'idle');
  const label = t(isRecording ? 'prompt.voice_stop' : 'prompt.voice_start');
  const status = error ?? (phase === 'transcribing' ? 'prompt.voice_transcribing' : null);
  return <>
    <button
      type="button"
      className={`prompt-action-btn prompt-mic-btn ${isRecording ? 'is-recording' : ''}`}
      onClick={() => {
        if (isRecording) {
          const recorder = captureRef.current?.recorder;
          if (recorder?.state === 'recording') recorder.stop();
        } else if (!isDisabled) void startRecording();
      }}
      disabled={isDisabled}
      aria-label={label}
      aria-describedby={status ? statusId : undefined}
      title={label}
      style={{
        position: 'absolute',
        left: '8px',
        bottom: status ? 'calc(8px + 1lh)' : '8px',
        zIndex: 5,
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: '26px',
        height: '26px',
        borderRadius: '6px',
        border: isRecording ? '1px solid #ef4444' : '1px solid rgba(255, 255, 255, 0.1)',
        background: isRecording ? 'rgba(239, 68, 68, 0.3)' : 'rgba(30, 30, 30, 0.65)',
        backdropFilter: 'blur(6px)',
        WebkitBackdropFilter: 'blur(6px)',
        color: isRecording ? '#ef4444' : 'inherit',
        cursor: isDisabled ? 'not-allowed' : 'pointer',
        boxShadow: isRecording ? '0 0 10px rgba(239, 68, 68, 0.6)' : '0 2px 8px rgba(0, 0, 0, 0.25)',
        transition: 'all 0.15s ease',
        fontSize: '0.82rem',
        opacity: isRecording ? 1 : 0.85,
      }}
    >
      <span aria-hidden="true">{isRecording ? '🛑' : phase === 'transcribing' ? '⏳' : '🎤'}</span>
    </button>
    {status && <span id={statusId} className="prompt-voice-status" role="status">{t(status)}</span>}
  </>;
};
