import * as NodeURL from "node:url";
import react from "@vitejs/plugin-react";
import * as Hash from "effect/Hash";
import { playwright } from "vite-plus/test/browser-playwright";
import { defineProject, type TestProjectInlineConfiguration } from "vite-plus/test/config";
import "vite-plus/test/config";
import { defineConfig } from "vite-plus";
import { tailwindPlugins } from "../../apps/web/vite/tailwind";
import { cliTestFiles } from "../../scripts/lib/cli-test-files";

const namedTestFiles = await cliTestFiles();
const namesBrowserTest = namedTestFiles?.some((file) => /\.browser\.test\.tsx?$/.test(file));
const namesUnitTest = namedTestFiles?.some((file) => !/\.browser\.test\.tsx?$/.test(file));

const browserTestApiPort = 24_000 + ((Hash.string(import.meta.dirname) >>> 0) % 4_000);

const unitTestProject = {
  extends: true,
  test: {
    name: "papilot-web-unit",
    environment: "node",
    include: ["src/**/*.test.{ts,tsx}"],
    exclude: ["src/**/*.browser.test.{ts,tsx}"],
    hookTimeout: 15_000,
    testTimeout: 15_000,
  },
} satisfies TestProjectInlineConfiguration;

const browserName = process.env.PAPILOT_BROWSER === "webkit" ? "webkit" : "chromium";

const browserTestProject = {
  extends: true,
  optimizeDeps: {
    include: ["vite-plus/test/browser", "pdfjs-dist"],
  },
  test: {
    name: "papilot-web-browser",
    include: ["src/**/*.browser.test.{ts,tsx}"],
    hookTimeout: 20_000,
    testTimeout: 20_000,
    setupFiles: ["../../apps/web/test/browserSetup.ts"],
    api: { port: browserTestApiPort, strictPort: false },
    browser: {
      enabled: true,
      headless: true,
      provider: playwright(),
      instances: [{ browser: browserName }],
      screenshotFailures: false,
      commands: {
        resetPointer: async ({ page }) => {
          await page.mouse.move(-1, -1);
        },
        pointerDown: async ({ page }) => {
          await page.mouse.down();
        },
        pointerUp: async ({ page }) => {
          await page.mouse.up();
        },
      },
    },
  },
} satisfies TestProjectInlineConfiguration;

export default defineConfig({
  plugins: [react({ compiler: true }), tailwindPlugins(false)],
  resolve: {
    tsconfigPaths: true,
    alias: {
      "~": NodeURL.fileURLToPath(new URL("../../apps/web/src", import.meta.url)),
    },
    dedupe: ["react", "react-dom"],
  },
  test: {
    projects: [
      ...(namesUnitTest === false ? [] : [defineProject(unitTestProject)]),
      ...(namesBrowserTest === false ? [] : [defineProject(browserTestProject)]),
    ],
  },
});
