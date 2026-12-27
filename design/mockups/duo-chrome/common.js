// Shared pieces: the real Master Chief dormouse (from ../dashboard/kit/dormouse.js), icons, and the sample conversation.
const I = {
  phone:'<svg viewBox="0 0 24 24" fill="currentColor"><path d="M6.6 10.8a15.1 15.1 0 0 0 6.6 6.6l2.2-2.2a1 1 0 0 1 1-.25c1.1.37 2.3.57 3.6.57a1 1 0 0 1 1 1V20a1 1 0 0 1-1 1A17 17 0 0 1 3 4a1 1 0 0 1 1-1h3.5a1 1 0 0 1 1 1c0 1.25.2 2.45.57 3.57a1 1 0 0 1-.25 1L6.6 10.8z"/></svg>',
  mic:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/></svg>',
  dots:'<svg viewBox="0 0 24 24" fill="currentColor"><circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/></svg>',
  split:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="5" width="18" height="14" rx="3"/><path d="M12 5v14"/></svg>',
  wave:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 10v4M8 7v10M12 4v16M16 8v8M20 10v4"/></svg>',
  plus:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>',
  shield:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M12 3l7 3v5c0 5-3.5 8-7 10-3.5-2-7-5-7-10V6z"/><path d="M9 12l2 2 4-4"/></svg>',
  search:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="6"/><path d="M20 20l-4-4"/></svg>',
  gear:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><circle cx="12" cy="12" r="8" stroke-dasharray="3 3"/></svg>',
  chev:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M6 9l6 6 6-6"/></svg>',
};
const CHAT = `
  <p class="msg">Checked. The invoice run is fine and nothing needs your attention.</p>
  <p class="msg me">Anything else pending on my side?</p>
  <p class="msg">Only the pricing review.</p>
  <span class="chip">Review Latest Lucy Email Reply<i></i></span>
  <p class="msg">Nothing has been sent.</p>`;
const COMPOSER_FULL = `<div class="composer"><div class="ph">Message</div><div class="tools">${''}<span style="width:20px;height:20px;display:inline-grid">${I.plus}</span><span>Claude Code · Normal ▾</span><span style="width:20px;height:20px;display:inline-grid">${I.shield}</span><span class="sp"></span><span class="btn blue s36">${I.mic}</span></div></div>`;
const PANE = `<div class="tabs"><span class="on">Board</span><span>Activity</span><span>Threads</span><span>Notes</span></div>
  <div class="sec">IN PROGRESS 4</div>
  <div class="card">Native drawer for thread list<small>Running · Freddai · now</small></div>
  <div class="card">Fix flaky unread badge test<small>Running · Freddai · 2m ago</small></div>
  <div class="card">Queue follow-ups while agent is running<small>Running · Freddai · 8m ago</small></div>
  <div class="card">Tune sleeping animation timing<small>Running · Dormouse Rive · 1h ago</small></div>`;
document.addEventListener('DOMContentLoaded', () => {
  document.querySelectorAll('[data-i]').forEach(e => { e.innerHTML = I[e.dataset.i] || ''; });
  document.querySelectorAll('.av').forEach(e => { e.innerHTML = window.FREDDAI_DORMOUSE_SVG || ''; });
  document.querySelectorAll('[data-chat]').forEach(e => { e.insertAdjacentHTML('afterbegin', CHAT); });
  document.querySelectorAll('[data-composer]').forEach(e => { e.outerHTML = COMPOSER_FULL; });
  document.querySelectorAll('[data-pane]').forEach(e => { e.insertAdjacentHTML('beforeend', PANE); });
  document.body.dataset.ready = '1';
});
