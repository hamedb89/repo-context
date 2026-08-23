import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tooling/vitest.smoke.js'],
  },
});
