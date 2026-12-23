(function () {
  var d = document, TR = ".tabs-trigger,.tab", S = "data-state", st = [];
  function q(r, s) { return [].slice.call(r.querySelectorAll(s)); }
  function mine(x, r) { return x.closest(".tabs") === r; }
  function pick(t, r) {
    var v = t.getAttribute("data-value");
    q(r, TR).forEach(function (x) {
      if (!mine(x, r)) return;
      x.setAttribute(S, x === t ? "active" : "inactive");
      x.setAttribute("aria-selected", x === t);
    });
    q(r, ".tabs-content").forEach(function (c) {
      if (mine(c, r)) c.setAttribute(S, c.getAttribute("data-value") === v ? "active" : "inactive");
    });
  }
  function init() {
    q(d, ".tabs").forEach(function (r) {
      var a = q(r, TR).filter(function (x) { return mine(x, r) && x.hasAttribute("data-value"); });
      if (a.length && !a.some(function (x) { return x.getAttribute(S) === "active" || x.getAttribute("aria-selected") === "true"; })) pick(a[0], r);
    });
  }
  function dlg(el, open, from) {
    el.hidden = !open;
    q(el, ".dialog-overlay,.dialog-content").forEach(function (x) { x.setAttribute(S, open ? "open" : "closed"); });
    if (open) {
      st.push({ el: el, from: from });
      var c = el.querySelector(".dialog-content");
      if (c) { c.tabIndex = -1; (c.querySelector("button,[href],input,select,textarea") || c).focus(); }
    } else st = st.filter(function (o) { if (o.el === el && o.from) o.from.focus(); return o.el !== el; });
  }
  d.addEventListener("click", function (e) {
    var t = e.target, x;
    if (!t.closest) return;
    if ((x = t.closest(TR)) && x.hasAttribute("data-value") && x.closest(".tabs") && !x.disabled) return pick(x, x.closest(".tabs"));
    if ((x = t.closest("[data-dialog-open]"))) { var el = d.getElementById(x.getAttribute("data-dialog-open")); return el && dlg(el, true, x); }
    if ((x = t.closest("[data-dialog-close]"))) { x = x.closest(".dialog") || (st.length && st[st.length - 1].el); return x && dlg(x, false); }
    if ((x = t.closest(".switch,.checkbox")) && x.tagName !== "INPUT" && !x.disabled) {
      var on = x.getAttribute("aria-checked") !== "true", s = on ? "checked" : "unchecked", th = x.querySelector(".switch-thumb");
      x.setAttribute("aria-checked", on);
      x.setAttribute(S, s);
      if (th) th.setAttribute(S, s);
      x.dispatchEvent(new Event("change", { bubbles: true }));
    }
  });
  d.addEventListener("keydown", function (e) {
    if (e.key === "Escape" && st.length) { e.preventDefault(); e.stopPropagation(); dlg(st[st.length - 1].el, false); }
  }, true);
  var tip;
  function hide() { if (tip) tip.remove(); tip = 0; }
  function show(e) {
    var t = e.target.closest && e.target.closest("[data-tooltip]");
    if (!t) return;
    hide();
    tip = d.createElement("div");
    tip.className = "tooltip-content";
    tip.setAttribute("role", "tooltip");
    tip.textContent = t.getAttribute("data-tooltip");
    d.body.appendChild(tip);
    var r = t.getBoundingClientRect(), w = tip.offsetWidth, h = tip.offsetHeight;
    tip.style.left = Math.max(4, Math.min(innerWidth - w - 4, r.left + r.width / 2 - w / 2)) + "px";
    tip.style.top = (r.top - h - 6 < 4 ? r.bottom + 6 : r.top - h - 6) + "px";
  }
  d.addEventListener("mouseover", show);
  d.addEventListener("focusin", show);
  d.addEventListener("mouseout", hide);
  d.addEventListener("focusout", hide);
  d.readyState === "loading" ? d.addEventListener("DOMContentLoaded", init) : init();
  new MutationObserver(init).observe(d, { childList: true, subtree: true });
})();
