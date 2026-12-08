//! Compact zero-dependency ISO-8601 timestamp and duration formatting helpers.

use std::time::{SystemTime, UNIX_EPOCH};

pub fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or_default()
}

fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

fn days_from_civil(y: i64, m: u32, d: u32) -> Option<i64> {
    if !(1..=12).contains(&m) || !(1..=31).contains(&d) {
        return None;
    }
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let m_adj = if m > 2 { m - 3 } else { m + 9 } as u64;
    let doy = (153 * m_adj + 2) / 5 + u64::from(d) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    Some(era * 146_097 + doe as i64 - 719_468)
}

fn parse_ascii_digits<T: std::str::FromStr>(s: &str) -> Option<T> {
    if s.is_empty() || !s.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    s.parse().ok()
}

/// Format epoch milliseconds as `YYYY-MM-DDTHH:MM:SSZ`.
pub fn millis_to_iso(millis: i64) -> String {
    let secs = millis.div_euclid(1000);
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let (y, m, d) = civil_from_days(days);
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z",
        rem / 3600,
        (rem % 3600) / 60,
        rem % 60
    )
}

/// Format epoch milliseconds as `YYYY-MM-DD HH:MM`.
pub fn millis_to_short(millis: i64) -> String {
    let iso = millis_to_iso(millis);
    format!("{} {}", &iso[..10], &iso[11..16])
}

/// Parse an ISO-8601 / RFC 3339 timestamp into epoch milliseconds.
pub fn parse_iso_to_millis(input: &str) -> Option<i64> {
    let s = input.trim();
    if s.len() < 20 || !s.is_ascii() {
        return None;
    }
    let b = s.as_bytes();
    if b[4] != b'-' || b[7] != b'-' || (b[10] != b'T' && b[10] != b't' && b[10] != b' ') {
        return None;
    }
    if b[13] != b':' || b[16] != b':' {
        return None;
    }
    let y: i64 = parse_ascii_digits(&s[0..4])?;
    let mo: u32 = parse_ascii_digits(&s[5..7])?;
    let d: u32 = parse_ascii_digits(&s[8..10])?;
    let hh: i64 = parse_ascii_digits(&s[11..13])?;
    let mm: i64 = parse_ascii_digits(&s[14..16])?;
    let ss: i64 = parse_ascii_digits(&s[17..19])?;
    if hh > 23 || mm > 59 || ss > 60 {
        return None;
    }
    let rest = &s[19..];
    let (frac_ms, tz) = if let Some(after_dot) = rest.strip_prefix('.') {
        let digits_len = after_dot.bytes().take_while(|c| c.is_ascii_digit()).count();
        if digits_len == 0 {
            return None;
        }
        let digits = &after_dot[..digits_len];
        let ms = match digits.len() {
            1 => parse_ascii_digits::<i64>(digits)? * 100,
            2 => parse_ascii_digits::<i64>(digits)? * 10,
            _ => parse_ascii_digits::<i64>(&digits[..3])?,
        };
        (ms, &after_dot[digits_len..])
    } else {
        (0, rest)
    };
    let offset_secs: i64 = if tz == "Z" || tz == "z" {
        0
    } else if tz.len() == 6 && (tz.starts_with('+') || tz.starts_with('-')) && &tz[3..4] == ":" {
        let sign = if tz.starts_with('+') { 1 } else { -1 };
        let oh: i64 = parse_ascii_digits(&tz[1..3])?;
        let om: i64 = parse_ascii_digits(&tz[4..6])?;
        if oh > 23 || om > 59 {
            return None;
        }
        sign * (oh * 3600 + om * 60)
    } else {
        return None;
    };
    let days = days_from_civil(y, mo, d)?;
    if civil_from_days(days) != (y, mo, d) {
        return None;
    }
    let secs = days * 86_400 + hh * 3600 + mm * 60 + ss - offset_secs;
    Some(secs * 1000 + frac_ms)
}

/// Compact human duration like `45s`, `14m`, `3h 12m`, `2d 4h`.
pub fn format_duration_secs(secs: i64) -> String {
    let s = secs.max(0);
    if s < 60 {
        format!("{s}s")
    } else if s < 3600 {
        let m = s / 60;
        let rem = s % 60;
        if rem == 0 || m >= 10 {
            format!("{m}m")
        } else {
            format!("{m}m {rem}s")
        }
    } else if s < 86_400 {
        let h = s / 3600;
        let m = (s % 3600) / 60;
        if m == 0 {
            format!("{h}h")
        } else {
            format!("{h}h {m}m")
        }
    } else {
        let d = s / 86_400;
        let h = (s % 86_400) / 3600;
        if h == 0 {
            format!("{d}d")
        } else {
            format!("{d}d {h}h")
        }
    }
}

/// Relative past time like `just now`, `5m ago`, `2d 4h ago`.
pub fn format_ago(millis: i64, now_millis: i64) -> String {
    let diff = (now_millis - millis) / 1000;
    if diff < 5 {
        "just now".into()
    } else {
        format!("{} ago", format_duration_secs(diff))
    }
}

/// Relative future countdown like `in 3h 14m`, `now`.
pub fn format_countdown(target_millis: i64, now_millis: i64) -> String {
    let diff = (target_millis - now_millis) / 1000;
    if diff <= 0 {
        "now".into()
    } else {
        format!("in {}", format_duration_secs(diff))
    }
}

/// Compact display of an ISO-8601 string (`YYYY-MM-DD HH:MM`), falling back to raw text.
pub fn short_iso(iso: &str) -> String {
    parse_iso_to_millis(iso)
        .map(millis_to_short)
        .unwrap_or_else(|| iso.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_and_formats_iso_timestamps() {
        assert_eq!(millis_to_iso(0), "1970-01-01T00:00:00Z");
        assert_eq!(parse_iso_to_millis("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(
            parse_iso_to_millis("2026-12-05T08:16:00.128-08:00"),
            parse_iso_to_millis("2026-12-05T16:16:00.128Z")
        );
        assert_eq!(short_iso("2026-12-05T16:16:00.128Z"), "2026-12-05 16:16");
        assert_eq!(parse_iso_to_millis("2026-02-31T00:00:00Z"), None);
    }

    #[test]
    fn formats_durations_and_ago() {
        assert_eq!(format_duration_secs(42), "42s");
        assert_eq!(format_duration_secs(125), "2m 5s");
        assert_eq!(format_duration_secs(900), "15m");
        assert_eq!(format_duration_secs(7_380), "2h 3m");
        assert_eq!(format_ago(100_000, 102_000), "just now");
        assert_eq!(format_ago(100_000, 400_000), "5m ago");
        assert_eq!(format_countdown(100_000, 100_000), "now");
        assert_eq!(format_countdown(4_000_000, 400_000), "in 1h");
    }
}
