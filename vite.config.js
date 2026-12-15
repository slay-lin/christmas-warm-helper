import { defineConfig } from "vite";
import path from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root: path.join(projectRoot, "public"),
  base: "./",
  publicDir: false,
  build: {
    outDir: path.join(projectRoot, "dist"),
    emptyOutDir: true,
    rollupOptions: {
      input: {
        activity: path.join(projectRoot, "public", "index.html"),
        download: path.join(projectRoot, "public", "download.html")
      }
    }
  }
});
