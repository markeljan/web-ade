import { expect, test } from '@playwright/test';

test.use({
  launchOptions: {
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
    ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE
      ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE }
      : {}),
  },
});

test('ElevenLabs voice starts only after a provider acknowledgement and closes cleanly', async ({
  page,
}) => {
  const model = 'elevenlabs/eleven-realtime-v1-mini';
  const events: Array<{ type: string; config?: unknown }> = [];
  let requestedModel: string | undefined;
  let closed = false;

  await page.route('**/api/realtime/token', async (route) => {
    requestedModel = route.request().postDataJSON().modelId;
    await route.fulfill({
      json: {
        supported: true,
        transport: 'gateway',
        modelId: model,
        token: 'vcst_synthetic_test',
        url: 'wss://voice-fixture.invalid/realtime',
      },
    });
  });

  await page.routeWebSocket('wss://voice-fixture.invalid/realtime', (ws) => {
    ws.onMessage((message) => {
      const event = JSON.parse(String(message));
      events.push(event);
      if (event.type === 'session-update') {
        ws.send(JSON.stringify({ type: 'session-created', sessionId: 'fixture', raw: {} }));
      }
    });
    ws.onClose(() => {
      closed = true;
    });
  });

  await page.goto('/');
  await page.getByRole('button', { name: 'Open Live Realtime Voice' }).click();
  const dialog = page.getByRole('dialog', { name: 'Live Realtime Voice' });
  await dialog.getByRole('button', { name: 'Connect Voice', exact: true }).last().click();
  await expect(dialog.getByText(/Live Realtime audio connected/)).toBeVisible();
  expect(requestedModel).toBe(model);
  expect(events.find((event) => event.type === 'session-update')?.config).toMatchObject({
    voice: 'hpp4J3VqNfWAUOO0d1Us',
    turnDetection: { type: 'semantic-vad' },
  });
  await expect.poll(() => events.some((event) => event.type === 'input-audio-append')).toBe(true);
  await dialog.getByRole('button', { name: 'End', exact: true }).click();
  await expect.poll(() => closed).toBe(true);
  await expect(dialog.getByText('Session ended.')).toBeVisible();
});
