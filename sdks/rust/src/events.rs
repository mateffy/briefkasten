//! The event envelope, as the gateway sends it to every subscriber it is routed to.

use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::{Map, Value};

/// One event. Ids are stable: a client that sees one twice (at-least-once delivery) may drop the
/// second. Fields the gateway adds beyond these are ignored.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Event {
    /// Gateway-generated and time-ordered; a client resumes after the last one it saw.
    pub id: String,
    /// Whose event it is. A stream only ever carries one tenant's events.
    pub tenant: String,
    /// The project the receiving source belongs to.
    pub project: String,
    /// The adapter that verified and normalised the delivery, e.g. `github`.
    pub adapter: String,
    /// The source (one webhook sender) that received it.
    pub source: String,
    /// The adapter-defined address inside the source, e.g. `octo/repo:pull:12`.
    pub target: String,
    /// The adapter-defined event name, e.g. `pull_request.opened`.
    pub event: String,
    /// When the gateway accepted it (ISO 8601).
    pub at: String,
    /// The adapter's normalised payload; empty when it has nothing to add.
    pub body: Map<String, Value>,
    /// A sample sent with `briefkasten source test`, not a provider's.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub test: bool,
}

impl Event {
    /// The address patterns match against: `project:adapter:source:target:event`.
    pub fn address(&self) -> String {
        [
            &self.project,
            &self.adapter,
            &self.source,
            &self.target,
            &self.event,
        ]
        .map(String::as_str)
        .join(":")
    }

    /// The body read into a type of the app's.
    ///
    /// ```
    /// # let event = briefkasten::Event {
    /// #     id: "evt_1".into(), tenant: "t".into(), project: "p".into(), adapter: "github".into(),
    /// #     source: "gh".into(), target: "acme/shop".into(), event: "push".into(), at: "".into(),
    /// #     body: serde_json::json!({ "ref": "refs/heads/main" }).as_object().unwrap().clone(),
    /// #     test: false,
    /// # };
    /// #[derive(serde::Deserialize)]
    /// struct Push {
    ///     r#ref: String,
    /// }
    /// let push: Push = event.body_as()?;
    /// assert_eq!(push.r#ref, "refs/heads/main");
    /// # Ok::<(), serde_json::Error>(())
    /// ```
    pub fn body_as<T: DeserializeOwned>(&self) -> Result<T, serde_json::Error> {
        serde_json::from_value(Value::Object(self.body.clone()))
    }

    /// Reads an envelope; `None` for one that is not (a missing or empty field, a body that is
    /// not an object).
    pub(crate) fn decode(value: &Value) -> Option<Event> {
        let field = |name: &str| {
            value[name]
                .as_str()
                .filter(|text| !text.is_empty())
                .map(str::to_owned)
        };
        let test = match &value["test"] {
            Value::Null => false,
            other => other.as_bool()?,
        };
        Some(Event {
            id: field("id")?,
            tenant: field("tenant")?,
            project: field("project")?,
            adapter: field("adapter")?,
            source: field("source")?,
            target: field("target")?,
            event: field("event")?,
            at: value["at"].as_str()?.to_owned(),
            body: value["body"].as_object()?.clone(),
            test,
        })
    }
}

#[cfg(test)]
#[path = "events_test.rs"]
mod tests;
