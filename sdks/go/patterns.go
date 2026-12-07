package briefkasten

import (
	"regexp"
	"strings"
)

// AddressPattern is the full address glob a pattern means. A pattern is a glob over
// source:event (github:pull_request.*) or over the whole address
// project:adapter:source:target:event (acme-shop:github:*:**); `*` matches within one part,
// `**` across parts. A short pattern (exactly two parts) is the full address with any project,
// adapter and target: *:*:<source>:**:<event>.
func AddressPattern(pattern string) string {
	parts := strings.Split(pattern, ":")
	if len(parts) == 2 {
		return "*:*:" + parts[0] + ":**:" + parts[1]
	}
	return pattern
}

// compileFilter compiles a glob to an anchored expression: `*` is a run of anything but `:`,
// `**` is anything, everything else is literal.
func compileFilter(glob string) *regexp.Regexp {
	var pattern strings.Builder
	pattern.WriteString("^")
	for index := 0; index < len(glob); index++ {
		switch {
		case strings.HasPrefix(glob[index:], "**"):
			pattern.WriteString(".*")
			index++
		case glob[index] == '*':
			pattern.WriteString("[^:]*")
		default:
			pattern.WriteString(regexp.QuoteMeta(glob[index : index+1]))
		}
	}
	pattern.WriteString("$")
	return regexp.MustCompile(pattern.String())
}

// compilePatterns compiles patterns (short or full) against an event's address.
func compilePatterns(patterns []string) []*regexp.Regexp {
	compiled := make([]*regexp.Regexp, len(patterns))
	for index, pattern := range patterns {
		compiled[index] = compileFilter(AddressPattern(pattern))
	}
	return compiled
}

// matchesCompiled is whether the event's address matches any of the compiled patterns.
func matchesCompiled(patterns []*regexp.Regexp, event *Event) bool {
	address := event.Address()
	for _, pattern := range patterns {
		if pattern.MatchString(address) {
			return true
		}
	}
	return false
}

// MatchesPattern is whether the event's address matches any of the patterns (short or full).
func MatchesPattern(event *Event, patterns ...string) bool {
	return matchesCompiled(compilePatterns(patterns), event)
}
