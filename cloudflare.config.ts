import { bindings, defineConfig, triggers } from "cf/config";

export default defineConfig({
  worker: {
    name: "draw-ta-0",
    compatibilityDate: "2024-09-23",
    compatibilityFlags: ["nodejs_compat"],
    entrypoint: "worker/index.ts",
    assets: {
      notFoundHandling: "single-page-application",
    },
    domains: ["draw.ta-0.com"],
    triggers: [
      triggers.scheduled({
        schedule: "0 4 * * *",
      }),
    ],
    env: {
      ALLOWED_ORIGINS: bindings.text(""),
      DB: bindings.d1({
        name: "draw-ta-0",
        id: "327f9450-d7ef-4aae-8662-6fdc846ba1ec",
      }),
      R2: bindings.r2({
        name: "draw-ta-0",
      }),
      ASSETS: bindings.assets(),
    },
  },
});
