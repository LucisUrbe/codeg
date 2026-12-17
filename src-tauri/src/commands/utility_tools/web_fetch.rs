//! Safe web-page fetch + readable HTML-to-Markdown extraction for `web_fetch`.
//!
//! SSRF protection:
//!   * only `http` / `https` URLs;
//!   * reject `localhost`, `.localhost` names and loopback / private /
//!     link-local / unspecified / multicast IP literals (v4 and v6);
//!   * resolve hostnames and reject any address that lands in a blocked range;
//!   * follow redirects manually and re-validate every target.

use std::net::{IpAddr, Ipv4Addr};
use std::time::Duration;

use reqwest::header::{ACCEPT, CONTENT_TYPE, USER_AGENT};
use reqwest::redirect::Policy;
use url::{Host, Url};

use crate::acp::utility_tools::{
    WebFetchOutcome, DEFAULT_FETCH_MAX_CHARS, MAX_FETCH_MAX_CHARS,
};

pub const MAX_FETCH_RESPONSE_BYTES: usize = 4 * 1024 * 1024;
const MAX_REDIRECTS: usize = 5;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(25);

fn user_agent() -> String {
    concat!("codeg/", env!("CARGO_PKG_VERSION")).to_string()
}

pub fn effective_max_chars(max_chars: Option<u32>) -> usize {
    max_chars
        .map(|n| n as usize)
        .unwrap_or(DEFAULT_FETCH_MAX_CHARS)
        .clamp(1, MAX_FETCH_MAX_CHARS)
}

/// Whether `ip` is a loopback, private, link-local, unspecified, multicast,
/// broadcast or otherwise non-public address.
pub fn is_blocked_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_blocked_ipv4(v4),
        IpAddr::V6(v6) => {
            if let Some(mapped) = v6.to_ipv4_mapped() {
                return is_blocked_ipv4(mapped);
            }
            if let Some(mapped) = v6.to_ipv4() {
                return is_blocked_ipv4(mapped);
            }
            let seg = v6.segments();
            let unspecified = seg == [0, 0, 0, 0, 0, 0, 0, 0];
            let loopback = seg == [0, 0, 0, 0, 0, 0, 0, 1];
            let unique_local = (seg[0] & 0xfe00) == 0xfc00;
            let link_local = (seg[0] & 0xffc0) == 0xfe80;
            let multicast = (seg[0] & 0xff00) == 0xff00;
            let site_local = (seg[0] & 0xffc0) == 0xfec0;
            unspecified || loopback || unique_local || link_local || multicast || site_local
        }
    }
}

fn is_blocked_ipv4(ip: Ipv4Addr) -> bool {
    let o = ip.octets();
    ip.is_loopback()
        || ip.is_private()
        || ip.is_link_local()
        || ip.is_unspecified()
        || ip.is_broadcast()
        || ip.is_multicast()
        || o[0] == 0
        || (o[0] == 100 && (o[1] & 0xc0) == 64) // 100.64.0.0/10 CGNAT
        || (o[0] == 192 && o[1] == 0 && o[2] == 0) // 192.0.0.0/24
        || (o[0] == 198 && (o[1] & 0xfe) == 18) // 198.18.0.0/15 benchmark
        || o[0] >= 240 // 240.0.0.0/4 reserved
}

/// Validate URL scheme + host syntax synchronously. Rejects non-http(s)
/// schemes, missing hosts, `localhost` names and blocked IP literals.
pub fn check_url_syntax(raw: &str) -> Result<Url, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("URL must not be empty".to_string());
    }
    let url = Url::parse(trimmed).map_err(|e| format!("invalid URL: {e}"))?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err(format!(
            "unsupported URL scheme '{}': only http and https are allowed",
            url.scheme()
        ));
    }
    match url.host() {
        None => return Err("URL has no host".to_string()),
        Some(Host::Ipv4(ip)) => {
            if is_blocked_ipv4(ip) {
                return Err(format!(
                    "refusing to fetch private, loopback or link-local address {ip}"
                ));
            }
        }
        Some(Host::Ipv6(ip)) => {
            if is_blocked_ip(IpAddr::V6(ip)) {
                return Err(format!(
                    "refusing to fetch private, loopback or link-local address {ip}"
                ));
            }
        }
        Some(Host::Domain(domain)) => {
            let host = domain.trim_end_matches('.').to_ascii_lowercase();
            if host == "localhost"
                || host.ends_with(".localhost")
                || host == "localhost.localdomain"
                || host.is_empty()
            {
                return Err(format!("refusing to fetch localhost host '{domain}'"));
            }
        }
    }
    Ok(url)
}

