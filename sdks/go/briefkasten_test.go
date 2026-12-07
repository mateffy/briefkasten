package briefkasten

import (
	"regexp"
	"testing"
)

func TestTheUserAgentNamesTheLibraryAndTheProtocol(t *testing.T) {
	// The conformance gateway's check of a native SDK's User-Agent.
	shape := regexp.MustCompile(`^briefkasten-[a-z]+/\d+\.\d+\.\d+\S* \(protocol \d+\.\d+\)$`)
	if !shape.MatchString(userAgent) || userAgent != "briefkasten-go/"+Version+" (protocol 1.1)" {
		t.Fatal(userAgent)
	}
}
