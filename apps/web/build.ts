import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import vue from "@vitejs/plugin-vue";
import { build } from "vite";

export async function buildWeb(watch = false, outDir?: string) {
  return build({
    root: fileURLToPath(new URL(".", import.meta.url)),
    configFile: false,
    envDir: false,
    base: "./",
    plugins: [vue(), tailwindcss()],
    build: { watch: watch ? {} : null, outDir },
  });
}

if (import.meta.main) await buildWeb(Bun.argv.includes("--watch"));
