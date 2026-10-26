import { defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "src"),
      // "server-only" throws outside the React Server Components build; tests run server code directly.
      "server-only": path.resolve(import.meta.dirname, "node_modules/server-only/empty.js"),
    },
  },
  test: {
    environment: "node",
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
    // Starts a throwaway PostgreSQL (or uses TEST_DATABASE_URL) for the Supabase schema tests; skipped when neither exists.
    globalSetup: ["src/server/adapters/pg-test-setup.ts"],
  },
});
