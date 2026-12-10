import { readFileSync, writeFileSync, readdirSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const outDir = resolve(here, "..");
const kitDir = resolve(outDir, "../dashboard/kit");

const campusJs = readFileSync(resolve(kitDir, "campus.js"), "utf8").replace(/<\/script/gi, "<\\/script");
const dormouseJs = readFileSync(resolve(kitDir, "dormouse.js"), "utf8").replace(/<\/script/gi, "<\\/script");
const sharedJs = readFileSync(resolve(here, "shared.js"), "utf8").replace(/<\/script/gi, "<\\/script");

const files = readdirSync(here).filter((f) => f.endsWith(".src.html")).sort();
for (const file of files) {
  const src = readFileSync(resolve(here, file), "utf8");
  const built = src
    .replace("<!--inline:campus-->", () => `<script>\n${campusJs}\n</script>`)
    .replace("<!--inline:dormouse-->", () => `<script>\n${dormouseJs}\n</script>`)
    .replace("<!--inline:shared-->", () => `<script>\n${sharedJs}\n</script>`);
  const outName = file.replace(/\.src\.html$/, ".html");
  const outPath = resolve(outDir, outName);
  writeFileSync(outPath, built);
  console.log("Built", outName, `(${Math.round(built.length / 1024)} KB)`);
}