async fn resolve_and_check(url: &Url) -> Result<(), String> {
    match url.host() {
        Some(Host::Ipv4(_)) | Some(Host::Ipv6(_)) => {
            // Already checked by `check_url_syntax`, but keep the invariant
            // local if this is ever called directly.
            if let Some(host) = url.host() {
                match host {
                    Host::Ipv4(ip) if is_blocked_ipv4(ip) => {
                        return Err(format!("refusing to fetch blocked address {ip}"));
                    }
                    Host::Ipv6(ip) if is_blocked_ip(IpAddr::V6(ip)) => {
                        return Err(format!("refusing to fetch blocked address {ip}"));
                    }
                    _ => {}
                }
            }
            Ok(())
        }
        Some(Host::Domain(domain)) => {
            let host = domain.trim_end_matches('.').to_string();
            let port = url.port_or_known_default().unwrap_or(80);
            let lookup = tokio::time::timeout(
                Duration::from_secs(5),
                tokio::net::lookup_host((host.as_str(), port)),
            )
            .await
            .map_err(|_| format!("DNS lookup timed out for '{host}'"))?
            .map_err(|e| format!("could not resolve host '{host}': {e}"))?;
            let mut any = false;
            for addr in lookup {
                any = true;
                if is_blocked_ip(addr.ip()) {
                    return Err(format!(
                        "refusing to fetch '{host}': it resolves to private, loopback or \
                         link-local address {}",
                        addr.ip()
                    ));
                }
            }
            if !any {
                return Err(format!("host '{host}' did not resolve to any address"));
            }
            Ok(())
        }
        None => Err("URL has no host".to_string()),
    }
}

fn fetch_client() -> Result<reqwest::Client, String> {
    // Built per call so runtime proxy changes are sampled.
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .timeout(REQUEST_TIMEOUT)
        .redirect(Policy::none())
        .user_agent(user_agent())
        .build()
        .map_err(|e| format!("could not initialize HTTP client: {e}"))
}

async fn read_bounded_body(mut response: reqwest::Response) -> Result<Vec<u8>, String> {
    if let Some(len) = response.content_length() {
        if len > MAX_FETCH_RESPONSE_BYTES as u64 {
            return Err(format!(
                "page is too large ({} bytes; limit {} bytes)",
                len, MAX_FETCH_RESPONSE_BYTES
            ));
        }
    }
    let mut out = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|e| format!("failed reading response body: {e}"))?
    {
        if out.len() + chunk.len() > MAX_FETCH_RESPONSE_BYTES {
            return Err(format!(
                "page exceeded the {} byte response limit",
                MAX_FETCH_RESPONSE_BYTES
            ));
        }
        out.extend_from_slice(&chunk);
    }
    Ok(out)
}

