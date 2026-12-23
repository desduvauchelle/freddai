//! Platform-independent loopback preview URL validation.
pub fn parse_localhost_url(url: &str) -> Result<(u16, String), &'static str> {
    const INVALID: &str = "preview_invalid_url";
    let url = url.trim();
    if url.bytes().any(|b| b < 0x21 || b == 0x7f) {
        return Err(INVALID);
    }
    let parsed = reqwest::Url::parse(url).map_err(|_| INVALID)?;
    if !matches!(parsed.scheme(), "http" | "https")
        || !parsed.username().is_empty()
        || parsed.password().is_some()
    {
        return Err(INVALID);
    }
    if !matches!(parsed.host_str(), Some("localhost" | "127.0.0.1")) {
        return Err(INVALID);
    }
    let port = parsed.port().filter(|p| *p != 0).ok_or(INVALID)?;
    let mut path = parsed.path().to_owned();
    if let Some(q) = parsed.query() {
        path.push('?');
        path.push_str(q);
    }
    Ok((port, path))
}

/// Validates a URL the phone asks the Mac to open in its default browser. Only loopback hosts the
/// companion may preview are accepted (`localhost`, `127.0.0.1`, `[::1]`, `0.0.0.0`), over http/https,
/// with an explicit non-zero port and no credentials. Returns the port and the URL exactly as given
/// (trimmed): the host spelling, path, query and fragment are never rewritten.
pub fn parse_external_open_url(url: &str) -> Result<(u16, String), &'static str> {
    const INVALID: &str = "external_open_invalid_url";
    let url = url.trim();
    if url.is_empty() || url.len() > 4096 || url.bytes().any(|b| b < 0x21 || b == 0x7f) {
        return Err(INVALID);
    }
    let parsed = reqwest::Url::parse(url).map_err(|_| INVALID)?;
    if !matches!(parsed.scheme(), "http" | "https")
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || !matches!(
            parsed.host_str(),
            Some("localhost" | "127.0.0.1" | "[::1]" | "0.0.0.0")
        )
    {
        return Err(INVALID);
    }
    let port = parsed.port().filter(|p| *p != 0).ok_or(INVALID)?;
    Ok((port, url.to_owned()))
}

#[cfg(test)]
mod external_open_tests {
    use super::parse_external_open_url as parse;

    #[test]
    fn keeps_the_url_exactly_as_given() {
        for url in [
            "http://localhost:3000",
            "http://localhost:3000/a/b?x=1&y=%20#frag",
            "https://127.0.0.1:5173/#/route",
            "http://[::1]:8080/p?q#h",
            "http://0.0.0.0:4000/",
        ] {
            assert_eq!(parse(url).map(|(_, u)| u), Ok(url.to_string()), "{url}");
        }
        assert_eq!(
            parse("  http://localhost:3000/x ").unwrap(),
            (3000, "http://localhost:3000/x".into())
        );
    }

    #[test]
    fn rejects_everything_else() {
        for url in [
            "",
            "ftp://localhost:3000",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "http://user@localhost:3000",
            "http://user:pw@localhost:3000",
            "http://example.com:3000",
            "http://localhost.evil.com:3000",
            "http://localhost",
            "http://localhost:0",
            "http://localhost:3000/a b",
            "http://192.168.1.5:3000",
            "not a url",
        ] {
            assert_eq!(parse(url), Err("external_open_invalid_url"), "{url}");
        }
    }
}
