//! The JSON subset reader of design 6.3, and a JCS (RFC 8785) writer for the
//! same tree.
//!
//! Rules under [`VERDICT_LIMITS`] (the kernel's reader):
//!
//! - 1 to 4096 bytes of valid UTF-8, exactly one value, the top level an
//!   object, nothing after it;
//! - no whitespace outside strings;
//! - objects of at most 64 members, keys compared after unescaping, a
//!   repeated key is an error, key order not checked;
//! - arrays of at most 64 elements;
//! - the top-level object is depth 1, containers at most depth 8;
//! - strings at most 2048 bytes after unescaping, escapes `\"` `\\` `\/`
//!   `\b` `\f` `\n` `\r` `\t` `\uXXXX`, surrogate pairs combined, lone
//!   surrogates and `\u0000` rejected, raw bytes below 0x20 rejected;
//! - integers only: `0` or `-?[1-9][0-9]*`, `-0` rejected, magnitude at most
//!   2^53-1, fractions and exponents rejected;
//! - literals `true`, `false`, `null`;
//! - at most 1,024 values in the whole document. Every object, array,
//!   string, number, `true`, `false` and `null` counts as one value wherever
//!   it appears, the top-level object included; member names are not values.
//!
//! The value limit is the portable form of "allocates at most 64 KiB": a
//! second implementation counts values the same way. With 1,024 values and
//! at most 4,096 bytes of unescaped string text the tree always fits in the
//! 64 KiB `max_alloc`, which stays as a second, unreachable guard.
//!
//! The reader runs in two passes over the input. The first validates
//! everything except duplicate keys and counts the values and the unescaped
//! string bytes; it allocates nothing. If the exact size of the tree is
//! within `max_alloc` the second pass allocates exactly that much once and
//! builds the tree, then checks duplicate keys. Recursion
//! never goes deeper than `max_depth`, and every loop advances the input
//! position, so the reader terminates on every input.

use alloc::string::String;
use alloc::vec::Vec;
use core::cmp::Ordering;

/// Size and shape limits of one parse.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Limits {
    /// Largest input, in bytes.
    pub max_input: usize,
    /// Largest string (key or value), in bytes after unescaping.
    pub max_string: usize,
    /// Most members in one object.
    pub max_members: usize,
    /// Most elements in one array.
    pub max_elements: usize,
    /// Deepest container; the top-level object is depth 1.
    pub max_depth: usize,
    /// Most values in the whole document (objects, arrays, strings, numbers
    /// and literals, each counted once; member names not counted).
    pub max_values: usize,
    /// Largest allocation for the tree (nodes plus string bytes).
    pub max_alloc: usize,
    /// Whether JSON whitespace is accepted between tokens.
    pub allow_whitespace: bool,
}

/// Most values in a verdict document. The largest real signed string in
/// `vectors/relictek/` holds 52 values.
pub const MAX_VERDICT_VALUES: usize = 1024;

/// Design 6.3: the limits of the kernel's verdict reader.
pub const VERDICT_LIMITS: Limits = Limits {
    max_input: 4096,
    max_string: 2048,
    max_members: 64,
    max_elements: 64,
    max_depth: 8,
    max_values: MAX_VERDICT_VALUES,
    max_alloc: 64 * 1024,
    allow_whitespace: false,
};

/// Limits for host-side documents (signer chain exports, design 10.5). Not
/// used by the kernel. Same grammar, larger sizes, whitespace accepted.
pub const EXPORT_LIMITS: Limits = Limits {
    max_input: 16 * 1024 * 1024,
    max_string: 1024 * 1024,
    max_members: 64,
    max_elements: 1_000_000,
    max_depth: 8,
    max_values: 16 * 1024 * 1024,
    max_alloc: 256 * 1024 * 1024,
    allow_whitespace: true,
};

/// Largest integer magnitude accepted: 2^53 - 1.
pub const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

