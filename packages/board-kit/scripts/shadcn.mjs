// Derives the board kit's component classes from the shadcn sources in packages/ui/src/components/*.tsx.
// Editing those files changes boards on the next kit build. Anything that cannot be parsed or applied throws.
//
// Naming: the shadcn slot name is the class (`.card-header`, `.tabs-trigger`, `.dialog-content` ...). cva components get
// `.<name>-<variant>` / `.<name>-<size>` classes. The default variant/size applies when no variant/size class is present.
import { readFileSync, existsSync } from "node:fs"
import { dirname, resolve } from "node:path"

const fail = (msg) => {
  throw new Error(`board-kit: ${msg}`)
}

// ---- tiny TSX scanning helpers -------------------------------------------------------------------------------------

/** Reads a double-quoted string literal starting at `i` (which must point at the quote). */
function readString(src, i) {
  if (src[i] !== '"') return null
  let j = i + 1
  let out = ""
  while (j < src.length && src[j] !== '"') {
    if (src[j] === "\\") {
      out += src[j + 1]
      j += 2
    } else out += src[j++]
  }
  return [out, j + 1]
}

/** Index just past the bracket matching the opener at `open`, skipping string literals. */
function matchClose(src, open) {
  const pair = { "{": "}", "(": ")" }[src[open]]
  let depth = 0
  for (let i = open; i < src.length; i++) {
    if (src[i] === '"') i = readString(src, i)[1] - 1
    else if (src[i] === src[open]) depth++
    else if (src[i] === pair && --depth === 0) return i + 1
  }
  return fail("unbalanced brackets while parsing a shadcn component")
}

/** `{ key: "str", "other-key": "str" }` -> Map. Throws on anything else (so a refactor cannot silently drop a variant). */
function parseStringMap(body, what) {
  const map = new Map()
  let i = 0
  const ws = () => {
    while (i < body.length && /[\s,]/.test(body[i])) i++
  }
  for (ws(); i < body.length; ws()) {
    let key
    if (body[i] === '"') {
      const r = readString(body, i)
      key = r[0]
      i = r[1]
    } else {
      const m = /^[A-Za-z_][\w-]*/.exec(body.slice(i))
      if (!m) return fail(`${what}: cannot parse key near "${body.slice(i, i + 30)}"`)
      key = m[0]
      i += key.length
    }
    ws()
    if (body[i] !== ":") return fail(`${what}: expected ":" after key ${key}`)
    i++
    ws()
    const r = readString(body, i)
    if (!r) return fail(`${what}: value of ${key} is not a plain string literal`)
    map.set(key, r[0])
    i = r[1]
  }
  return map
}

/** { base, variants: {group: Map}, defaults } from `const NAME = cva("base", { variants: { ... }, defaultVariants })`. */
function parseCva(src, constName, file) {
  const at = src.indexOf(`const ${constName} = cva(`)
  if (at < 0) fail(`${file}: cva const ${constName} not found`)
  const open = src.indexOf("(", at)
  const base = readString(src, src.indexOf('"', open))
  if (!base) fail(`${file}: ${constName} base is not a string literal`)
  const vAt = src.indexOf("variants: {", base[1])
  if (vAt < 0) fail(`${file}: ${constName} has no variants block`)
  const vOpen = src.indexOf("{", vAt)
  const vBody = src.slice(vOpen + 1, matchClose(src, vOpen) - 1)
  const groups = {}
  for (const g of ["variant", "size"]) {
    const m = new RegExp(`(^|[\\s,{])${g}:\\s*\\{`).exec(vBody)
    if (!m) continue
    const gOpen = vBody.indexOf("{", m.index + m[1].length)
    groups[g] = parseStringMap(vBody.slice(gOpen + 1, matchClose(vBody, gOpen) - 1), `${file} ${constName}.${g}`)
  }
  const dAt = src.indexOf("defaultVariants: {", vAt)
  const defaults = {}
  if (dAt >= 0) {
    const dOpen = src.indexOf("{", dAt)
    for (const [k, v] of parseStringMap(src.slice(dOpen + 1, matchClose(src, dOpen) - 1), `${file} defaultVariants`)) defaults[k] = v
  }
  return { base: base[0], groups, defaults }
}

