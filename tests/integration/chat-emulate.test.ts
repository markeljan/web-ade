import { afterAll, beforeAll, describe, expect, it, mock } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { asSchema } from 'ai';
import { createEmulator, type Emulator } from 'emulate';
import { createAdeTools } from '@/lib/ai/tools';
import type { LocalStoreData } from '@/lib/db/local-store';
import { registerWorkspacePersistence } from '@/lib/sandbox/manager';

/**
 * Deterministic end-to-end coverage of `/api/chat` against vercel-labs/emulate's AI service:
 * Tier 1b custom OpenAI-compatible endpoint -> streamText -> UI message stream, including
 * signed Sentinel tool approvals and AI SDK `stoppedBy` metadata. No keys, no network.
 */

interface GlobalLocalStoreState {
  __webAdeLocalStore?: LocalStoreData;
  __webAdeLocalStoreLoaded?: boolean;
  __webAdeLocalStorePath?: string;
  __webAdeLocalStoreReadOnly?: boolean;
  __webAdeLocalStoreQueue?: Promise<unknown>;
}

const ENV_OVERRIDES: Record<string, string | undefined> = {
  OPENAI_COMPATIBLE_BASE_URL: undefined, // set after the emulator starts
  OPENAI_COMPATIBLE_MODEL: 'gpt-x',
  OPENAI_COMPATIBLE_API_KEY: 'test',
  BETTER_AUTH_SECRET: 'emulate-integration-test-secret-0123456789abcdef',
  TOOL_APPROVAL_SECRET: undefined,
  DATABASE_URL: undefined,
  UPSTASH_REDIS_REST_URL: undefined,
  UPSTASH_REDIS_REST_TOKEN: undefined,
};

// `/api/chat` schedules persistence with Next's `after()`, which requires a request scope that
// direct route-handler invocation doesn't have; run the callback as a microtask instead.
const actualNextServer = await import('next/server');
mock.module('next/server', () => ({
  ...actualNextServer,
  after: (task: Promise<unknown> | (() => unknown)) => {
    void Promise.resolve()
      .then(() => (typeof task === 'function' ? task() : task))
      .catch(() => undefined);
  },
}));
const { POST: chatRoute } = await import('@/app/api/chat/route');

const globalState = globalThis as unknown as GlobalLocalStoreState;
const savedEnv: Record<string, string | undefined> = {};
let savedStore: GlobalLocalStoreState = {};
let emulator: Emulator;
let tempDir = '';

type StreamChunk = { type: string; [key: string]: unknown };

async function readUiStream(response: Response): Promise<StreamChunk[]> {
  const text = await response.text();
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('data:') && line !== 'data: [DONE]')
    .map((line) => JSON.parse(line.slice(5).trim()) as StreamChunk);
}

function chatRequest(id: string, text: string): Request {
  return new Request('http://localhost:3000/api/chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      id,
      messages: [{ id: `${id}-u1`, role: 'user', parts: [{ type: 'text', text }] }],
      enableUiBridge: false,
      enableGithubTools: false,
    }),
  });
}

