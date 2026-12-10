//! Follow ordinary HTML unsubscribe links and forms using only the receiving mailbox identity.
use dom_query::Document;
use reqwest::{blocking::Client, Url};
use std::io::Read;
use std::net::{IpAddr, ToSocketAddrs};
use std::time::Duration;

pub(super) fn footer(html: &str, scheme: &str) -> Option<String> {
    Document::from(html).select("a[href]").iter().find_map(|a| {
        let text = a.text().trim().to_lowercase();
        let href = a.attr("href")?.to_string();
        (text.contains("unsubscribe") && href.starts_with(scheme)).then_some(href)
    })
}

#[derive(Debug)]
struct Visit {
    url: Url,
    form: Option<Vec<(String, String)>>,
}

fn next(html: &str, url: &Url, email: &str) -> Result<Option<Visit>, String> {
    let doc = Document::from(html);
    doc.select("script, style, template, noscript, [hidden], [aria-hidden=true]")
        .remove();
    let text = doc.select("body").text().to_lowercase();
    if [
        "you have been unsubscribed",
        "you've been unsubscribed",
        "successfully unsubscribed",
        "you are now unsubscribed",
        "you are already unsubscribed",
    ]
    .iter()
    .any(|s| text.contains(s))
    {
        return Ok(None);
    }
    let mut choices = vec![];
    for form in doc.select("form").iter() {
        if form
            .select(
                "select, textarea, input[type=checkbox], input[type=radio], input[type=password]",
            )
            .exists()
        {
            continue;
        }
        for button in form
            .select("button:not([disabled]):not([type=button]):not([type=reset]), input[type=submit]:not([disabled])")
            .iter()
        {
            let label = if button.is("input") { button.attr_or("value", "") } else { button.text() }
                .trim()
                .to_lowercase();
            if !matches!(
                label.as_str(),
                "unsubscribe"
                    | "confirm unsubscribe"
                    | "confirm unsubscription"
                    | "unsubscribe me"
                    | "confirm unsubscribe request"
            ) {
                continue;
            }
            let mut fields = vec![];
            let mut understood = true;
            for input in form.select("input[name]:not([disabled])").iter() {
                let name = input.attr_or("name", "").to_string();
                let val = match input.attr_or("type", "text").to_lowercase().as_str() {
                    "hidden" => input.attr_or("value", "").to_string(),
                    "email" => email.to_owned(),
                    "text" if name.to_lowercase().contains("email") => email.to_owned(),
                    "submit" => continue,
                    _ => {
                        understood = false;
                        break;
                    }
                };
                fields.push((name, val));
            }
            if !understood {
                continue;
            }
            if let Some(name) = button.attr("name") {
                fields.push((name.to_string(), button.attr_or("value", "").to_string()));
            }
            let action = button
                .attr("formaction")
                .unwrap_or_else(|| form.attr_or("action", ""));
            let mut dest = url
                .join(&action)
                .map_err(|_| "Invalid unsubscribe form action")?;
            if dest.origin() != url.origin() {
                continue;
            }
            let method = button
                .attr("formmethod")
                .unwrap_or_else(|| form.attr_or("method", "get"));
            let post = match method.to_lowercase().as_str() {
                "post" => Some(fields),
                "get" => {
                    dest.query_pairs_mut().extend_pairs(fields);
                    None
                }
                _ => continue,
            };
            choices.push(Visit {
                url: dest,
                form: post,
            });
        }
    }
    if choices.is_empty() {
        for a in doc.select("a[href]").iter() {
            if matches!(
                a.text().trim().to_lowercase().as_str(),
                "confirm unsubscribe" | "unsubscribe" | "unsubscribe me"
            ) {
                if let Ok(dest) = url.join(&a.attr_or("href", "")) {
                    if dest.origin() == url.origin() && dest != *url {
                        choices.push(Visit {
                            url: dest,
                            form: None,
                        });
                    }
                }
            }
        }
    }
    if choices.len() == 1 {
        Ok(choices.pop())
    } else {
        Err(
            "Page did not confirm unsubscribe or offer a single supported unsubscribe action"
                .into(),
        )
    }
}