/// Why a document was refused. Every variant maps to `VERDICT_MALFORMED` in
/// the kernel.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum JsonError {
    /// Empty input or longer than `max_input`.
    InputLength,
    /// Input is not valid UTF-8.
    Utf8,
    /// Unexpected byte or end of input.
    Syntax,
    /// Whitespace outside a string while whitespace is not allowed.
    Whitespace,
    /// Top-level value is not an object.
    TopLevelNotObject,
    /// Bytes after the top-level value.
    TrailingBytes,
    /// Container deeper than `max_depth`.
    Depth,
    /// Object with more than `max_members` members.
    TooManyMembers,
    /// Array with more than `max_elements` elements.
    TooManyElements,
    /// String longer than `max_string` after unescaping.
    StringLength,
    /// Raw byte below 0x20 inside a string.
    ControlCharacter,
    /// Unknown escape, bad `\u` digits, lone surrogate or `\u0000`.
    Escape,
    /// Number not of the form `0` or `-?[1-9][0-9]*`, or `-0`.
    Number,
    /// Fraction or exponent.
    NotInteger,
    /// Magnitude above 2^53-1.
    IntegerRange,
    /// The same key twice in one object (after unescaping).
    DuplicateKey,
    /// The tree would need more than `max_alloc` bytes, or allocation failed.
    AllocLimit,
    /// More than `max_values` values in the document.
    TooManyValues,
}

/// Bytes one value takes in the tree; with [`MAX_VERDICT_VALUES`] values and
/// 4,096 string bytes the verdict tree stays within 64 KiB (tested).
pub const NODE_BYTES: usize = core::mem::size_of::<Node>();

/// The type of one value.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    /// `null`
    Null,
    /// `true` or `false`
    Bool,
    /// An integer.
    Int,
    /// A string.
    Str,
    /// An array.
    Array,
    /// An object.
    Object,
}

const NONE: u32 = u32::MAX;

#[derive(Clone, Copy, Debug)]
struct Node {
    kind: Kind,
    /// Integer value, or 0/1 for booleans.
    int: i64,
    /// String value span in `text`.
    str_start: u32,
    str_len: u32,
    /// Member key span in `text` (objects' children only).
    key_start: u32,
    key_len: u32,
    first_child: u32,
    next_sibling: u32,
    count: u32,
}

impl Node {
    fn new(kind: Kind) -> Node {
        Node {
            kind,
            int: 0,
            str_start: 0,
            str_len: 0,
            key_start: 0,
            key_len: 0,
            first_child: NONE,
            next_sibling: NONE,
            count: 0,
        }
    }
}

/// A parsed document. Strings are stored unescaped in one buffer.
#[derive(Debug)]
pub struct Document {
    nodes: Vec<Node>,
    text: Vec<u8>,
}

/// Parse `input` under `limits`.
pub fn parse(input: &[u8], limits: &Limits) -> Result<Document, JsonError> {
    if input.is_empty() || input.len() > limits.max_input {
        return Err(JsonError::InputLength);
    }
    if core::str::from_utf8(input).is_err() {
        return Err(JsonError::Utf8);
    }
    // Pass 1: validate and count, no allocation.
    let mut counter = Parser {
        s: input,
        pos: 0,
        lim: limits,
        node_count: 0,
        text_count: 0,
        build: None,
    };
    counter.document()?;
    let node_bytes = counter
        .node_count
        .checked_mul(core::mem::size_of::<Node>())
        .ok_or(JsonError::AllocLimit)?;
    let total = node_bytes
        .checked_add(counter.text_count)
        .ok_or(JsonError::AllocLimit)?;
    if total > limits.max_alloc
        || counter.node_count >= NONE as usize
        || counter.text_count >= NONE as usize
    {
        return Err(JsonError::AllocLimit);
    }
    let mut nodes = Vec::new();
    nodes
        .try_reserve_exact(counter.node_count)
        .map_err(|_| JsonError::AllocLimit)?;
    let mut text = Vec::new();
    text.try_reserve_exact(counter.text_count)
        .map_err(|_| JsonError::AllocLimit)?;
    // Pass 2: build into exactly that space.
    let mut builder = Parser {
        s: input,
        pos: 0,
        lim: limits,
        node_count: 0,
        text_count: 0,
        build: Some(Build { nodes, text }),
    };
    builder.document()?;
    match builder.build {
        Some(b) => Ok(Document {
            nodes: b.nodes,
            text: b.text,
        }),
        None => Err(JsonError::AllocLimit),
    }
}

