import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";

// `@shared` points at functions/src/shared so web and functions use the same types and rules.
export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: { "@shared": fileURLToPath(new URL("../functions/src/shared", import.meta.url)) },
  },
  server: { fs: { allow: [".."] } },
  build: { sourcemap: true },
});
