// Minifies the widget into the theme extension. `--check` verifies without writing.
import { Buffer } from "node:buffer";
import { readFileSync, writeFileSync } from "node:fs";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { transformWithEsbuild } from "vite";

const LIMIT = 10_000; // Shopify's raw app-block JS limit, in bytes.
const source = fileURLToPath(new URL("appt-widget.js", import.meta.url));
const asset = fileURLToPath(
  new URL("../extensions/booking/assets/appt-widget.js", import.meta.url),
);

const { code } = await transformWithEsbuild(
  readFileSync(source, "utf8"),
  source,
  {
    minify: true,
    target: "esnext",
    sourcemap: false,
    banner: "/* Generated from widget/appt-widget.js by pnpm build:widget */",
  },
);

const size = Buffer.byteLength(code);
if (size >= LIMIT) fail(`Widget is ${size} B; must be under ${LIMIT} B.`);
if (!process.argv.includes("--check")) writeFileSync(asset, code);
else if (readFileSync(asset, "utf8") !== code)
  fail("Widget asset is stale. Run pnpm build:widget and commit the result.");

function fail(message) {
  console.error(message);
  process.exit(1);
}
