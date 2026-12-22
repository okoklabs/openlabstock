import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests/e2e',
  fullyParallel: false,
  workers: 1,
  timeout: 45_000,
  expect: { timeout: 10_000 },
  outputDir: 'test-results',
  reporter: [
    ['line'],
    ...(process.env.CI ? [['html', { open: 'never' }]] : []),
    ...(process.env.OPENLABSTOCK_FLOW_MATRIX === '1' ? [['./scripts/flow-matrix.mjs']] : []),
  ],
  use: {
    browserName: 'chromium',
    headless: true,
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
  },
  projects: [
    { name: 'desktop', use: { viewport: { width: 1440, height: 900 } } },
    { name: 'tablet-900x1200', use: { viewport: { width: 900, height: 1200 }, isMobile: true, hasTouch: true } },
    { name: 'mobile-390x844', use: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } },
  ],
});