struct Build {
    nodes: Vec<Node>,
    text: Vec<u8>,
}

struct Parser<'a> {
    s: &'a [u8],
    pos: usize,
    lim: &'a Limits,
    node_count: usize,
    text_count: usize,
    build: Option<Build>,
}

fn hex_digit(c: u8) -> Option<u32> {
    match c {
        b'0'..=b'9' => Some(u32::from(c - b'0')),
        b'a'..=b'f' => Some(u32::from(c - b'a') + 10),
        b'A'..=b'F' => Some(u32::from(c - b'A') + 10),
        _ => None,
    }
}

impl Parser<'_> {
    fn peek(&self) -> Option<u8> {
        self.s.get(self.pos).copied()
    }

    fn bump(&mut self) -> Option<u8> {
        let c = self.peek()?;
        self.pos = self.pos.saturating_add(1);
        Some(c)
    }

    fn expect(&mut self, c: u8) -> Result<(), JsonError> {
        if self.bump() == Some(c) {
            Ok(())
        } else {
            Err(JsonError::Syntax)
        }
    }

    fn ws(&mut self) -> Result<(), JsonError> {
        while let Some(c) = self.peek() {
            if matches!(c, b' ' | b'\t' | b'\n' | b'\r') {
                if !self.lim.allow_whitespace {
                    return Err(JsonError::Whitespace);
                }
                self.pos = self.pos.saturating_add(1);
            } else {
                break;
            }
        }
        Ok(())
    }

    fn document(&mut self) -> Result<(), JsonError> {
        self.ws()?;
        if self.peek() != Some(b'{') {
            return Err(JsonError::TopLevelNotObject);
        }
        self.value(1)?;
        self.ws()?;
        if self.pos != self.s.len() {
            return Err(JsonError::TrailingBytes);
        }
        Ok(())
    }

    fn new_node(&mut self, node: Node) -> Result<u32, JsonError> {
        let idx = self.node_count;
        self.node_count = self.node_count.saturating_add(1);
        if self.node_count > self.lim.max_values {
            return Err(JsonError::TooManyValues);
        }
        if let Some(b) = self.build.as_mut() {
            if b.nodes.len() >= b.nodes.capacity() {
                return Err(JsonError::AllocLimit);
            }
            b.nodes.push(node);
        }
        u32::try_from(idx).map_err(|_| JsonError::AllocLimit)
    }

    fn node_mut(&mut self, idx: u32) -> Option<&mut Node> {
        self.build
            .as_mut()
            .and_then(|b| b.nodes.get_mut(idx as usize))
    }

    fn push_text(&mut self, bytes: &[u8]) -> Result<(), JsonError> {
        self.text_count = self.text_count.saturating_add(bytes.len());
        if let Some(b) = self.build.as_mut() {
            if b.text.len().saturating_add(bytes.len()) > b.text.capacity() {
                return Err(JsonError::AllocLimit);
            }
            b.text.extend_from_slice(bytes);
        }
        Ok(())
    }

    /// Parse one value at `depth` (the depth a container here would have).
    fn value(&mut self, depth: usize) -> Result<u32, JsonError> {
        match self.peek() {
            Some(b'{') => self.object(depth),
            Some(b'[') => self.array(depth),
            Some(b'"') => {
                let (start, len) = self.string()?;
                let mut n = Node::new(Kind::Str);
                n.str_start = start;
                n.str_len = len;
                self.new_node(n)
            }
            Some(b't') => self.literal(b"true", Kind::Bool, 1),
            Some(b'f') => self.literal(b"false", Kind::Bool, 0),
            Some(b'n') => self.literal(b"null", Kind::Null, 0),
            Some(b'-' | b'0'..=b'9') => {
                let v = self.number()?;
                let mut n = Node::new(Kind::Int);
                n.int = v;
                self.new_node(n)
            }
            _ => Err(JsonError::Syntax),
        }
    }

    fn literal(&mut self, word: &[u8], kind: Kind, int: i64) -> Result<u32, JsonError> {
        for &w in word {
            self.expect(w)?;
        }
        let mut n = Node::new(kind);
        n.int = int;
        self.new_node(n)
    }

    fn number(&mut self) -> Result<i64, JsonError> {
        let negative = if self.peek() == Some(b'-') {
            self.pos = self.pos.saturating_add(1);
            true
        } else {
            false
        };
        let mut magnitude: u64 = 0;
        match self.bump() {
            Some(b'0') => {
                if negative {
                    return Err(JsonError::Number);
                }
                if matches!(self.peek(), Some(b'0'..=b'9')) {
                    return Err(JsonError::Number);
                }
            }
            Some(c @ b'1'..=b'9') => {
                magnitude = u64::from(c - b'0');
                while let Some(c @ b'0'..=b'9') = self.peek() {
                    self.pos = self.pos.saturating_add(1);
                    magnitude = magnitude
                        .checked_mul(10)
                        .and_then(|m| m.checked_add(u64::from(c - b'0')))
                        .filter(|m| *m <= MAX_SAFE_INTEGER)
                        .ok_or(JsonError::IntegerRange)?;
                }
            }
            _ => return Err(JsonError::Number),
        }
        if matches!(self.peek(), Some(b'.' | b'e' | b'E')) {
            return Err(JsonError::NotInteger);
        }
        // magnitude <= 2^53-1, so the conversion and negation cannot fail.
        let v = i64::try_from(magnitude).map_err(|_| JsonError::IntegerRange)?;
        Ok(if negative { -v } else { v })
    }

    fn hex4(&mut self) -> Result<u32, JsonError> {
        let mut v = 0u32;
        for _ in 0..4 {
            let d = self.bump().and_then(hex_digit).ok_or(JsonError::Escape)?;
            v = (v << 4) | d;
        }
        Ok(v)
    }

    /// Parse a string; returns its unescaped span in the text buffer.
    fn string(&mut self) -> Result<(u32, u32), JsonError> {
        self.expect(b'"')?;
        let start = self.text_count;
        let mut len = 0usize;
        loop {
            let c = self.bump().ok_or(JsonError::Syntax)?;
            let mut buf = [0u8; 4];
            let piece: &[u8] = match c {
                b'"' => break,
                0x00..=0x1F => return Err(JsonError::ControlCharacter),
                b'\\' => {
                    let e = self.bump().ok_or(JsonError::Syntax)?;
                    let code = match e {
                        b'"' => 0x22,
                        b'\\' => 0x5C,
                        b'/' => 0x2F,
                        b'b' => 0x08,
                        b'f' => 0x0C,
                        b'n' => 0x0A,
                        b'r' => 0x0D,
                        b't' => 0x09,
                        b'u' => {
                            let hi = self.hex4()?;
                            if (0xD800..=0xDBFF).contains(&hi) {
                                if self.bump() != Some(b'\\') || self.bump() != Some(b'u') {
                                    return Err(JsonError::Escape);
                                }
                                let lo = self.hex4()?;
                                if !(0xDC00..=0xDFFF).contains(&lo) {
                                    return Err(JsonError::Escape);
                                }
                                0x10000 + ((hi - 0xD800) << 10) + (lo - 0xDC00)
                            } else if (0xDC00..=0xDFFF).contains(&hi) || hi == 0 {
                                return Err(JsonError::Escape);
                            } else {
                                hi
                            }
                        }
                        _ => return Err(JsonError::Escape),
                    };
                    let ch = char::from_u32(code).ok_or(JsonError::Escape)?;
                    ch.encode_utf8(&mut buf).as_bytes()
                }
                _ => {
                    // The input is valid UTF-8 (checked up front), so raw
                    // bytes are copied as they are.
                    if let Some(b) = buf.get_mut(0) {
                        *b = c;
                    }
                    buf.get(..1).unwrap_or(&[])
                }
            };
            len = len.saturating_add(piece.len());
            if len > self.lim.max_string {
                return Err(JsonError::StringLength);
            }
            self.push_text(piece)?;
        }
        let s = u32::try_from(start).map_err(|_| JsonError::AllocLimit)?;
        let l = u32::try_from(len).map_err(|_| JsonError::AllocLimit)?;
        Ok((s, l))
    }

    fn object(&mut self, depth: usize) -> Result<u32, JsonError> {
        if depth > self.lim.max_depth {
            return Err(JsonError::Depth);
        }
        self.expect(b'{')?;
        let idx = self.new_node(Node::new(Kind::Object))?;
        self.ws()?;
        let mut count = 0usize;
        let mut last = NONE;
        if self.peek() == Some(b'}') {
            self.pos = self.pos.saturating_add(1);
            return Ok(idx);
        }
        loop {
            self.ws()?;
            if self.peek() != Some(b'"') {
                return Err(JsonError::Syntax);
            }
            let (ks, kl) = self.string()?;
            self.ws()?;
            self.expect(b':')?;
            self.ws()?;
            let child = self.value(depth.saturating_add(1))?;
            count = count.saturating_add(1);
            if count > self.lim.max_members {
                return Err(JsonError::TooManyMembers);
            }
            if let Some(n) = self.node_mut(child) {
                n.key_start = ks;
                n.key_len = kl;
            }
            self.link(idx, last, child);
            last = child;
            self.ws()?;
            match self.bump() {
                Some(b',') => continue,
                Some(b'}') => break,
                _ => return Err(JsonError::Syntax),
            }
        }
        if let Some(n) = self.node_mut(idx) {
            n.count = u32::try_from(count).unwrap_or(NONE);
        }
        if self.build.is_some() {
            self.check_duplicates(idx)?;
        }
        Ok(idx)
    }

    fn array(&mut self, depth: usize) -> Result<u32, JsonError> {
        if depth > self.lim.max_depth {
            return Err(JsonError::Depth);
        }
        self.expect(b'[')?;
        let idx = self.new_node(Node::new(Kind::Array))?;
        self.ws()?;
        let mut count = 0usize;
        let mut last = NONE;
        if self.peek() == Some(b']') {
            self.pos = self.pos.saturating_add(1);
            return Ok(idx);
        }
        loop {
            self.ws()?;
            let child = self.value(depth.saturating_add(1))?;
            count = count.saturating_add(1);
            if count > self.lim.max_elements {
                return Err(JsonError::TooManyElements);
            }
            self.link(idx, last, child);
            last = child;
            self.ws()?;
            match self.bump() {
                Some(b',') => continue,
                Some(b']') => break,
                _ => return Err(JsonError::Syntax),
            }
        }
        if let Some(n) = self.node_mut(idx) {
            n.count = u32::try_from(count).unwrap_or(NONE);
        }
        Ok(idx)
    }

    fn link(&mut self, parent: u32, last: u32, child: u32) {
        if last == NONE {
            if let Some(p) = self.node_mut(parent) {
                p.first_child = child;
            }
        } else if let Some(l) = self.node_mut(last) {
            l.next_sibling = child;
        }
    }

    fn check_duplicates(&self, obj: u32) -> Result<(), JsonError> {
        let Some(b) = self.build.as_ref() else {
            return Ok(());
        };
        let key = |i: u32| -> &[u8] {
            match b.nodes.get(i as usize) {
                Some(n) => span(&b.text, n.key_start, n.key_len),
                None => &[],
            }
        };
        let next = |i: u32| b.nodes.get(i as usize).map_or(NONE, |n| n.next_sibling);
        let first = b.nodes.get(obj as usize).map_or(NONE, |n| n.first_child);
        let mut a = first;
        while a != NONE {
            let mut c = next(a);
            while c != NONE {
                if key(a) == key(c) {
                    return Err(JsonError::DuplicateKey);
                }
                c = next(c);
            }
            a = next(a);
        }
        Ok(())
    }
}

