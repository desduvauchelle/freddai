import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const files = [
  "01-industrial-hardware",
  "02-cozy-studio",
  "03-swiss-editorial",
  "04-graphic-pop",
  "05-spatial-glass",
];

const root = resolve(dirname(new URL(import.meta.url).pathname), "..");
const srcDir = resolve(root, "_src");
const kitDir = resolve(root, "..", "dashboard", "kit");

function inlineMarkers(html) {
  return html.replace(/<!--inline:([^>]+?)-->/g, (_, spec) => {
    const p = spec.trim();
    const target = p.startsWith("kit/")
      ? resolve(kitDir, p.slice(4))
      : resolve(srcDir, p);
    const body = readFileSync(target, "utf8");
    if (p.endsWith(".css")) {
      return `<style>\n${body.replace(/<\/style/gi, "<\\/style")}\n</style>`;
    }
    return `<script>\n${body.replace(/<\/script/gi, "<\\/script")}\n</script>`;
  });
}

for (const name of files) {
  const srcPath = resolve(srcDir, `${name}.src.html`);
  const outPath = resolve(root, `${name}.html`);
  const built = inlineMarkers(readFileSync(srcPath, "utf8"));
  writeFileSync(outPath, built);
  console.log(`Built ${name}.html (${(built.length / 1024).toFixed(1)} KB)`);
}
