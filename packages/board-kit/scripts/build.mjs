#!/usr/bin/env node
// Generates dist/board-kit.html: the ONE file the host injects into boards.
//   node scripts/build.mjs          write dist/board-kit.html
//   node scripts/build.mjs --check  fail (exit 1) if dist/board-kit.html is stale
//
// Single source of truth: tokens are EXTRACTED from the main app's CSS at build time
//   - packages/ui/src/styles.css            -> `@theme inline { ... }` and `--radius`
//   - packages/app/src/appearance/appearance.css -> `--app-*` light/dark palettes and the
//     `--background: var(--app-background)` style mapping (the colors users actually see)
// Missing/renamed blocks throw: the build never silently emits a partial token set.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { createRequire } from "node:module"
import { generateComponentCss, validateKitCss } from "./shadcn.mjs"

const here = dirname(fileURLToPath(import.meta.url))
const pkgRoot = resolve(here, "..")
const repo = resolve(pkgRoot, "../..")
const out = resolve(pkgRoot, "dist/board-kit.html")
const require = createRequire(import.meta.url)

function fail(msg) {
  throw new Error(`board-kit: ${msg}`)
}

/** Body of the first block whose header (text before `{`) matches `header` exactly (whitespace-normalised). */
function block(css, header, file) {
  const norm = (s) => s.replace(/\s+/g, " ").trim()
  const want = norm(header)
  let i = 0
  while (i < css.length) {
    const open = css.indexOf("{", i)
    if (open < 0) break
    const start = Math.max(css.lastIndexOf("}", open), css.lastIndexOf(";", open), css.lastIndexOf("*/", open))
    const head = norm(css.slice(start < 0 ? 0 : start + (css[start] === "*" ? 2 : 1), open))
    if (head === want) {
      let depth = 1
      let j = open + 1
      while (j < css.length && depth) {
        if (css[j] === "{") depth++
        else if (css[j] === "}") depth--
        j++
      }
      return css.slice(open + 1, j - 1)
    }
    i = open + 1
  }
  return fail(`block "${header}" not found in ${file}`)
}

const ind = (lines, n = 2) => lines.map((l) => " ".repeat(n) + l).join("\n")
const decls = (body) => body.split("\n").map((l) => l.trim()).filter(Boolean)

const uiFile = "packages/ui/src/styles.css"
const appFile = "packages/app/src/appearance/appearance.css"
const ui = readFileSync(resolve(repo, uiFile), "utf8")
const app = readFileSync(resolve(repo, appFile), "utf8")
const themesFile = "packages/app/src/desktop/themes.css"
const themesCss = readFileSync(resolve(repo, themesFile), "utf8")

const theme = block(ui, "@theme inline", uiFile)
const uiRoot = block(ui, ":root", uiFile)
// Tokens that appearance.css does not remap come straight from styles.css :root.
const radius = ["--radius", "--destructive"]
  .map((n) => new RegExp(`${n}:\\s*[^;]+;`).exec(uiRoot)?.[0] ?? fail(`${n} not found in ${uiFile}`))
  .join("\n  ")
const lightVars = decls(block(app, "html[data-freddai-appearance]", appFile)).filter((l) => l.startsWith("--app-"))
const darkVars = decls(block(app, 'html[data-freddai-appearance="dark"]', appFile)).filter((l) => l.startsWith("--app-"))
const mapping = decls(
  block(
    app,
    'html[data-freddai-appearance], html[data-freddai-appearance] :is(.dev-app, .companion, .capture-panel, .dev-popup, .thread-context-menu, [data-slot="sheet-content"])',
    appFile,
  ),
).filter((l) => /^--[a-z-]+:\s*var\(--app-/.test(l))

// Theme palettes: every `html[data-freddai-appearance="light"][data-freddai-theme="x"]` block (the app has no dark theme
// variants) keeps its `--app-*` overrides; `html[data-freddai-theme="x"]` blocks keep `--radius`.
function themeBlocks(css) {
  const found = []
  const re = /(?:^|[}\n;])\s*(html\[data-freddai-appearance="light"\]\[data-freddai-theme="([a-z0-9-]+)"\]|html\[data-freddai-theme="([a-z0-9-]+)"\])\s*\{([^}]*)\}/g
  let m
  while ((m = re.exec(css))) {
    const light = Boolean(m[2])
    const lines = decls(m[4].replace(/;\s*/g, ";\n")).filter((l) => (light ? l.startsWith("--app-") : l.startsWith("--radius")))
    if (lines.length) found.push(`${m[1]} {\n${ind(lines)}\n}`)
  }
  return found
}
for (const [name, list, min] of [["light vars", lightVars, 8], ["dark vars", darkVars, 8], ["mapping", mapping, 15]]) {
  if (list.length < min) fail(`only ${list.length} ${name} extracted from appearance.css (expected >= ${min})`)
}
if (!theme.includes("--color-background")) fail("@theme inline lost --color-background")

const themePalettes = themeBlocks(app)
if (themePalettes.length < 5) fail(`only ${themePalettes.length} data-freddai-theme blocks extracted from appearance.css (expected >= 5)`)

