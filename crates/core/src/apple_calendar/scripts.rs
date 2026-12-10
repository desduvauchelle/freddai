//! JavaScript for Automation scripts for the macOS Calendar app, embedded in the binary. Same protocol as the Mail scripts:
//! ONE JSON string in argv[0], ONE `{"ok":..,"data":..}` JSON document out. Nothing here ever calls `activate`/`show`, so
//! Calendar is not brought to the front. Dates cross the boundary as epoch milliseconds (the Rust side owns RFC 3339).
//!
//! Facts about Calendar's scripting dictionary (`sdef /System/Applications/Calendar.app`) that shape these scripts:
//! - Events live inside calendars (`calendar.events`); an event has `summary` (title), `description` (notes), `startDate`,
//!   `endDate`, `alldayEvent`, `location`, `url`, `uid`, `recurrence` (an RRULE string) and `attendees`.
//! - A calendar has `name`, `writable`, `description`, `color`. Its identifier property is declared but cannot be read
//!   through JXA (error -1700/-10000), so a calendar is addressed by name or by its position `#N` in `Application('Calendar').calendars`.
//! - Recurring events come back as the series master only (original start date, RRULE text): occurrences are NOT expanded.
//! - Date-range `whose` filters and bulk property reads cost about 4 to 9 ms per event in the calendar, so every scan is
//!   budgeted (`budget_ms`) and calendars that would not fit are reported as skipped instead of silently dropped.

#[cfg(test)]
pub const OPS: [&str; 3] = ["list_calendars", "list_events", "create_event"];

const PRELUDE: &str = r#"
var Cal = Application('Calendar');
function fail(m) { throw new Error(m); }
// Every calendar as {index, name, writable}.
function allCalendars() {
  var names = Cal.calendars.name(), w = Cal.calendars.writable(), out = [];
  for (var i = 0; i < names.length; i++) out.push({ index: i, name: names[i], writable: !!w[i] });
  return out;
}
// A calendar selector is a name (case-insensitive, must be unique) or '#N' (the position reported by list_calendars).
function resolveCalendar(sel, all) {
  if (/^#[0-9]+$/.test(sel)) {
    var n = parseInt(sel.slice(1), 10);
    if (n >= all.length) fail('there is no calendar ' + sel + '; call freddai_apple_calendar_list_calendars');
    return all[n];
  }
  var hits = [], lower = sel.toLowerCase();
  for (var i = 0; i < all.length; i++) if (all[i].name.toLowerCase() === lower) hits.push(all[i]);
  if (hits.length === 0) fail('no calendar has that name; call freddai_apple_calendar_list_calendars');
  if (hits.length > 1) fail(hits.length + ' calendars share that name; pass the id (#N) from freddai_apple_calendar_list_calendars');
  return hits[0];
}
function text(v, max) {
  if (v === null || v === undefined) return null;
  var s = String(v);
  return s.length > max ? s.slice(0, max) : s;
}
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

const LIST_CALENDARS: &str = r#"
function main(inp) {
  return { calendars: allCalendars() };
}
"#;

const LIST_EVENTS: &str = r#"
function main(inp) {
  var t0 = Date.now();
  var a = new Date(inp.start_ms), b = new Date(inp.end_ms);
  var query = inp.query ? String(inp.query).toLowerCase() : null;
  var all = allCalendars(), chosen = inp.calendar ? [resolveCalendar(inp.calendar, all)] : all;
  // Cheapest calendars first so that a tight budget still covers as many as possible.
  var cands = chosen.map(function (c) { return { cal: c, count: Cal.calendars[c.index].events.length }; });
  cands.sort(function (x, y) { return x.count - y.count; });
  var events = [], skipped = [], scanned = 0;
  for (var k = 0; k < cands.length; k++) {
    var c = cands[k];
    if (Date.now() - t0 + c.count * inp.ms_per_event > inp.budget_ms) {
      skipped.push({ calendar: c.cal.name, id: '#' + c.cal.index, events_in_calendar: c.count });
      continue;
    }
    scanned++;
    // Events that overlap the window. A specifier per event is much cheaper than bulk property reads on the filtered set.
    var list = Cal.calendars[c.cal.index].events.whose({ _and: [{ startDate: { '<': b } }, { endDate: { '>': a } }] })();
    for (var j = 0; j < list.length; j++) {
      var e = list[j];
      var title = e.summary();
      if (query && String(title === null ? '' : title).toLowerCase().indexOf(query) < 0) continue;
      var attendees = [], at = e.attendees, an = at.length;
      if (an > 0) {
        var dn = at.displayName(), em = at.email(), st = at.participationStatus();
        for (var q = 0; q < an; q++) attendees.push({ name: dn[q] === null ? null : String(dn[q]), email: em[q] === null ? null : String(em[q]), status: String(st[q]) });
      }
      var rec = e.recurrence();
      events.push({
        uid: String(e.uid()), calendar: c.cal.name, calendar_id: '#' + c.cal.index,
        title: title === null ? '' : String(title),
        start_ms: e.startDate().getTime(), end_ms: e.endDate().getTime(), all_day: !!e.alldayEvent(),
        location: text(e.location(), 500), notes: text(e.description(), inp.notes_max + 1), url: text(e.url(), 2000),
        recurrence: rec ? String(rec) : null, attendees: attendees
      });
    }
  }
  return { events: events, scanned_calendars: scanned, skipped_calendars: skipped, ms: Date.now() - t0 };
}
"#;

const CREATE_EVENT: &str = r#"
function main(inp) {
  var all = allCalendars(), target;
  if (inp.calendar) target = resolveCalendar(inp.calendar, all);
  else {
    var writable = all.filter(function (c) { return c.writable; });
    if (writable.length !== 1) fail('calendar is required: ' + writable.length + ' writable calendars exist; pass one from freddai_apple_calendar_list_calendars');
    target = writable[0];
  }
  if (!target.writable) fail('that calendar is read-only; pick a writable one from freddai_apple_calendar_list_calendars');
  var props = { summary: inp.title, startDate: new Date(inp.start_ms), endDate: new Date(inp.end_ms) };
  if (inp.all_day) props.alldayEvent = true;
  if (inp.location) props.location = inp.location;
  if (inp.notes) props.description = inp.notes;
  var ev = Cal.Event(props);
  Cal.calendars[target.index].events.push(ev);
  var uid = null;
  try { uid = String(ev.uid()); } catch (err) { uid = null; }
  return { uid: uid, calendar: target.name, calendar_id: '#' + target.index };
}
"#;

fn body_of(op: &str) -> Option<&'static str> {
    Some(match op {
        "list_calendars" => LIST_CALENDARS,
        "list_events" => LIST_EVENTS,
        "create_event" => CREATE_EVENT,
        _ => return None,
    })
}

pub fn full_script(op: &str) -> Option<String> {
    body_of(op).map(|b| format!("{PRELUDE}\n{b}\n{WRAPPER}"))
}
