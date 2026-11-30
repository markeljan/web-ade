#!/usr/bin/env tsx

/**
 * End-to-end check of a pre-baked Vercel Sandbox snapshot against the exact wire protocols the
 * app uses, so CLI upgrades (screen-relay grants, agent-browser Origin checks) are caught before
 * a snapshot is promoted to VERCEL_SANDBOX_SNAPSHOT_ID.
 *
 * Usage:
 *   bun run sandbox:validate                         # uses VERCEL_SANDBOX_SNAPSHOT_ID
 *   bun run sandbox:validate -- --snapshot snap_xxx  # validate a specific snapshot
 *   bun run sandbox:validate -- --app-origin https://web-ade.com
 */

import { Sandbox } from '@vercel/sandbox';
import { config as loadEnv } from 'dotenv';
import ms from 'ms';
import { SUBPROTOCOL } from 'screen-relay/protocol';
import WebSocket from 'ws';

loadEnv({ path: '.env.local' });
loadEnv();

const argv = process.argv.slice(2);
const argValue = (flag: string) => {
  const idx = argv.indexOf(flag);
  return idx >= 0 ? argv[idx + 1] : undefined;
};

const snapshotId = (argValue('--snapshot') ?? process.env.VERCEL_SANDBOX_SNAPSHOT_ID ?? '').trim();
const appOrigin = (argValue('--app-origin') ?? 'https://web-ade.com').toLowerCase();

type Check = { name: string; ok: boolean; detail: string };
const checks: Check[] = [];
const record = (name: string, ok: boolean, detail: string) => {
  checks.push({ name, ok, detail });
  console.log(`  ${ok ? '✓' : '✗'} ${name} — ${detail}`);
};

async function sh(sandbox: Sandbox, command: string, timeoutMs = ms('2m')) {
  const res = await sandbox.runCommand('bash', ['-lc', command], { timeoutMs });
  const [stdout, stderr] = await Promise.all([res.stdout(), res.stderr()]);
  return { exitCode: res.exitCode, stdout: stdout.trim(), stderr: stderr.trim() };
}

/** Opens a WebSocket and resolves with whether it opened and whether a message arrived in time. */
function probeWebSocket(
  url: string,
  options: { protocols?: string[]; origin?: string; waitForMessageMs?: number },
): Promise<{ opened: boolean; gotMessage: boolean; status?: number; error?: string }> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, options.protocols ?? [], {
      handshakeTimeout: 10_000,
      ...(options.origin ? { origin: options.origin } : {}),
    });
    let opened = false;
    const finish = (result: {
      opened: boolean;
      gotMessage: boolean;
      status?: number;
      error?: string;
    }) => {
      clearTimeout(timer);
      ws.removeAllListeners();
      ws.on('error', () => undefined);
      ws.terminate();
      resolve(result);
    };
    const timer = setTimeout(
      () => finish({ opened, gotMessage: false, error: 'timed out waiting for a message' }),
      options.waitForMessageMs ?? 12_000,
    );
    ws.on('open', () => {
      opened = true;
    });
    ws.on('message', () => finish({ opened: true, gotMessage: true }));
    ws.on('unexpected-response', (_req, res) =>
      finish({ opened: false, gotMessage: false, status: res.statusCode }),
    );
    ws.on('error', (err) => finish({ opened, gotMessage: false, error: err.message }));
  });
}

