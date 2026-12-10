# Freddai mockup kit
- `campus.js`  real Campus renderer (draw/layout/sim from packages/app/src/office7) -> `FreddaiCampus.mount(el, opts)`; 46KB, no React.
- `dormouse.js` `window.FREDDAI_DORMOUSE_SVG` (real Master Chief SVG). `tokens.css` real light/dark vars (`data-theme="dark"`, `data-tint="parchment|mist"`).
- `sample-data.js` `window.FREDDAI_SAMPLE` {projects, threads, schedules, pages}.
- Source html uses markers: `<!--inline:kit/tokens.css-->` (in head), `<!--inline:kit/campus.js-->`, `<!--inline:kit/dormouse.js-->`, `<!--inline:kit/sample-data.js-->`.
- Build: `node kit/build.mjs 01-foo.html 01-foo.built.html` (run from v2/). Deliver the built file; it is self-contained and works in a sandboxed iframe.
- API: `const c = FreddaiCampus.mount(el,{projects,threads,schedules,orientation:'auto',interactive:true,onOpenThread,onSelectProject})`; `c.setThreads(t) c.setProjects(p) c.setSchedules(s) c.resize() c.focusProject(id|null) c.getAnchor('project'|'thread'|'hq', id) c.destroy()`.
- `el` needs an explicit height (the scene is fitted and centred in it). Thread states: working|starting|needs-you|review|done|failed|idle.
- Rebuild campus.js (esbuild from /tmp): `npx --yes esbuild kit/campus-entry.ts --bundle --minify --format=iife --outfile=kit/campus.js`
