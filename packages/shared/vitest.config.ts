import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "jsdom",
    include: ["src/**/*.test.{ts,tsx}"],
    // Default vitest uses one worker per core; concurrent agent threads each doing that saturate the machine.
    // Raise with VITEST_MAX_WORKERS=<n> when you really are the only job running.
    maxWorkers: Number(process.env.VITEST_MAX_WORKERS) || 4,
  },
});
