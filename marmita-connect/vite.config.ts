import { defineConfig, loadEnv } from "vite";
import {
  isWhatsAppPreview,
  previewDatabase,
} from "./src/lib/whatsapp-environment";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import { nitro } from "nitro/vite";
import viteReact from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import tsconfigPaths from "vite-tsconfig-paths";

export default defineConfig(({ mode }) => ({
  define: {
    __WHATSAPP_PREVIEW_DATABASE__: JSON.stringify(
      isWhatsAppPreview(process.env)
        ? previewDatabase({
            ...process.env,
            ...loadEnv(mode, process.cwd(), "VITE_"),
          })
        : false,
    ),
  },
  plugins: [
    tsconfigPaths({
      projects: ["./tsconfig.json"],
    }),
    tailwindcss(),
    tanstackStart({
      server: {
        entry: "server",
      },
    }),
    nitro(),
    viteReact(),
  ],
  resolve: {
    dedupe: [
      "react",
      "react-dom",
      "@tanstack/react-router",
      "@tanstack/react-start",
    ],
  },
}));
