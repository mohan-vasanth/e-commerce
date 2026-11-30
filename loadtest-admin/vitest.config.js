import { defineConfig } from 'vitest/config';

// Integration tests drive real Chromium browsers; run test files one at a time so they don't compete for memory/CPU.
export default defineConfig({ test: { fileParallelism: false, include: ['test/**/*.test.js'] } });