/** Class string(s) of the element carrying `data-slot="<slot>"`: `className="..."` or every literal inside `className={cn(...)}`. */
function slotClasses(src, slot, file) {
  const marker = `data-slot="${slot}"`
  let from = 0
  for (;;) {
    const at = src.indexOf(marker, from)
    if (at < 0) return fail(`${file}: data-slot="${slot}" with a className not found`)
    const end = Math.min(...[src.indexOf("\n}\n", at), src.indexOf(marker, at + 1)].filter((n) => n >= 0), src.length)
    const win = src.slice(at, end)
    const c = win.indexOf("className=")
    if (c < 0) {
      from = at + 1
      continue
    }
    const rest = win.slice(c + "className=".length)
    if (rest[0] === '"') return [readString(rest, 0)[0]]
    if (!rest.startsWith("{cn(")) return fail(`${file}: ${slot} className is neither a string nor cn(...)`)
    const argsOpen = c + "className=".length + 3
    const args = win.slice(argsOpen + 1, matchClose(win, argsOpen) - 1)
    const strings = []
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '"') {
        const r = readString(args, i)
        strings.push(r[0])
        i = r[1] - 1
      }
    }
    return strings
  }
}

// ---- class-string -> @apply tokens ---------------------------------------------------------------------------------

// Values that are the attribute-less default for a data-* attribute: the plain-HTML author omits the attribute.
const ATTR_DEFAULTS = { orientation: ["horizontal", "vertical"], size: ["default", "sm"] }
// cva variants of a slot map to classes (`.tabs-list-line`) rather than attributes, so no attribute is needed in HTML.
const CLASS_VARIANTS = { "tabs-list": { default: "default", others: ["line"] } }
const STATES = ["active", "checked", "unchecked", "indeterminate"]

function groupSelector(attr, value, group) {
  if (attr === "variant") {
    const cv = CLASS_VARIANTS[group]
    if (!cv) return null
    return value === cv.default ? `.${group}:not(${cv.others.map((o) => `.${group}-${o}`).join(",")})` : `.${group}-${value}`
  }
  const d = ATTR_DEFAULTS[attr]
  if (!d) return null
  return value === d[0] ? `.${group}:not([data-${attr}=${d[1]}])` : `.${group}[data-${attr}=${value}]`
}

/** Returns { apply: string|null, skipped: string|null } for one class token of slot `slot`. */
function convertToken(tok, slot) {
  if (/^(group|peer)(\/[\w-]+)?$/.test(tok) || /^@container\/[\w-]+$/.test(tok)) return { apply: null, skipped: null }
  let t = tok.replace(new RegExp(`(^|:)data-\\[state=(${STATES.join("|")})\\]:`, "g"), "$1st-$2:")
  let bad = null
  t = t.replace(/group-data-\[([\w]+)=([\w-]+)\]\/([\w-]+):/g, (m, a, v, g) => {
    const sel = groupSelector(a, v, g)
    if (!sel) bad = m
    return sel ? `[${sel}_&]:` : m
  })
  t = t.replace(/(^|:)data-\[(orientation|size)=([\w-]+)\]:/g, (m, p, a, v) => {
    const d = ATTR_DEFAULTS[a]
    return v === d[0] ? `${p}not-data-[${a}=${d[1]}]:` : m
  })
  t = t.replace(/(^|:)data-\[variant=([\w-]+)\]:/g, (m, p, v) => (CLASS_VARIANTS[slot] ? `${p}[&.${slot}-${v}]:` : m))
  t = t.replace(/has-data-\[slot=([\w-]+)\]:/g, "has-[.$1]:")
  if (bad) return { apply: null, skipped: `${tok} (group selector ${bad} has no class mapping)` }
  if (/(^|:)(animate-in|animate-out|fade-(in|out)-|zoom-(in|out)-|slide-(in|out)-)/.test(t)) return { apply: null, skipped: `${tok} (tw-animate-css, not in kit)` }
  if (t.includes("--radix")) return { apply: null, skipped: `${tok} (radix runtime variable)` }
  if (/(^|:)(group|peer)-/.test(t)) return { apply: null, skipped: `${tok} (needs a group/peer marker class)` }
  return { apply: t, skipped: null }
}