fn span(text: &[u8], start: u32, len: u32) -> &[u8] {
    let s = start as usize;
    text.get(s..s.saturating_add(len as usize)).unwrap_or(&[])
}

/// A view of one value inside a [`Document`].
#[derive(Clone, Copy, Debug)]
pub struct Value<'a> {
    doc: &'a Document,
    idx: u32,
}

impl Document {
    /// The top-level object.
    pub fn root(&self) -> Value<'_> {
        Value { doc: self, idx: 0 }
    }

    fn node(&self, idx: u32) -> Option<&Node> {
        self.nodes.get(idx as usize)
    }
}

impl<'a> Value<'a> {
    fn node(&self) -> Option<&'a Node> {
        self.doc.node(self.idx)
    }

    /// The value's type.
    pub fn kind(&self) -> Kind {
        self.node().map_or(Kind::Null, |n| n.kind)
    }

    /// The string, if this is a string.
    pub fn as_str(&self) -> Option<&'a str> {
        let n = self.node()?;
        if n.kind != Kind::Str {
            return None;
        }
        core::str::from_utf8(span(&self.doc.text, n.str_start, n.str_len)).ok()
    }

    /// The integer, if this is an integer.
    pub fn as_int(&self) -> Option<i64> {
        let n = self.node()?;
        (n.kind == Kind::Int).then_some(n.int)
    }

    /// The boolean, if this is `true` or `false`.
    pub fn as_bool(&self) -> Option<bool> {
        let n = self.node()?;
        (n.kind == Kind::Bool).then_some(n.int != 0)
    }

    /// Number of members or elements (0 for scalars).
    pub fn len(&self) -> usize {
        self.node().map_or(0, |n| n.count as usize)
    }

    /// Whether this container has no members or elements.
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// The member key of this value inside its parent object ("" otherwise).
    pub fn key(&self) -> &'a str {
        match self.node() {
            Some(n) => {
                core::str::from_utf8(span(&self.doc.text, n.key_start, n.key_len)).unwrap_or("")
            }
            None => "",
        }
    }

    fn children(&self) -> Children<'a> {
        let first = match self.node() {
            Some(n) if matches!(n.kind, Kind::Object | Kind::Array) => n.first_child,
            _ => NONE,
        };
        Children {
            doc: self.doc,
            next: first,
        }
    }

    /// Members of an object, in document order (empty for other kinds).
    pub fn members(&self) -> impl Iterator<Item = (&'a str, Value<'a>)> {
        let is_obj = self.kind() == Kind::Object;
        self.children()
            .filter(move |_| is_obj)
            .map(|v| (v.key(), v))
    }

    /// Elements of an array, in order (empty for other kinds).
    pub fn elements(&self) -> impl Iterator<Item = Value<'a>> {
        let is_arr = self.kind() == Kind::Array;
        self.children().filter(move |_| is_arr)
    }

    /// The member named `key` of an object.
    pub fn get(&self, key: &str) -> Option<Value<'a>> {
        self.members().find(|(k, _)| *k == key).map(|(_, v)| v)
    }

    /// Element `i` of an array.
    pub fn at(&self, i: usize) -> Option<Value<'a>> {
        self.elements().nth(i)
    }

    /// JSON value equality: same kinds, same scalars, the same member names
    /// with equal values (member order ignored; keys are unique), the same
    /// elements in the same order.
    pub fn same_as(&self, other: &Value<'_>) -> bool {
        if self.kind() != other.kind() {
            return false;
        }
        match self.kind() {
            Kind::Null => true,
            Kind::Bool | Kind::Int => self.node().map(|n| n.int) == other.node().map(|n| n.int),
            Kind::Str => self.as_str() == other.as_str(),
            Kind::Array => {
                self.len() == other.len()
                    && self
                        .elements()
                        .zip(other.elements())
                        .all(|(a, b)| a.same_as(&b))
            }
            Kind::Object => {
                self.len() == other.len()
                    && self
                        .members()
                        .all(|(k, a)| other.get(k).is_some_and(|b| a.same_as(&b)))
            }
        }
    }

    /// JCS (RFC 8785) of this value.
    pub fn to_jcs(&self) -> String {
        let mut out = String::new();
        write_jcs(self, &[], &mut out);
        out
    }

    /// JCS of this object without the named top-level members.
    pub fn to_jcs_without(&self, skip: &[&str]) -> String {
        let mut out = String::new();
        write_jcs(self, skip, &mut out);
        out
    }
}

