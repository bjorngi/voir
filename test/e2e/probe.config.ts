// Probe config: the walkthrough against an ALREADY-RUNNING probe
// stack on :9301 — one display project for quick iteration. Boot
// the stack with the dev tokens so the info and lifecycle steps'
// POSTs don't hit 401s under an inherited real token (a
// voir-spawned shell carries one):
//   VOIR_INFO_TOKEN=dev-voir-info VOIR_ORCHESTRATOR_TOKEN=dev-voir-orchestrator node bin/dev.mjs --port 9301 --fresh
// Not used by `npm run test:e2e` (playwright.config.ts boots its
// own stack and pins the same tokens there).
import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "/home/bjorn/code/voir/test/e2e",
  testMatch: "walkthrough.spec.ts",
  timeout: 60_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [["list"]],
  use: { baseURL: "http://127.0.0.1:9301" },
  projects: [
    {
      name: "probe",
      use: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true },
    },
  ],
});