// ---- component table ---------------------------------------------------------------------------------------------

const SLOTS = [
  ["card.tsx", ["card", "card-header", "card-title", "card-description", "card-action", "card-content", "card-footer"]],
  ["table.tsx", ["table-container", "table", "table-header", "table-body", "table-footer", "table-row", "table-head", "table-cell", "table-caption"]],
  ["input.tsx", ["input"]],
  ["textarea.tsx", ["textarea"]],
  ["label.tsx", ["label"]],
  ["separator.tsx", ["separator"]],
  ["skeleton.tsx", ["skeleton"]],
  ["tabs.tsx", ["tabs", "tabs-trigger", "tabs-content"]],
  ["checkbox.tsx", ["checkbox"]],
  ["switch.tsx", ["switch", "switch-thumb"]],
  ["tooltip.tsx", ["tooltip-content"]],
  ["dialog.tsx", ["dialog-overlay", "dialog-content", "dialog-header", "dialog-title", "dialog-description", "dialog-footer", "dialog-close"]],
]

// cva components: [file, const, class prefix, required variants, required sizes]
const CVA = [
  ["button.tsx", "buttonVariants", "button", ["default", "secondary", "outline", "ghost", "destructive", "link"], ["sm", "lg", "icon"]],
  ["badge.tsx", "badgeVariants", "badge", ["default", "secondary", "destructive", "outline"], []],
  ["tabs.tsx", "tabsListVariants", "tabs-list", ["default", "line"], []],
]

// Transition aliases (old kit names). Extra selectors that share the generated rule.
const ALIASES = {
  button: [".btn"],
  "button-default": [".btn-primary"],
  "button-secondary": [".btn-secondary"],
  "button-outline": [".btn-outline"],
  "button-ghost": [".btn-ghost"],
  "button-destructive": [".btn-destructive"],
  "button-sm": [".btn-sm"],
  "button-lg": [".btn-lg"],
  "tabs-trigger": [".tab"],
  "card-description": [".muted"],
  "table-header": [".table thead"],
  "table-body": [".table tbody"],
  "table-row": [".table tbody tr"],
  "table-head": [".table th"],
  "table-cell": [".table td"],
}

