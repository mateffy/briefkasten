//! Patterns: globs over an event's address, as filters and as handlers' patterns.
//!
//! A pattern is a glob over `source:event` (`github:pull_request.*`) or over the whole address
//! `project:adapter:source:target:event` (`acme-shop:github:*:**`). `*` matches within one part,
//! `**` across parts.

use crate::events::Event;

/// The full address glob a pattern means: a short pattern (exactly two parts) is the full
/// address with any project, adapter and target, `*:*:<source>:**:<event>`; any other is
/// itself.
///
/// ```
/// assert_eq!(briefkasten::address_pattern("github:push"), "*:*:github:**:push");
/// assert_eq!(briefkasten::address_pattern("acme:github:*:**"), "acme:github:*:**");
/// ```
pub fn address_pattern(pattern: &str) -> String {
    match pattern.split_once(':') {
        Some((source, event)) if !event.contains(':') => format!("*:*:{source}:**:{event}"),
        _ => pattern.to_owned(),
    }
}

/// Whether the event's address matches any of the patterns (short or full).
pub fn matches_pattern<I, S>(event: &Event, patterns: I) -> bool
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    Patterns::new(patterns).matches(event)
}

/// One part of a glob.
#[derive(Debug, Clone, PartialEq)]
enum Token {
    /// This character.
    Literal(char),
    /// `*`: a run of anything but `:`.
    Star,
    /// `**`: a run of anything.
    Any,
}

/// A glob, compiled.
#[derive(Debug, Clone)]
struct Glob(Vec<Token>);

impl Glob {
    fn new(glob: &str) -> Self {
        let mut tokens = Vec::new();
        let mut chars = glob.chars().peekable();
        while let Some(c) = chars.next() {
            tokens.push(match c {
                '*' if chars.next_if_eq(&'*').is_some() => Token::Any,
                '*' => Token::Star,
                c => Token::Literal(c),
            });
        }
        Glob(tokens)
    }

    /// Whether the whole text matches: matched[j] is whether the tokens so far match the
    /// text's first j characters.
    fn matches(&self, text: &str) -> bool {
        let text: Vec<char> = text.chars().collect();
        let mut matched = vec![false; text.len() + 1];
        matched[0] = true;
        for token in &self.0 {
            let mut next = vec![false; text.len() + 1];
            for j in 0..=text.len() {
                next[j] = match token {
                    Token::Literal(c) => j > 0 && matched[j - 1] && text[j - 1] == *c,
                    Token::Star => matched[j] || (j > 0 && next[j - 1] && text[j - 1] != ':'),
                    Token::Any => matched[j] || (j > 0 && next[j - 1]),
                };
            }
            matched = next;
        }
        matched[text.len()]
    }
}

/// Patterns (short or full), compiled against an event's address.
#[derive(Debug, Clone)]
pub(crate) struct Patterns(Vec<Glob>);

impl Patterns {
    pub(crate) fn new<I, S>(patterns: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: AsRef<str>,
    {
        Patterns(
            patterns
                .into_iter()
                .map(|pattern| Glob::new(&address_pattern(pattern.as_ref())))
                .collect(),
        )
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    /// Whether the event's address matches any of them.
    pub(crate) fn matches(&self, event: &Event) -> bool {
        let address = event.address();
        self.0.iter().any(|glob| glob.matches(&address))
    }
}

#[cfg(test)]
#[path = "patterns_test.rs"]
mod tests;
