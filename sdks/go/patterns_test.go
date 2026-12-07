package briefkasten

import "testing"

func TestAddressPattern(t *testing.T) {
	cases := map[string]string{
		"github:pull_request.*": "*:*:github:**:pull_request.*",
		"acme-shop:github:*:**": "acme-shop:github:*:**",
		"*:*:ci:**:deploy.*":    "*:*:ci:**:deploy.*",
		"github":                "github",
		"a:b:c":                 "a:b:c",
	}
	for pattern, want := range cases {
		if got := AddressPattern(pattern); got != want {
			t.Errorf("%s: %s", pattern, got)
		}
	}
}

func TestAGlobMatchesItsAddresses(t *testing.T) {
	cases := []struct {
		glob    string
		address string
		match   bool
	}{
		{"github:*", "github:push", true},
		{"github:*", "github:acme/shop:push", false},
		{"github:**", "github:acme/shop:push", true},
		{"a.b", "a.b", true},
		{"a.b", "axb", false},
		{"(x)+[y]", "(x)+[y]", true},
		{"ü:*", "ü:é", true},
	}
	for _, c := range cases {
		if got := compileFilter(c.glob).MatchString(c.address); got != c.match {
			t.Errorf("%s against %s: %v", c.glob, c.address, got)
		}
	}
}

func TestMatchesPattern(t *testing.T) {
	event := &Event{Project: "acme-shop", Adapter: "github", Source: "gh", Target: "acme/shop:pull:12", Event: "pull_request.opened"}
	if !MatchesPattern(event, "gh:pull_request.*") || !MatchesPattern(event, "ci:*", "*:github:gh:**:pull_request.opened") {
		t.Fatal("did not match")
	}
	if MatchesPattern(event, "ci:deploy.*") || MatchesPattern(event) {
		t.Fatal("matched")
	}
}
