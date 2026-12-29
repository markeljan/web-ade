import { getServerSession } from '@/lib/auth/session';

export const ELEVEN_API = 'https://api.elevenlabs.io/v1';
export const TTS_MODEL = 'eleven_flash_v2_5';
export const STT_MODEL = 'scribe_v2';
export const DEFAULT_VOICE = 'hpp4J3VqNfWAUOO0d1Us';

export interface VoiceCredentials {
  apiKey: string;
  agentId?: string;
  source: 'elevenlabs-byok' | 'elevenlabs-owner';
}

export function validAgentId(value: unknown): value is string {
  return typeof value === 'string' && /^(agent|seng)_[A-Za-z0-9_-]{8,100}$/.test(value);
}

export function voiceId(value?: string): string {
  if (value && /^[A-Za-z0-9]{20}$/.test(value)) return value;
  return DEFAULT_VOICE;
}

/** Server key is owner-only; guests must supply their own key. Never route voice to Gateway. */
export async function voiceCredentials(
  request: Request,
  suppliedKey?: string,
  suppliedAgent?: string,
): Promise<VoiceCredentials | null> {
  const apiKey = suppliedKey?.trim();
  if (apiKey) {
    return {
      apiKey,
      agentId: validAgentId(suppliedAgent) ? suppliedAgent : undefined,
      source: 'elevenlabs-byok',
    };
  }
  const serverKey = process.env.ELEVENLABS_API_KEY?.trim();
  const owner = process.env.ELEVENLABS_ALLOWED_EMAIL?.trim().toLowerCase();
  if (!serverKey || !owner) return null;
  const session = await getServerSession(request.headers);
  if (!session.isAuthenticated || session.isGuest || session.email?.toLowerCase() !== owner)
    return null;
  return {
    apiKey: serverKey,
    agentId: validAgentId(process.env.ELEVENLABS_AGENT_ID)
      ? process.env.ELEVENLABS_AGENT_ID
      : undefined,
    source: 'elevenlabs-owner',
  };
}

export function voiceFallback(message: string, status = 501): Response {
  return Response.json(
    { error: message, fallback: 'web-speech' },
    {
      status,
      headers: { 'Cache-Control': 'no-store' },
    },
  );
}

export function trustedSignedUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    return (
      url.protocol === 'wss:' &&
      url.hostname === 'api.elevenlabs.io' &&
      url.pathname.startsWith('/v1/convai/') &&
      !url.username &&
      !url.password
    );
  } catch {
    return false;
  }
}
