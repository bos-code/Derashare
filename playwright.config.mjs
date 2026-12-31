import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "e2e",
  // The tests share one realtime server port, and one of them restarts it.
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 15_000 },
  use: {
    baseURL: "http://localhost:3000",
    launchOptions: {
      // Without this, local candidates are hidden behind mDNS names that CI can't resolve.
      args: ["--disable-features=WebRtcHideLocalIpsWithMdns"],
    },
  },
  webServer: {
    command: "npm --prefix client start",
    url: "http://localhost:3000",
    reuseExistingServer: !process.env.CI,
  },
});