struct Children<'a> {
    doc: &'a Document,
    next: u32,
}

impl<'a> Iterator for Children<'a> {
    type Item = Value<'a>;
    fn next(&mut self) -> Option<Value<'a>> {
        if self.next == NONE {
            return None;
        }
        let idx = self.next;
        self.next = self.doc.node(idx).map_or(NONE, |n| n.next_sibling);
        Some(Value { doc: self.doc, idx })
    }
}

fn write_jcs_string(s: &str, out: &mut String) {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{08}' => out.push_str("\\b"),
            '\u{09}' => out.push_str("\\t"),
            '\u{0A}' => out.push_str("\\n"),
            '\u{0C}' => out.push_str("\\f"),
            '\u{0D}' => out.push_str("\\r"),
            c if (c as u32) < 0x20 => {
                let v = c as u32 as usize;
                out.push_str("\\u00");
                out.push(char::from(*HEX.get(v >> 4).unwrap_or(&b'0')));
                out.push(char::from(*HEX.get(v & 15).unwrap_or(&b'0')));
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

fn utf16_cmp(a: &str, b: &str) -> Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

fn write_jcs(v: &Value<'_>, skip: &[&str], out: &mut String) {
    match v.kind() {
        Kind::Null => out.push_str("null"),
        Kind::Bool => out.push_str(if v.as_bool() == Some(true) {
            "true"
        } else {
            "false"
        }),
        Kind::Int => {
            let n = v.as_int().unwrap_or(0);
            push_i64(n, out);
        }
        Kind::Str => write_jcs_string(v.as_str().unwrap_or(""), out),
        Kind::Array => {
            out.push('[');
            for (i, e) in v.elements().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_jcs(&e, &[], out);
            }
            out.push(']');
        }
        Kind::Object => {
            let mut members: Vec<(&str, Value<'_>)> =
                v.members().filter(|(k, _)| !skip.contains(k)).collect();
            members.sort_by(|(a, _), (b, _)| utf16_cmp(a, b));
            out.push('{');
            for (i, (k, m)) in members.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_jcs_string(k, out);
                out.push(':');
                write_jcs(m, &[], out);
            }
            out.push('}');
        }
    }
}

/// Decimal form of an integer.
pub(crate) fn push_i64(n: i64, out: &mut String) {
    if n < 0 {
        out.push('-');
    }
    push_u64(n.unsigned_abs(), out);
}

/// Decimal form of an unsigned integer (no sign, no leading zero).
pub(crate) fn push_u64(mut n: u64, out: &mut String) {
    let mut digits = [0u8; 20];
    let mut i = digits.len();
    loop {
        i = i.saturating_sub(1);
        if let Some(d) = digits.get_mut(i) {
            *d = b'0' + (n % 10) as u8;
        }
        n /= 10;
        if n == 0 || i == 0 {
            break;
        }
    }
    for &d in digits.get(i..).unwrap_or(&[]) {
        out.push(char::from(d));
    }
}

/// Decimal form of an unsigned integer as a new string.
pub fn u64_decimal(n: u64) -> String {
    let mut s = String::new();
    push_u64(n, &mut s);
    s
}
