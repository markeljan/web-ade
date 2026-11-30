import { defineConfig, devices } from '@playwright/test';

const PORT = Number(process.env.PLAYWRIGHT_PORT ?? '3107');
const EMULATE_PORT = Number(process.env.PLAYWRIGHT_EMULATE_PORT ?? '4014');
const BASE_URL = process.env.PLAYWRIGHT_BASE_URL ?? `http://127.0.0.1:${PORT}`;

export default defineConfig({
  testDir: './tests/e2e',
  fullyParallel: false,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  workers: 1,
  timeout: 45_000,
  expect: {
    timeout: 10_000,
  },
  reporter: [['list']],
  use: {
    baseURL: BASE_URL,
    viewport: { width: 1440, height: 900 },
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 1440, height: 900 },
      },
    },
  ],
  webServer: process.env.PLAYWRIGHT_BASE_URL
    ? undefined
    : [
        {
          // Deterministic OpenAI-compatible AI service (vercel-labs/emulate) — no keys, offline.
          command: `bunx emulate start --service ai --port ${EMULATE_PORT} --seed emulate.config.yaml`,
          url: `http://127.0.0.1:${EMULATE_PORT}/v1/models`,
          reuseExistingServer: !process.env.CI,
          timeout: 30_000,
        },
        {
          command: `bun run start -- -H 127.0.0.1 -p ${PORT}`,
          url: BASE_URL,
          reuseExistingServer: !process.env.CI,
          timeout: 60_000,
          env: {
            OPENAI_COMPATIBLE_BASE_URL: `http://127.0.0.1:${EMULATE_PORT}/v1`,
            OPENAI_COMPATIBLE_MODEL: 'gpt-x',
            OPENAI_COMPATIBLE_API_KEY: 'test',
          },
        },
      ],
});
