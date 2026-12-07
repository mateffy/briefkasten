package main

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func profile(t *testing.T, text string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "cover.out")
	if err := os.WriteFile(path, []byte(text), 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

func check(args ...string) (int, string, string) {
	var stdout, stderr bytes.Buffer
	code := run(args, &stdout, &stderr)
	return code, stdout.String(), stderr.String()
}

func TestEveryBlockCovered(t *testing.T) {
	path := profile(t, "mode: atomic\na.go:1.1,2.2 1 3\na.go:3.1,4.2 2 1\na.go:5.1,5.1 0 0\n")
	code, stdout, _ := check(path)
	if code != 0 || stdout != "covercheck: all 2 blocks covered\n" {
		t.Fatalf("%d %q", code, stdout)
	}
}

func TestABlockNotCoveredIsNamed(t *testing.T) {
	path := profile(t, "mode: set\na.go:1.1,2.2 1 1\nb.go:7.3,9.2 1 0\nc.go:1.1,1.9 1 0\n")
	code, _, stderr := check(path)
	if code != 1 || !strings.Contains(stderr, "not covered: b.go:7.3,9.2\nnot covered: c.go:1.1,1.9\n") ||
		!strings.Contains(stderr, "2 of 3 blocks not covered") {
		t.Fatalf("%d %q", code, stderr)
	}
}

func TestABlockCoveredByAnotherPackageCounts(t *testing.T) {
	first := profile(t, "mode: set\na.go:1.1,2.2 1 0\n")
	second := profile(t, "mode: set\na.go:1.1,2.2 1 1\n")
	if code, _, stderr := check(first, second); code != 0 {
		t.Fatal(stderr)
	}
}

func TestAnEmptyProfileFails(t *testing.T) {
	code, _, stderr := check(profile(t, "mode: set\n"))
	if code != 1 || !strings.Contains(stderr, "no statements") {
		t.Fatalf("%d %q", code, stderr)
	}
}

func TestUsage(t *testing.T) {
	if code, _, stderr := check(); code != 2 || !strings.Contains(stderr, "usage") {
		t.Fatalf("%d %q", code, stderr)
	}
}

func TestAMissingProfile(t *testing.T) {
	if code, _, stderr := check(filepath.Join(t.TempDir(), "none.out")); code != 2 || !strings.Contains(stderr, "none.out") {
		t.Fatalf("%d %q", code, stderr)
	}
}

func TestUnreadableProfiles(t *testing.T) {
	for _, text := range []string{
		"not a profile\n",
		"mode: set\na.go:1.1,2.2 1\n",
		"mode: set\na.go:1.1,2.2 1 x\n",
		"mode: set\na.go:1.1,2.2 x 1\n",
		"mode: set\n" + strings.Repeat("x", 70_000) + "\n",
	} {
		if code, _, stderr := check(profile(t, text)); code != 2 || !strings.HasPrefix(stderr, "covercheck: ") {
			t.Fatalf("%q: %d %q", text[:20], code, stderr)
		}
	}
}

func TestMainExitsWithTheCode(t *testing.T) {
	saved, savedArgs := exit, os.Args
	defer func() { exit, os.Args = saved, savedArgs }()
	var code int
	exit = func(c int) { code = c }
	os.Args = []string{"covercheck"}
	main()
	if code != 2 {
		t.Fatal(code)
	}
}
