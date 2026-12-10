//! The JavaScript for Automation scripts, embedded in the binary. One `main(inp)` per operation; the shared prelude and the
//! `run(argv)` wrapper (JSON in via argv[0], one `{"ok":..}` JSON document out) are concatenated around it.
//! Mailboxes are addressed by a descriptor `{name, container}` (container = the parent mailbox name, e.g. `[Gmail]`, or null).
//! Mail's numeric message id is only used inside one operation (it changes when a message moves); identity is the RFC Message-ID.

#[cfg(test)]
pub const OPS: [&str; 12] = [
    "accounts",
    "mailboxes",
    "list",
    "sources",
    "message",
    "move",
    "trash",
    "mark",
    "create_mailbox",
    "compose",
    "delete_draft",
    "sent_scan",
];

#[cfg(test)]
pub fn ops() -> impl Iterator<Item = &'static str> {
    OPS.iter().copied()
}

const PRELUDE: &str = r#"
var Mail = Application('Mail');
var SA = Application.currentApplication();
SA.includeStandardAdditions = true;
function fail(m) { throw new Error(m); }
function pause(ms) { SA.delay(ms / 1000); }
var BOX_CACHE = {};
function acct(id) {
  var ids = Mail.accounts.id();
  var i = ids.indexOf(id);
  if (i < 0) fail('account ' + id + ' is not in Mail');
  return Mail.accounts[i];
}
// Every mailbox of the account as {name, container, i}; container is null for top-level mailboxes.
function boxesOf(acc) {
  var key = acc.id();
  if (BOX_CACHE[key]) return BOX_CACHE[key];
  var mbs = acc.mailboxes, an = acc.name(), n = mbs.name(), c = mbs.container.name(), out = [];
  for (var i = 0; i < n.length; i++) {
    var cont = (typeof c[i] === 'string' && c[i] !== '' && c[i] !== an) ? c[i] : null;
    out.push({ name: n[i], container: cont, i: i });
  }
  BOX_CACHE[key] = out;
  return out;
}
function sameDesc(a, b) { return a && b && a.name === b.name && (a.container || null) === (b.container || null); }
function boxByDesc(acc, d) {
  if (!d) return null;
  var l = boxesOf(acc);
  for (var i = 0; i < l.length; i++) if (sameDesc(l[i], d)) return acc.mailboxes[l[i].i];
  return null;
}
function descOf(b) { return { name: b.name, container: b.container }; }
function whoseMsg(mb, rfc) {
  var r = mb.messages.whose({ messageId: rfc });
  return r.length > 0 ? r[0] : null;
}
// First mailbox of `search` (descriptors, then '*' = every mailbox) that holds the message.
function locate(acc, rfc, search) {
  var l = boxesOf(acc), tried = [];
  for (var s = 0; s < search.length; s++) {
    var cands = [];
    if (search[s] === '*') { for (var i = 0; i < l.length; i++) cands.push(descOf(l[i])); }
    else cands.push(search[s]);
    for (var k = 0; k < cands.length; k++) {
      var d = cands[k], dup = false;
      for (var t = 0; t < tried.length; t++) if (sameDesc(tried[t], d)) dup = true;
      if (dup) continue;
      tried.push(d);
      var mb = boxByDesc(acc, d);
      if (!mb) continue;
      var m = whoseMsg(mb, rfc);
      if (m) return { msg: m, box: d };
    }
  }
  return null;
}
function waitFor(cond, tries, ms) {
  for (var i = 0; i < tries; i++) { if (cond()) return true; pause(ms); }
  return cond();
}
function clip(s) { return String(s === undefined || s === null ? '' : s); }
"#;

const WRAPPER: &str = r#"
function run(argv) {
  try {
    var data = main(JSON.parse(argv[0]));
    return JSON.stringify({ ok: true, data: data });
  } catch (e) {
    return JSON.stringify({ ok: false, error: String((e && e.message) ? e.message : e) });
  }
}
"#;

const ACCOUNTS: &str = r#"
function main(inp) {
  var a = Mail.accounts;
  var ids = a.id(), names = a.name(), types = a.accountType(), en = a.enabled(), hosts = a.serverName(), em = a.emailAddresses();
  var out = [];
  for (var i = 0; i < ids.length; i++) {
    out.push({ id: ids[i], name: names[i], type: String(types[i]), host: hosts[i] || '', emails: em[i] || [], enabled: !!en[i] });
  }
  return { accounts: out };
}
"#;