describe('/api/chat against emulate AI (Tier 1b custom endpoint)', () => {
  beforeAll(async () => {
    emulator = await createEmulator({
      service: 'ai',
      port: 4300 + Math.floor(Math.random() * 600),
      seed: {
        ai: {
          strict: false,
          timing: { ttftMs: 0, chunkDelayMs: 0 },
          models: ['gpt-x'],
          rules: [
            {
              id: 'destructive-bash',
              match: { textContains: 'clean the build', tool: 'bash', hasToolResult: false },
              reply: [{ type: 'tool_call', name: 'bash', arguments: { command: 'rm -rf build' } }],
            },
            {
              id: 'hello',
              match: { textContains: 'Hi' },
              reply: [{ type: 'text', text: 'Hello from emulate.' }],
            },
          ],
        },
      },
    });

    for (const [key, value] of Object.entries(ENV_OVERRIDES)) {
      savedEnv[key] = process.env[key];
      const next = key === 'OPENAI_COMPATIBLE_BASE_URL' ? `${emulator.url}/v1` : value;
      if (next === undefined) delete process.env[key];
      else process.env[key] = next;
    }

    savedStore = {
      __webAdeLocalStore: globalState.__webAdeLocalStore,
      __webAdeLocalStoreLoaded: globalState.__webAdeLocalStoreLoaded,
      __webAdeLocalStorePath: globalState.__webAdeLocalStorePath,
      __webAdeLocalStoreReadOnly: globalState.__webAdeLocalStoreReadOnly,
      __webAdeLocalStoreQueue: globalState.__webAdeLocalStoreQueue,
    };
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'web-ade-chat-emulate-'));
    globalState.__webAdeLocalStore = {
      chats: {},
      messages: {},
      votes: {},
      artifacts: {},
      workspaceFiles: {},
    };
    globalState.__webAdeLocalStoreLoaded = true;
    globalState.__webAdeLocalStorePath = path.join(tempDir, 'store.json');
    globalState.__webAdeLocalStoreReadOnly = false;
    globalState.__webAdeLocalStoreQueue = undefined;
    registerWorkspacePersistence(null);
  });

  afterAll(async () => {
    await globalState.__webAdeLocalStoreQueue?.catch(() => undefined);
    globalState.__webAdeLocalStore = savedStore.__webAdeLocalStore;
    globalState.__webAdeLocalStoreLoaded = savedStore.__webAdeLocalStoreLoaded;
    globalState.__webAdeLocalStorePath = savedStore.__webAdeLocalStorePath;
    globalState.__webAdeLocalStoreReadOnly = savedStore.__webAdeLocalStoreReadOnly;
    globalState.__webAdeLocalStoreQueue = savedStore.__webAdeLocalStoreQueue;
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await emulator?.close();
    if (tempDir) await rm(tempDir, { recursive: true, force: true });
  });

  it('streams a scripted reply with custom-endpoint billing and stoppedBy metadata', async () => {
    const res = await chatRoute(chatRequest('emulate-chat-hello', 'Hi there'));
    expect(res.status).toBe(200);
    const chunks = await readUiStream(res);

    const text = chunks
      .filter((c) => c.type === 'text-delta')
      .map((c) => String(c.delta ?? ''))
      .join('');
    expect(text).toContain('Hello from emulate.');

    const finishMeta = chunks
      .filter((c) => c.type === 'finish' || c.type === 'message-metadata')
      .map((c) => c.messageMetadata as Record<string, unknown> | undefined)
      .filter(Boolean)
      .at(-1);
    expect(finishMeta?.billingSource).toBe('custom-endpoint');
    expect(finishMeta?.stoppedBy).toBe('model');
  });

  it('pauses destructive bash for Sentinel approval with an HMAC-signed approval request', async () => {
    const res = await chatRoute(chatRequest('emulate-chat-approval', 'Please clean the build dir'));
    expect(res.status).toBe(200);
    const chunks = await readUiStream(res);

    const approval = chunks.find((c) => c.type === 'tool-approval-request');
    expect(approval).toBeDefined();
    expect(typeof approval?.signature).toBe('string');
    expect(String(approval?.signature).length).toBeGreaterThan(16);

    // Never executed: no tool output for the destructive command before approval.
    expect(chunks.some((c) => c.type === 'tool-output-available')).toBe(false);

    const finishMeta = chunks
      .filter((c) => c.type === 'finish' || c.type === 'message-metadata')
      .map((c) => c.messageMetadata as Record<string, unknown> | undefined)
      .filter(Boolean)
      .at(-1);
    expect(finishMeta?.stoppedBy).toBe('approval');
  });

  it('ui_act input schema emits no JSON Schema propertyNames (OpenAI compatibility)', async () => {
    const tools = await createAdeTools({
      chatId: 'emulate-schema-check',
      userId: 'test-user',
      sandboxTier: 'just-bash',
      enableUiBridge: true,
    });
    const uiAct = tools.ui_act;
    expect(uiAct).toBeDefined();
    const schema = await asSchema(uiAct?.inputSchema).jsonSchema;
    expect(JSON.stringify(schema)).not.toContain('propertyNames');
  });
});
