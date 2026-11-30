import { upgradeWebSocket } from '@vercel/functions';
import { NextResponse } from 'next/server';
import WebSocket from 'ws';
import { resolveBrowserStreamUpstream } from '@/lib/sandbox/browser-service';
import { authorizeSandboxChatAccess, normalizeChatId } from '@/lib/sandbox/manager';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Mode C frames are JPEGs pushed upstream→client; client→upstream traffic is small input/ack JSON. */
const CLIENT_MAX_PAYLOAD = 64 * 1024;
const MAX_PENDING_CLIENT_MESSAGES = 64;

function sameOrigin(request: Request): boolean {
  const origin = request.headers.get('origin');
  // Non-browser clients send no Origin; browsers always do.
  if (!origin) return true;
  const host = request.headers.get('x-forwarded-host') ?? request.headers.get('host');
  try {
    return Boolean(host) && new URL(origin).host.toLowerCase() === host?.toLowerCase();
  } catch {
    return false;
  }
}

function bridge(client: WebSocket, upstreamUrl: string): void {
  // `ws` sends no Origin header unless asked to, which satisfies agent-browser@>=0.44's
  // same-origin upgrade check while the sandbox stream URL itself never reaches the browser.
  const upstream = new WebSocket(upstreamUrl, { handshakeTimeout: 10_000 });
  const pending: Array<{ data: WebSocket.RawData; isBinary: boolean }> = [];

  const closeBoth = (code = 1011, reason = 'upstream error') => {
    if (client.readyState === WebSocket.OPEN || client.readyState === WebSocket.CONNECTING) {
      client.close(code, reason);
    }
    if (upstream.readyState === WebSocket.OPEN || upstream.readyState === WebSocket.CONNECTING) {
      upstream.terminate();
    }
  };

  client.on('message', (data, isBinary) => {
    if (upstream.readyState === WebSocket.OPEN) {
      upstream.send(data, { binary: isBinary });
    } else if (pending.length < MAX_PENDING_CLIENT_MESSAGES) {
      pending.push({ data, isBinary });
    }
  });

  upstream.on('open', () => {
    for (const message of pending.splice(0)) {
      upstream.send(message.data, { binary: message.isBinary });
    }
  });

  upstream.on('message', (data, isBinary) => {
    if (client.readyState === WebSocket.OPEN) {
      client.send(data, { binary: isBinary });
    }
  });

  upstream.on('unexpected-response', (_req, res) => {
    closeBoth(1011, `agent-browser stream refused (HTTP ${res.statusCode ?? 'error'})`);
  });
  upstream.on('error', () => closeBoth(1011, 'agent-browser stream unreachable'));
  upstream.on('close', (code) => {
    const safeCode = code >= 1000 && code < 5000 && code !== 1005 && code !== 1006 ? code : 1011;
    closeBoth(safeCode, 'agent-browser stream closed');
  });
  client.on('close', () => closeBoth(1000, 'client closed'));
  client.on('error', () => closeBoth(1011, 'client error'));
}

/**
 * Same-origin WebSocket proxy for the Mode C agent-browser JPEG stream.
 *
 * agent-browser@0.44+ refuses stream upgrades whose `Origin` differs from `Host`, so a browser on the
 * Web ADE origin can no longer connect to `wss://<sandbox>.vercel.run:4848` directly. This route keeps
 * the upstream URL server-side, authorizes chat access, and bridges frames via `upgradeWebSocket()`.
 * Outside a Vercel runtime that supports upgrades it responds 501 and the pane falls back to Mode D.
 */
export async function GET(request: Request): Promise<Response> {
  if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
    return NextResponse.json(
      { ok: false, error: 'Expected a WebSocket upgrade.' },
      { status: 426 },
    );
  }
  if (!sameOrigin(request)) {
    return NextResponse.json({ ok: false, error: 'Cross-origin stream refused.' }, { status: 403 });
  }

  const { searchParams } = new URL(request.url);
  const requestedChatId = normalizeChatId(searchParams.get('chatId'));
  const access = await authorizeSandboxChatAccess(request, requestedChatId, 'read');
  if (!access.allowed) {
    return NextResponse.json({ ok: false, error: access.error }, { status: access.status ?? 403 });
  }
  const chatId = access.effectiveChatId ?? requestedChatId;

  const upstreamUrl = resolveBrowserStreamUpstream(chatId, {
    pacing: searchParams.get('pacing'),
    maxFps: searchParams.get('maxFps'),
  });
  if (!upstreamUrl) {
    return NextResponse.json(
      { ok: false, error: 'No Cloud Sandbox agent-browser stream is active for this chat.' },
      { status: 404 },
    );
  }

  try {
    return await upgradeWebSocket((client) => bridge(client, upstreamUrl), {
      maxPayload: CLIENT_MAX_PAYLOAD,
    });
  } catch (error) {
    return NextResponse.json(
      {
        ok: false,
        error: 'WebSocket upgrades are unavailable in this runtime.',
        hint: 'Deploy on Vercel (Fluid Compute) for the live agent-browser stream; using snapshot mode.',
        detail: error instanceof Error ? error.message : undefined,
      },
      { status: 501 },
    );
  }
}
