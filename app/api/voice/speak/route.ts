import { metric } from '@vercel/functions';
import { z } from 'zod';
import {
  ELEVEN_API,
  TTS_MODEL,
  voiceCredentials,
  voiceFallback,
  voiceId,
} from '@/lib/voice/elevenlabs';

export const maxDuration = 60;

const schema = z.object({
  text: z.string().trim().min(1).max(4096),
  voice: z.string().trim().max(64).optional(),
  speed: z.number().min(0.25).max(4).optional(),
  elevenLabsApiKey: z.string().trim().max(512).optional(),
});

export async function POST(request: Request): Promise<Response> {
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return voiceFallback('Invalid speech request.', 400);
  const { text, voice, speed, elevenLabsApiKey } = parsed.data;
  try {
    const credentials = await voiceCredentials(request, elevenLabsApiKey);
    if (!credentials)
      return voiceFallback('Add an ElevenLabs API key in Settings to enable read-aloud.');
    const upstream = await fetch(
      `${ELEVEN_API}/text-to-speech/${voiceId(voice)}?output_format=mp3_44100_128`,
      {
        method: 'POST',
        headers: {
          'xi-api-key': credentials.apiKey,
          'Content-Type': 'application/json',
          Accept: 'audio/mpeg',
        },
        body: JSON.stringify({
          text,
          model_id: TTS_MODEL,
          ...(speed !== undefined
            ? { voice_settings: { speed: Math.min(1.2, Math.max(0.7, speed)) } }
            : {}),
        }),
        signal: AbortSignal.timeout(25000),
        redirect: 'error',
        cache: 'no-store',
      },
    );
    if (!upstream.ok || !upstream.headers.get('content-type')?.startsWith('audio/')) {
      return voiceFallback('ElevenLabs speech is unavailable; check your key and credits.', 502);
    }
    try {
      metric('ade.voice.speak', 1, { billing_source: credentials.source, outcome: 'ok' });
    } catch {}
    return new Response(upstream.body, {
      headers: {
        'Content-Type': 'audio/mpeg',
        'Cache-Control': 'no-store',
        'X-Ade-Billing-Source': credentials.source,
        'X-Ade-Model-Id': TTS_MODEL,
      },
    });
  } catch {
    return voiceFallback('ElevenLabs speech is unavailable.', 502);
  }
}