/// Fetch `raw_url` and convert its content to bounded readable text.
pub async fn fetch_page(raw_url: &str, max_chars: usize) -> WebFetchOutcome {
    let max_chars = max_chars.clamp(1, MAX_FETCH_MAX_CHARS);
    let mut url = match check_url_syntax(raw_url) {
        Ok(url) => url,
        Err(note) => return WebFetchOutcome::error(Some(raw_url.to_string()), note),
    };
    let client = match fetch_client() {
        Ok(client) => client,
        Err(note) => return WebFetchOutcome::error(Some(url.to_string()), note),
    };

    let mut redirects = 0usize;
    loop {
        if let Err(note) = resolve_and_check(&url).await {
            return WebFetchOutcome::error(Some(url.to_string()), note);
        }
        let response = match client
            .get(url.as_str())
            .header(USER_AGENT, user_agent())
            .header(
                ACCEPT,
                "text/html, application/xhtml+xml, text/plain;q=0.9, */*;q=0.5",
            )
            .send()
            .await
        {
            Ok(response) => response,
            Err(err) => {
                return WebFetchOutcome::error(
                    Some(url.to_string()),
                    format!("request failed: {err}"),
                )
            }
        };
        let status = response.status();
        if status.is_redirection() {
            let location = response
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|v| v.to_str().ok())
                .map(str::to_string);
            let Some(location) = location else {
                return WebFetchOutcome::error(
                    Some(url.to_string()),
                    format!("redirect ({}) had no Location header", status.as_u16()),
                );
            };
            if redirects >= MAX_REDIRECTS {
                return WebFetchOutcome::error(
                    Some(url.to_string()),
                    format!("too many redirects (limit {MAX_REDIRECTS})"),
                );
            }
            redirects += 1;
            let next = match url.join(&location) {
                Ok(next) => next,
                Err(e) => {
                    return WebFetchOutcome::error(
                        Some(url.to_string()),
                        format!("invalid redirect target: {e}"),
                    )
                }
            };
            if let Err(note) = check_url_syntax(next.as_str()) {
                return WebFetchOutcome::error(Some(url.to_string()), note);
            }
            url = next;
            continue;
        }
        if !status.is_success() {
            return WebFetchOutcome::error(
                Some(url.to_string()),
                format!("HTTP {} while fetching the page", status.as_u16()),
            );
        }
        let content_type = response
            .headers()
            .get(CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_ascii_lowercase();
        let final_url = url.to_string();
        let bytes = match read_bounded_body(response).await {
            Ok(bytes) => bytes,
            Err(note) => return WebFetchOutcome::error(Some(final_url), note),
        };
        let raw = String::from_utf8_lossy(&bytes).into_owned();
        let looks_html = content_type.contains("html")
            || (content_type.is_empty() && raw.trim_start().starts_with('<'));
        let (title, body) = if looks_html {
            (extract_title(&raw), html_to_markdown(&raw))
        } else if content_type.starts_with("text/") || content_type.is_empty() {
            (None, normalize_markdown(&raw))
        } else {
            return WebFetchOutcome::error(
                Some(final_url),
                format!(
                    "unsupported content type '{}': only HTML and text pages can be fetched",
                    content_type
                ),
            );
        };
        let (content, truncated) = truncate_chars(&body, max_chars);
        return WebFetchOutcome {
            ok: true,
            url: Some(final_url),
            title,
            content,
            truncated,
            note: None,
        };
    }
}

fn truncate_chars(text: &str, max: usize) -> (String, bool) {
    if text.chars().count() <= max {
        return (text.to_string(), false);
    }
    (text.chars().take(max).collect(), true)
}

// ===========================================================================
// HTML → readable Markdown/text
// ===========================================================================

fn is_skip_tag(name: &str) -> bool {
    matches!(
        name,
        "script" | "style" | "nav" | "noscript" | "svg" | "iframe" | "template" | "head" | "title"
    )
}

fn is_void_tag(name: &str) -> bool {
    matches!(
        name,
        "area"
            | "base"
            | "br"
            | "col"
            | "embed"
            | "hr"
            | "img"
            | "input"
            | "link"
            | "meta"
            | "param"
            | "source"
            | "track"
            | "wbr"
    )
}

fn find_tag_end(s: &str) -> Option<usize> {
    // `s` starts at '<'. Return the byte index of the closing '>'.
    let mut quote: Option<char> = None;
    for (idx, ch) in s.char_indices().skip(1) {
        match quote {
            Some(q) if ch == q => quote = None,
            Some(_) => {}
            None if ch == '"' || ch == '\'' => quote = Some(ch),
            None if ch == '>' => return Some(idx),
            None => {}
        }
    }
    None
}

fn decode_entities(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(pos) = rest.find('&') {
        out.push_str(&rest[..pos]);
        let after = &rest[pos..];
        let candidate = after[1..]
            .find(';')
            .filter(|&p| p <= 10)
            .and_then(|semi| decode_entity(&after[1..1 + semi]).map(|d| (d, semi + 2)));
        if let Some((decoded, consumed)) = candidate {
            out.push_str(&decoded);
            rest = &after[consumed..];
        } else {
            out.push('&');
            rest = &after[1..];
        }
    }
    out.push_str(rest);
    out
}

