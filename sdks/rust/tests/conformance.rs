//! The conformance runner: every scenario of packages/briefkasten-conformance over every
//! transport it lists, played by the conformance gateway against this library, as the suite's
//! README says (its "runner contract"). The gateway checks the wire and compares what the app
//! saw. One trial per scenario and transport, named `<name> over <transport>`, so
//! `cargo test --test conformance receipts/` runs one area.

use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Condvar, Mutex, RwLock};
use std::time::{Duration, Instant};

use briefkasten::{
    AlreadyRunning, CancellationToken, Client, Context, DeliveryInfo, Error, Event, HandlerError,
    HandlerResult, Inbox, Nack, PROTOCOL_VERSION, ReceiptError, ReceiptFailure, Transport,
    matches_pattern,
};
use futures_util::StreamExt;
use libtest_mimic::{Arguments, Failed, Trial};
use serde_json::{Value, json};
use tokio::runtime::Runtime;
use tokio::sync::oneshot;

/// How long a run waits for its stop at most.
const STOP_WAIT: Duration = Duration::from_secs(60);
/// How long a client that should end by itself still gets after the script.
const FINAL_GRACE: Duration = Duration::from_secs(2);
/// How long closing the client may take before the run reports anyway.
const CLOSE_WAIT: Duration = Duration::from_secs(15);
/// How many runs go at once unless `BRIEFKASTEN_CONFORMANCE_JOBS` (or `--test-threads`) says:
/// the runs wait on timers and the network, so many fit (the suite's README, "The runner
/// contract").
const DEFAULT_JOBS: usize = 32;

/// How many runs go at once: `BRIEFKASTEN_CONFORMANCE_JOBS`, else [`DEFAULT_JOBS`].
fn jobs() -> usize {
    match std::env::var("BRIEFKASTEN_CONFORMANCE_JOBS") {
        Ok(given) if !given.is_empty() => match given.parse::<usize>() {
            Ok(n) if n > 0 => n,
            _ => panic!("BRIEFKASTEN_CONFORMANCE_JOBS is a positive whole number, not {given:?}"),
        },
        _ => DEFAULT_JOBS,
    }
}