// Dark theme palettes (themes.css): `html[data-freddai-theme="x"] { --theme-*: ... }` plus ONE shared rule
// `html[data-freddai-appearance="dark"]:is([data-freddai-theme="a"], ...)` that maps --theme-* onto the semantic tokens.
// The app applies that rule at specificity (0,2,1); we emit it per theme with the same specificity (and for `html.dark`),
// so it beats the kit's `:root` / dark-token mapping exactly as it beats appearance.css in the app.
function darkThemeBlocks(css) {
  const palettes = new Map()
  const re = /(?:^|[}\n;])\s*html\[data-freddai-theme="([a-z0-9-]+)"\]\s*\{([^}]*)\}/g
  let m
  while ((m = re.exec(css))) {
    const lines = decls(m[2].replace(/;\s*/g, ";\n")).filter((l) => l.startsWith("--theme-"))
    if (lines.length) palettes.set(m[1], lines)
  }
  const list = /html\[data-freddai-appearance="dark"\]:is\(((?:\[data-freddai-theme="[a-z0-9-]+"\](?:,\s*)?)+)\)\s*,/.exec(css)
  if (!list) fail(`dark theme :is() rule not found in ${themesFile}`)
  const names = [...list[1].matchAll(/"([a-z0-9-]+)"/g)].map((x) => x[1])
  const head = `html[data-freddai-appearance="dark"]:is(${list[1]}),\nhtml[data-freddai-appearance="dark"]:is(${list[1]}) :is(.dev-app, .capture-panel, .dev-popup, .thread-context-menu, [data-slot="sheet-content"])`
  const body = decls(block(css, head, themesFile).replace(/;\s*/g, ";\n")).filter((l) => /^--[a-z-]+:/.test(l) || l.startsWith("color-scheme"))
  for (const need of ["--background:", "--foreground:", "--primary:"]) if (!body.some((l) => l.startsWith(need))) fail(`dark theme rule in ${themesFile} lost ${need}`)
  if (names.length < 5) fail(`only ${names.length} dark themes listed in ${themesFile} (expected >= 5)`)
  return names.map((n) => {
    const pal = palettes.get(n) ?? fail(`--theme-* palette for "${n}" not found in ${themesFile}`)
    if (pal.length < 5) fail(`palette for "${n}" has only ${pal.length} --theme-* vars in ${themesFile}`)
    return `html[data-freddai-appearance="dark"][data-freddai-theme="${n}"], html.dark[data-freddai-theme="${n}"] {\n${ind([...pal, ...body])}\n}`
  })
}
const darkThemePalettes = darkThemeBlocks(themesCss)
const themeBody = theme.replace(/^\n+|\s+$/g, "")

const tokens = `/* tokens: generated from ${uiFile} + ${appFile} + ${themesFile}. Do not edit. */
@theme inline {
${themeBody}
}
:root {
  ${radius}
${ind(lightVars)}
${ind(mapping)}
  color-scheme: light;
}
html.dark, html[data-freddai-appearance="dark"] {
${ind(darkVars)}
  color-scheme: dark;
}
@media (prefers-color-scheme: dark) {
  html:not(.dark):not(.light):not([data-freddai-appearance]) {
${ind(darkVars, 4)}
    color-scheme: dark;
  }
}
/* app palettes (data-freddai-theme), extracted from appearance.css */
${themePalettes.join("\n")}
/* dark app palettes (data-freddai-theme + dark), extracted from themes.css; after the light blocks, same specificity as the app. */
${darkThemePalettes.join("\n")}
/* dark: variant follows the same three signals as the tokens above. */
@custom-variant dark {
  &:where(.dark, .dark *, [data-freddai-appearance="dark"], [data-freddai-appearance="dark"] *) { @slot; }
  @media (prefers-color-scheme: dark) {
    :where(html:not(.dark):not(.light):not([data-freddai-appearance])) & { @slot; }
  }
}`

const kitCss = readFileSync(resolve(pkgRoot, "src/kit.css"), "utf8")
const generated = generateComponentCss(repo)
const components = `${generated.css}\n${kitCss}`
// Compile with the runtime's Tailwind version: an unappliable class fails the build instead of shipping a broken kit.
await validateKitCss(`${tokens}\n${components}`, pkgRoot)
// Behaviour layer (tabs, dialog, switch/checkbox, tooltip): plain inline script, indentation stripped.
const behavior = readFileSync(resolve(pkgRoot, "src/behavior.js"), "utf8")
  .split("\n").map((l) => l.trim()).filter(Boolean).reduce((a, l) => a + (/[;{,(]$/.test(a) ? "" : "\n") + l, "")
if (/<\/script|<!--/i.test(behavior)) fail("behavior.js contains </script or <!--")
const runtimePath = resolve(dirname(require.resolve("@tailwindcss/browser/package.json", { paths: [pkgRoot] })), "dist/index.global.js")
let runtime = readFileSync(runtimePath, "utf8").trim()
// The runtime is already minified. Keep it from ever closing the host <script> (or opening a comment).
runtime = runtime.replace(/<\/(script)/gi, "<\\/$1").replace(/<!--/g, "<\\!--")
if (/<\/script/i.test(runtime)) fail("</script found in runtime after escaping")

const html = `<style type="text/tailwindcss">\n${tokens}\n${components.trim()}\n</style>\n<script>${runtime}</script>\n<script>${behavior}</script>\n`
if (/(?:src|href)\s*=\s*["']?https?:|@import\s+url|url\(\s*["']?https?:/i.test(html.replace(runtime, ""))) {
  fail("kit style block contains an external reference")
}

if (process.argv.includes("--check")) {
  const current = existsSync(out) ? readFileSync(out, "utf8") : null
  if (current !== html) {
    console.error("board-kit: dist/board-kit.html is STALE. Run `pnpm --filter board-kit build` and commit the result.")
    process.exit(1)
  }
  console.log(`board-kit: dist/board-kit.html is up to date (${Buffer.byteLength(html)} bytes)`)
} else {
  mkdirSync(dirname(out), { recursive: true })
  writeFileSync(out, html)
  console.log(`board-kit: wrote ${out} (${Buffer.byteLength(html)} bytes; behavior ${behavior.length} bytes)`)
  for (const k of generated.skipped) console.log(`board-kit: skipped (not applicable to plain HTML): ${k}`)
}
