import { expect, test } from '@playwright/test';

test.use({
  launchOptions: {
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
    ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE
      ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE }
      : {}),
  },
});

test('direct ElevenLabs voice sends only voice credentials and handles a private session', async ({
  page,
}) => {
  const signedUrl =
    'wss://api.elevenlabs.io/v1/convai/conversation?conversation_signature=synthetic';
  let payload: Record<string, unknown> | undefined;
  let initiated = false;
  let ended = false;
  await page.addInitScript(() => {
    window.sessionStorage.setItem('web-ade:elevenlabs-key', 'xi_synthetic_voice_only');
    window.localStorage.setItem(
      'web-ade:provider-settings',
      JSON.stringify({ elevenLabsAgentId: 'agent_fixture_123456' }),
    );
  });
  await page.route('**/api/realtime/token', async (route) => {
    payload = route.request().postDataJSON();
    await route.fulfill({
      json: {
        supported: true,
        transport: 'elevenlabs',
        signedUrl,
        billingSource: 'elevenlabs-byok',
      },
    });
  });
  await page.routeWebSocket(/^wss:\/\/api\.elevenlabs\.io\/v1\/convai\/conversation/, (ws) => {
    ws.onMessage((message) => {
      const data = JSON.parse(String(message));
      if (data.type === 'conversation_initiation_client_data') {
        initiated = true;
        ws.send(
          JSON.stringify({
            type: 'conversation_initiation_metadata',
            conversation_initiation_metadata_event: {
              conversation_id: 'conv_fixture',
              agent_output_audio_format: 'pcm_16000',
              user_input_audio_format: 'pcm_16000',
            },
          }),
        );
      }
    });
    ws.onClose(() => {
      ended = true;
    });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Open Live Realtime Voice' }).click();
  const dialog = page.getByRole('dialog', { name: 'Live Realtime Voice' });
  await dialog.getByRole('button', { name: 'Connect Voice', exact: true }).last().click();
  await expect(dialog.getByText(/Live Realtime audio connected/)).toBeVisible();
  expect(initiated).toBe(true);
  expect(payload).toEqual({
    elevenLabsApiKey: 'xi_synthetic_voice_only',
    elevenLabsAgentId: 'agent_fixture_123456',
  });
  await dialog.getByRole('button', { name: 'End', exact: true }).click();
  await expect.poll(() => ended).toBe(true);
  await expect(dialog.getByText('Session ended.')).toBeVisible();
});
