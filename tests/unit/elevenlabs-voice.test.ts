import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { POST as token, GET as tokenGet } from '@/app/api/realtime/token/route';
import { POST as speak } from '@/app/api/voice/speak/route';
import { POST as transcribe } from '@/app/api/voice/transcribe/route';
import { DEFAULT_VOICE, STT_MODEL, TTS_MODEL } from '@/lib/voice/elevenlabs';

const originalFetch = globalThis.fetch;
const envKeys = [
  'ELEVENLABS_API_KEY',
  'ELEVENLABS_AGENT_ID',
  'ELEVENLABS_ALLOWED_EMAIL',
  'AI_GATEWAY_API_KEY',
  'OPENAI_API_KEY',
] as const;
const saved = new Map<string, string | undefined>();
const key = 'xi_fixture_key_not_real';
const agent = 'agent_fixture_123456';
const signedUrl = 'wss://api.elevenlabs.io/v1/convai/conversation?conversation_signature=synthetic';
function req(path: string, body: object) {
  return new Request(`http://localhost${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('Direct ElevenLabs voice billing', () => {
  beforeEach(() => {
    for (const env of envKeys) {
      saved.set(env, process.env[env]);
      delete process.env[env];
    }
    process.env.AI_GATEWAY_API_KEY = 'vck_never_use_for_voice';
    process.env.OPENAI_API_KEY = 'sk_never_use_for_voice';
    globalThis.fetch = (async () => {
      throw new Error('Unexpected upstream request');
    }) as unknown as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
    for (const env of envKeys) {
      const value = saved.get(env);
      if (value === undefined) delete process.env[env];
      else process.env[env] = value;
    }
  });
  it('does not fall back to AI Gateway or OpenAI when direct credentials are absent', async () => {
    expect((await speak(req('/api/voice/speak', { text: 'Hello' }))).status).toBe(501);
    expect((await token(req('/api/realtime/token', {}))).status).toBe(501);
  });
  it('never uses the configured owner key for an anonymous caller', async () => {
    process.env.ELEVENLABS_API_KEY = 'xi_owner_not_for_guests';
    process.env.ELEVENLABS_ALLOWED_EMAIL = 'mark@w3gpt.ai';
    process.env.ELEVENLABS_AGENT_ID = agent;
    expect((await speak(req('/api/voice/speak', { text: 'Hello' }))).status).toBe(501);
    expect((await token(req('/api/realtime/token', {}))).status).toBe(501);
  });
  it('pays ElevenLabs directly for synthesis, signed session and transcription', async () => {
    const calls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
      );
      expect(url.hostname).toBe('api.elevenlabs.io');
      expect(new Headers(init?.headers).get('xi-api-key')).toBe(key);
      calls.push(url.pathname);
      if (url.pathname.includes('/text-to-speech/')) {
        expect(url.pathname).toBe(`/v1/text-to-speech/${DEFAULT_VOICE}`);
        expect(JSON.parse(String(init?.body))).toMatchObject({
          text: 'Fixture',
          model_id: TTS_MODEL,
        });
        return new Response('ID3', { headers: { 'Content-Type': 'audio/mpeg' } });
      }
      if (url.pathname.endsWith('/get-signed-url')) {
        expect(url.searchParams.get('agent_id')).toBe(agent);
        return Response.json({ signed_url: signedUrl });
      }
      if (url.pathname.endsWith('/speech-to-text')) {
        if (!(init?.body instanceof FormData)) throw new Error('Missing multipart form');
        expect(init.body.get('model_id')).toBe(STT_MODEL);
        return Response.json({ text: 'Fixture transcript', language_code: 'eng' });
      }
      throw new Error('Unexpected endpoint');
    }) as unknown as typeof fetch;
    const synthesis = await speak(
      req('/api/voice/speak', {
        text: 'Fixture',
        voice: 'alloy',
        elevenLabsApiKey: key,
        modelId: 'openai/tts-1',
      }),
    );
    expect(synthesis.status).toBe(200);
    expect(synthesis.headers.get('x-ade-billing-source')).toBe('elevenlabs-byok');
    expect(await synthesis.text()).toBe('ID3');
    const session = await token(
      req('/api/realtime/token', { elevenLabsApiKey: key, elevenLabsAgentId: agent }),
    );
    expect(session.status).toBe(200);
    const data = await session.json();
    expect(data).toMatchObject({
      transport: 'elevenlabs',
      signedUrl,
      billingSource: 'elevenlabs-byok',
    });
    expect(JSON.stringify(data)).not.toContain(key);
    const form = new FormData();
    form.append('audio', new Blob(['audio'], { type: 'audio/webm' }), 'fixture.webm');
    form.append('elevenLabsApiKey', key);
    const stt = await transcribe(
      new Request('http://localhost/api/voice/transcribe', { method: 'POST', body: form }),
    );
    expect(stt.status).toBe(200);
    expect(await stt.json()).toMatchObject({
      text: 'Fixture transcript',
      billingSource: 'elevenlabs-byok',
    });
    expect(calls).toHaveLength(3);
    expect((await tokenGet()).status).toBe(405);
  });
  it('rejects untrusted signed URLs and never echoes the provider error or credentials', async () => {
    globalThis.fetch = (async () =>
      Response.json({ signed_url: 'wss://not-elevenlabs.example/' })) as unknown as typeof fetch;
    const bad = await token(
      req('/api/realtime/token', { elevenLabsApiKey: key, elevenLabsAgentId: agent }),
    );
    expect(bad.status).toBe(502);
    expect(await bad.text()).not.toContain('not-elevenlabs');
    globalThis.fetch = (async () =>
      Response.json({ detail: key }, { status: 401 })) as unknown as typeof fetch;
    const failure = await speak(req('/api/voice/speak', { text: 'Hello', elevenLabsApiKey: key }));
    expect(failure.status).toBe(502);
    expect(await failure.text()).not.toContain(key);
  });
});
