import { metric } from '@vercel/functions';
import { ELEVEN_API, STT_MODEL, voiceCredentials, voiceFallback } from '@/lib/voice/elevenlabs';

export const maxDuration = 60;
const MAX_AUDIO_BYTES = 25 * 1024 * 1024;

export async function POST(request: Request): Promise<Response> {
  try {
    const type = request.headers.get('content-type') ?? '';
    let file: Blob | null = null;
    let key: string | undefined;
    if (type.includes('multipart/form-data')) {
      const form = await request.formData();
      const audio = form.get('audio') ?? form.get('file');
      if (audio instanceof Blob) file = audio;
      const secret = form.get('elevenLabsApiKey');
      if (typeof secret === 'string') key = secret;
    } else if (type.includes('application/json')) {
      const body = (await request.json()) as { audioBase64?: unknown; elevenLabsApiKey?: unknown };
      if (typeof body.elevenLabsApiKey === 'string') key = body.elevenLabsApiKey;
      if (
        typeof body.audioBase64 === 'string' &&
        body.audioBase64.length <= MAX_AUDIO_BYTES * 1.4
      ) {
        const buffer = Buffer.from(body.audioBase64.replace(/^data:[^;]+;base64,/, ''), 'base64');
        file = new Blob([buffer], { type: 'audio/webm' });
      }
    } else {
      file = new Blob([await request.arrayBuffer()], { type: type || 'audio/webm' });
    }
    if (!file?.size) return voiceFallback('Missing audio payload.', 400);
    if (file.size > MAX_AUDIO_BYTES) return voiceFallback('Audio exceeds 25 MB limit.', 413);
    if (key && key.length > 512) return voiceFallback('Invalid ElevenLabs key.', 400);
    const credentials = await voiceCredentials(request, key);
    if (!credentials) return voiceFallback('Add an ElevenLabs API key to enable server dictation.');
    const form = new FormData();
    form.append('file', file, 'dictation.webm');
    form.append('model_id', STT_MODEL);
    const upstream = await fetch(`${ELEVEN_API}/speech-to-text`, {
      method: 'POST',
      headers: { 'xi-api-key': credentials.apiKey },
      body: form,
      signal: AbortSignal.timeout(45000),
      redirect: 'error',
      cache: 'no-store',
    });
    if (!upstream.ok)
      return voiceFallback('ElevenLabs transcription unavailable; check key and credits.', 502);
    const data = (await upstream.json()) as { text?: unknown; language_code?: string };
    if (typeof data.text !== 'string') return voiceFallback('Invalid transcript response.', 502);
    try {
      metric('ade.voice.transcribe', 1, { billing_source: credentials.source, outcome: 'ok' });
    } catch {}
    return Response.json(
      {
        text: data.text,
        language: data.language_code ?? null,
        modelId: STT_MODEL,
        billingSource: credentials.source,
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch {
    return voiceFallback('ElevenLabs transcription failed.', 502);
  }
}