const MAILBOXES: &str = r#"
function main(inp) {
  var acc = acct(inp.account);
  var l = boxesOf(acc), out = [];
  for (var i = 0; i < l.length; i++) out.push({ name: l[i].name, container: l[i].container });
  var trashSetting = null;
  try { trashSetting = !!acc.moveDeletedMessagesToTrash(); } catch (e) { trashSetting = null; }
  return { type: String(acc.accountType()), host: acc.serverName() || '', emails: acc.emailAddresses(), moveDeletedToTrash: trashSetting, mailboxes: out };
}
"#;

// Newest-first listing of one mailbox. Measured on Mail: reading one property for a whole mailbox costs ~0.03 ms per message for
// `id` / `dateReceived` but ~0.5-1 ms for `messageId` / `subject` / `sender`, and a `whose` filter re-evaluates its predicate for every
// property read (~1 s per property on a 2000 message mailbox). So: read ids + dates of the whole mailbox (2 Apple Events), choose the
// candidates by date, then read the other properties in bulk (small mailboxes) or per candidate by numeric id (large ones).
const LIST: &str = r#"
var BULK_MAX = 400;
function matchClause(c, s, f) {
  switch (c.t) {
    case 'text': var v = c.v.toLowerCase(); return s.indexOf(v) >= 0 || f.indexOf(v) >= 0;
    case 'from': return f.indexOf(c.v.toLowerCase()) >= 0;
    case 'subject': return s.indexOf(c.v.toLowerCase()) >= 0;
    case 'not': return !matchClause(c.c, s, f);
    case 'and': for (var i = 0; i < c.c.length; i++) if (!matchClause(c.c[i], s, f)) return false; return true;
    case 'or': for (var j = 0; j < c.c.length; j++) if (matchClause(c.c[j], s, f)) return true; return false;
  }
  fail('unknown clause type ' + c.t);
}
function main(inp) {
  var acc = acct(inp.account);
  var mb = boxByDesc(acc, inp.mailbox);
  if (!mb) fail('mailbox ' + inp.mailbox.name + ' not found');
  var need = inp.limit + 1, bound = inp.before || null, clauses = inp.clauses || [];
  var floor = (inp.afterMs === null || inp.afterMs === undefined) ? -Infinity : inp.afterMs;
  var ceil = (inp.beforeMs === null || inp.beforeMs === undefined) ? Infinity : inp.beforeMs;
  var nums = mb.messages.id(), dates = mb.messages.dateReceived(), cands = [];
  for (var i = 0; i < nums.length; i++) {
    var t = dates[i].getTime();
    if (t <= floor || t >= ceil || (bound && t > bound.ms)) continue;
    cands.push({ i: i, id: nums[i], ms: t });
  }
  cands.sort(function (a, b) { return a.ms !== b.ms ? b.ms - a.ms : b.id - a.id; });
  if (!cands.length) return { rows: [], skippedWithoutMessageId: 0 };
  var skip = {};
  (inp.exclude || []).forEach(function (d) {
    var b = boxByDesc(acc, d);
    if (!b) return;
    var e = b.messages.messageId();
    for (var x = 0; x < e.length; x++) skip[e[x]] = true;
  });
  var bulk = null;
  if (nums.length <= BULK_MAX) {
    var br = mb.messages.messageId();
    if (br.length === nums.length) bulk = { rfc: br, subj: mb.messages.subject(), snd: mb.messages.sender(), rd: mb.messages.readStatus() };
  }
  var rows = [], skipped = 0, seen = {}, cut = null;
  for (var p = 0; p < cands.length; p++) {
    var c = cands[p];
    if (cut !== null && c.ms < cut) break;
    var rfc, subj, snd, rd, m = null;
    if (bulk) { rfc = bulk.rfc[c.i]; }
    else { m = mb.messages.byId(c.id); rfc = m.messageId(); }
    if (!rfc) { skipped++; continue; }
    if (skip[rfc] || seen[rfc]) continue;
    if (bound && c.ms === bound.ms && rfc >= bound.rfc) continue;
    if (bulk) { subj = bulk.subj[c.i]; snd = bulk.snd[c.i]; rd = bulk.rd[c.i]; }
    else { subj = m.subject(); snd = m.sender(); rd = m.readStatus(); }
    var s = clip(subj).toLowerCase(), f = clip(snd).toLowerCase(), okc = true;
    for (var k = 0; k < clauses.length; k++) if (!matchClause(clauses[k], s, f)) { okc = false; break; }
    if (!okc) continue;
    seen[rfc] = true;
    rows.push({ rfc: rfc, ms: c.ms, subject: clip(subj), sender: clip(snd), unread: !rd, id: c.id, box: inp.mailbox });
    if (cut === null && rows.length >= need) cut = c.ms;
  }
  rows.sort(function (a, b) { return a.ms !== b.ms ? b.ms - a.ms : (a.rfc < b.rfc ? 1 : (a.rfc > b.rfc ? -1 : 0)); });
  return { rows: rows.slice(0, need), skippedWithoutMessageId: skipped };
}
"#;

