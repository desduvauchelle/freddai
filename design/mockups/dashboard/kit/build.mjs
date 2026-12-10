// Usage: node kit/build.mjs <source.html> [out.html]   (default out: <source>.built.html next to the source)
// Replaces <!--inline:kit/x.js--> with <script>…</script> and <!--inline:kit/x.css--> with <style>…</style>,
// paths resolved relative to the source html. Output is one self-contained file (no network, iframe-sandbox safe).
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
const [src, outArg] = process.argv.slice(2);
if (!src) { console.error("usage: node kit/build.mjs source.html [out.html]"); process.exit(1); }
const dir = dirname(resolve(src));
const html = readFileSync(src, "utf8").replace(/<!--inline:([^>]+?)-->/g, (_, p) => {
  const body = readFileSync(resolve(dir, p.trim()), "utf8");
  if (p.trim().endsWith(".css")) return `<style>\n${body.replace(/<\/style/gi, "<\\/style")}\n</style>`;
  return `<script>\n${body.replace(/<\/script/gi, "<\\/script")}\n</script>`;
});
const out = outArg ? resolve(outArg) : resolve(src).replace(/\.html$/, ".built.html");
writeFileSync(out, html);
console.log("wrote", out, html.length, "bytes");
