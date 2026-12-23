/* In-board storage API. Shared source: spliced into the native bridge (apps/native/src-tauri/src/board_frame.rs) and the browser stand-in
   (packages/app/src/boards/BoardFrame.tsx). Runs inside the bridge closure, so it relies on `send(type, extra)` (which adds the secret nonce)
   and `window.parent` captured there. Never write a closing script tag in this file. */
var dataPending = Object.create(null), dataSeq = 0, DATA_TIMEOUT_MS = 60000;
function dataCall(op, args) {
  return new Promise(function (resolve, reject) {
    var id = "d" + (++dataSeq) + "-" + Math.random().toString(36).slice(2, 10);
    var timer = setTimeout(function () { delete dataPending[id]; reject(new Error("Board storage did not answer in 60s (" + op + ")")); }, DATA_TIMEOUT_MS);
    dataPending[id] = { resolve: resolve, reject: reject, timer: timer };
    try { send("data", { id: id, op: op, args: args || {} }); }
    catch (e) { clearTimeout(timer); delete dataPending[id]; reject(e); }
  });
}
window.addEventListener("message", function (e) {
  if (e.source !== window.parent) return;
  var d = e.data;
  if (!d || typeof d !== "object" || d.source !== "freddai-host" || d.type !== "data-result") return;
  var p = dataPending[d.id];
  if (!p) return;
  delete dataPending[d.id]; clearTimeout(p.timer);
  if (d.ok) p.resolve(d.result);
  else p.reject(new Error(typeof d.error === "string" && d.error ? d.error : "Board storage failed"));
}, false);
function needString(v, what) { if (typeof v !== "string" || !v) throw new TypeError("freddai: " + what + " must be a non-empty string"); return v; }
function bytesToBase64(bytes) {
  var s = "", CHUNK = 0x8000;
  for (var i = 0; i < bytes.length; i += CHUNK) s += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  return btoa(s);
}
function base64ToBytes(b64) {
  var s = atob(b64), u = new Uint8Array(s.length);
  for (var i = 0; i < s.length; i++) u[i] = s.charCodeAt(i);
  return u;
}
async function fileParts(data, opts) {
  var type = opts && typeof opts.type === "string" && opts.type ? opts.type : "";
  var bytes;
  if (typeof Blob !== "undefined" && data instanceof Blob) { bytes = new Uint8Array(await data.arrayBuffer()); type = type || data.type; }
  else if (typeof data === "string") { bytes = new TextEncoder().encode(data); type = type || "text/plain;charset=utf-8"; }
  else if (data instanceof ArrayBuffer) bytes = new Uint8Array(data);
  else if (ArrayBuffer.isView(data)) bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  else throw new TypeError("freddai.files.save: data must be a Blob, File, ArrayBuffer, typed array or string");
  return { base64: bytesToBase64(bytes), type: type || "application/octet-stream" };
}
var freddaiApi = {
  storage: Object.freeze({
    available: true,
    usage: function () { return dataCall("usage"); }
  }),
  data: Object.freeze({
    get: async function (key) { var r = await dataCall("get", { key: needString(key, "key") }); return r && r.value !== undefined ? r.value : null; },
    set: async function (key, value) {
      needString(key, "key");
      var json = JSON.stringify(value);
      if (json === undefined) throw new TypeError("freddai.data.set: value must be JSON-serializable");
      return dataCall("set", { key: key, value: JSON.parse(json) });
    },
    delete: async function (key) { var r = await dataCall("delete", { key: needString(key, "key") }); return !!(r && r.deleted); },
    list: async function (prefix) { var r = await dataCall("list", prefix === undefined || prefix === null ? {} : { prefix: String(prefix) }); return (r && r.items) || []; }
  }),
  files: Object.freeze({
    save: async function (name, data, opts) {
      needString(name, "name");
      var p = await fileParts(data, opts);
      return dataCall("file_save", { name: name, base64: p.base64, type: p.type });
    },
    load: async function (name) {
      var r = await dataCall("file_load", { name: needString(name, "name") });
      return r ? new Blob([base64ToBytes(r.base64)], { type: r.type || "application/octet-stream" }) : null;
    },
    list: async function () { var r = await dataCall("file_list"); return (r && r.files) || []; },
    delete: async function (name) { var r = await dataCall("file_delete", { name: needString(name, "name") }); return !!(r && r.deleted); }
  }),
  sql: function (query, params) { return dataCall("sql", params === undefined ? { query: needString(query, "query") } : { query: needString(query, "query"), params: params }); }
};
Object.freeze(freddaiApi);
Object.defineProperty(window, "freddai", { value: freddaiApi, writable: false, configurable: false, enumerable: true });
