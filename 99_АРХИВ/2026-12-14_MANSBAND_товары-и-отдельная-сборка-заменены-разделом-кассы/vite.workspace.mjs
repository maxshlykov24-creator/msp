import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwind from "tailwindcss";
import styles from "./tailwind.config.js";

// Standalone build for an existing cash desk release. No index, public files or service worker.
export default defineConfig({
  plugins: [react()],
  publicDir: false,
  css: {
    postcss: {
      plugins: [
        tailwind({
          ...styles,
          content: [
            "./workspace.html",
            "./src/workspace/**/*.{ts,tsx}",
            "./src/components/{ui,BrandLogo,Select}.tsx",
            "./src/views/{Login,ChangePassword}.tsx",
            "./src/lib/theme.tsx",
          ],
        }),
      ],
    },
  },
  build: { outDir: "dist-workspace", rollupOptions: { input: "workspace.html" } },
});