// Raw RFC 822 source of messages the caller already listed (box + numeric id from the listing; verified against the Message-ID).
const SOURCES: &str = r#"
function main(inp) {
  var acc = acct(inp.account), out = [];
  inp.items.forEach(function (it) {
    var mb = boxByDesc(acc, it.box), m = null;
    if (mb) {
      try { var c = mb.messages.byId(it.id); if (c.messageId() === it.rfc) m = c; } catch (e) { m = null; }
      if (!m) m = whoseMsg(mb, it.rfc);
    }
    if (!m) { out.push({ rfc: it.rfc, found: false }); return; }
    out.push({ rfc: it.rfc, found: true, source: m.source(), ms: m.dateReceived().getTime(), unread: !m.readStatus() });
  });
  return { items: out };
}
"#;

const MESSAGE: &str = r#"
function main(inp) {
  var acc = acct(inp.account);
  var loc = locate(acc, inp.rfc, inp.search);
  if (!loc) return { found: false };
  var m = loc.msg;
  var out = { found: true, box: loc.box, ms: m.dateReceived().getTime(), unread: !m.readStatus() };
  if (inp.source) out.source = m.source();
  return out;
}
"#;

// Move (or copy) one message to a mailbox and verify the result. `mode`: 'move' | 'copy'.
const MOVE: &str = r#"
function main(inp) {
  var acc = acct(inp.account);
  var loc = locate(acc, inp.rfc, inp.search);
  if (!loc) return { found: false };
  var dest = boxByDesc(acc, inp.to);
  if (!dest) fail('destination mailbox ' + inp.to.name + ' not found');
  if (sameDesc(loc.box, inp.to)) return { found: true, changed: false, from: loc.box };
  var src = boxByDesc(acc, loc.box);
  if (inp.mode === 'copy') Mail.duplicate(loc.msg, { to: dest }); else Mail.move(loc.msg, { to: dest });
  var inDest = waitFor(function () { return !!whoseMsg(dest, inp.rfc); }, 20, 500);
  var inSource = !!whoseMsg(src, inp.rfc);
  if (inp.mode !== 'copy') inSource = !waitFor(function () { return !whoseMsg(src, inp.rfc); }, 20, 500);
  return { found: true, changed: true, from: loc.box, inDestination: inDest, stillInSource: inSource };
}
"#;

// Mail's delete = move to the account's Trash. Refuses when Mail would delete permanently, and never deletes from Trash itself.
const TRASH: &str = r#"
function main(inp) {
  var acc = acct(inp.account);
  var loc = locate(acc, inp.rfc, inp.search);
  if (!loc) return { found: false };
  for (var i = 0; i < inp.trash.length; i++) if (sameDesc(loc.box, inp.trash[i])) return { found: true, changed: false, from: loc.box, inTrash: true };
  var s = acc.moveDeletedMessagesToTrash();
  if (s !== true) fail('this account is set to delete messages permanently instead of moving them to Trash; refusing to delete');
  Mail.delete(loc.msg);
  var boxes = [];
  inp.trash.forEach(function (d) { var b = boxByDesc(acc, d); if (b) boxes.push(b); });
  boxes.push(Mail.trashMailbox);
  var found = waitFor(function () { for (var k = 0; k < boxes.length; k++) { try { if (whoseMsg(boxes[k], inp.rfc)) return true; } catch (e) {} } return false; }, 20, 500);
  return { found: true, changed: true, from: loc.box, inTrash: found };
}
"#;

const MARK: &str = r#"
function main(inp) {
  var acc = acct(inp.account);
  var loc = locate(acc, inp.rfc, inp.search);
  if (!loc) return { found: false };
  loc.msg.readStatus = !!inp.read;
  var now = !!loc.msg.readStatus();
  return { found: true, box: loc.box, read: now };
}
"#;

