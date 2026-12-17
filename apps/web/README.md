# Freddai distribution website

Next.js App Router, Tailwind CSS 4, and daisyUI 5. Run `pnpm dev` from the workspace root. `pnpm --filter @freddai/web build` prerenders the English landing page; `pnpm --filter @freddai/web start` serves the production build on port 3000.

The website has its own styles. It does not import the native product's shadcn styles or call native APIs. The preview includes a published-only blog and opt-in GA4. No tag loads without both a configured measurement ID and a positive browser preference.

## Recursive Engine foundation

Adapted from the local `@growth-engine/create-client-app` template version 0.1.178: SDK handler, security headers, database fallback helper, theme model, default-language URL rules, and locale proxy. SDK dependencies use the matching versioned GitHub distributions. The full starter's demo pages and unrelated features were intentionally omitted from this existing workspace.

## Lucy and publishing

The existing Vercel project serves https://freddai.ai-juicing.com. The matching Lucy client is [Freddai](https://growth-stack.recursive-solutions.com/portal/ai-juicing-freddy), slug `ai-juicing-freddy`. Keep this existing site attached to its own database. Lucy’s managed-site creator provisions a separate repo and hosting.

Set `BRAIN_API_URL`, `BRAIN_API_KEY`, `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` only on the server. The public API permits GET for SDK status and published blog content. Contact conversions are disabled. The blog, topic pages and sitemap query the database on each request. SEO titles and descriptions come from Lucy. A changed URL path permanently redirects from the original slug. Markdown is sanitized before rendering. Shared keywords generate topic pages once two published articles qualify. Drafts stay in the portal.

Set `GA_MEASUREMENT_ID` only after checking the GA4 stream URL and account. The footer opt-in enables a single tag, a standard page view and an installer_click event with a platform parameter. Use the same hostname for Search Console and submit /sitemap.xml after deployment. Do not deploy from this checkout without explicit go-live approval. Removing the new environment entries before a deployment restores the prior environment. Roll back a deployment by promoting the previous Vercel build.

## Downloads

Production: https://freddai.ai-juicing.com. Vercel project `freddai` belongs to the personal `desduvauchelles-projects` account and deploys `main` from https://github.com/desduvauchelle/freddai. Root directory: `apps/web`; workspace source outside the root is enabled. `vercel.json` records the install/build commands. Node 24 is selected in project settings.

`RELEASES_REPOSITORY=desduvauchelle/freddai` discovers the latest public stable GitHub release and its `Freddai-macos-universal.dmg` asset. `MACOS_DOWNLOAD_URL` is an optional HTTPS override. Until a distribution release is published, the page displays coming soon. See `docs/releases.md` for signing, packaging, and platform limitations.

## Localization

English lives at `/`; `/en` permanently redirects there. Locale URLs follow the client template's convention: secondary languages live at `/fr`, etc. Copy `src/i18n/dictionaries/en.ts`, translate the copy, register its loader in `src/i18n/index.ts`, then add its code to `ADDITIONAL_LANGUAGES` and rebuild. The default locale must also have a dictionary. All landing copy belongs in dictionaries; links must use `localizedPath`. The root locale layout sets the document language. Add locale metadata and sitemap entries when introducing translated pages and a final public domain.

## Verification

Run `pnpm typecheck` and `pnpm --filter @freddai/web build`. With the production server running without integration credentials, run:

```sh
WEB_TEST_URL=http://127.0.0.1:3000 node --test apps/web/tests/foundation.test.mjs
```

Without `WEB_TEST_URL`, only the pure download and theme checks run. Integration checks cover root HTTP 200, canonical redirect, 404, SDK published-only content, security headers, and cross-origin rejection. The root check guards a NextURL loopback-host normalization issue: proxy URLs retain the actual request Host, and `skipProxyUrlNormalize` prevents the Next.js adapter from normalizing it again.

SDK 0.1.178 has an upstream packaging warning for the optional `growth-engine-pull-forms` CLI bin path. Runtime imports build successfully. The form-pulling CLI is not configured or required here.

## Marketing product views

Seven standalone comparisons follow the founder introduction. The illustrations use sample data and a cropped offline Virtual Office capture. Each comparison plays once on entering view and has its own replay control. Both panels stay visible, side by side on desktop and staggered on compact screens. Agent switching requires an explicit click or key press. Reduced motion keeps the completed comparison and all controls available. The demos never access a microphone, request screen capture, use provider accounts or change app state. Windows is available as an unsigned beta; iPhone/iPad remain pending Apple approval. Published release discovery still controls download availability.

The two product captures use the actual HomeView and MobileApp with illustrative projects and no accounts, credentials or live-provider requests. `packages/app/tests/fixtures/marketing.tsx` is a Vite-only capture surface, excluded from application entry points. Dispatch is disabled; only read-only illustrative daily summaries are supplied. Captions identify the previews as illustrative.

With `pnpm dev:app` running, regenerate using `PLAYWRIGHT_MODULE=/path/to/playwright/index.mjs node apps/web/scripts/capture-product.mjs`. With the production website server running, verify six light/dark desktop/tablet/phone layouts with `PLAYWRIGHT_MODULE=/path/to/playwright/index.mjs node apps/web/tests/landing.browser.mjs`. `WEB_TEST_URL` supports production verification as well.
