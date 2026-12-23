import { defineConfig } from "vitest/config";

// Only for the real-data replay (never part of `vitest run` without --config).
export default defineConfig({ test: { environment: "jsdom", include: ["tests/chief-real-data.datatest.ts"], maxWorkers: 1 } });