const CREATE_MAILBOX: &str = r#"
function main(inp) {
  var acc = acct(inp.account);
  var l = boxesOf(acc);
  for (var i = 0; i < l.length; i++) if (l[i].name === inp.name && l[i].container === null) return { created: false, box: descOf(l[i]) };
  acc.mailboxes.push(Mail.Mailbox({ name: inp.name }));
  delete BOX_CACHE[acc.id()];
  var ok = waitFor(function () { delete BOX_CACHE[acc.id()]; var l2 = boxesOf(acc); for (var j = 0; j < l2.length; j++) if (l2[j].name === inp.name) return true; return false; }, 10, 500);
  if (!ok) fail('Mail did not create the mailbox ' + inp.name);
  return { created: true, box: { name: inp.name, container: null } };
}
"#;

// Compose: kind 'new' | 'reply' | 'forward'; send=false saves a draft (nothing is sent), send=true sends.
const COMPOSE: &str = r#"
function addrs(list) { var out = []; for (var i = 0; i < list.length; i++) out.push(clip(list[i].address()).toLowerCase()); return out; }
function setRecipients(out, inp) {
  var want = (inp.to || []).map(function (a) { return a.toLowerCase(); });
  if (inp.replaceTo && want.length) {
    var cur = out.toRecipients;
    for (var i = cur.length - 1; i >= 0; i--) {
      if (want.indexOf(clip(cur[i].address()).toLowerCase()) < 0) Mail.delete(cur[i]);
    }
  }
  var have = addrs(out.toRecipients);
  (inp.to || []).forEach(function (a) { if (have.indexOf(a.toLowerCase()) < 0) out.toRecipients.push(Mail.ToRecipient({ address: a })); });
  var haveCc = addrs(out.ccRecipients);
  (inp.cc || []).forEach(function (a) { if (haveCc.indexOf(a.toLowerCase()) < 0) out.ccRecipients.push(Mail.CcRecipient({ address: a })); });
  var haveBcc = addrs(out.bccRecipients);
  (inp.bcc || []).forEach(function (a) { if (haveBcc.indexOf(a.toLowerCase()) < 0) out.bccRecipients.push(Mail.BccRecipient({ address: a })); });
  var after = addrs(out.toRecipients);
  if (inp.replaceTo && want.length) {
    if (after.length !== want.length) fail('could not set the To recipients; nothing was saved or sent');
    want.forEach(function (a) { if (after.indexOf(a) < 0) fail('could not set the To recipients; nothing was saved or sent'); });
  } else {
    want.forEach(function (a) { if (after.indexOf(a) < 0) fail('could not add a To recipient; nothing was saved or sent'); });
  }
  (inp.cc || []).forEach(function (a) { if (addrs(out.ccRecipients).indexOf(a.toLowerCase()) < 0) fail('could not add a Cc recipient; nothing was saved or sent'); });
  (inp.bcc || []).forEach(function (a) { if (addrs(out.bccRecipients).indexOf(a.toLowerCase()) < 0) fail('could not add a Bcc recipient; nothing was saved or sent'); });
}
function addAttachments(out, paths) {
  if (!paths || !paths.length) return;
  var added = false;
  paths.forEach(function (p) {
    var att = Mail.Attachment({ fileName: Path(p) });
    try { out.content.attachments.push(att); added = true; }
    catch (e1) {
      try { out.attachments.push(Mail.Attachment({ fileName: Path(p) })); added = true; }
      catch (e2) { fail('Mail did not accept the attachment ' + p.split('/').pop() + ' (' + e2 + '); nothing was saved or sent'); }
    }
  });
}
function main(inp) {
  var acc = acct(inp.account);
  var out = null;
  if (inp.kind === 'new') {
    out = Mail.OutgoingMessage({ subject: inp.subject || '', content: inp.body || '', visible: false });
    Mail.outgoingMessages.push(out);
    if (inp.sender) out.sender = inp.sender;
  } else {
    var loc = locate(acc, inp.rfc, inp.search);
    if (!loc) return { found: false };
    if (inp.kind === 'reply') out = Mail.reply(loc.msg, { openingWindow: false, replyToAll: !!inp.replyAll });
    else out = Mail.forward(loc.msg, { openingWindow: false });
    var quoted = '';
    try { quoted = clip(out.content()); } catch (e) { quoted = ''; }
    var body = inp.body || '';
    out.content = body ? (quoted ? body + '\n\n' + quoted : body) : quoted;
    if (inp.subject) out.subject = inp.subject;
  }
  setRecipients(out, inp);
  addAttachments(out, inp.attachments);
  if (inp.send) {
    var sent = Mail.send(out);
    if (sent === false) fail('Mail refused to send the message');
    return { found: true, sent: true };
  }
  var drafts = boxByDesc(acc, inp.drafts);
  if (!drafts) fail('the Drafts mailbox ' + (inp.drafts && inp.drafts.name) + ' was not found; nothing was saved');
  var before = drafts.messages.id();
  try { out.save(); } catch (e1) { Mail.save(out); }
  var fresh = [];
  waitFor(function () {
    var now = drafts.messages.id();
    fresh = now.filter(function (x) { return before.indexOf(x) < 0; });
    return fresh.length > 0;
  }, 20, 500);
  if (fresh.length !== 1) return { found: true, sent: false, saved: fresh.length > 0, newDrafts: fresh.length };
  var dm = drafts.messages.byId(fresh[0]);
  return { found: true, sent: false, saved: true, newDrafts: 1, draftRfc: clip(dm.messageId()), draftBox: inp.drafts };
}
"#;