/// Finds packages/briefkasten-conformance: BRIEFKASTEN_CONFORMANCE, else walking up.
fn suite_dir() -> PathBuf {
    if let Some(dir) = std::env::var_os("BRIEFKASTEN_CONFORMANCE") {
        return PathBuf::from(dir);
    }
    // CARGO_MANIFEST_DIR as cargo sets it for this run: worktrees that share a target folder
    // share this binary, so the one baked in at compile time may be another checkout's.
    let manifest = std::env::var_os("CARGO_MANIFEST_DIR")
        .map_or_else(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")), PathBuf::from);
    manifest
        .ancestors()
        .map(|dir| dir.join("packages").join("briefkasten-conformance"))
        .find(|candidate| candidate.join("scenarios").is_dir())
        .expect("no packages/briefkasten-conformance above this crate; set BRIEFKASTEN_CONFORMANCE")
}

/// The conformance gateway this run started.
struct Gateway {
    url: String,
    child: Child,
}

impl Gateway {
    fn start(suite: &Path) -> Gateway {
        let binary = suite.join("dist").join("gateway.mjs");
        assert!(
            binary.is_file(),
            "{} is missing: build it with\n  pnpm install && pnpm --filter \"@briefkasten/conformance...\" run build",
            binary.display()
        );
        let mut child = Command::new("node")
            .arg(&binary)
            .args(["--port", "0", "--stdin"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .expect("starting the conformance gateway (node on the PATH)");
        let mut stdout = BufReader::new(child.stdout.take().expect("its output"));
        let mut line = String::new();
        stdout.read_line(&mut line).expect("the gateway's address");
        let started: Value = serde_json::from_str(&line).expect("the gateway's first line is JSON");
        std::thread::spawn(move || std::io::copy(&mut stdout, &mut std::io::sink()));
        Gateway {
            url: started["url"].as_str().expect("its url").to_owned(),
            child,
        }
    }

    fn stop(mut self) {
        drop(self.child.stdin.take());
        let _ = self.child.wait();
    }
}

/// A scenario file, as much as choosing its runs needs.
struct Scenario {
    name: String,
    protocol: String,
    transports: Vec<String>,
    pending: Option<String>,
    serial: bool,
}

/// The two lanes of a run: the serial scenarios (bursts of a thousand events) run together with
/// no other run, the rest together with no serial one. A waiting serial run keeps new parallel
/// ones from starting; sorted first, the serial runs go as one small batch.
#[derive(Default)]
struct Lanes {
    state: Mutex<LaneState>,
    changed: Condvar,
}

#[derive(Default)]
struct LaneState {
    running: usize,
    serial: bool,
    serial_waiting: usize,
}

impl Lanes {
    fn run<T>(&self, serial: bool, work: impl FnOnce() -> T) -> T {
        let mut state = self.state.lock().expect("the lanes");
        if serial {
            state.serial_waiting += 1;
        }
        while !(state.running == 0
            || if serial {
                state.serial
            } else {
                !state.serial && state.serial_waiting == 0
            })
        {
            state = self.changed.wait(state).expect("the lanes");
        }
        if serial {
            state.serial_waiting -= 1;
        }
        state.serial = serial;
        state.running += 1;
        drop(state);
        let done = work();
        self.state.lock().expect("the lanes").running -= 1;
        self.changed.notify_all();
        done
    }
}

fn scenarios(dir: &Path, found: &mut Vec<Scenario>) {
    for entry in std::fs::read_dir(dir).expect("the scenarios folder") {
        let path = entry.expect("a scenario").path();
        if path.is_dir() {
            scenarios(&path, found);
        } else if path.extension().is_some_and(|ext| ext == "json")
            && path.file_name().is_some_and(|name| name != "events.json")
        {
            let text = std::fs::read_to_string(&path).expect("a scenario file");
            let file: Value = serde_json::from_str(&text).expect("a scenario is JSON");
            found.push(Scenario {
                name: file["name"].as_str().expect("its name").to_owned(),
                protocol: file["protocol"].as_str().expect("its protocol").to_owned(),
                transports: file["transports"]
                    .as_array()
                    .expect("its transports")
                    .iter()
                    .map(|t| t.as_str().expect("a transport").to_owned())
                    .collect(),
                pending: file["pending"].as_str().map(str::to_owned),
                serial: file["serial"].as_bool().unwrap_or(false),
            });
        }
    }
}

/// Whether a scenario of that protocol version runs for a client that claims `client`.
fn runs_for(scenario: &str, client: &str) -> bool {
    let parse = |version: &str| {
        let (major, minor) = version.split_once('.').expect("major.minor");
        (major.to_owned(), minor.parse::<u32>().expect("a minor"))
    };
    let (s_major, s_minor) = parse(scenario);
    let (c_major, c_minor) = parse(client);
    s_major == c_major && s_minor <= c_minor
}

fn main() {
    let mut args = Arguments::from_args();
    args.test_threads.get_or_insert_with(jobs);
    let suite = suite_dir();
    let mut found = Vec::new();
    scenarios(&suite.join("scenarios"), &mut found);
    found.sort_by(|a, b| a.name.cmp(&b.name));
    let gateway = (!args.list).then(|| Gateway::start(&suite));
    let url = gateway.as_ref().map_or_else(String::new, |g| g.url.clone());
    let runtime = Arc::new(
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(4)
            .enable_all()
            .build()
            .expect("a runtime"),
    );
    // The serial scenarios first, so they go as one small batch on their own.
    found.sort_by(|a, b| b.serial.cmp(&a.serial).then_with(|| a.name.cmp(&b.name)));
    let lanes = Arc::new(Lanes::default());
    let mut trials = Vec::new();
    for scenario in found {
        if !runs_for(&scenario.protocol, PROTOCOL_VERSION) {
            continue;
        }
        for transport in &scenario.transports {
            let (url, runtime, name, transport, lanes, serial) = (
                url.clone(),
                runtime.clone(),
                scenario.name.clone(),
                transport.clone(),
                lanes.clone(),
                scenario.serial,
            );
            trials.push(
                Trial::test(format!("{name} over {transport}"), move || {
                    lanes.run(serial, || run_scenario(&runtime, &url, &name, &transport))
                })
                .with_ignored_flag(scenario.pending.is_some()),
            );
        }
    }
    let conclusion = libtest_mimic::run(&args, trials);
    if let Some(gateway) = gateway {
        gateway.stop();
    }
    conclusion.exit();
}

/// What the app saw, in order, and how many events ran at once at most.
#[derive(Default)]
struct Recorder {
    state: Mutex<RecorderState>,
}

#[derive(Default)]
struct RecorderState {
    observations: Vec<Value>,
    active: usize,
    max_concurrent: usize,
    closed: bool,
}

impl Recorder {
    fn add(&self, observation: Value) {
        let mut state = self.state.lock().unwrap();
        if !state.closed {
            state.observations.push(observation);
        }
    }

    fn started(&self) {
        let mut state = self.state.lock().unwrap();
        state.active += 1;
        state.max_concurrent = state.max_concurrent.max(state.active);
    }

    fn finished(&self) {
        self.state.lock().unwrap().active -= 1;
    }

    fn error_of(error: &Error, final_: bool) -> Value {
        match error.code() {
            Some(code) => json!({ "error": { "code": code.as_str(), "final": final_ } }),
            None => json!({ "error": { "final": final_ } }),
        }
    }

    /// An error the client reported and goes on after.
    fn error(&self, error: &Error) {
        self.add(Self::error_of(error, false));
    }

    /// The error the client ended on: one observation with the report its error handlers got
    /// just before, if they got it.
    fn ended(&self, error: &Error) {
        let mut state = self.state.lock().unwrap();
        if state.closed {
            return;
        }
        if state.observations.last() == Some(&Self::error_of(error, false)) {
            state.observations.pop();
        }
        state.observations.push(Self::error_of(error, true));
    }
}

/// One event as a handler gets it, with what settles it.
struct Target {
    event: Event,
    delivery: Option<DeliveryInfo>,
    cancellation: CancellationToken,
    ack: Box<dyn Fn() + Send + Sync>,
    nack: Box<dyn Fn(Nack) + Send + Sync>,
}

/// An error the way a scenario names one: its message, and its type when given.
fn error_from(spec: &Value) -> HandlerError {
    let error = HandlerError::msg(spec["message"].as_str().unwrap_or_default());
    match spec["type"].as_str() {
        Some(kind) => error.with_type(kind.to_owned()),
        None => error,
    }
}

/// What a handler does for an event: its attempt's actions, or its own.
fn actions_for<'a>(handler: &'a Value, delivery: Option<&DeliveryInfo>) -> &'a [Value] {
    let attempt = delivery.map_or(1, |delivery| delivery.attempt).to_string();
    handler["onAttempt"][&attempt]
        .as_array()
        .or_else(|| handler["do"].as_array())
        .map_or(&[], Vec::as_slice)
}

/// Runs a handler's actions, one after another, recording what they say.
async fn perform(actions: &[Value], at: &Target, r: &Recorder) -> HandlerResult {
    for action in actions {
        let (name, value) = action.as_object().unwrap().iter().next().unwrap();
        match name.as_str() {
            "return" => return Ok(()),
            "throw" => return Err(error_from(value)),
            "throwAlreadyRunning" => {
                let remaining = value["remainingMs"].as_u64().unwrap();
                return Err(AlreadyRunning {
                    key: at.event.id.clone(),
                    remaining: Duration::from_millis(remaining),
                }
                .into());
            }
            "throwReceiptFailure" => {
                let receipt = ReceiptError {
                    message: value["message"].as_str().unwrap().to_owned(),
                    kind: value["type"].as_str().map(str::to_owned),
                    stack: value["stack"].as_str().map(str::to_owned),
                };
                return Err(ReceiptFailure { receipt }.into());
            }
            "ack" => (at.ack)(),
            "nack" => {
                let mut nack = match value["retryIn"].as_u64() {
                    Some(seconds) => Nack::retry_in(Duration::from_secs(seconds)),
                    None => Nack::new(),
                };
                if value["error"].is_object() {
                    nack = nack.error(error_from(&value["error"]));
                }
                (at.nack)(nack);
            }
            "sleep" => tokio::time::sleep(Duration::from_millis(value.as_u64().unwrap())).await,
            "waitCancelled" => {
                let began = Instant::now();
                let id = at
                    .delivery
                    .as_ref()
                    .map_or(&at.event.id, |delivery| &delivery.id);
                let max = Duration::from_millis(value["maxMs"].as_u64().unwrap());
                tokio::select! {
                    () = at.cancellation.cancelled() => r.add(json!({
                        "cancelled": id,
                        "afterMs": began.elapsed().as_millis() as u64,
                    })),
                    () = tokio::time::sleep(max) => r.add(json!({ "notCancelled": id })),
                }
            }
            "record" => r.add(json!({ "record": value })),
            "recordEvent" => r.add(json!({ "envelope": at.event })),
            other => panic!("an action this runner does not know: {other}"),
        }
    }
    Ok(())
}

/// An event handed on: its id, and its attempt when it has a delivery.
fn event_observation(event: &Event, delivery: Option<&DeliveryInfo>) -> Value {
    match delivery {
        Some(delivery) => json!({ "event": event.id, "attempt": delivery.attempt }),
        None => json!({ "event": event.id }),
    }
}

/// A handler's pattern, or its patterns.
fn patterns(handler: &Value) -> Vec<String> {
    match &handler["pattern"] {
        Value::String(one) => vec![one.clone()],
        many => many
            .as_array()
            .unwrap()
            .iter()
            .map(|p| p.as_str().unwrap().to_owned())
            .collect(),
    }
}

/// Keeps the runs that set environment variables apart from the clients being made.
static ENV_LOCK: RwLock<()> = RwLock::new(());

/// Sets environment variables while `make` runs, and puts them back.
fn with_env<T>(env: &Value, make: impl FnOnce() -> T) -> T {
    let Some(env) = env.as_object().filter(|env| !env.is_empty()) else {
        let _shared = ENV_LOCK.read().unwrap();
        return make();
    };
    let _alone = ENV_LOCK.write().unwrap();
    let saved: Vec<(String, Option<String>)> = env
        .keys()
        .map(|key| (key.clone(), std::env::var(key).ok()))
        .collect();
    for (key, value) in env {
        // SAFETY: the clients of every other run are made under the read lock, so nothing
        // reads the environment through this library meanwhile.
        unsafe { std::env::set_var(key, value.as_str().unwrap()) };
    }
    let made = make();
    for (key, value) in saved {
        match value {
            // SAFETY: as above.
            Some(value) => unsafe { std::env::set_var(&key, value) },
            None => unsafe { std::env::remove_var(&key) },
        }
    }
    made
}

fn ms(options: &Value, name: &str) -> Option<Duration> {
    options[name].as_u64().map(Duration::from_millis)
}

fn transport_of(options: &Value) -> Option<Transport> {
    options["transport"]
        .as_str()
        .map(|transport| match transport {
            "websocket" => Transport::WebSocket,
            "sse" => Transport::Sse,
            _ => Transport::Auto,
        })
}

/// A client of a run: it ends by itself (a final error) or when told to stop.
struct Running {
    stop: oneshot::Sender<()>,
    ended: tokio::task::JoinHandle<()>,
}

/// An inbox with the scenario's handlers, run until stopped.
fn run_inbox(client: &Value, r: Arc<Recorder>) -> Option<Running> {
    let o = &client["options"];
    let mut builder = Inbox::builder(o["url"].as_str().unwrap())
        .token(o["token"].as_str())
        .receipts(o["receipts"].as_bool().unwrap_or(false));
    if let Some(filters) = o["filters"].as_array() {
        builder = builder.filters(filters.iter().map(|f| f.as_str().unwrap()));
    }
    if let Some(project) = o["project"].as_str() {
        builder = builder.project(project);
    }
    if let Some(since) = o["since"].as_str() {
        builder = builder.since(since);
    }
    if let Some(transport) = transport_of(o) {
        builder = builder.transport(transport);
    }
    if let Some(instance) = o["instance"].as_str() {
        builder = builder.instance(instance);
    }
    if let Some(prefetch) = o["prefetch"].as_u64() {
        builder = builder.prefetch(u32::try_from(prefetch).unwrap());
    }
    if let Some(concurrency) = o["concurrency"].as_u64() {
        builder = builder.concurrency(usize::try_from(concurrency).unwrap());
    }
    if let Some(delay) = ms(o, "reconnectDelayMs") {
        builder = builder.reconnect_delay(delay);
    }
    if let Some(max_run) = ms(o, "maxRunMs") {
        builder = builder.max_run(max_run);
    }
    if let Some(drain) = ms(o, "drainMs") {
        builder = builder.drain(drain);
    }
    if let Some(ping) = ms(o, "pingMs") {
        builder = builder.ping(ping);
    }
    if o["redactError"].is_object() {
        let redacted = ReceiptError {
            message: o["redactError"]["message"].as_str().unwrap().to_owned(),
            kind: o["redactError"]["type"].as_str().map(str::to_owned),
            stack: o["redactError"]["stack"].as_str().map(str::to_owned),
        };
        builder = builder.redact_error(move |_| redacted.clone());
    }
    if o["onEvent"] == true {
        let r = r.clone();
        builder = builder.on_event(move |event| r.add(json!({ "onEvent": event.id })));
    }
    if o["onHello"] == true {
        let r = r.clone();
        builder = builder.on_hello(move |hello| r.add(json!({ "hello": hello.instance })));
    }
    if o["onGap"] == true {
        let r = r.clone();
        builder = builder.on_gap(move |since| r.add(json!({ "gap": since })));
    }
    let errors = r.clone();
    builder = builder.on_error(move |error| errors.error(error));
    let handlers: Arc<Vec<Value>> = Arc::new(client["handlers"].as_array().unwrap().clone());
    for (index, handler) in handlers.iter().enumerate() {
        let (handlers, r) = (handlers.clone(), r.clone());
        builder = builder.on_any(patterns(handler), move |event: Event, ctx: Context| {
            let (handlers, r) = (handlers.clone(), r.clone());
            async move {
                let matching: Vec<usize> = handlers
                    .iter()
                    .enumerate()
                    .filter(|(_, h)| matches_pattern(&event, patterns(h)))
                    .map(|(at, _)| at)
                    .collect();
                if matching[0] == index {
                    r.add(event_observation(&event, ctx.delivery()));
                    r.started();
                }
                let (ack, nack) = (ctx.clone(), ctx.clone());
                let at = Target {
                    delivery: ctx.delivery().cloned(),
                    cancellation: ctx.cancellation().clone(),
                    event,
                    ack: Box::new(move || ack.ack()),
                    nack: Box::new(move |n| nack.nack(n)),
                };
                let result =
                    perform(actions_for(&handlers[index], at.delivery.as_ref()), &at, &r).await;
                if matching.last() == Some(&index) {
                    r.finished();
                }
                result
            }
        });
    }
    let inbox = match with_env(&client["env"], || builder.connect()) {
        Ok(inbox) => inbox,
        Err(error) => {
            r.ended(&error);
            return None;
        }
    };
    let (stop, stopped) = oneshot::channel::<()>();
    let ended = tokio::spawn(async move {
        if let Err(error) = inbox.run_until(stopped).await {
            r.ended(&error);
        }
    });
    Some(Running { stop, ended })
}

/// Client::listen, one delivery at a time, settled by the handlers' actions.
fn run_stream(client: &Value, r: Arc<Recorder>) -> Option<Running> {
    let o = &client["options"];
    let errors = r.clone();
    let mut builder = Client::builder(o["url"].as_str().unwrap())
        .token(o["token"].as_str())
        .receipts(o["receipts"].as_bool().unwrap_or(false))
        .on_error(move |error| errors.error(error));
    if let Some(project) = o["project"].as_str() {
        builder = builder.project(project);
    }
    if let Some(since) = o["since"].as_str() {
        builder = builder.since(since);
    }
    if let Some(transport) = transport_of(o) {
        builder = builder.transport(transport);
    }
    if let Some(instance) = o["instance"].as_str() {
        builder = builder.instance(instance);
    }
    if let Some(prefetch) = o["prefetch"].as_u64() {
        builder = builder.prefetch(u32::try_from(prefetch).unwrap());
    }
    if let Some(delay) = ms(o, "reconnectDelayMs") {
        builder = builder.reconnect_delay(delay);
    }
    if let Some(max_run) = ms(o, "maxRunMs") {
        builder = builder.max_run(max_run);
    }
    if let Some(drain) = ms(o, "drainMs") {
        builder = builder.drain(drain);
    }
    if let Some(ping) = ms(o, "pingMs") {
        builder = builder.ping(ping);
    }
    if o["onHello"] == true {
        let r = r.clone();
        builder = builder.on_hello(move |hello| r.add(json!({ "hello": hello.instance })));
    }
    if o["onGap"] == true {
        let r = r.clone();
        builder = builder.on_gap(move |since| r.add(json!({ "gap": since })));
    }
    let made = with_env(&client["env"], || builder.build());
    let client_ = match made {
        Ok(client_) => client_,
        Err(error) => {
            r.ended(&error);
            return None;
        }
    };
    let filters: Vec<String> = o["filters"]
        .as_array()
        .map(|f| f.iter().map(|f| f.as_str().unwrap().to_owned()).collect())
        .unwrap_or_default();
    let handlers = client["handlers"].as_array().unwrap().clone();
    let (stop, mut stopped) = oneshot::channel::<()>();
    let ended = tokio::spawn(async move {
        let mut listen = client_.listen(&filters);
        loop {
            let item = tokio::select! {
                _ = &mut stopped => break,
                item = listen.next() => item,
            };
            let delivered = match item {
                Some(Ok(delivered)) => Arc::new(delivered),
                Some(Err(error)) => {
                    r.ended(&error);
                    break;
                }
                None => break,
            };
            r.add(event_observation(
                &delivered.event,
                delivered.delivery.as_ref(),
            ));
            if let Some(handler) = handlers
                .iter()
                .find(|h| matches_pattern(&delivered.event, patterns(h)))
            {
                let (ack, nack) = (delivered.clone(), delivered.clone());
                let at = Target {
                    event: delivered.event.clone(),
                    delivery: delivered.delivery.clone(),
                    cancellation: delivered.cancellation().clone(),
                    ack: Box::new(move || ack.ack()),
                    nack: Box::new(move |n| nack.nack(n)),
                };
                r.started();
                // What it throws is the app's own: ignored.
                let _ = perform(actions_for(handler, at.delivery.as_ref()), &at, &r).await;
                r.finished();
            }
        }
        listen.close().await;
    });
    Some(Running { stop, ended })
}

/// Calls the gateway's control API.
async fn control(
    http: &reqwest::Client,
    method: reqwest::Method,
    url: &str,
    body: Option<&Value>,
) -> Value {
    let mut request = http.request(method, url);
    if let Some(body) = body {
        request = request
            .header("content-type", "application/json")
            .body(serde_json::to_vec(body).unwrap());
    }
    let response = request.send().await.expect("the control API");
    let status = response.status();
    let text = response.text().await.expect("its answer");
    assert!(status.is_success(), "{url}: {status} {text}");
    serde_json::from_str(&text).expect("a JSON answer")
}

/// Plays one scenario over one transport and checks the gateway's result.
fn run_scenario(
    runtime: &Runtime,
    gateway: &str,
    name: &str,
    transport: &str,
) -> Result<(), Failed> {
    runtime.block_on(async {
        let http = reqwest::Client::new();
        let sessions = format!("{gateway}/_conformance/sessions");
        let created = control(
            &http,
            reqwest::Method::POST,
            &sessions,
            Some(&json!({ "name": name, "transport": transport, "sdk": "rust" })),
        )
        .await;
        let id = created["id"].as_str().unwrap().to_owned();
        let client = &created["client"];
        let r = Arc::new(Recorder::default());
        let began = Instant::now();
        let running = if client["api"] == "stream" {
            run_stream(client, r.clone())
        } else {
            run_inbox(client, r.clone())
        };
        let script = format!("{sessions}/{id}/script?waitMs={}", STOP_WAIT.as_millis());
        let stop_after = &client["stopAfter"];
        if stop_after["script"].is_boolean() {
            control(&http, reqwest::Method::GET, &script, None).await;
        } else if stop_after["final"].is_boolean() {
            // A client that does not end by itself is a failure the result shows.
            let scripted = async {
                control(&http, reqwest::Method::GET, &script, None).await;
                tokio::time::sleep(FINAL_GRACE).await;
            };
            if let Some(running) = &running {
                let ended = async {
                    while !running.ended.is_finished() {
                        tokio::time::sleep(Duration::from_millis(20)).await;
                    }
                };
                tokio::select! {
                    () = scripted => {}
                    () = ended => {}
                }
            }
        } else {
            let wait = Duration::from_millis(stop_after["ms"].as_u64().unwrap_or(0));
            tokio::time::sleep(wait.saturating_sub(began.elapsed())).await;
        }
        if let Some(running) = running {
            let _ = running.stop.send(());
            let _ = tokio::time::timeout(CLOSE_WAIT, running.ended).await;
        }
        let (observations, max_concurrent) = {
            let mut state = r.state.lock().unwrap();
            state.closed = true;
            (std::mem::take(&mut state.observations), state.max_concurrent)
        };
        let result = control(
            &http,
            reqwest::Method::POST,
            &format!("{sessions}/{id}/result"),
            Some(&json!({ "observations": observations, "summary": { "maxConcurrent": max_concurrent } })),
        )
        .await;
        let failures = result["failures"].as_array().cloned().unwrap_or_default();
        if result["ok"] == true && failures.is_empty() {
            return Ok(());
        }
        let mut report = String::new();
        for failure in &failures {
            report.push_str(&format!(
                "{}: expected {}, got {}\n",
                failure["step"], failure["expected"], failure["got"]
            ));
        }
        report.push_str("transcript:\n");
        for line in result["transcript"].as_array().cloned().unwrap_or_default() {
            report.push_str(line.as_str().unwrap_or_default());
            report.push('\n');
        }
        Err(report.into())
    })
}
