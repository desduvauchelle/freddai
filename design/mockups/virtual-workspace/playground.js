/* Shared minimal-text hover playground runtime — zero text by default, rich tooltip on mouseover */
(function () {
  window.initPlayground = function (cfg) {
    document.title = cfg.title + " — Freddai Virtual Office";
    document.body.innerHTML = `
      <div class="playground-wrap" style="background:${cfg.bg || '#111'}">
        <div class="canvas-box" id="canvasBox">
          <img class="scene-img" src="${cfg.img}" alt="${cfg.title}" draggable="false" />
          <div class="hotspots" id="hotspots"></div>
          <div class="hover-tip" id="hoverTip" aria-hidden="true"></div>
        </div>
        <div class="whisper-pill">
          <span class="wp-title">${cfg.title}</span>
          <span class="wp-sep">·</span>
          <span>5 working · 2 waiting · 1 blocked</span>
          <span class="wp-sep">·</span>
          <span class="wp-hint">Hover any room or beacon for details</span>
          <a class="wp-back" href="./index.html">All 5 →</a>
        </div>
      </div>
    `;

    const hsWrap = document.getElementById("hotspots");
    const tip = document.getElementById("hoverTip");
    const box = document.getElementById("canvasBox");

    cfg.hotspots.forEach((h) => {
      const el = document.createElement("button");
      el.type = "button";
      el.className = "hotspot";
      el.style.left = h.x + "%";
      el.style.top = h.y + "%";
      el.style.width = h.w + "%";
      el.style.height = h.h + "%";
      el.setAttribute("aria-label", h.name + " — " + h.status);

      const show = (e) => {
        const dotColor = h.color || "#38d399";
        tip.innerHTML = `
          <div class="ht-top">
            <span class="ht-pill"><i style="background:${dotColor}"></i>${h.name}</span>
            <span class="ht-state ${h.kind || ''}">${h.status}</span>
          </div>
          <div class="ht-line">${h.detail}</div>
          ${h.sub ? `<div class="ht-sub">${h.sub}</div>` : ""}
        `;
        tip.classList.add("visible");
        positionTip(e);
      };
      const positionTip = (e) => {
        const r = box.getBoundingClientRect();
        const px = e.clientX - r.left;
        const py = e.clientY - r.top;
        const left = Math.min(Math.max(px + 14, 16), r.width - 280);
        const top = py > r.height * 0.72 ? py - 96 : py + 16;
        tip.style.left = left + "px";
        tip.style.top = top + "px";
      };
      el.addEventListener("mouseenter", show);
      el.addEventListener("mousemove", positionTip);
      el.addEventListener("mouseleave", () => tip.classList.remove("visible"));
      hsWrap.appendChild(el);
    });
  };
})();
