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
        main: "src/renderer/index.html",
        connectionForm: "src/renderer/connection-form.html",
        settings: "src/renderer/settings.html",
        help: "src/renderer/help.html"
      }
    }
  },
  server: { strictPort: true, port: 5173 }
});
