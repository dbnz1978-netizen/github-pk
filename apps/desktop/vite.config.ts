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
        main: "index.html",
        connectionForm: "connection-form.html",
        settings: "settings.html",
        help: "help.html"
      }
    }
  },
  server: { strictPort: true, port: 5173 }
});
