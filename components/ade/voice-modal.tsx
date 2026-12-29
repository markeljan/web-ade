'use client';

import type { VoiceConversation } from '@elevenlabs/client';
import {
  AudioLines,
  Mic,
  MicOff,
  PhoneOff,
  Send,
  Sparkles,
  Trash2,
  Volume2,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import type { ClientProviderSettings } from '@/components/ade/settings-dialog';
import { cn } from '@/lib/utils';

export interface VoiceModalProps {
  open: boolean;
  onClose: () => void;
  onSendTranscript: (transcript: string) => void;
  providerSettings?: ClientProviderSettings;
}

interface TranscriptEntry {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  timestamp: number;
}
interface SpeechRecognitionLike {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult:
    | ((event: {
        resultIndex?: number;
        results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }>;
      }) => void)
    | null;
  onerror: ((event: { error?: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
}

export function VoiceModal({ open, onClose, onSendTranscript, providerSettings }: VoiceModalProps) {
  const [mode, setMode] = useState<'realtime' | 'fallback'>('realtime');
  const [connection, setConnection] = useState<'disconnected' | 'connecting' | 'connected'>(
    'disconnected',
  );
  const [muted, setMuted] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [pushToTalk, setPushToTalk] = useState(false);
  const [pttHeld, setPttHeld] = useState(false);
  const [fallbackListening, setFallbackListening] = useState(false);
  const [fallbackSpeaking, setFallbackSpeaking] = useState(false);
  const [transcriptEntries, setTranscriptEntries] = useState<TranscriptEntry[]>([]);
  const [interimText, setInterimText] = useState('');
  const [statusHint, setStatusHint] = useState(
    'Tap Connect to start a direct ElevenLabs voice session.',
  );
  const conversationRef = useRef<VoiceConversation | null>(null);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const transcriptEndRef = useRef<HTMLDivElement | null>(null);
  const audioRef = useRef<{ audio: HTMLAudioElement; url: string } | null>(null);
  const speakAbortRef = useRef<AbortController | null>(null);
  const attemptRef = useRef(0);
  const connectingRef = useRef(false);
  const sequenceRef = useRef(0);

  const stopFallbackSpeech = useCallback(() => {
    if (recognitionRef.current) {
      const rec = recognitionRef.current;
      recognitionRef.current = null;
      rec.onresult = null;
      rec.onerror = null;
      rec.onend = null;
      try {
        rec.stop();
      } catch {}
    }
    speakAbortRef.current?.abort();
    speakAbortRef.current = null;
    if (audioRef.current) {
      audioRef.current.audio.pause();
      URL.revokeObjectURL(audioRef.current.url);
      audioRef.current = null;
    }
    if (typeof window !== 'undefined' && 'speechSynthesis' in window)
      window.speechSynthesis.cancel();
    setFallbackListening(false);
    setFallbackSpeaking(false);
  }, []);

  const handleDisconnect = useCallback(() => {
    attemptRef.current++;
    connectingRef.current = false;
    const conversation = conversationRef.current;
    conversationRef.current = null;
    if (conversation) void conversation.endSession().catch(() => {});
    stopFallbackSpeech();
    setConnection('disconnected');
    setSpeaking(false);
    setPttHeld(false);
    setStatusHint('Session ended.');
  }, [stopFallbackSpeech]);

  useEffect(() => {
    if (!open) handleDisconnect();
  }, [open, handleDisconnect]);

  useEffect(
    () => () => {
      attemptRef.current++;
      const conversation = conversationRef.current;
      conversationRef.current = null;
      if (conversation) void conversation.endSession().catch(() => {});
      stopFallbackSpeech();
    },
    [stopFallbackSpeech],
  );

  useEffect(() => {
    if (transcriptEntries.length || interimText)
      transcriptEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [transcriptEntries, interimText]);

  const speakAssistantReply = useCallback(
    async (text: string) => {
      const attempt = attemptRef.current;
      speakAbortRef.current?.abort();
      const abort = new AbortController();
      speakAbortRef.current = abort;
      setFallbackSpeaking(true);
      try {
        const res = await fetch('/api/voice/speak', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text, elevenLabsApiKey: providerSettings?.elevenLabsApiKey }),
          signal: abort.signal,
        });
        if (res.ok && res.headers.get('content-type')?.includes('audio')) {
          const blob = await res.blob();
          if (abort.signal.aborted || attempt !== attemptRef.current) return;
          const url = URL.createObjectURL(blob);
          const audio = new Audio(url);
          audioRef.current = { audio, url };
          const finish = () => {
            URL.revokeObjectURL(url);
            if (audioRef.current?.audio === audio) {
              audioRef.current = null;
              setFallbackSpeaking(false);
            }
          };
          audio.onended = finish;
          audio.onerror = finish;
          try {
            await audio.play();
            return;
          } catch {
            finish();
          }
        }
      } catch {}
      if (abort.signal.aborted || attempt !== attemptRef.current) return;
      if ('speechSynthesis' in window) {
        const utterance = new SpeechSynthesisUtterance(text);
        utterance.onend = () => setFallbackSpeaking(false);
        utterance.onerror = () => setFallbackSpeaking(false);
        window.speechSynthesis.speak(utterance);
      } else setFallbackSpeaking(false);
    },
    [providerSettings?.elevenLabsApiKey],
  );

  const startFallbackListening = useCallback(() => {
    const win = window as unknown as {
      SpeechRecognition?: new () => SpeechRecognitionLike;
      webkitSpeechRecognition?: new () => SpeechRecognitionLike;
    };
    const SpeechRec = win.SpeechRecognition ?? win.webkitSpeechRecognition;
    if (!SpeechRec) {
      setStatusHint(
        'Browser dictation is not available. Configure ElevenLabs credentials in Settings.',
      );
      return;
    }
    if (recognitionRef.current) return;
    const rec = new SpeechRec();
    rec.continuous = !pushToTalk;
    rec.interimResults = true;
    rec.lang = 'en-US';
    rec.onresult = (event) => {
      let interim = '';
      let final = '';
      for (let i = event.resultIndex ?? 0; i < event.results.length; i++) {
        const result = event.results[i];
        if (result?.isFinal) final += result[0].transcript;
        else if (result) interim += result[0].transcript;
      }
      setInterimText(interim);
      if (final.trim()) {
        const text = final.trim();
        const ack = 'Captured. Send the transcript to chat when you are ready.';
        setTranscriptEntries((prev) => [
          ...prev,
          { id: `u-${sequenceRef.current++}`, role: 'user', text, timestamp: Date.now() },
          { id: `a-${sequenceRef.current++}`, role: 'assistant', text: ack, timestamp: Date.now() },
        ]);
        // Stop browser dictation before playing an acknowledgement to avoid feedback.
        rec.stop();
        void speakAssistantReply(ack);
      }
    };
    rec.onerror = (event) => {
      setStatusHint(`Browser speech capture paused (${event.error ?? 'microphone error'}).`);
      setFallbackListening(false);
    };
    rec.onend = () => {
      if (recognitionRef.current === rec) recognitionRef.current = null;
      setFallbackListening(false);
    };
    recognitionRef.current = rec;
    try {
      rec.start();
      setFallbackListening(true);
      setStatusHint('Listening via browser dictation…');
    } catch {
      recognitionRef.current = null;
      setStatusHint('Browser microphone unavailable.');
    }
  }, [pushToTalk, speakAssistantReply]);

  const handleConnect = async () => {
    if (connectingRef.current || conversationRef.current) return;
    const attempt = ++attemptRef.current;
    if (pushToTalk) {
      setMode('fallback');
      setMuted(false);
      setStatusHint('Hold to talk using browser dictation.');
      return;
    }
    stopFallbackSpeech();
    connectingRef.current = true;
    setConnection('connecting');
    setMode('realtime');
    setMuted(false);
    setStatusHint('Requesting a private ElevenLabs session…');
    const current = () => attempt === attemptRef.current;
    try {
      const res = await fetch('/api/realtime/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          elevenLabsApiKey: providerSettings?.elevenLabsApiKey,
          elevenLabsAgentId: providerSettings?.elevenLabsAgentId,
        }),
      });
      if (!current()) return;
      const data = (await res.json()) as { signedUrl?: string; error?: string };
      if (!res.ok || !data.signedUrl) {
        setMode('fallback');
        setConnection('disconnected');
        setStatusHint(data.error || 'ElevenLabs unavailable. Browser dictation is available.');
        startFallbackListening();
        return;
      }
      const { Conversation } = await import('@elevenlabs/client');
      if (!current()) return;
      const conversation = await Conversation.startSession({
        signedUrl: data.signedUrl,
        connectionType: 'websocket',
        textOnly: false,
        onConversationCreated: (created) => {
          if (!current()) {
            void created.endSession().catch(() => {});
            return;
          }
          conversationRef.current = created as VoiceConversation;
        },
        onConnect: () => {
          if (!current()) return;
          setConnection('connected');
          setStatusHint('Live Realtime audio connected (ElevenLabs Direct).');
        },
        onDisconnect: () => {
          if (!current()) return;
          conversationRef.current = null;
          setConnection('disconnected');
          setSpeaking(false);
          setStatusHint('Session ended.');
        },
        onError: () => {
          if (!current()) return;
          setStatusHint('ElevenLabs reported a voice error. End the session and reconnect.');
        },
        onModeChange: ({ mode: voiceMode }) => {
          if (current()) setSpeaking(voiceMode === 'speaking');
        },
        onMessage: ({ message, role, event_id }) => {
          if (!current() || !message.trim()) return;
          const id = `${attempt}-${role}-${event_id}`;
          setTranscriptEntries((prev) => [
            ...prev.filter((entry) => entry.id !== id),
            {
              id,
              role: role === 'user' ? 'user' : 'assistant',
              text: message,
              timestamp: Date.now(),
            },
          ]);
        },
        onMCPToolApprovalRequest: () => false,
      });
      if (!current()) {
        await conversation.endSession();
        return;
      }
      conversationRef.current = conversation;
    } catch {
      if (!current()) return;
      setMode('fallback');
      setConnection('disconnected');
      setStatusHint('ElevenLabs session unavailable. Browser dictation is available.');
      startFallbackListening();
    } finally {
      if (current()) connectingRef.current = false;
    }
  };

  const releasePushToTalk = () => {
    if (!pttHeld) return;
    setPttHeld(false);
    recognitionRef.current?.stop();
  };

  const toggleMute = () => {
    const next = !muted;
    setMuted(next);
    if (conversationRef.current) conversationRef.current.setMicMuted(next);
    else if (next) stopFallbackSpeech();
    else if (!pushToTalk) startFallbackListening();
  };

  const handleSendToChat = () => {
    const userText = transcriptEntries
      .filter((t) => t.role === 'user')
      .map((t) => t.text)
      .join('\n')
      .trim();
    if (!userText) {
      toast.info('No user transcript captured yet.');
      return;
    }
    onSendTranscript(userText);
    handleDisconnect();
    onClose();
  };

  if (!open) return null;

  const isConnected = connection === 'connected' || fallbackListening || fallbackSpeaking;
  const isConnecting = connection === 'connecting';
  const isSpeaking = connection === 'connected' ? speaking : fallbackSpeaking;
  const isCapturing = connection === 'connected' ? !muted : fallbackListening;
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Live Realtime Voice"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-sm"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="flex max-h-[86vh] w-full max-w-lg flex-col overflow-hidden rounded-[var(--radius-page,32px)] border border-border bg-popover/98 shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-border/60 px-5 py-3.5">
          <div className="flex items-center gap-2">
            <AudioLines className="h-4 w-4 text-[var(--accent)]" />
            <span className="text-sm font-semibold text-foreground">Live Realtime Voice</span>
            <span className="rounded-full bg-muted px-2 py-0.5 font-mono text-[10px] text-muted-foreground">
              {mode === 'realtime' ? 'ElevenLabs Direct' : 'Speech Fallback'}
            </span>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-full p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground"
            aria-label="Close voice modal"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Animated Astryx Audio Orb */}
        <div className="flex flex-col items-center justify-center px-6 py-7">
          <div className="relative flex h-36 w-36 items-center justify-center">
            {/* Outer ambient rings */}
            <div
              className={cn(
                'absolute inset-0 rounded-full transition-all duration-500',
                isSpeaking
                  ? 'scale-115 bg-[var(--accent)]/18 animate-pulse'
                  : isCapturing
                    ? 'scale-108 bg-emerald-500/18 animate-pulse'
                    : isConnecting
                      ? 'scale-105 bg-amber-500/15 animate-ping'
                      : 'scale-95 bg-muted/50',
              )}
            />
            <div
              className={cn(
                'absolute inset-3 rounded-full border transition-all duration-300',
                isSpeaking
                  ? 'border-[var(--accent)]/50'
                  : isCapturing
                    ? 'border-emerald-500/50'
                    : 'border-border/60',
              )}
            />
            {/* Core Astryx Orb */}
            <button
              type="button"
              onClick={isConnected ? toggleMute : () => void handleConnect()}
              disabled={isConnecting}
              className={cn(
                'relative z-10 flex h-24 w-24 items-center justify-center rounded-full shadow-lg transition-transform duration-300 active:scale-95',
                isSpeaking
                  ? 'bg-gradient-to-br from-[#0064E0] via-[#3D87FF] to-[#6366F1] text-white scale-105'
                  : isCapturing
                    ? 'bg-gradient-to-br from-emerald-500 to-teal-600 text-white'
                    : isConnecting
                      ? 'bg-gradient-to-br from-amber-500 to-orange-500 text-white'
                      : 'bg-gradient-to-br from-foreground/90 to-foreground/70 text-background hover:scale-105',
              )}
              aria-label={isConnected ? 'Toggle microphone mute' : 'Connect voice'}
            >
              {isConnected ? (
                muted ? (
                  <MicOff className="h-8 w-8" />
                ) : isSpeaking ? (
                  <Volume2 className="h-8 w-8" />
                ) : (
                  <Mic className="h-8 w-8" />
                )
              ) : (
                <Sparkles className="h-8 w-8" />
              )}
            </button>
          </div>

          <p className="mt-4 text-center text-xs text-muted-foreground">{statusHint}</p>

          {/* Controls */}
          <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
            {!isConnected && !isConnecting ? (
              <button
                type="button"
                onClick={() => void handleConnect()}
                className="inline-flex items-center gap-1.5 rounded-full bg-[var(--accent)] px-4 py-2 text-xs font-medium text-white shadow-sm hover:opacity-90"
              >
                <Mic className="h-3.5 w-3.5" />
                Connect Voice
              </button>
            ) : (
              <>
                <button
                  type="button"
                  onClick={toggleMute}
                  className={cn(
                    'inline-flex items-center gap-1.5 rounded-full border px-3.5 py-1.5 text-xs font-medium transition-colors',
                    muted
                      ? 'border-amber-500/40 bg-amber-500/12 text-amber-600 dark:text-amber-400'
                      : 'border-border bg-background text-foreground hover:bg-muted',
                  )}
                >
                  {muted ? <MicOff className="h-3.5 w-3.5" /> : <Mic className="h-3.5 w-3.5" />}
                  {muted ? 'Muted' : 'Mute'}
                </button>

                <button
                  type="button"
                  onClick={handleDisconnect}
                  className="inline-flex items-center gap-1.5 rounded-full border border-rose-500/35 bg-rose-500/10 px-3.5 py-1.5 text-xs font-medium text-rose-600 dark:text-rose-400 hover:bg-rose-500/20"
                >
                  <PhoneOff className="h-3.5 w-3.5" />
                  End
                </button>
              </>
            )}

            <button
              type="button"
              onClick={() => setPushToTalk((v) => !v)}
              disabled={isConnected || isConnecting}
              className={cn(
                'rounded-full border px-3 py-1.5 text-xs font-medium transition-colors',
                pushToTalk
                  ? 'border-[var(--accent)]/50 bg-[var(--accent)]/10 text-[var(--accent)]'
                  : 'border-border text-muted-foreground hover:bg-muted hover:text-foreground',
              )}
            >
              Push-to-Talk (browser): {pushToTalk ? 'On' : 'Off'}
            </button>
          </div>

          {pushToTalk && (
            <button
              type="button"
              onMouseDown={() => {
                setPttHeld(true);
                if (!muted) startFallbackListening();
              }}
              onMouseUp={releasePushToTalk}
              onMouseLeave={releasePushToTalk}
              onTouchStart={() => {
                setPttHeld(true);
                if (!muted) startFallbackListening();
              }}
              onTouchEnd={releasePushToTalk}
              onTouchCancel={releasePushToTalk}
              className={cn(
                'mt-3 rounded-full px-5 py-2 text-xs font-medium transition-colors select-none',
                pttHeld
                  ? 'bg-emerald-500 text-white'
                  : 'bg-muted text-foreground hover:bg-muted/80',
              )}
            >
              {pttHeld ? 'Release to send' : 'Hold to talk'}
            </button>
          )}
        </div>

        {/* Live Transcript */}
        <div className="min-h-[120px] max-h-48 flex-1 overflow-y-auto border-t border-border/60 bg-muted/20 px-5 py-3">
          {transcriptEntries.length === 0 && !interimText ? (
            <div className="py-6 text-center text-xs text-muted-foreground">
              Live voice transcript will appear here.
            </div>
          ) : (
            <div className="space-y-2.5">
              {transcriptEntries.map((entry) => (
                <div
                  key={entry.id}
                  className={cn(
                    'flex flex-col gap-0.5 text-xs',
                    entry.role === 'user' ? 'items-end' : 'items-start',
                  )}
                >
                  <span className="text-[10px] font-medium uppercase tracking-wider text-muted-foreground">
                    {entry.role === 'user' ? 'You' : 'Web ADE'}
                  </span>
                  <div
                    className={cn(
                      'max-w-[85%] rounded-[var(--radius-element,12px)] px-3 py-1.5 leading-relaxed',
                      entry.role === 'user'
                        ? 'bg-[var(--accent)] text-white'
                        : 'border border-border/70 bg-background text-foreground',
                    )}
                  >
                    {entry.text}
                  </div>
                </div>
              ))}
              {interimText && (
                <div className="flex justify-end">
                  <div className="max-w-[85%] rounded-[var(--radius-element,12px)] bg-muted px-3 py-1.5 text-xs italic text-muted-foreground">
                    {interimText}…
                  </div>
                </div>
              )}
              <div ref={transcriptEndRef} />
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between border-t border-border/60 px-5 py-3">
          <button
            type="button"
            onClick={() => {
              setTranscriptEntries([]);
              setInterimText('');
            }}
            disabled={transcriptEntries.length === 0}
            className="inline-flex items-center gap-1 rounded-[var(--radius-inner,8px)] px-2.5 py-1.5 text-xs text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-40"
          >
            <Trash2 className="h-3.5 w-3.5" />
            Clear
          </button>

          <button
            type="button"
            onClick={handleSendToChat}
            disabled={transcriptEntries.length === 0}
            className="inline-flex items-center gap-1.5 rounded-full bg-foreground px-4 py-1.5 text-xs font-medium text-background hover:opacity-90 disabled:opacity-40"
          >
            <Send className="h-3.5 w-3.5" />
            Send transcript to chat
          </button>
        </div>
      </div>
    </div>
  );
}
