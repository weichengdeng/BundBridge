import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/**/*.ts"],
  bundle: false,
  format: ["esm"],
  target: "node20",
  sourcemap: true,
  clean: true,
  dts: true,
  shims: false,
  minify: false,
  outDir: "dist"
});
