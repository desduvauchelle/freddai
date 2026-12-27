//! Test-only check for the owner's complaint that Master Chief says his request back to him. The replies in
//! `tests/fixtures/chief_replies.json` follow real ones: most opened with an allowed launch word and echoed right after it.
//! It checks replies and the examples inside the prompts; it does not run a model.
use std::collections::HashSet;

/// Everything a reply may say after acting. Longest first, so "i've launched a thread" is not read as something else.
const ACTED: [&str; 12] = ["okay, i've launched a thread", "okay, i've updated it", "i've launched a thread", "launched", "underway", "started", "running", "queued", "on it", "sent", "done", "okay, i"];
const STOP: &str = "the a an and or to of in on for is are was be it this that i you your my me we with as at by from not do does did can will just so then there here have has had but if what which";

/// Lowercase text without spoken tags and thread links (a link title may name the work).
fn plain(reply: &str) -> String {
    let mut out = String::new();
    let text = reply.replace("<spoken>", "").replace("</spoken>", " ").replace('’', "'");
    let mut rest = text.as_str();
    while let Some(open) = rest.find('[') {
        let Some(end) = rest[open..].find("](").and_then(|c| rest[open + c..].find(')').map(|e| open + c + e + 1)) else { break };
        out.push_str(&rest[..open]);
        rest = &rest[end..];
    }
    out.push_str(rest);
    out.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase()
}
fn words(text: &str) -> Vec<String> {
    let stop: HashSet<&str> = STOP.split(' ').collect();
    text.to_lowercase()
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| w.len() > 2 && !stop.contains(w))
        // "changed" and "change", "threads" and "thread" are the same word here.
        .map(|w| w.trim_end_matches("ing").trim_end_matches('d').trim_end_matches('s').trim_end_matches('e').to_owned())
        .collect()
}
/// Why `reply` breaks the reply rules for `request`, or `None`. `new_fact` is text the user could not know yet (a blocker, a
/// decision, "Not live yet."): only the author of a case can tell that, so it is given, never guessed.
pub(crate) fn echo(request: &str, reply: &str, new_fact: Option<&str>) -> Option<&'static str> {
    let mut text = plain(reply);
    if let Some(fact) = new_fact {
        text = text.replace(&plain(fact), "");
    }
    if ["you asked", "you want", "understood, so", "got it, you want"].iter().any(|o| text.starts_with(o)) {
        return Some("opens with the request");
    }
    if let Some(rest) = ACTED.iter().find_map(|w| text.strip_prefix(w)) {
        if rest.contains(char::is_alphanumeric) {
            return Some("recap after acting");
        }
        return None;
    }
    let asked: HashSet<String> = words(request).into_iter().collect();
    let first = words(text.split(['.', '!', '?', ':']).next().unwrap_or(""));
    let shared = first.iter().filter(|w| asked.contains(*w)).count();
    (shared >= 3 && shared * 2 >= first.len()).then_some("first sentence repeats the request")
}

#[test]
fn fixture_replies_are_judged_correctly() {
    let cases: Vec<serde_json::Value> = serde_json::from_str(include_str!("../tests/fixtures/chief_replies.json")).unwrap();
    for c in &cases {
        let found = echo(c["request"].as_str().unwrap(), c["reply"].as_str().unwrap(), c["new_fact"].as_str());
        assert_eq!(found.is_some(), c["echo"].as_bool().unwrap(), "{}: {found:?}", c["name"]);
    }
}
#[test]
fn every_chief_prompt_carries_the_reply_rules_and_its_own_examples_obey_them() {
    let rules = crate::commander::reply_rules!();
    let voice = include_str!("../../../packages/app/src/conversation/voiceCallMarkup.ts");
    for (text, close) in [(rules, '"'), (voice, '”')] {
        let examples = |label: &str| -> Vec<String> { text.split(label).skip(1).map(|t| t.split(close).next().unwrap().to_owned()).collect() };
        let open = if close == '"' { '"' } else { '“' };
        let (bad, good) = (examples(&format!("Bad: {open}")), examples(&format!("Good: {open}")));
        assert_eq!((bad.len(), good.len()), (2, 2));
        assert!(bad.iter().all(|b| echo("", b, None) == Some("recap after acting")), "{bad:?}");
        assert!(good.iter().all(|g| echo("", g, None).is_none()), "{good:?}");
    }
    for (name, text) in [
        ("ROLE", crate::commander::ROLE.to_owned()),
        ("ROLE_MANAGER", crate::commander::role_manager("Demo")),
        ("STANDING_POLICY", crate::commander_profile::STANDING_POLICY.to_owned()),
    ] {
        assert_eq!(text.matches(rules).count(), 1, "{name}");
    }
    // Lines that used to invite the recap.
    let all = [crate::commander::ROLE, &crate::commander::role_manager("Demo"), crate::commander::PLAIN_CHAT_INSTRUCTION, voice].join("\n");
    for gone in ["say what you chose", "Say what you proposed", "Confirm the actual saved time", "one or two short plain-language sentences", "Skip canned acknowledgements"] {
        assert!(!all.contains(gone), "{gone}");
    }
    for needle in ["Never repeat, quote or paraphrase what the user just said or asked", "After you act on any request, the whole reply is one short word or line", "compare your draft with what the user just said"] {
        assert!(voice.contains(needle), "voice wrapper: {needle}");
    }
    // The hints the model reads at the moment it launches.
    for (specs, tool) in [(crate::commander::tool_specs(), "freddai_send_message"), (crate::mcp::tools(), "freddai_start_task")] {
        let spec = specs.into_iter().find(|t| t["name"] == tool).unwrap();
        assert!(spec["description"].as_str().unwrap().contains("reply with only one short line"), "{tool}");
    }
}