fn decode_entity(entity: &str) -> Option<String> {
    if let Some(hex) = entity
        .strip_prefix("#x")
        .or_else(|| entity.strip_prefix("#X"))
    {
        let code = u32::from_str_radix(hex, 16).ok()?;
        return char::from_u32(code).map(|c| c.to_string());
    }
    if let Some(dec) = entity.strip_prefix('#') {
        let code = dec.parse::<u32>().ok()?;
        return char::from_u32(code).map(|c| c.to_string());
    }
    let named = match entity.to_ascii_lowercase().as_str() {
        "amp" => "&",
        "lt" => "<",
        "gt" => ">",
        "quot" => "\"",
        "apos" => "'",
        "nbsp" => " ",
        "mdash" => "—",
        "ndash" => "–",
        "hellip" => "…",
        "lsquo" => "‘",
        "rsquo" => "’",
        "ldquo" => "“",
        "rdquo" => "”",
        "copy" => "©",
        "reg" => "®",
        "trade" => "™",
        "middot" => "·",
        "bull" => "•",
        "laquo" => "«",
        "raquo" => "»",
        _ => return None,
    };
    Some(named.to_string())
}

fn collapse_whitespace(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut last_space = false;
    for ch in text.chars() {
        if ch.is_whitespace() {
            if !last_space {
                out.push(' ');
                last_space = true;
            }
        } else {
            out.push(ch);
            last_space = false;
        }
    }
    out
}

fn ensure_blank_line(out: &mut String) {
    if out.is_empty() {
        return;
    }
    if !out.ends_with('\n') {
        out.push('\n');
    }
    if !out.ends_with("\n\n") {
        out.push('\n');
    }
}

fn ensure_newline(out: &mut String) {
    if !out.is_empty() && !out.ends_with('\n') {
        out.push('\n');
    }
}

fn extract_attr(tag: &str, attr: &str) -> Option<String> {
    let lower = tag.to_ascii_lowercase();
    let needle = attr.to_ascii_lowercase();
    let mut search_from = 0;
    while let Some(rel) = lower[search_from..].find(&needle) {
        let start = search_from + rel;
        let end = start + needle.len();
        let before_ok = start == 0
            || lower
                .as_bytes()
                .get(start.saturating_sub(1))
                .is_some_and(|b| b.is_ascii_whitespace());
        if before_ok {
            let rest = lower[end..].trim_start();
            if let Some(rest) = rest.strip_prefix('=') {
                // Find the same offset in the original-cased slice.
                let orig_after = &tag[end..];
                let eq_pos = orig_after.find('=')?;
                let orig_rest = orig_after[eq_pos + 1..].trim_start();
                if let Some(quote) = orig_rest.chars().next().filter(|c| *c == '"' || *c == '\'') {
                    if let Some(qend) = orig_rest[1..].find(quote) {
                        return Some(decode_entities(&orig_rest[1..1 + qend]));
                    }
                } else {
                    let value: String = orig_rest
                        .chars()
                        .take_while(|c| !c.is_whitespace())
                        .collect();
                    if !value.is_empty() {
                        return Some(decode_entities(&value));
                    }
                }
                let _ = rest;
            }
        }
        search_from = end;
    }
    None
}

/// Extract the document title from `<title>…</title>`, if any.
pub fn extract_title(html: &str) -> Option<String> {
    let lower = html.to_ascii_lowercase();
    let start_tag = lower.find("<title")?;
    let open_end = lower[start_tag..].find('>')? + start_tag + 1;
    let close_rel = lower[open_end..].find("</title")?;
    let raw = &html[open_end..open_end + close_rel];
    let title = collapse_whitespace(&decode_entities(raw)).trim().to_string();
    if title.is_empty() {
        None
    } else {
        Some(title.chars().take(300).collect())
    }
}

fn normalize_markdown(raw: &str) -> String {
    let mut lines: Vec<String> = Vec::new();
    let mut blank = false;
    for line in raw.replace("\r\n", "\n").replace('\r', "\n").split('\n') {
        let cleaned = collapse_whitespace(line).trim().to_string();
        if cleaned.is_empty() {
            if !lines.is_empty() && !blank {
                lines.push(String::new());
                blank = true;
            }
        } else {
            lines.push(cleaned);
            blank = false;
        }
    }
    while lines.last().is_some_and(|l| l.is_empty()) {
        lines.pop();
    }
    lines.join("\n")
}