const DELETE_DRAFT: &str = r#"
function main(inp) {
  var acc = acct(inp.account);
  var drafts = boxByDesc(acc, inp.drafts);
  if (!drafts) fail('the Drafts mailbox ' + (inp.drafts && inp.drafts.name) + ' was not found');
  var m = whoseMsg(drafts, inp.rfc);
  if (!m) return { found: false };
  Mail.delete(m);
  var gone = waitFor(function () { return !whoseMsg(drafts, inp.rfc); }, 20, 500);
  return { found: true, deleted: gone };
}
"#;

// Messages of one mailbox (normally Sent) whose References / In-Reply-To name `root`, newer than `afterMs`. Dates are read for the whole
// mailbox (cheap); `all headers` only for the messages after `afterMs`.
const SENT_SCAN: &str = r#"
function main(inp) {
  var acc = acct(inp.account);
  var mb = boxByDesc(acc, inp.box);
  if (!mb) return { items: [] };
  var nums = mb.messages.id(), dates = mb.messages.dateReceived(), cands = [], out = [];
  for (var i = 0; i < nums.length; i++) { var t = dates[i].getTime(); if (t > inp.afterMs) cands.push({ id: nums[i], ms: t }); }
  for (var k = 0; k < cands.length; k++) {
    var h = clip(mb.messages.byId(cands[k].id).allHeaders()).replace(/\r?\n[ \t]+/g, ' ');
    var mid = /^message-id:\s*<?([^>\s]+)>?/im.exec(h);
    var rfc = mid ? mid[1] : '';
    var hit = rfc === inp.root;
    if (!hit) {
      var re = /^(references|in-reply-to):(.*)$/gim, mm;
      while ((mm = re.exec(h)) !== null) { if (mm[2].indexOf(inp.root) >= 0) { hit = true; break; } }
    }
    if (hit && rfc) out.push({ rfc: rfc, ms: cands[k].ms, id: cands[k].id });
  }
  return { items: out };
}
"#;

fn body_of(op: &str) -> Option<&'static str> {
    Some(match op {
        "accounts" => ACCOUNTS,
        "mailboxes" => MAILBOXES,
        "list" => LIST,
        "sources" => SOURCES,
        "message" => MESSAGE,
        "move" => MOVE,
        "trash" => TRASH,
        "mark" => MARK,
        "create_mailbox" => CREATE_MAILBOX,
        "compose" => COMPOSE,
        "delete_draft" => DELETE_DRAFT,
        "sent_scan" => SENT_SCAN,
        _ => return None,
    })
}

/// The complete script of one operation (prelude + operation + `run` wrapper).
pub fn full_script(op: &str) -> Option<String> {
    body_of(op).map(|b| format!("{PRELUDE}\n{b}\n{WRAPPER}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_operation_has_a_script() {
        for op in ops() {
            assert!(full_script(op).is_some(), "{op}");
        }
        assert!(full_script("nope").is_none());
    }

    /// Every embedded script must at least compile as JavaScript for Automation.
    #[cfg(target_os = "macos")]
    #[test]
    fn every_script_compiles_with_osacompile() {
        let dir = std::env::temp_dir().join(format!(
            "scout-applemail-osacompile-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        for op in ops() {
            let src = dir.join(format!("{op}.js"));
            let out = dir.join(format!("{op}.scpt"));
            std::fs::write(&src, full_script(op).unwrap()).unwrap();
            let r = std::process::Command::new("/usr/bin/osacompile")
                .args(["-l", "JavaScript", "-o"])
                .arg(&out)
                .arg(&src)
                .output()
                .expect("osacompile");
            assert!(
                r.status.success() && out.exists(),
                "{op}: osacompile failed: {}",
                String::from_utf8_lossy(&r.stderr)
            );
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
}
