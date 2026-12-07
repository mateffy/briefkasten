package briefkasten_test

// The conformance runner: every scenario of packages/briefkasten-conformance over every transport
// it lists, played by the conformance gateway against this library, as the suite's README says
// (its "runner contract"). The gateway checks the wire and compares what the app saw.

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	briefkasten "github.com/mateffy/briefkasten/sdks/go"
)

const (
	// stopWait is how long a run waits for its stop at most.
	stopWait = 60 * time.Second
	// finalGrace is how long a client that should end by itself still gets after the script.
	finalGrace = 2 * time.Second
	// closeWait is how long closing the client may take before the run reports anyway.
	closeWait = 15 * time.Second
	// defaultJobs is how many runs go at once unless BRIEFKASTEN_CONFORMANCE_JOBS says: the runs
	// wait on timers and the network, so many fit (the suite's README, "The runner contract").
	defaultJobs = 32
)

// jobs is how many runs go at once: BRIEFKASTEN_CONFORMANCE_JOBS, else defaultJobs.
func jobs(t *testing.T) int {
	given := os.Getenv("BRIEFKASTEN_CONFORMANCE_JOBS")
	if given == "" {
		return defaultJobs
	}
	n, err := strconv.Atoi(given)
	if err != nil || n < 1 {
		t.Fatalf("BRIEFKASTEN_CONFORMANCE_JOBS is a positive whole number, not %q", given)
	}
	return n
}

// suiteDir finds packages/briefkasten-conformance: BRIEFKASTEN_CONFORMANCE, else walking up.
func suiteDir(t *testing.T) string {
	if dir := os.Getenv("BRIEFKASTEN_CONFORMANCE"); dir != "" {
		return dir
	}
	dir, _ := os.Getwd()
	for {
		candidate := filepath.Join(dir, "packages", "briefkasten-conformance")
		if _, err := os.Stat(filepath.Join(candidate, "scenarios")); err == nil {
			return candidate
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			t.Fatal("no packages/briefkasten-conformance above this folder; set BRIEFKASTEN_CONFORMANCE")
		}
		dir = parent
	}
}

// gateway is the conformance gateway this run started.
type gateway struct {
	url   string
	stdin io.Closer
	cmd   *exec.Cmd
}

func startGateway(t *testing.T, suite string) *gateway {
	binary := filepath.Join(suite, "dist", "gateway.mjs")
	if _, err := os.Stat(binary); err != nil {
		t.Fatalf("%s is missing: build it with\n  pnpm install && pnpm --filter \"@briefkasten/conformance...\" run build", binary)
	}
	cmd := exec.Command("node", binary, "--port", "0", "--stdin")
	cmd.Stderr = os.Stderr
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatalf("starting the conformance gateway: %v", err)
	}
	line, err := bufio.NewReader(stdout).ReadString('\n')
	if err != nil {
		t.Fatalf("reading the conformance gateway's address: %v", err)
	}
	var started struct {
		URL      string `json:"url"`
		Protocol string `json:"protocol"`
	}
	if err := json.Unmarshal([]byte(line), &started); err != nil {
		t.Fatalf("the conformance gateway said %q: %v", line, err)
	}
	go func() { _, _ = io.Copy(io.Discard, stdout) }()
	return &gateway{url: started.URL, stdin: stdin, cmd: cmd}
}

func (g *gateway) close() {
	_ = g.stdin.Close()
	_ = g.cmd.Wait()
}

// scenarioFile is as much of a scenario as choosing its runs needs.
type scenarioFile struct {
	Name       string   `json:"name"`
	Protocol   string   `json:"protocol"`
	Transports []string `json:"transports"`
	Pending    string   `json:"pending"`
	Serial     bool     `json:"serial"`
}

