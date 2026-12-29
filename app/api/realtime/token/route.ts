import { metric } from '@vercel/functions';
import { z } from 'zod';
import {
  ELEVEN_API,
  trustedSignedUrl,
  voiceCredentials,
  voiceFallback,
} from '@/lib/voice/elevenlabs';

export const maxDuration = 30;

const schema = z.object({
  elevenLabsApiKey: z.string().trim().max(512).optional(),
  elevenLabsAgentId: z.string().trim().max(128).optional(),
});

export async function POST(request: Request): Promise<Response> {
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return voiceFallback('Invalid voice session request.', 400);
  try {
    const credentials = await voiceCredentials(
      request,
      parsed.data.elevenLabsApiKey,
      parsed.data.elevenLabsAgentId,
    );
    if (!credentials?.agentId)
      return voiceFallback('Add an ElevenLabs API key and private agent ID in Settings.');
    const url = new URL(`${ELEVEN_API}/convai/conversation/get-signed-url`);
    url.searchParams.set('agent_id', credentials.agentId);
    const upstream = await fetch(url, {
      headers: { 'xi-api-key': credentials.apiKey },
      signal: AbortSignal.timeout(12000),
      redirect: 'error',
      cache: 'no-store',
    });
    if (!upstream.ok)
      return voiceFallback(
        'ElevenLabs could not authorize this voice agent. Check your key and agent ID.',
        502,
      );
    const data = (await upstream.json()) as { signed_url?: string };
    if (!trustedSignedUrl(data.signed_url))
      return voiceFallback('ElevenLabs returned an invalid voice session.', 502);
    try {
      metric('ade.voice.realtime_token', 1, {
        transport: 'elevenlabs',
        billing_source: credentials.source,
        outcome: 'ok',
      });
    } catch {}
    return Response.json(
      {
        supported: true,
        transport: 'elevenlabs',
        signedUrl: data.signed_url,
        billingSource: credentials.source,
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch {
    return voiceFallback('Could not start an ElevenLabs conversation.', 502);
  }
}

// Never mint a billable-session authorization on a GET.
export async function GET(): Promise<Response> {
  return voiceFallback('Use POST to request a voice session.', 405);
}
