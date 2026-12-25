import { defineConfig } from "vite";

export default defineConfig({
  build: {
    outDir: "dist-client",
    emptyOutDir: true,
    chunkSizeWarningLimit: 1500,
  },
  server: {
    proxy: {
      "/api": "http://localhost:3000",
      "/auth": "http://localhost:3000",
    },
  },
});