/// Convert an HTML document into clean readable text/Markdown. `<script>`,
/// `<style>`, `<nav>`, `<noscript>`, `<svg>`, `<iframe>`, `<template>` and
/// `<head>` are dropped entirely.
pub fn html_to_markdown(html: &str) -> String {
    let mut out = String::new();
    let mut idx = 0usize;
    let mut skip_tag: Option<String> = None;
    let mut skip_depth = 0usize;
    let mut links: Vec<(usize, Option<String>)> = Vec::new();

    while idx < html.len() {
        let Some(rel) = html[idx..].find('<') else {
            let text = &html[idx..];
            if skip_tag.is_none() {
                out.push_str(&collapse_whitespace(&decode_entities(text)));
            }
            break;
        };
        let text_end = idx + rel;
        if text_end > idx && skip_tag.is_none() {
            out.push_str(&collapse_whitespace(&decode_entities(&html[idx..text_end])));
        }
        idx = text_end;
        if html[idx..].starts_with("<!--") {
            if let Some(end) = html[idx + 4..].find("-->") {
                idx = idx + 4 + end + 3;
                continue;
            }
            break;
        }
        let Some(close_rel) = find_tag_end(&html[idx..]) else {
            break;
        };
        let tag_content = &html[idx + 1..idx + close_rel];
        idx = idx + close_rel + 1;
        let trimmed = tag_content.trim();
        if trimmed.is_empty() || trimmed.starts_with('!') || trimmed.starts_with('?') {
            continue;
        }
        let closing = trimmed.starts_with('/');
        let body = if closing {
            trimmed[1..].trim_start()
        } else {
            trimmed
        };
        let self_closing = body.ends_with('/');
        let name: String = body
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == ':')
            .collect::<String>()
            .to_ascii_lowercase();
        if name.is_empty() {
            continue;
        }

        if let Some(skip) = skip_tag.clone() {
            if name == skip {
                if closing {
                    skip_depth = skip_depth.saturating_sub(1);
                    if skip_depth == 0 {
                        skip_tag = None;
                    }
                } else if !self_closing && !is_void_tag(&name) {
                    skip_depth += 1;
                }
            }
            continue;
        }

        if !closing && is_skip_tag(&name) {
            if !self_closing && !is_void_tag(&name) {
                skip_tag = Some(name);
                skip_depth = 1;
            }
            continue;
        }

        if closing {
            match name.as_str() {
                "a" => {
                    if let Some((start, href)) = links.pop() {
                        if let Some(href) = href.filter(|h| !h.trim().is_empty()) {
                            if out.len() >= start {
                                let inner = out[start..].trim().to_string();
                                if !inner.is_empty() {
                                    out.truncate(start);
                                    out.push_str(&format!("[{inner}]({href})"));
                                }
                            }
                        }
                    }
                }
                "p" | "div" | "section" | "article" | "header" | "footer" | "main"
                | "blockquote" | "table" | "ul" | "ol" | "h1" | "h2" | "h3" | "h4" | "h5"
                | "h6" | "pre" => ensure_blank_line(&mut out),
                "li" => out.push('\n'),
                _ => {}
            }
        } else {
            match name.as_str() {
                "h1" | "h2" | "h3" | "h4" | "h5" | "h6" => {
                    ensure_blank_line(&mut out);
                    let level = name[1..].parse::<usize>().unwrap_or(1);
                    for _ in 0..level {
                        out.push('#');
                    }
                    out.push(' ');
                }
                "p" | "div" | "section" | "article" | "header" | "footer" | "main"
                | "blockquote" | "table" | "pre" => ensure_blank_line(&mut out),
                "tr" => ensure_newline(&mut out),
                "br" => out.push('\n'),
                "li" => {
                    ensure_newline(&mut out);
                    out.push_str("- ");
                }
                "hr" => {
                    ensure_blank_line(&mut out);
                    out.push_str("---\n");
                }
                "a" => {
                    links.push((out.len(), extract_attr(body, "href")));
                }
                "img" => {
                    let src = extract_attr(body, "src").unwrap_or_default();
                    let alt = extract_attr(body, "alt").unwrap_or_default();
                    if !src.is_empty() {
                        out.push_str(&format!("![{alt}]({src})"));
                    }
                }
                _ => {}
            }
        }
    }

    normalize_markdown(&out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blocks_loopback_private_and_link_local_addresses() {
        for ip in [
            "127.0.0.1",
            "127.1.2.3",
            "::1",
            "0.0.0.0",
            "10.0.0.1",
            "172.16.0.1",
            "172.31.255.254",
            "192.168.1.1",
            "169.254.169.254",
            "100.64.0.1",
            "fc00::1",
            "fd12::1",
            "fe80::1",
            "ff02::1",
            "::ffff:127.0.0.1",
        ] {
            let parsed: IpAddr = ip.parse().unwrap();
            assert!(is_blocked_ip(parsed), "{ip} should be blocked");
        }
        for ip in ["8.8.8.8", "1.1.1.1", "93.184.216.34", "2606:4700::1111"] {
            let parsed: IpAddr = ip.parse().unwrap();
            assert!(!is_blocked_ip(parsed), "{ip} should be allowed");
        }
    }

    #[test]
    fn url_syntax_validation_rejects_ssrf_targets() {
        assert!(check_url_syntax("https://example.com/page").is_ok());
        assert!(check_url_syntax("http://example.com:8080/a?b=c").is_ok());
        for bad in [
            "",
            "file:///etc/passwd",
            "ftp://example.com/file",
            "javascript:alert(1)",
            "data:text/html,hi",
            "http://localhost/",
            "http://localhost:3000/",
            "http://foo.localhost/",
            "http://127.0.0.1/",
            "http://127.10.0.1/",
            "http://[::1]/",
            "http://10.0.0.1/",
            "http://172.20.0.1/",
            "http://192.168.1.1/",
            "http://169.254.169.254/latest/meta-data/",
        ] {
            assert!(
                check_url_syntax(bad).is_err(),
                "{bad:?} must be rejected: {:?}",
                check_url_syntax(bad)
            );
        }
    }

    #[test]
    fn html_to_markdown_strips_noise_and_keeps_structure() {
        let html = r#"<!doctype html>
<html><head><title>My &amp; Page</title><style>.x{color:red}</style></head>
<body>
<nav><a href="/home">Home</a> | <a href="/about">About</a></nav>
<h1>Hello   World</h1>
<script>alert("bad")</script>
<p>Read <a href="https://example.com/a">this <b>link</b></a> now.</p>
<noscript>enable js</noscript>
<ul><li>One</li><li>Two &lt;3</li></ul>
<img src="/logo.png" alt="Logo">
</body></html>"#;
        assert_eq!(extract_title(html).as_deref(), Some("My & Page"));
        let md = html_to_markdown(html);
        assert!(md.contains("# Hello World"), "{md}");
        assert!(md.contains("[this link](https://example.com/a)"), "{md}");
        assert!(md.contains("- One"), "{md}");
        assert!(md.contains("- Two <3"), "{md}");
        assert!(md.contains("![Logo](/logo.png)"), "{md}");
        assert!(!md.contains("alert"), "{md}");
        assert!(!md.contains("color:red"), "{md}");
        assert!(!md.contains("Home"), "nav stripped: {md}");
        assert!(!md.contains("enable js"), "{md}");
        assert!(!md.contains("<title>"), "{md}");
    }

    #[test]
    fn html_entities_decode_named_and_numeric() {
        assert_eq!(
            decode_entities("a &amp; b &lt;c&gt; &#39;q&#39; &#x41; &nbsp;x"),
            "a & b <c> 'q' A  x"
        );
        assert_eq!(decode_entities("1 < 2 & unknown &;"), "1 < 2 & unknown &;");
    }

    #[test]
    fn truncation_is_char_safe() {
        let (text, truncated) = truncate_chars("你好世界", 2);
        assert_eq!(text, "你好");
        assert!(truncated);
        let (same, truncated) = truncate_chars("abc", 5);
        assert_eq!(same, "abc");
        assert!(!truncated);
    }

    #[test]
    fn effective_max_chars_defaults_and_caps() {
        assert_eq!(effective_max_chars(None), DEFAULT_FETCH_MAX_CHARS);
        assert_eq!(effective_max_chars(Some(500)), 500);
        assert_eq!(
            effective_max_chars(Some(u32::MAX)),
            MAX_FETCH_MAX_CHARS
        );
        assert_eq!(effective_max_chars(Some(0)), 1);
    }
}
