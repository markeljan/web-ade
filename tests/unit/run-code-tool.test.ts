import { describe, expect, it } from 'bun:test';
import { createAdeTools } from '@/lib/ai/tools';
import { listFiles } from '@/lib/sandbox/manager';

type RunCodeResult = {
  ok: boolean;
  code?: string;
  value?: unknown;
  written?: string[];
  error?: string;
};

async function getRunCode(chatId: string) {
  const tools = await createAdeTools({
    chatId,
    userId: 'run-code-user',
    sandboxTier: 'just-bash',
    enableUiBridge: false,
  });
  const tool = tools.run_code;
  if (!tool?.execute) throw new Error('run_code tool missing');
  const execute = tool.execute as (input: unknown, options: unknown) => Promise<RunCodeResult>;
  const options = { toolCallId: 't', messages: [], abortSignal: new AbortController().signal };
  return {
    tool,
    run: (source: string, allowWrites = false) => execute({ source, allowWrites }, options),
  };
}

describe('run_code (vercel-labs/run hardened QuickJS)', () => {
  it('reads the workspace through host functions and returns values', async () => {
    const { run } = await getRunCode('run-code-read');
    const res = await run('const files = await workspace.list(); return files.length >= 0;');
    expect(res.ok).toBe(true);
    expect(res.value).toBe(true);
  });

  it('refuses workspace.write unless allowWrites (approval-gated) is set', async () => {
    const { run, tool } = await getRunCode('run-code-nowrite');
    const denied = await run('return await workspace.write("pwned.txt", "x");');
    expect(denied.ok).toBe(false);
    expect(denied.code).toBe('RUN_HOST_FUNCTION_ERROR');
    const files = await listFiles('run-code-nowrite', 'just-bash');
    expect(files.some((f) => f.path === 'pwned.txt')).toBe(false);

    const needsApproval = tool.needsApproval as (input: { allowWrites: boolean }) => boolean;
    expect(needsApproval({ allowWrites: false })).toBe(false);
    expect(needsApproval({ allowWrites: true })).toBe(true);

    const allowed = await run(
      'await workspace.write("note.txt", "hi"); return await workspace.read("note.txt");',
      true,
    );
    expect(allowed.ok).toBe(true);
    expect(allowed.value).toBe('hi');
    expect(allowed.written).toEqual(['note.txt']);
  });

  it('has no Node, network, or module access and enforces CPU limits', async () => {
    const { run } = await getRunCode('run-code-isolation');
    const globals = await run('return [typeof process, typeof fetch, typeof globalThis.Bun];');
    expect(globals.value).toEqual(['undefined', 'undefined', 'undefined']);

    const mod = await run('try { require("fs"); return "loaded"; } catch { return "blocked"; }');
    expect(mod.ok && mod.value === 'loaded').toBe(false);

    const loop = await run('while (true) {}');
    expect(loop.ok).toBe(false);
    expect(loop.code).toBe('RUN_CPU_TIMEOUT');
  }, 20_000);
});
