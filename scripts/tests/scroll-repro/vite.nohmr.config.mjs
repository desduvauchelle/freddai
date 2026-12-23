// Same config as apps/native/vite.config.ts but with HMR/websocket updates off, so other agents' edits (served live to NEW page loads) never hot-patch a page mid-measurement.
import base from '/Users/denisduvauchelle/Documents/code/freddai/apps/native/vite.config.ts';
export default { ...base, root: '/Users/denisduvauchelle/Documents/code/freddai/apps/native', server: { ...base.server, hmr: false, port: 14731, strictPort: true, host: '127.0.0.1' } };