async function main(): Promise<void> {
  if (!snapshotId) {
    console.error('Missing snapshot: pass --snapshot snap_xxx or set VERCEL_SANDBOX_SNAPSHOT_ID.');
    process.exitCode = 1;
    return;
  }
  console.log(`Validating snapshot ${snapshotId} (app origin ${appOrigin})`);

  const sandbox = await Sandbox.create({
    source: { type: 'snapshot', snapshotId },
    ports: [3000, 4848, 8080],
    timeout: ms('10m'),
    env: { AGENT_BROWSER_STREAM_PORT: '4848' },
  });

  try {
    const relayOrigin = new URL(sandbox.domain(8080)).origin;
    const streamOrigin = new URL(sandbox.domain(4848)).origin;

    // --- Installed CLI versions -------------------------------------------------------------
    const versions = await sh(
      sandbox,
      'echo "screen-relay $(screen-relay --version 2>/dev/null || npm ls -g screen-relay --depth=0 2>/dev/null | grep screen-relay)"; echo "agent-browser $(agent-browser --version 2>/dev/null)"',
    );
    record('CLI versions', versions.exitCode === 0, versions.stdout.replaceAll('\n', ' | '));

    // --- Mode B: screen-relay grants ------------------------------------------------------
    const boot = await sh(
      sandbox,
      `screen-relay up -d --bind 0.0.0.0 --public '${relayOrigin}' --allow-origin '${appOrigin}' && echo relay_started`,
      ms('3m'),
    );
    record(
      'screen-relay up (--bind/--public/--allow-origin)',
      boot.stdout.includes('relay_started'),
      boot.stdout.includes('relay_started')
        ? 'engine started'
        : (boot.stderr || boot.stdout).slice(-400),
    );

    const sessionRaw = await sh(
      sandbox,
      'cat "$HOME/.local/state/screen-relay/default/session.json" 2>/dev/null',
    );
    let sessionToken: string | undefined;
    try {
      const parsed = JSON.parse(sessionRaw.stdout) as { tokenFile?: string; token?: string };
      if (parsed.tokenFile) {
        const fromFile = await sh(sandbox, `cat '${parsed.tokenFile}'`);
        if (/^[0-9a-f]{64}$/.test(fromFile.stdout)) sessionToken = fromFile.stdout;
      }
      if (!sessionToken && parsed.token && /^[0-9a-f]{64}$/.test(parsed.token)) {
        sessionToken = parsed.token;
      }
    } catch {
      // handled below
    }
    record(
      'session token readable server-side',
      Boolean(sessionToken),
      sessionToken ? '64-hex token found' : 'no token',
    );

    if (sessionToken) {
      for (const role of ['watch', 'control'] as const) {
        const grantRes = await fetch(`${relayOrigin}/grants/${role}?ttl=60&connections=1`, {
          method: 'POST',
          headers: { authorization: `Bearer ${sessionToken}`, accept: 'application/json' },
        });
        const body = (await grantRes.json().catch(() => ({}))) as {
          token?: string;
          scope?: string;
        };
        const grantOk = grantRes.ok && /^[0-9a-f]{64}$/.test(body.token ?? '');
        record(`mint ${role} grant`, grantOk, `HTTP ${grantRes.status} scope=${body.scope ?? '?'}`);
        if (!grantOk || !body.token) continue;

        const path = role === 'control' ? '/stream?take=1' : '/stream?view=1';
        const probe = await probeWebSocket(`${relayOrigin.replace(/^https/, 'wss')}${path}`, {
          protocols: [SUBPROTOCOL, `bearer.${body.token}`],
          origin: appOrigin,
        });
        record(
          `${role} stream from ${appOrigin}`,
          probe.opened && probe.gotMessage,
          probe.gotMessage ? 'frames received' : (probe.error ?? `HTTP ${probe.status}`),
        );
      }

      // The single-use grant is the capability (no ambient credentials), so the security
      // invariant is that a viewer WITHOUT a valid grant is refused, even from the app origin.
      for (const [label, protocols] of [
        ['no grant', [SUBPROTOCOL]],
        ['forged grant', [SUBPROTOCOL, `bearer.${'0'.repeat(64)}`]],
      ] as const) {
        const denied = await probeWebSocket(
          `${relayOrigin.replace(/^https/, 'wss')}/stream?view=1`,
          {
            protocols: [...protocols],
            origin: appOrigin,
            waitForMessageMs: 6_000,
          },
        );
        record(
          `viewer with ${label} refused`,
          !denied.gotMessage,
          denied.status ? `HTTP ${denied.status}` : (denied.error ?? 'refused'),
        );
      }
    }

    // --- Mode C: agent-browser stream -----------------------------------------------------
    const open = await sh(
      sandbox,
      // AGENT_BROWSER_STREAM_PORT auto-enables streaming on launch; `stream enable` is best-effort.
      'agent-browser --session validate open https://example.com && { agent-browser --session validate stream enable --port 4848 2>&1 || true; } && echo stream_ready',
      ms('2m'),
    );
    record(
      'agent-browser open + stream enable',
      open.stdout.includes('stream_ready'),
      open.stdout.includes('stream_ready') ? 'ok' : (open.stderr || open.stdout).slice(-400),
    );

    const upstream = `${streamOrigin.replace(/^https/, 'wss')}/?pacing=ack&maxFps=15`;
    const noOrigin = await probeWebSocket(upstream, {});
    record(
      'stream without Origin (server-side proxy path)',
      noOrigin.opened,
      noOrigin.gotMessage
        ? 'frames received'
        : noOrigin.opened
          ? 'opened'
          : (noOrigin.error ?? `HTTP ${noOrigin.status}`),
    );
    const crossOrigin = await probeWebSocket(upstream, {
      origin: appOrigin,
      waitForMessageMs: 6_000,
    });
    record(
      'direct cross-origin stream refused (proxy required)',
      !crossOrigin.opened,
      crossOrigin.status ? `HTTP ${crossOrigin.status}` : (crossOrigin.error ?? 'refused'),
    );
  } finally {
    await sandbox.stop().catch(() => undefined);
  }

  const failed = checks.filter((c) => !c.ok);
  console.log(`\n${checks.length - failed.length}/${checks.length} checks passed.`);
  if (failed.length) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
