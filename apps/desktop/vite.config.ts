import { defineConfig } from "vite";

export default defineConfig({
  root: "src/renderer",
  base: "./",
  build: {
    outDir: "../../dist/renderer",
    emptyOutDir: false,
    sourcemap: false
  },
  server: { strictPort: true, port: 5173 }
});
