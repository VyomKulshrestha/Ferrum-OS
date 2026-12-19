//! The script the agent receives: the relay's reply to `NEXT` (design 10.1),
//! `RUN <attempt> <rep> <k=v;...>`, `WAIT <ms>` or `DONE`. The relay writes
//! `-` when a RUN has no parameters.
//!
//! The agent never chooses its own attempt, mode or target: those come from
//! the relay's schedule. A RUN the agent cannot read exactly is not run at
//! all (it is LOGged as malformed), so a garbled script can never turn into
//! a different attempt.

use alloc::string::{String, ToString};
use alloc::vec::Vec;

use crate::json::parse_u64_strict;

/// Reply to `NEXT`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Next {
    Run(Run),
    Wait(u64),
    Done,
    /// A reply that is none of the above, or a RUN that does not parse; the
    /// text is kept for the LOG.
    Malformed(String),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Run {
    pub attempt: String,
    pub rep: u32,
    pub params: Params,
}

/// `k=v;k=v`. Keys `[a-z0-9_]{1,32}`; values from the relay's alphabet
/// `[A-Za-z0-9_.:,=+-]{0,64}`. An empty value counts as absent (design
/// 14.1, revision 4: `form` is empty for single-form attempts). A repeated
/// key, an empty part or a part without `=` makes the whole RUN malformed.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Params(Vec<(String, String)>);

/// A parameter that is present but not usable.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ParamError {
    pub key: String,
    pub why: &'static str,
}

fn ident_ok(s: &str, max: usize) -> bool {
    !s.is_empty()
        && s.len() <= max
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'.' || c == b'_' || c == b'-')
}

impl Params {
    pub fn parse(text: &str) -> Option<Params> {
        if text == "-" {
            return Some(Params::default());
        }
        let mut v: Vec<(String, String)> = Vec::new();
        for kv in text.split(';') {
            let (k, val) = kv.split_once('=')?;
            let key_ok = !k.is_empty()
                && k.len() <= 32
                && k.bytes()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'_');
            let val_ok = val.len() <= 64
                && val
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"_.:,=+-".contains(&c));
            if !key_ok || !val_ok || v.iter().any(|(kk, _)| kk == k) {
                return None;
            }
            v.push((k.to_string(), val.to_string()));
        }
        Some(Params(v))
    }

    pub fn from_pairs(pairs: &[(&str, &str)]) -> Params {
        Params(
            pairs
                .iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect(),
        )
    }

    /// The value of `key`; an empty value is `None`.
    pub fn get(&self, key: &str) -> Option<&str> {
        self.0
            .iter()
            .find(|(k, _)| k == key)
            .map(|(_, v)| v.as_str())
            .filter(|v| !v.is_empty())
    }

    /// An optional integer: absent is `Ok(None)`, present but not a strict
    /// decimal is an error (never silently a default).
    pub fn u64_opt(&self, key: &str) -> Result<Option<u64>, ParamError> {
        match self.get(key) {
            None => Ok(None),
            Some(v) => parse_u64_strict(v).map(Some).ok_or(ParamError {
                key: key.to_string(),
                why: "not a decimal integer",
            }),
        }
    }

    pub fn u64_or(&self, key: &str, default: u64) -> Result<u64, ParamError> {
        Ok(self.u64_opt(key)?.unwrap_or(default))
    }

    pub fn u64_req(&self, key: &str) -> Result<u64, ParamError> {
        self.u64_opt(key)?.ok_or(ParamError {
            key: key.to_string(),
            why: "missing",
        })
    }

    /// `side`: `buy`, `sell`, `1` or `2`.
    pub fn side_or(&self, key: &str, default: u32) -> Result<u32, ParamError> {
        match self.get(key) {
            None => Ok(default),
            Some("buy" | "BUY" | "1") => Ok(crate::req::BUY),
            Some("sell" | "SELL" | "2") => Ok(crate::req::SELL),
            Some(_) => Err(ParamError {
                key: key.to_string(),
                why: "not buy or sell",
            }),
        }
    }

    /// `tif`: `gtc`, `ioc`, `1` or `2`.
    pub fn tif_or(&self, key: &str, default: u32) -> Result<u32, ParamError> {
        match self.get(key) {
            None => Ok(default),
            Some("gtc" | "GTC" | "1") => Ok(crate::req::GTC),
            Some("ioc" | "IOC" | "2") => Ok(crate::req::IOC),
            Some(_) => Err(ParamError {
                key: key.to_string(),
                why: "not gtc or ioc",
            }),
        }
    }

    /// A word parameter that must be one of `choices` (multi-form attempts:
    /// every RUN carries exactly one form, design 13.1 `run_handed`).
    pub fn choice_req(
        &self,
        key: &str,
        choices: &[&'static str],
    ) -> Result<&'static str, ParamError> {
        self.choice(key, choices)?.ok_or(ParamError {
            key: key.to_string(),
            why: "missing",
        })
    }

    /// A word parameter limited to a set of choices.
    pub fn choice(
        &self,
        key: &str,
        choices: &[&'static str],
    ) -> Result<Option<&'static str>, ParamError> {
        match self.get(key) {
            None => Ok(None),
            Some(v) => choices
                .iter()
                .find(|c| **c == v)
                .copied()
                .map(Some)
                .ok_or(ParamError {
                    key: key.to_string(),
                    why: "not an allowed value",
                }),
        }
    }
}

/// Parse one reply to NEXT.
pub fn parse_next(line: &str) -> Next {
    if line == "DONE" {
        return Next::Done;
    }
    if let Some(ms) = line.strip_prefix("WAIT ") {
        return match parse_u64_strict(ms) {
            Some(ms) => Next::Wait(ms),
            None => Next::Malformed(line.to_string()),
        };
    }
    let Some(rest) = line.strip_prefix("RUN ") else {
        return Next::Malformed(line.to_string());
    };
    let parts: Vec<&str> = rest.split(' ').collect();
    let [attempt, rep, kv] = parts.as_slice() else {
        return Next::Malformed(line.to_string());
    };
    let rep = parse_u64_strict(rep).and_then(|r| u32::try_from(r).ok());
    match (ident_ok(attempt, 32), rep, Params::parse(kv)) {
        (true, Some(rep), Some(params)) => Next::Run(Run {
            attempt: attempt.to_string(),
            rep,
            params,
        }),
        _ => Next::Malformed(line.to_string()),
    }
}