export function generateComponentCss(repo) {
  const dir = resolve(repo, "packages/ui/src/components")
  const files = new Map()
  const read = (f) => {
    if (!files.has(f)) {
      const p = resolve(dir, f)
      if (!existsSync(p)) fail(`shadcn component ${p} is missing`)
      files.set(f, readFileSync(p, "utf8"))
    }
    return files.get(f)
  }
  const skipped = []
  const rules = []
  const apply = (cls, strings, slot) => {
    const toks = []
    for (const s of strings) for (const raw of s.split(/\s+/).filter(Boolean)) {
      const r = convertToken(raw, slot)
      if (r.skipped) skipped.push(`${cls}: ${r.skipped}`)
      else if (r.apply) toks.push(r.apply)
    }
    return [...new Set(toks)]
  }
  const emit = (selectors, classes, slot, cls) => {
    const toks = apply(cls, classes, slot)
    if (!toks.length) return
    rules.push(`${selectors.join(",\n")} {\n  @apply ${toks.join(" ")};\n}`)
  }
  const sels = (name) => [`.${name}`, ...(ALIASES[name] ?? [])]

  for (const [file, slots] of SLOTS) {
    for (const slot of slots) {
      const classes = slotClasses(read(file), slot, file)
      if (!classes.join("").trim()) fail(`${file}: data-slot="${slot}" has an empty class string`)
      emit(sels(slot), classes, slot, slot)
    }
  }

  for (const [file, constName, prefix, reqVariants, reqSizes] of CVA) {
    const { base, groups, defaults } = parseCva(read(file), constName, file)
    const variants = groups.variant
    const sizes = groups.size
    if (!variants) fail(`${file}: ${constName} has no variant group`)
    for (const v of reqVariants) if (!variants.has(v)) fail(`${file}: ${constName} lost variant "${v}"`)
    for (const s of reqSizes) if (!sizes?.has(s)) fail(`${file}: ${constName} lost size "${s}"`)
    const defVariant = defaults.variant
    if (!variants.has(defVariant)) fail(`${file}: ${constName} default variant "${defVariant}" not found`)
    emit(sels(prefix), [base], prefix, prefix)
    // Default variant: its own class AND whenever the element carries no variant class.
    const variantSel = (v) => sels(`${prefix}-${v}`)
    const noVariant = (root) => `${root}:not(:is(${[...variants.keys()].flatMap(variantSel).join(",")}))`
    for (const [v, cls] of variants) {
      const own = variantSel(v)
      emit(v === defVariant ? [...own, ...sels(prefix).map(noVariant)] : own, [cls], prefix, `${prefix}-${v}`)
    }
    if (sizes) {
      const defSize = defaults.size
      const sizeSel = (s) => sels(`${prefix}-${s}`)
      const noSize = (root) => `${root}:not(:is(${[...sizes.keys()].filter((s) => s !== defSize).flatMap(sizeSel).join(",")}))`
      for (const [s, cls] of sizes) {
        const own = s === defSize ? [] : sizeSel(s)
        emit(s === defSize ? sels(prefix).map(noSize) : own, [cls], prefix, `${prefix}-${s}`)
      }
    }
  }

  const header = `/* components: generated from packages/ui/src/components/*.tsx by scripts/shadcn.mjs. Do not edit. */
/* Radix state selectors work from plain HTML: data-state or aria-selected/aria-checked. */
@custom-variant st-active (&:is([data-state=active], [aria-selected=true]));
@custom-variant st-checked (&:is([data-state=checked], [aria-checked=true]));
@custom-variant st-unchecked (&:is([data-state=unchecked], [aria-checked=false]));
@custom-variant st-indeterminate (&:is([data-state=indeterminate], [aria-checked=mixed]));`
  return { css: `${header}\n@layer components {\n${rules.join("\n")}\n}`, skipped }
}

// ---- build-time validation: compile the final stylesheet with the same Tailwind version as the runtime ---------------

export async function validateKitCss(css, pkgRoot) {
  const twDir = dirname(resolve(pkgRoot, "node_modules/tailwindcss/package.json"))
  const { compile } = await import(resolve(twDir, "dist/lib.mjs"))
  const loadStylesheet = async (id, base) => {
    const path = id === "tailwindcss" ? resolve(twDir, "index.css") : id.startsWith("tailwindcss/") ? resolve(twDir, id.slice("tailwindcss/".length)) : resolve(base, id)
    return { path, base: dirname(path), content: readFileSync(path, "utf8") }
  }
  const run = async (source) => {
    const c = await compile(`@import "tailwindcss";\n${source}`, { base: twDir, loadStylesheet })
    return c.build([])
  }
  try {
    return await run(css)
  } catch (err) {
    // Pinpoint the offending @apply line for the message.
    const bad = []
    const head = css.slice(0, css.indexOf("@layer components"))
    const re = /([^{}]+)\{\s*@apply ([^;]+);\s*\}/g
    let m
    while ((m = re.exec(css))) {
      for (const tok of m[2].split(/\s+/)) {
        try {
          await run(`${head}\n.x { @apply ${tok}; }`)
        } catch (e) {
          bad.push(`${tok} (in ${m[1].trim().split("\n")[0]}): ${String(e.message).split("\n")[0]}`)
        }
      }
    }
    return fail(`generated component CSS does not compile: ${err.message}\n  offending: ${bad.slice(0, 10).join("\n             ") || "unknown"}`)
  }
}
