use serde_json::json;

use super::*;

fn event(project: &str, adapter: &str, source: &str, target: &str, name: &str) -> Event {
    Event::decode(&json!({
        "id": "evt_1", "tenant": "t", "project": project, "adapter": adapter, "source": source,
        "target": target, "event": name, "at": "", "body": {}
    }))
    .unwrap()
}

#[test]
fn a_short_pattern_is_widened_to_the_full_address() {
    assert_eq!(address_pattern("github:push"), "*:*:github:**:push");
    assert_eq!(
        address_pattern("*:github:gh:**:push"),
        "*:github:gh:**:push"
    );
    assert_eq!(address_pattern("push"), "push");
    assert_eq!(address_pattern("a:b:c"), "a:b:c");
}

#[test]
fn a_star_matches_within_a_part_and_a_double_star_across() {
    let pr = event(
        "shop",
        "github",
        "gh",
        "acme/shop:pull:12",
        "pull_request.opened",
    );
    assert!(matches_pattern(&pr, ["gh:pull_request.*"]));
    assert!(matches_pattern(&pr, ["gh:*"]));
    assert!(matches_pattern(
        &pr,
        ["shop:github:gh:**:pull_request.opened"]
    ));
    assert!(!matches_pattern(
        &pr,
        ["shop:github:gh:*:pull_request.opened"]
    ));
    assert!(matches_pattern(&pr, ["**"]));
    assert!(matches_pattern(&pr, ["***"]));
    assert!(!matches_pattern(&pr, ["gh:push", "ci:*"]));
    assert!(matches_pattern(&pr, ["gh:push", "gh:pull_request.opened"]));
    assert!(!matches_pattern(&pr, Vec::<String>::new()));
}

#[test]
fn characters_are_compared_whole() {
    let accented = event("café", "github", "gh", "t", "é.created");
    assert!(matches_pattern(&accented, ["gh:é.*"]));
    assert!(!matches_pattern(&accented, ["gh:e.*"]));
}

#[test]
fn compiled_patterns_say_whether_there_are_any() {
    assert!(Patterns::new(Vec::<&str>::new()).is_empty());
    assert!(!Patterns::new(["gh:push"]).is_empty());
}
