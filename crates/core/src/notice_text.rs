//! Plain-text conversion of agent markdown for OS notifications (which cannot render markdown).
//! Mirrors packages/app/src/desktop/notifications/notificationText.ts.

fn is_rule(l: &str) -> bool {
    let t: String = l.chars().filter(|c| !c.is_whitespace()).collect();
    t.len() >= 3
        && ["-", "*", "_"]
            .iter()
            .any(|m| t.chars().all(|c| m.starts_with(c)))
}

fn bullet_text(l: &str) -> Option<&str> {
    let t = l.trim_start();
    if let Some(r) = t
        .strip_prefix("- ")
        .or_else(|| t.strip_prefix("* "))
        .or_else(|| t.strip_prefix("+ "))
    {
        return Some(r);
    }
    let d = t.trim_start_matches(|c: char| c.is_ascii_digit());
    if d.len() < t.len() {
        if let Some(r) = d.strip_prefix(". ").or_else(|| d.strip_prefix(") ")) {
            return Some(r);
        }
    }
    None
}

/// Removes `open..close` wrappers keeping inner text; `keep_inner` drops the target for links.
fn strip_inline(s: &str) -> String {
    let mut out = String::new();
    let c: Vec<char> = s.chars().collect();
    let mut i = 0;
    while i < c.len() {
        // image: ![alt](url) -> dropped; link: [text](url) -> text
        let img = c[i] == '!' && c.get(i + 1) == Some(&'[');
        if c[i] == '[' || img {
            let st = if img { i + 2 } else { i + 1 };
            if let Some(cl) = (st..c.len()).find(|&k| c[k] == ']') {
                if c.get(cl + 1) == Some(&'(') {
                    if let Some(pe) = (cl + 2..c.len()).find(|&k| c[k] == ')') {
                        if !img {
                            out.extend(&c[st..cl]);
                        }
                        i = pe + 1;
                        continue;
                    }
                }
            }
        }
        match c[i] {
            '*' | '`' | '~' => {}
            '_' if c.get(i + 1) == Some(&'_') => {}
            _ => out.push(c[i]),
        }
        i += 1;
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn plain_lines(lines: &[&str]) -> String {
    let mut out: Vec<String> = Vec::new();
    let mut fence = false;
    for raw in lines {
        let t = raw.trim_start();
        if t.starts_with("```") || t.starts_with("~~~") {
            fence = !fence;
            continue;
        }
        if fence || is_rule(raw) {
            continue;
        }
        let mut l = t.trim_start_matches('>').trim_start();
        let hashes = l.chars().take_while(|&c| c == '#').count();
        if (1..=6).contains(&hashes) && l[hashes..].starts_with(' ') {
            l = l[hashes..].trim_start();
        }
        let line = match bullet_text(l) {
            Some(b) => {
                let s = strip_inline(b);
                if s.is_empty() {
                    continue;
                }
                format!("• {s}")
            }
            None => strip_inline(l),
        };
        if !line.is_empty() {
            out.push(line);
        }
    }
    out.join("\n")
}

fn tldr_rest(l: &str) -> Option<String> {
    let t = l
        .trim()
        .trim_start_matches('#')
        .trim()
        .trim_start_matches(['*', '_'])
        .trim();
    let up = t.to_ascii_uppercase();
    let rest = up
        .strip_prefix("TLDR")
        .or_else(|| up.strip_prefix("TL;DR"))?;
    let n = t.len() - rest.len();
    Some(t[n..].trim_start_matches(['*', '_', ':', ' ']).to_string())
}

fn truncate(s: String, max: usize) -> String {
    if s.chars().count() <= max {
        return s;
    }
    let cut: String = s.chars().take(max - 1).collect();
    let at = cut
        .rfind([' ', '\n'])
        .filter(|&p| p > max / 2)
        .unwrap_or(cut.len());
    format!(
        "{}…",
        cut[..at].trim_end_matches(|c: char| c.is_whitespace() || ",;:.-–—".contains(c))
    )
}

pub fn notification_body(md: &str, max: usize) -> String {
    let all: Vec<&str> = md.lines().collect();
    let mut status: Option<String> = None;
    let mut end = all.len();
    for i in (0..all.len()).rev() {
        let t = all[i].trim().trim_matches(['*', '_']).trim();
        if t.len() > 7 && t[..7].eq_ignore_ascii_case("STATUS:") {
            let v = t[7..].trim().trim_matches(['*', '_']).trim().to_string();
            status = Some(match v.to_ascii_uppercase().as_str() {
                "DONE" => "Done".into(),
                "BLOCKED" => "Blocked".into(),
                "NEEDS YOUR CHECK" => "Needs your check".into(),
                "DECISION NEEDED" => "Decision needed".into(),
                "RESEARCH ONLY" => "Research only".into(),
                _ => {
                    let l = v.to_lowercase();
                    let mut c = l.chars();
                    c.next()
                        .map(|f| f.to_uppercase().collect::<String>() + c.as_str())
                        .unwrap_or_default()
                }
            });
            end = i;
            while end > 0 && (all[end - 1].trim().is_empty() || is_rule(all[end - 1])) {
                end -= 1;
            }
            break;
        }
    }
    let lines = &all[..end];
    let mut sel: Vec<&str> = Vec::new();
    let mut from_tldr = false;
    if let Some(t) = lines.iter().position(|l| tldr_rest(l).is_some()) {
        from_tldr = true;
        let first = tldr_rest(lines[t]).unwrap();
        let mut owned_first = first;
        let mut has = !owned_first.is_empty();
        let mut i = t + 1;
        let mut tail: Vec<&str> = Vec::new();
        while i < lines.len() {
            let l = lines[i];
            let tt = l.trim();
            let bold_only =
                tt.len() > 4 && (tt.starts_with("**") && tt.ends_with("**") || tt.ends_with("**:"));
            if has && (tt.starts_with('#') || bold_only || is_rule(l)) {
                break;
            }
            if tt.is_empty() && has {
                let next = lines[i + 1..].iter().find(|x| !x.trim().is_empty());
                if next.map_or(true, |n| bullet_text(n).is_none()) {
                    break;
                }
            }
            if !tt.is_empty() {
                has = true;
            }
            tail.push(l);
            i += 1;
        }
        let mut body = plain_lines(&[owned_first.as_str()]);
        let rest = plain_lines(&tail);
        if !rest.is_empty() {
            if !body.is_empty() {
                body.push('\n');
            }
            body.push_str(&rest);
        }
        owned_first.clear();
        if !body.is_empty() {
            return finish(body, status, max);
        }
    }
    if !from_tldr || sel.is_empty() {
        sel = lines.to_vec();
    }
    finish(plain_lines(&sel), status, max)
}

fn finish(body: String, status: Option<String>, max: usize) -> String {
    let body = truncate(body, max);
    match status {
        Some(s) if body.is_empty() => s,
        Some(s) => format!("{s} · {body}"),
        None => body,
    }
}

#[cfg(test)]
mod tests {
    use super::notification_body as nb;
    #[test]
    fn tldr_card_and_markdown_become_plain_text() {
        let md = "**TLDR**\n- Fixed the **crash** on [launch](http://x)\n- Added `retry`\n\nDetails.\n\n---\n**STATUS: DONE**\n\n**ASK**\n- x";
        assert_eq!(
            nb(md, 200),
            "Done · • Fixed the crash on launch\n• Added retry"
        );
    }
    #[test]
    fn plain_text_and_truncation() {
        assert_eq!(nb("Just text.", 200), "Just text.");
        let s = nb(&"word ".repeat(100), 50);
        assert!(s.chars().count() <= 50 && s.ends_with('…'));
    }
    #[test]
    fn inline_tldr_and_fences() {
        assert_eq!(nb("TLDR: all good\n\nmore", 200), "all good");
        assert_eq!(nb("```\ncode\n```\nHello", 200), "Hello");
    }
}