func loadScenarios(t *testing.T, suite string) []scenarioFile {
	var found []scenarioFile
	root := filepath.Join(suite, "scenarios")
	err := filepath.WalkDir(root, func(path string, entry fs.DirEntry, err error) error {
		if err != nil || entry.IsDir() || !strings.HasSuffix(path, ".json") || path == filepath.Join(root, "events.json") {
			return err
		}
		data, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		var scenario scenarioFile
		if err := json.Unmarshal(data, &scenario); err != nil {
			return fmt.Errorf("%s: %w", path, err)
		}
		found = append(found, scenario)
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	sort.Slice(found, func(a, b int) bool { return found[a].Name < found[b].Name })
	return found
}

// runsFor is whether a scenario of that protocol version runs for a client that claims client.
func runsFor(scenario, client string) bool {
	s := strings.SplitN(scenario, ".", 2)
	c := strings.SplitN(client, ".", 2)
	sMinor, _ := strconv.Atoi(s[1])
	cMinor, _ := strconv.Atoi(c[1])
	return s[0] == c[0] && sMinor <= cMinor
}

func TestConformance(t *testing.T) {
	suite := suiteDir(t)
	g := startGateway(t, suite)
	t.Cleanup(g.close)
	// The runs go from goroutines of their own, at most jobs at once, so `go test -parallel`
	// (GOMAXPROCS by default) does not bound them: they wait, they do not compute.
	// The serial scenarios go first, together and with nothing else; then the rest.
	slots := make(chan struct{}, jobs(t))
	scenarios := loadScenarios(t, suite)
	for _, serial := range []bool{true, false} {
		var runs sync.WaitGroup
		for _, scenario := range scenarios {
			if scenario.Serial != serial || !runsFor(scenario.Protocol, briefkasten.ProtocolVersion) {
				continue
			}
			for _, transport := range scenario.Transports {
				runs.Add(1)
				go func() {
					defer runs.Done()
					slots <- struct{}{}
					defer func() { <-slots }()
					t.Run(scenario.Name+" over "+transport, func(t *testing.T) {
						if scenario.Pending != "" {
							t.Skip(scenario.Pending)
						}
						runScenario(t, g.url, scenario.Name, transport)
					})
				}()
			}
		}
		runs.Wait()
	}
}

// clientSpec is the session's client: what the runner makes and does.
type clientSpec struct {
	API       string            `json:"api"`
	Options   specOptions       `json:"options"`
	Env       map[string]string `json:"env"`
	Handlers  []handlerSpec     `json:"handlers"`
	StopAfter map[string]any    `json:"stopAfter"`
}

type specOptions struct {
	URL              string                    `json:"url"`
	Token            *string                   `json:"token"`
	Transport        string                    `json:"transport"`
	Filters          []string                  `json:"filters"`
	Project          string                    `json:"project"`
	Since            string                    `json:"since"`
	ReconnectDelayMs int                       `json:"reconnectDelayMs"`
	Receipts         bool                      `json:"receipts"`
	Instance         string                    `json:"instance"`
	Prefetch         int                       `json:"prefetch"`
	Concurrency      int                       `json:"concurrency"`
	MaxRunMs         int                       `json:"maxRunMs"`
	RedactError      *briefkasten.ReceiptError `json:"redactError"`
	DrainMs          *int                      `json:"drainMs"`
	OnEvent          bool                      `json:"onEvent"`
	OnHello          bool                      `json:"onHello"`
	OnGap            bool                      `json:"onGap"`
	PingMs           int                       `json:"pingMs"`
}

type handlerSpec struct {
	Pattern   json.RawMessage                         `json:"pattern"`
	Do        []map[string]json.RawMessage            `json:"do"`
	OnAttempt map[string][]map[string]json.RawMessage `json:"onAttempt"`
}

// patterns is the handler's pattern, or its patterns.
func (h handlerSpec) patterns() []string {
	var one string
	if json.Unmarshal(h.Pattern, &one) == nil {
		return []string{one}
	}
	var many []string
	_ = json.Unmarshal(h.Pattern, &many)
	return many
}

// recorder keeps what the app saw, in order, and how many events ran at once at most.
type recorder struct {
	mu            sync.Mutex
	observations  []any
	active        int
	maxConcurrent int
	open          bool
	errors        map[*briefkasten.Error]map[string]any
}

func newRecorder() *recorder {
	return &recorder{open: true, errors: map[*briefkasten.Error]map[string]any{}}
}

func (r *recorder) add(observation any) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.open {
		r.observations = append(r.observations, observation)
	}
}

func (r *recorder) started() {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.active++
	r.maxConcurrent = max(r.maxConcurrent, r.active)
}

func (r *recorder) finished() {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.active--
}

// error records an error the client reported: once, final when the client ended on it.
func (r *recorder) error(err error, final bool) {
	var known *briefkasten.Error
	if !errors.As(err, &known) {
		r.add(map[string]any{"error": map[string]any{"final": final}})
		return
	}
	r.mu.Lock()
	if !r.open {
		r.mu.Unlock()
		return
	}
	if seen, ok := r.errors[known]; ok {
		if final {
			seen["final"] = true
		}
		r.mu.Unlock()
		return
	}
	observed := map[string]any{"code": string(known.Code), "final": final}
	r.errors[known] = observed
	r.mu.Unlock()
	r.add(map[string]any{"error": observed})
}

// namedError is an error with the type a scenario names.
type namedError struct {
	message string
	kind    string
}

func (e *namedError) Error() string     { return e.message }
func (e *namedError) ErrorType() string { return e.kind }

// errorFrom is an error the way a scenario names one: its message, and its type when given.
func errorFrom(raw json.RawMessage) error {
	var spec struct {
		Message string `json:"message"`
		Type    string `json:"type"`
	}
	_ = json.Unmarshal(raw, &spec)
	if spec.Type == "" {
		return errors.New(spec.Message)
	}
	return &namedError{message: spec.Message, kind: spec.Type}
}

// target is one event as a handler gets it, with what settles it.
type target struct {
	event    *briefkasten.Event
	delivery *briefkasten.DeliveryInfo
	ctx      context.Context
	ack      func()
	nack     func(briefkasten.Nack)
}

// actionsFor is what a handler does for an event: its attempt's actions, or its own.
func actionsFor(h handlerSpec, at target) []map[string]json.RawMessage {
	attempt := 1
	if at.delivery != nil {
		attempt = at.delivery.Attempt
	}
	if actions, ok := h.OnAttempt[strconv.Itoa(attempt)]; ok {
		return actions
	}
	return h.Do
}

// perform runs a handler's actions, one after another, recording what they say.
func perform(actions []map[string]json.RawMessage, at target, r *recorder) error {
	for _, action := range actions {
		for name, value := range action {
			switch name {
			case "return":
				return nil
			case "throw":
				return errorFrom(value)
			case "throwAlreadyRunning":
				var spec struct {
					RemainingMs int `json:"remainingMs"`
				}
				_ = json.Unmarshal(value, &spec)
				return &briefkasten.AlreadyRunning{Key: at.event.ID, Remaining: time.Duration(spec.RemainingMs) * time.Millisecond}
			case "throwReceiptFailure":
				var spec briefkasten.ReceiptError
				_ = json.Unmarshal(value, &spec)
				return &briefkasten.ReceiptFailure{Message: spec.Message, Receipt: spec}
			case "ack":
				at.ack()
			case "nack":
				var spec struct {
					RetryIn *int            `json:"retryIn"`
					Error   json.RawMessage `json:"error"`
				}
				_ = json.Unmarshal(value, &spec)
				var nack briefkasten.Nack
				if spec.RetryIn != nil {
					nack.RetryIn = time.Duration(*spec.RetryIn) * time.Second
					nack.RetryNow = *spec.RetryIn == 0
				}
				if spec.Error != nil {
					nack.Err = errorFrom(spec.Error)
				}
				at.nack(nack)
			case "sleep":
				var ms int
				_ = json.Unmarshal(value, &ms)
				time.Sleep(time.Duration(ms) * time.Millisecond)
			case "waitCancelled":
				var spec struct {
					MaxMs int `json:"maxMs"`
				}
				_ = json.Unmarshal(value, &spec)
				began := time.Now()
				id := at.event.ID
				if at.delivery != nil {
					id = at.delivery.ID
				}
				select {
				case <-at.ctx.Done():
					r.add(map[string]any{"cancelled": id, "afterMs": time.Since(began).Milliseconds()})
				case <-time.After(time.Duration(spec.MaxMs) * time.Millisecond):
					r.add(map[string]any{"notCancelled": id})
				}
			case "record":
				var tag string
				_ = json.Unmarshal(value, &tag)
				r.add(map[string]any{"record": tag})
			case "recordEvent":
				e := at.event
				envelope := map[string]any{
					"id": e.ID, "tenant": e.Tenant, "project": e.Project, "adapter": e.Adapter,
					"source": e.Source, "target": e.Target, "event": e.Event, "at": e.At, "body": e.Body,
				}
				if e.Test {
					envelope["test"] = true
				}
				r.add(map[string]any{"envelope": envelope})
			}
		}
	}
	return nil
}

// eventObservation is an event handed on: its id, and its attempt when it has a delivery.
func eventObservation(at target) map[string]any {
	if at.delivery == nil {
		return map[string]any{"event": at.event.ID}
	}
	return map[string]any{"event": at.event.ID, "attempt": at.delivery.Attempt}
}

// envLock keeps the runs that set environment variables apart from the clients being made.
var envLock sync.RWMutex

// withEnv sets environment variables while make runs, and puts them back.
func withEnv(env map[string]string, make func()) {
	if len(env) == 0 {
		envLock.RLock()
		defer envLock.RUnlock()
		make()
		return
	}
	envLock.Lock()
	defer envLock.Unlock()
	for key, value := range env {
		saved, had := os.LookupEnv(key)
		_ = os.Setenv(key, value)
		defer func() {
			if had {
				_ = os.Setenv(key, saved)
			} else {
				_ = os.Unsetenv(key)
			}
		}()
	}
	make()
}

// running is a client of a run: it ends by itself (a final error) or when closed.
type running struct {
	ended chan struct{}
	close func()
}

func durationMs(ms int) time.Duration { return time.Duration(ms) * time.Millisecond }

func drainOf(spec specOptions) time.Duration {
	if spec.DrainMs == nil {
		return 0
	}
	if *spec.DrainMs == 0 {
		return -1
	}
	return durationMs(*spec.DrainMs)
}

func redactOf(spec specOptions) func(error) briefkasten.ReceiptError {
	if spec.RedactError == nil {
		return nil
	}
	redacted := *spec.RedactError
	return func(error) briefkasten.ReceiptError { return redacted }
}

func helloOf(spec specOptions, r *recorder) func(briefkasten.Hello) {
	if !spec.OnHello {
		return nil
	}
	return func(hello briefkasten.Hello) { r.add(map[string]any{"hello": hello.Instance}) }
}

func gapOf(spec specOptions, r *recorder) func(string) {
	if !spec.OnGap {
		return nil
	}
	return func(since string) { r.add(map[string]any{"gap": since}) }
}

func tokenOf(spec specOptions) string {
	if spec.Token == nil {
		return ""
	}
	return *spec.Token
}

// runInbox is Connect with the scenario's handlers, run until closed.
func runInbox(spec clientSpec, r *recorder) running {
	o := spec.Options
	options := briefkasten.Options{
		URL: o.URL, Token: tokenOf(o), Filters: o.Filters, Project: o.Project, Since: o.Since,
		Transport: briefkasten.Transport(o.Transport), ReconnectDelay: durationMs(o.ReconnectDelayMs),
		Receipts: o.Receipts, Instance: o.Instance, Prefetch: o.Prefetch, Concurrency: o.Concurrency,
		MaxRun: durationMs(o.MaxRunMs), RedactError: redactOf(o), Drain: drainOf(o),
		Ping: durationMs(o.PingMs), OnHello: helloOf(o, r), OnGap: gapOf(o, r),
	}
	if o.OnEvent {
		options.OnEvent = func(event *briefkasten.Event) { r.add(map[string]any{"onEvent": event.ID}) }
	}
	var inbox *briefkasten.Inbox
	var err error
	withEnv(spec.Env, func() { inbox, err = briefkasten.Connect(options) })
	ended := make(chan struct{})
	if err != nil {
		r.error(err, true)
		close(ended)
		return running{ended: ended, close: func() {}}
	}
	inbox.OnError(func(err error) { r.error(err, false) })
	for index, h := range spec.Handlers {
		inbox.OnAny(h.patterns(), func(ctx context.Context, event *briefkasten.Event, c *briefkasten.Context) error {
			var matching []int
			for at, each := range spec.Handlers {
				if briefkasten.MatchesPattern(event, each.patterns()...) {
					matching = append(matching, at)
				}
			}
			at := target{event: event, delivery: c.Delivery, ctx: ctx, ack: c.Ack, nack: c.Nack}
			if matching[0] == index {
				r.add(eventObservation(at))
				r.started()
			}
			if matching[len(matching)-1] == index {
				defer r.finished()
			}
			return perform(actionsFor(h, at), at, r)
		})
	}
	ctx, cancel := context.WithCancel(context.Background())
	go func() {
		defer close(ended)
		// What Run answers is what the inbox ended on: the error its handlers were told is final.
		if err := inbox.Run(ctx); err != nil {
			r.error(err, true)
		}
	}()
	return running{ended: ended, close: func() { cancel(); <-ended }}
}

// runStream is Client.Listen, one delivery at a time, settled by the handlers' actions.
func runStream(spec clientSpec, r *recorder) running {
	o := spec.Options
	options := briefkasten.ClientOptions{
		URL: o.URL, Token: tokenOf(o), Project: o.Project, Since: o.Since,
		Transport: briefkasten.Transport(o.Transport), ReconnectDelay: durationMs(o.ReconnectDelayMs),
		Receipts: o.Receipts, Instance: o.Instance, Prefetch: o.Prefetch,
		MaxRun: durationMs(o.MaxRunMs), RedactError: redactOf(o), Drain: drainOf(o),
		Ping: durationMs(o.PingMs), OnHello: helloOf(o, r), OnGap: gapOf(o, r),
		OnError: func(err error) { r.error(err, false) },
	}
	var client *briefkasten.Client
	var err error
	withEnv(spec.Env, func() { client, err = briefkasten.NewClient(options) })
	ended := make(chan struct{})
	if err != nil {
		r.error(err, true)
		close(ended)
		return running{ended: ended, close: func() {}}
	}
	ctx, cancel := context.WithCancel(context.Background())
	go func() {
		defer close(ended)
		for delivered, err := range client.Listen(ctx, o.Filters...) {
			if err != nil {
				r.error(err, true)
				break
			}
			at := target{event: delivered.Event, delivery: delivered.Delivery, ctx: delivered.Context(), ack: delivered.Ack, nack: delivered.Nack}
			r.add(eventObservation(at))
			for _, h := range spec.Handlers {
				if briefkasten.MatchesPattern(delivered.Event, h.patterns()...) {
					r.started()
					_ = perform(actionsFor(h, at), at, r)
					r.finished()
					break
				}
			}
		}
	}()
	return running{ended: ended, close: func() { cancel(); <-ended }}
}

// control calls the gateway's control API.
func control(method, url string, body any, answer any) error {
	var reader io.Reader
	if body != nil {
		data, _ := json.Marshal(body)
		reader = bytes.NewReader(data)
	}
	request, _ := http.NewRequest(method, url, reader)
	request.Header.Set("Content-Type", "application/json")
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	data, _ := io.ReadAll(response.Body)
	if response.StatusCode >= 300 {
		return fmt.Errorf("%s %s: %d %s", method, url, response.StatusCode, data)
	}
	return json.Unmarshal(data, answer)
}

// runScenario plays one scenario over one transport and asserts the gateway's result.
func runScenario(t *testing.T, gateway, name, transport string) {
	sessions := gateway + "/_conformance/sessions"
	var created struct {
		ID     string     `json:"id"`
		Client clientSpec `json:"client"`
	}
	if err := control(http.MethodPost, sessions, map[string]string{"name": name, "transport": transport, "sdk": "go"}, &created); err != nil {
		t.Fatal(err)
	}
	spec := created.Client
	r := newRecorder()
	began := time.Now()
	var run running
	if spec.API == "stream" {
		run = runStream(spec, r)
	} else {
		run = runInbox(spec, r)
	}
	script := fmt.Sprintf("%s/%s/script?waitMs=%d", sessions, created.ID, stopWait.Milliseconds())
	var ended struct {
		Ended bool `json:"ended"`
	}
	switch {
	case spec.StopAfter["script"] != nil:
		_ = control(http.MethodGet, script, nil, &ended)
	case spec.StopAfter["final"] != nil:
		// A client that does not end by itself is a failure the result shows.
		scripted := make(chan struct{})
		go func() {
			_ = control(http.MethodGet, script, nil, &ended)
			time.Sleep(finalGrace)
			close(scripted)
		}()
		select {
		case <-run.ended:
		case <-scripted:
		}
	default:
		ms, _ := spec.StopAfter["ms"].(float64)
		time.Sleep(time.Until(began.Add(time.Duration(ms) * time.Millisecond)))
	}
	closed := make(chan struct{})
	go func() {
		run.close()
		close(closed)
	}()
	select {
	case <-closed:
	case <-time.After(closeWait):
	}
	r.mu.Lock()
	r.open = false
	observations := r.observations
	maxConcurrent := r.maxConcurrent
	r.mu.Unlock()
	if observations == nil {
		observations = []any{}
	}
	var result struct {
		OK       bool `json:"ok"`
		Failures []struct {
			Step     string `json:"step"`
			Expected any    `json:"expected"`
			Got      any    `json:"got"`
		} `json:"failures"`
		Transcript []string `json:"transcript"`
	}
	body := map[string]any{"observations": observations, "summary": map[string]any{"maxConcurrent": maxConcurrent}}
	if err := control(http.MethodPost, sessions+"/"+created.ID+"/result", body, &result); err != nil {
		t.Fatal(err)
	}
	if !result.OK || len(result.Failures) > 0 {
		for _, failure := range result.Failures {
			expected, _ := json.Marshal(failure.Expected)
			got, _ := json.Marshal(failure.Got)
			t.Errorf("%s: expected %s, got %s", failure.Step, expected, got)
		}
		t.Errorf("transcript:\n%s", strings.Join(result.Transcript, "\n"))
	}
}