fn public_client(url: &Url) -> Result<Client, String> {
    let host = url.domain().ok_or("Expected public unsubscribe domain")?;
    if url.scheme() != "https"
        || url.port_or_known_default() != Some(443)
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err("Expected public HTTPS unsubscribe URL".into());
    }
    let addrs: Vec<_> = (host, 443)
        .to_socket_addrs()
        .map_err(|_| "Cannot resolve unsubscribe domain")?
        .collect();
    if addrs.is_empty()
        || addrs.iter().any(|a| match a.ip() {
            IpAddr::V4(ip) => {
                ip.is_private()
                    || ip.is_loopback()
                    || ip.is_link_local()
                    || ip.is_multicast()
                    || ip.octets()[0] == 0
                    || ip.octets()[0] >= 240
                    || ip.octets()[0] == 100 && (64..128).contains(&ip.octets()[1])
            }
            IpAddr::V6(ip) => ip.segments()[0] & 0xe000 != 0x2000,
        })
    {
        return Err("Non-public unsubscribe destination".into());
    }
    Client::builder()
        .no_proxy()
        .resolve_to_addrs(host, &addrs)
        .timeout(Duration::from_secs(15))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "Cannot open unsubscribe page".into())
}

pub(super) fn follow(raw: String, email: String, one_click: bool) -> Result<u16, String> {
    crate::google::off_runtime(move || {
        let mut visit = Visit {
            url: Url::parse(&raw).map_err(|_| "Invalid unsubscribe URL")?,
            form: one_click.then(|| vec![("List-Unsubscribe".into(), "One-Click".into())]),
        };
        for hop in 0..8 {
            let client = public_client(&visit.url)?;
            let request = match &visit.form {
                Some(f) => client.post(visit.url.clone()).form(f),
                None => client.get(visit.url.clone()),
            };
            let response = request
                .send()
                .map_err(|_| "Unsubscribe page request failed")?;
            if response.status().is_redirection() {
                let dest = response
                    .headers()
                    .get("location")
                    .and_then(|h| h.to_str().ok())
                    .and_then(|l| visit.url.join(l).ok())
                    .ok_or("Invalid unsubscribe redirect")?;
                if matches!(response.status().as_u16(), 307 | 308)
                    && visit.form.is_some()
                    && dest.origin() != visit.url.origin()
                {
                    return Err("Cross-site form redirect".into());
                }
                if !matches!(response.status().as_u16(), 307 | 308) {
                    visit.form = None;
                }
                visit.url = dest;
                continue;
            }
            if !response.status().is_success() {
                return Err(format!(
                    "Unsubscribe page returned HTTP {}",
                    response.status()
                ));
            }
            let status = response.status().as_u16();
            let mut page = String::new();
            response
                .take(2_000_001)
                .read_to_string(&mut page)
                .map_err(|_| "Cannot read unsubscribe page")?;
            if page.len() > 2_000_000 {
                return Err("Unsubscribe page too large".into());
            }
            if hop == 0 && one_click && page.trim().is_empty() {
                return Ok(status);
            }
            match next(&page, &visit.url, &email)? {
                Some(n) => visit = n,
                None => return Ok(status),
            }
        }
        Err("Unsubscribe flow exceeded the navigation limit".into())
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn email_form_then_confirmation() {
        let url = Url::parse("https://newsletter.example/leave").unwrap();
        let v = next("<form action='/done' method='post'><input name='email' type='email'><button>Unsubscribe</button></form>", &url, "reader@example.org").unwrap().unwrap();
        assert_eq!(v.url.path(), "/done");
        assert_eq!(
            v.form.unwrap(),
            vec![("email".into(), "reader@example.org".into())]
        );
        assert!(next(
            "<h1>You have been unsubscribed</h1>",
            &url,
            "reader@example.org"
        )
        .unwrap()
        .is_none());
        assert!(next(
            "<h1>Communication preferences</h1>",
            &url,
            "reader@example.org"
        )
        .is_err());
    }
}
