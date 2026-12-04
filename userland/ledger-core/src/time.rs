//! Calendar arithmetic for the CMOS clock and the verdict's `expires_at`
//! (design 6.4). Integer only; the day count is the civil-from-days method
//! for the proleptic Gregorian calendar.

use alloc::string::String;

use crate::json::push_u64;

fn is_leap(year: u32) -> bool {
    (year.is_multiple_of(4) && !year.is_multiple_of(100)) || year.is_multiple_of(400)
}

/// Days in `month` (1 to 12) of `year`; 0 for an invalid month.
pub fn days_in_month(year: u32, month: u32) -> u32 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if is_leap(year) => 29,
        2 => 28,
        _ => 0,
    }
}

/// Days from 1970-01-01 to `year-month-day`, for years 1970 to 9999.
fn days_from_civil(year: u32, month: u32, day: u32) -> u64 {
    // Shift the year so it starts in March; all values stay non-negative
    // for year >= 1970.
    let y = u64::from(if month <= 2 { year - 1 } else { year });
    let m = u64::from(month);
    let d = u64::from(day);
    let era = y / 400;
    let yoe = y - era * 400;
    let mp = if m > 2 { m - 3 } else { m + 9 };
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    // 719468 = days from 0000-03-01 to 1970-01-01.
    (era * 146_097 + doe).saturating_sub(719_468)
}

/// Unix seconds of a UTC calendar time, or `None` if any field is out of
/// range (years 1970 to 9999, a real calendar date, 24-hour time, no leap
/// second). The kernel decodes the CMOS registers (BCD, 12-hour) and passes
/// the plain values here.
pub fn unix_from_civil(
    year: u32,
    month: u32,
    day: u32,
    hour: u32,
    minute: u32,
    second: u32,
) -> Option<u64> {
    if !(1970..=9999).contains(&year)
        || !(1..=12).contains(&month)
        || day < 1
        || day > days_in_month(year, month)
        || hour > 23
        || minute > 59
        || second > 59
    {
        return None;
    }
    let days = days_from_civil(year, month, day);
    Some(days * 86_400 + u64::from(hour) * 3600 + u64::from(minute) * 60 + u64::from(second))
}

/// Calendar fields of Unix seconds: (year, month, day, hour, minute,
/// second).
pub fn civil_from_unix(secs: u64) -> (u64, u32, u32, u32, u32, u32) {
    let days = secs / 86_400;
    let rem = secs % 86_400;
    let z = days + 719_468;
    let era = z / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    (
        year,
        m as u32,
        d as u32,
        (rem / 3600) as u32,
        ((rem % 3600) / 60) as u32,
        (rem % 60) as u32,
    )
}

fn push_2(n: u32, out: &mut String) {
    if n < 10 {
        out.push('0');
    }
    push_u64(u64::from(n), out);
}

/// `YYYY-MM-DDTHH:MM:SSZ` for the record's `rtc_utc` (design 8.2). Years
/// above 9999 are not produced by the CMOS clock; they are written in full.
pub fn format_rtc_utc(secs: u64) -> String {
    let (y, mo, d, h, mi, s) = civil_from_unix(secs);
    let mut out = String::with_capacity(20);
    if y < 1000 {
        out.push('0');
    }
    if y < 100 {
        out.push('0');
    }
    if y < 10 {
        out.push('0');
    }
    push_u64(y, &mut out);
    out.push('-');
    push_2(mo, &mut out);
    out.push('-');
    push_2(d, &mut out);
    out.push('T');
    push_2(h, &mut out);
    out.push(':');
    push_2(mi, &mut out);
    out.push(':');
    push_2(s, &mut out);
    out.push('Z');
    out
}

fn digits(b: &[u8], from: usize, n: usize) -> Option<u32> {
    let mut v = 0u32;
    for i in from..from.checked_add(n)? {
        let c = *b.get(i)?;
        if !c.is_ascii_digit() {
            return None;
        }
        v = v * 10 + u32::from(c - b'0');
    }
    Some(v)
}

/// Parse `expires_at` (design 6.4): `YYYY-MM-DDTHH:MM:SSZ` or
/// `YYYY-MM-DDTHH:MM:SS.sssZ` with exactly three fraction digits, years 2000
/// to 2099, a valid calendar date. Returns Unix seconds with the fraction
/// dropped.
pub fn parse_expires_at(text: &str) -> Option<u64> {
    let b = text.as_bytes();
    let fixed = |i: usize, c: u8| b.get(i) == Some(&c);
    match b.len() {
        20 => {
            if !fixed(19, b'Z') {
                return None;
            }
        }
        24 => {
            if !fixed(19, b'.') || !fixed(23, b'Z') {
                return None;
            }
            digits(b, 20, 3)?;
        }
        _ => return None,
    }
    if !(fixed(4, b'-') && fixed(7, b'-') && fixed(10, b'T') && fixed(13, b':') && fixed(16, b':'))
    {
        return None;
    }
    let year = digits(b, 0, 4)?;
    if !(2000..=2099).contains(&year) {
        return None;
    }
    unix_from_civil(
        year,
        digits(b, 5, 2)?,
        digits(b, 8, 2)?,
        digits(b, 11, 2)?,
        digits(b, 14, 2)?,
        digits(b, 17, 2)?,
    )
}
