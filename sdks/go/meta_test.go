package briefkasten_test

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The rules every file of this library keeps: a colocated test for each source file, and the
// coverage gate wired into CI.

func TestEverySourceFileHasItsTest(t *testing.T) {
	err := filepath.WalkDir(".", func(path string, entry os.DirEntry, err error) error {
		if err != nil || entry.IsDir() || !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
			return err
		}
		test := strings.TrimSuffix(path, ".go") + "_test.go"
		if _, err := os.Stat(test); err != nil {
			t.Errorf("%s has no %s", path, test)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

// ciWorkflow finds the CI workflow: at the root of the public repository, or the mirror's
// template in the monorepo.
func ciWorkflow(t *testing.T) string {
	dir, _ := os.Getwd()
	for {
		for _, candidate := range []string{
			filepath.Join(dir, ".github", "workflows", "ci.yml"),
			filepath.Join(dir, "scripts", "briefkasten-mirror", ".github", "workflows", "ci.yml"),
		} {
			if data, err := os.ReadFile(candidate); err == nil && strings.Contains(string(data), "sdks/go") {
				return string(data)
			}
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			t.Fatal("no CI workflow above this folder")
		}
		dir = parent
	}
}

func TestCIHoldsTheCoverageGate(t *testing.T) {
	workflow := ciWorkflow(t)
	for _, step := range []string{"go vet ./...", "gofmt -l", "staticcheck", "go test -race -coverprofile=cover.out ./...", "go run ./internal/covercheck cover.out"} {
		if !strings.Contains(workflow, step) {
			t.Errorf("CI does not run %q", step)
		}
	}
}
