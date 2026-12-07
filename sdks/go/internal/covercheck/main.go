// Command covercheck fails when a coverage profile has a statement no test ran: go test -cover
// reports per package only, and this library is held to 100% of statements per file.
//
//	go test -coverprofile=cover.out ./... && go run ./internal/covercheck cover.out
//
// It names each block that never ran (file:line.column,line.column), and answers 1 when there is one.
package main

import (
	"bufio"
	"fmt"
	"io"
	"os"
	"sort"
	"strconv"
	"strings"
)

// exit ends the process; a test replaces it.
var exit = os.Exit

func main() {
	exit(run(os.Args[1:], os.Stdout, os.Stderr))
}

// run checks the profiles named in args; it answers the exit code.
func run(args []string, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		fmt.Fprintln(stderr, "usage: covercheck <coverprofile>…")
		return 2
	}
	counts := map[string]int{}
	for _, path := range args {
		file, err := os.Open(path)
		if err != nil {
			fmt.Fprintln(stderr, "covercheck:", err)
			return 2
		}
		err = read(file, counts)
		file.Close()
		if err != nil {
			fmt.Fprintf(stderr, "covercheck: %s: %v\n", path, err)
			return 2
		}
	}
	var missed []string
	for block, count := range counts {
		if count == 0 {
			missed = append(missed, block)
		}
	}
	if len(counts) == 0 {
		fmt.Fprintln(stderr, "covercheck: the profile has no statements")
		return 1
	}
	if len(missed) > 0 {
		sort.Strings(missed)
		for _, block := range missed {
			fmt.Fprintln(stderr, "not covered:", block)
		}
		fmt.Fprintf(stderr, "covercheck: %d of %d blocks not covered\n", len(missed), len(counts))
		return 1
	}
	fmt.Fprintf(stdout, "covercheck: all %d blocks covered\n", len(counts))
	return 0
}

// read adds a profile's blocks with statements to counts: a block run by any test is covered. A line is
// `file:startLine.startCol,endLine.endCol statements count`, after a `mode:` line.
func read(profile io.Reader, counts map[string]int) error {
	lines := bufio.NewScanner(profile)
	first := true
	for lines.Scan() {
		line := lines.Text()
		if first {
			first = false
			if !strings.HasPrefix(line, "mode: ") {
				return fmt.Errorf("not a coverage profile: %q", line)
			}
			continue
		}
		fields := strings.Fields(line)
		if len(fields) != 3 {
			return fmt.Errorf("unreadable line %q", line)
		}
		statements, err := strconv.Atoi(fields[1])
		if err != nil {
			return fmt.Errorf("unreadable statements in %q", line)
		}
		count, err := strconv.Atoi(fields[2])
		if err != nil {
			return fmt.Errorf("unreadable count in %q", line)
		}
		// An empty block (a case without a body) has no statement to run.
		if statements > 0 {
			counts[fields[0]] += count
		}
	}
	return lines.Err()
}
