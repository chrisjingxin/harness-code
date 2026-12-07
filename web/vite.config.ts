import { defineConfig } from "vite"
import react from "@vitejs/plugin-react"

const apiPort = process.env.WORKBENCH_WEB_API_PORT ?? "4319"

export default defineConfig({
  root: "src/client",
  plugins: [react()],
  server: {
    host: "127.0.0.1",
    proxy: {
      "/api": {
        target: `http://127.0.0.1:${apiPort}`,
        changeOrigin: true,
        ws: true,
      },
    },
  },
  build: {
    outDir: "../../dist/client",
    emptyOutDir: true,
  },
})
