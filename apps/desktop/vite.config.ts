import { resolve } from "node:path";
import { defineConfig } from "vite";

export default defineConfig({
  root: "src/renderer",
  base: "./",
  build: {
    outDir: "../../dist/renderer",
    emptyOutDir: false,
    sourcemap: false,
    rollupOptions: {
      input: {
        main: resolve(__dirname, "src/renderer/index.html"),
        connectionForm: resolve(__dirname, "src/renderer/connection-form.html"),
        settings: resolve(__dirname, "src/renderer/settings.html"),
        help: resolve(__dirname, "src/renderer/help.html")
      }
    }
  },
  server: { strictPort: true, port: 5173 }
});
