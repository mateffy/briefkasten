"""The conformance runner: every scenario of packages/briefkasten-conformance over every
transport it lists, played by the conformance gateway against this library, as the suite's
README says (its "runner contract"). The gateway checks the wire and compares what the app saw.

One test per scenario and transport, named ``<name> over <transport>``, so
``pytest -k "receipts/"`` runs one area. The runs selected go at most
``BRIEFKASTEN_CONFORMANCE_JOBS`` (8) at once, and a ``serial`` scenario alone after them, on a
loop of their own, while pytest reports them one by one.
"""

from __future__ import annotations

import asyncio
import concurrent.futures
import contextlib
import json
import os
import subprocess
import threading
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any

import httpx
import pytest

from briefkasten_client import (
    PROTOCOL_VERSION,
    AlreadyRunning,
    BriefkastenError,
    Cancellation,
    Context,
    DeliveryInfo,
    Event,
    Hello,
    Inbox,
    Listen,
    ReceiptError,
    ReceiptFailure,
    listen,
    matches_pattern,
)

#: How long a run waits for its stop at most, in milliseconds.
STOP_WAIT_MS = 60_000
#: How long a client that should end by itself still gets after the script, in seconds.
FINAL_GRACE = 2.0
#: How long closing the client may take before the run reports anyway, in seconds.
CLOSE_WAIT = 15.0
#: How many runs go at once, as BRIEFKASTEN_CONFORMANCE_JOBS says, else 8. Every run of this
#: runner shares one event loop, so one core: at 16 a busy machine makes it miss the scenarios'
#: tightest windows (a revoke's 50 ms), at 32 it misses them on an idle one, and is no faster.
AT_ONCE = int(os.environ.get("BRIEFKASTEN_CONFORMANCE_JOBS") or 8)

BUILD = 'pnpm install && pnpm --filter "@briefkasten/conformance..." run build'


def suite_dir() -> Path:
    """Finds packages/briefkasten-conformance: BRIEFKASTEN_CONFORMANCE, else walking up."""
    given = os.environ.get("BRIEFKASTEN_CONFORMANCE")
    if given:
        return Path(given)
    for folder in Path(__file__).resolve().parents:
        candidate = folder / "packages" / "briefkasten-conformance"
        if (candidate / "scenarios").is_dir():
            return candidate
    raise RuntimeError(
        "no packages/briefkasten-conformance above this package; set BRIEFKASTEN_CONFORMANCE"
    )


def runs_for(scenario: str, client: str) -> bool:
    """Whether a scenario of that protocol version runs for a client that claims ``client``."""
    s_major, s_minor = scenario.split(".")
    c_major, c_minor = client.split(".")
    return s_major == c_major and int(s_minor) <= int(c_minor)


def scenario_files() -> list[dict[str, Any]]:
    """Every scenario file but the shared events, by name."""
    files = sorted((suite_dir() / "scenarios").rglob("*.json"))
    found = [json.loads(path.read_text()) for path in files if path.name != "events.json"]
    return sorted(found, key=lambda each: each["name"])


#: The scenarios that cannot share the machine: they run alone, after the others.
SERIAL = {each["name"] for each in scenario_files() if each.get("serial") is True}


def scenarios() -> Iterator[Any]:
    """One pytest parameter per scenario and transport, skipped while the scenario is pending."""
    for scenario in scenario_files():
        if not runs_for(scenario["protocol"], PROTOCOL_VERSION):
            continue
        pending = scenario.get("pending")
        marks = [pytest.mark.skip(reason=pending)] if pending else []
        for transport in scenario["transports"]:
            yield pytest.param(
                scenario["name"],
                transport,
                id=f"{scenario['name']} over {transport}",
                marks=marks,
            )


# ── what the app saw ───────────────────────────────────────────────────────────


class Recorder:
    """What the app saw, in order, and how many events ran at once at most."""

    def __init__(self) -> None:
        self.observations: list[dict[str, Any]] = []
        self.active = 0
        self.max_concurrent = 0
        self.closed = False
        self._last_error: BaseException | None = None
        self._lock = threading.Lock()

    def add(self, observation: dict[str, Any]) -> None:
        with self._lock:
            if not self.closed:
                self.observations.append(observation)
                self._last_error = None

    def started(self) -> None:
        with self._lock:
            self.active += 1
            self.max_concurrent = max(self.max_concurrent, self.active)

    def finished(self) -> None:
        with self._lock:
            self.active -= 1

    @staticmethod
    def _error(error: BaseException, final: bool) -> dict[str, Any]:
        if isinstance(error, BriefkastenError):
            return {"error": {"code": error.code, "final": final}}
        return {"error": {"final": final}}

    def error(self, error: BaseException) -> None:
        """An error the client reported and goes on after."""
        self.add(self._error(error, final=False))
        with self._lock:
            self._last_error = error

    def ended(self, error: BaseException) -> None:
        """The error the client ended on: one observation with the report its error handlers
        got just before, if they got it."""
        with self._lock:
            if self.closed:
                return
            if self._last_error is error:
                self.observations.pop()
            self.observations.append(self._error(error, final=True))
            self._last_error = None


# ── what a handler does ─────────────────────────────────────────────────────────


class Target:
    """One event as a handler gets it, with what settles it."""

    def __init__(
        self,
        event: Event,
        delivery: DeliveryInfo | None,
        cancelled: Cancellation,
        ack: Callable[[], None],
        nack: Callable[..., None],
    ) -> None:
        self.event = event
        self.delivery = delivery
        self.cancelled = cancelled
        self.ack = ack
        self.nack = nack


def error_from(spec: dict[str, Any]) -> Exception:
    """An error the way a scenario names one: its message, and its type's name when given."""
    kind = spec.get("type")
    made = type(kind, (Exception,), {}) if isinstance(kind, str) else Exception
    return made(spec.get("message", ""))


def actions_for(handler: dict[str, Any], delivery: DeliveryInfo | None) -> list[Any]:
    """What a handler does for an event: its attempt's actions, or its own."""
    attempt = str(1 if delivery is None else delivery.attempt)
    return handler.get("onAttempt", {}).get(attempt, handler["do"])


async def perform(actions: list[Any], at: Target, r: Recorder) -> None:
    """Runs a handler's actions, one after another, recording what they say."""
    for action in actions:
        ((name, value),) = action.items()
        if name == "return":
            return
        if name == "throw":
            raise error_from(value)
        if name == "throwAlreadyRunning":
            raise AlreadyRunning(at.event.id, value["remainingMs"])
        if name == "throwReceiptFailure":
            receipt = ReceiptError(value["message"], value.get("type"), value.get("stack"))
            raise ReceiptFailure(value["message"], receipt)
        if name == "ack":
            at.ack()
        elif name == "nack":
            error = value.get("error")
            at.nack(
                retry_in=value.get("retryIn"),
                error=None if error is None else error_from(error),
            )
        elif name == "sleep":
            await asyncio.sleep(value / 1000)
        elif name == "waitCancelled":
            began = asyncio.get_running_loop().time()
            id_ = at.event.id if at.delivery is None else at.delivery.id
            try:
                await asyncio.wait_for(at.cancelled.wait(), value["maxMs"] / 1000)
            except asyncio.TimeoutError:
                r.add({"notCancelled": id_})
            else:
                waited = round((asyncio.get_running_loop().time() - began) * 1000)
                r.add({"cancelled": id_, "afterMs": waited})
        elif name == "record":
            r.add({"record": value})
        elif name == "recordEvent":
            r.add({"envelope": at.event.to_json()})
        else:
            raise AssertionError(f"an action this runner does not know: {name}")


def event_observation(event: Event, delivery: DeliveryInfo | None) -> dict[str, Any]:
    """An event handed on: its id, and its attempt when it has a delivery."""
    if delivery is None:
        return {"event": event.id}
    return {"event": event.id, "attempt": delivery.attempt}


def patterns(handler: dict[str, Any]) -> list[str]:
    """A handler's pattern, or its patterns."""
    pattern = handler["pattern"]
    return [pattern] if isinstance(pattern, str) else pattern


def with_env(env: dict[str, str] | None, make: Callable[[], Any]) -> Any:
    """Sets environment variables while ``make`` runs, and puts them back. Every client is made
    on the runs' one loop thread, so no other run's client is made meanwhile."""
    saved = {key: os.environ.get(key) for key in env or {}}
    os.environ.update(env or {})
    try:
        return make()
    finally:
        for key, value in saved.items():
            if value is None:
                del os.environ[key]
            else:
                os.environ[key] = value


def common_options(o: dict[str, Any], r: Recorder) -> dict[str, Any]:
    """The options both APIs take, in this library's names."""
    options: dict[str, Any] = {"receipts": o.get("receipts", False)}
    for name, ours in (
        ("project", "project"),
        ("since", "since"),
        ("transport", "transport"),
        ("instance", "instance"),
        ("prefetch", "prefetch"),
        ("reconnectDelayMs", "reconnect_delay_ms"),
        ("maxRunMs", "max_run_ms"),
        ("drainMs", "drain_ms"),
        ("pingMs", "ping_ms"),
    ):
        if name in o:
            options[ours] = o[name]
    redact = o.get("redactError")
    if redact is not None:
        told = ReceiptError(redact["message"], redact.get("type"), redact.get("stack"))

        def redact_error(_error: BaseException) -> ReceiptError:
            return told

        options["redact_error"] = redact_error
    if o.get("onHello") is True:

        def on_hello(hello: Hello) -> None:
            r.add({"hello": hello.instance})

        options["on_hello"] = on_hello
    if o.get("onGap") is True:

        def on_gap(since: str) -> None:
            r.add({"gap": since})

        options["on_gap"] = on_gap
    return options


class Running:
    """A client of a run: it ends by itself (a final error) or when stopped."""

    def __init__(self, task: asyncio.Task[None], stop: Callable[[], Any]) -> None:
        self.task = task
        self.stop = stop


def run_inbox(client: dict[str, Any], r: Recorder) -> Running | None:
    """An inbox with the scenario's handlers, run until stopped."""
    o = client["options"]
    options = common_options(o, r)
    if "filters" in o:
        options["filters"] = o["filters"]
    if "concurrency" in o:
        options["concurrency"] = o["concurrency"]
    if o.get("onEvent") is True:

        def on_event(event: Event) -> None:
            r.add({"onEvent": event.id})

        options["on_event"] = on_event
    try:
        inbox = with_env(client.get("env"), lambda: Inbox(o["url"], o.get("token"), **options))
    except BriefkastenError as error:
        r.ended(error)
        return None
    inbox.on_error(r.error)
    handlers: list[dict[str, Any]] = client["handlers"]
    for index, handler in enumerate(handlers):
        inbox.on(patterns(handler), make_handler(handlers, index, r))

    async def run() -> None:
        try:
            await inbox.run()
        except BriefkastenError as error:
            r.ended(error)

    return Running(asyncio.ensure_future(run()), inbox.close)


def make_handler(handlers: list[dict[str, Any]], index: int, r: Recorder) -> Any:
    """The inbox handler of a scenario's handler: it records the event and the concurrency."""

    async def handle(event: Event, ctx: Context) -> None:
        matching = [
            at for at, each in enumerate(handlers) if matches_pattern(event, patterns(each))
        ]
        if matching[0] == index:
            r.add(event_observation(event, ctx.delivery))
            r.started()
        try:
            target = Target(event, ctx.delivery, ctx.cancelled, ctx.ack, ctx.nack)
            await perform(actions_for(handlers[index], ctx.delivery), target, r)
        finally:
            if matching[-1] == index:
                r.finished()

    return handle


def run_stream(client: dict[str, Any], r: Recorder) -> Running | None:
    """listen(), one delivery at a time, settled by the handlers' actions."""
    o = client["options"]
    options = common_options(o, r)
    try:
        stream: Listen = with_env(
            client.get("env"),
            lambda: listen(
                o["url"], o.get("token"), filters=o.get("filters", ()), on_error=r.error, **options
            ),
        )
    except BriefkastenError as error:
        r.ended(error)
        return None
    handlers: list[dict[str, Any]] = client["handlers"]

    async def consume() -> None:
        try:
            async for delivered in stream:
                r.add(event_observation(delivered.event, delivered.delivery))
                handler = next(
                    (h for h in handlers if matches_pattern(delivered.event, patterns(h))), None
                )
                if handler is None:
                    continue
                target = Target(
                    delivered.event,
                    delivered.delivery,
                    delivered.cancelled,
                    delivered.ack,
                    delivered.nack,
                )
                r.started()
                try:
                    await perform(actions_for(handler, delivered.delivery), target, r)
                except Exception:
                    pass
                finally:
                    r.finished()
        except BriefkastenError as error:
            r.ended(error)
        finally:
            await stream.close()

    return Running(asyncio.ensure_future(consume()), stream.close)


async def control(
    http: httpx.AsyncClient, method: str, url: str, body: dict[str, Any] | None = None
) -> Any:
    """Calls the gateway's control API."""
    response = await http.request(method, url, json=body, timeout=STOP_WAIT_MS / 1000 + 30)
    assert response.is_success, f"{url}: {response.status_code} {response.text}"
    return response.json()


async def run_scenario(http: httpx.AsyncClient, gateway: str, name: str, transport: str) -> Any:
    """Plays one scenario over one transport and answers the gateway's result."""
    sessions = f"{gateway}/_conformance/sessions"
    created = await control(
        http, "POST", sessions, {"name": name, "transport": transport, "sdk": "python"}
    )
    session = created["id"]
    client = created["client"]
    r = Recorder()
    loop = asyncio.get_running_loop()
    began = loop.time()
    running = run_stream(client, r) if client.get("api") == "stream" else run_inbox(client, r)
    script = f"{sessions}/{session}/script?waitMs={STOP_WAIT_MS}"
    stop_after = client["stopAfter"]
    if "script" in stop_after:
        await control(http, "GET", script)
    elif "final" in stop_after:
        if running is not None:

            async def scripted() -> None:
                await control(http, "GET", script)
                await asyncio.sleep(FINAL_GRACE)

            waiting = asyncio.ensure_future(scripted())
            await asyncio.wait((waiting, running.task), return_when=asyncio.FIRST_COMPLETED)
            waiting.cancel()
            await asyncio.gather(waiting, return_exceptions=True)
    else:
        await asyncio.sleep(max(0.0, stop_after.get("ms", 0) / 1000 - (loop.time() - began)))
    if running is not None:
        with contextlib.suppress(asyncio.TimeoutError):
            await asyncio.wait_for(asyncio.shield(stop_and_wait(running)), CLOSE_WAIT)
    r.closed = True
    return await control(
        http,
        "POST",
        f"{sessions}/{session}/result",
        {"observations": r.observations, "summary": {"maxConcurrent": r.max_concurrent}},
    )


async def stop_and_wait(running: Running) -> None:
    await running.stop()
    await asyncio.gather(running.task, return_exceptions=True)


# ── the gateway, and the runs on a loop of their own ────────────────────────────


class Runs:
    """The conformance gateway, and every selected run, going at most ``AT_ONCE`` at once."""

    def __init__(self, wanted: list[tuple[str, str]]) -> None:
        binary = suite_dir() / "dist" / "gateway.mjs"
        if not binary.is_file():
            pytest.fail(f"{binary} is missing: build it with\n  {BUILD}", pytrace=False)
        self._gateway = subprocess.Popen(
            ["node", str(binary), "--port", "0", "--stdin"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            text=True,
        )
        assert self._gateway.stdout is not None
        self.url: str = json.loads(self._gateway.stdout.readline())["url"]
        self._drain = threading.Thread(target=self._gateway.stdout.read, daemon=True)
        self._drain.start()
        self.results: dict[tuple[str, str], concurrent.futures.Future[Any]] = {
            key: concurrent.futures.Future() for key in wanted
        }
        self._loop = asyncio.new_event_loop()
        self._thread = threading.Thread(target=self._loop.run_forever, daemon=True)
        self._thread.start()
        self._all = asyncio.run_coroutine_threadsafe(self._run_all(wanted), self._loop)

    async def _run_all(self, wanted: list[tuple[str, str]]) -> None:
        slots = asyncio.Semaphore(AT_ONCE)
        async with httpx.AsyncClient() as http:

            async def one(key: tuple[str, str]) -> None:
                async with slots:
                    try:
                        self.results[key].set_result(await run_scenario(http, self.url, *key))
                    except Exception as error:
                        self.results[key].set_exception(error)

            await asyncio.gather(*(one(key) for key in wanted if key[0] not in SERIAL))
            for key in wanted:
                if key[0] in SERIAL:
                    await one(key)

    def close(self) -> None:
        self._all.result()
        self._loop.call_soon_threadsafe(self._loop.stop)
        self._thread.join()
        self._loop.close()
        assert self._gateway.stdin is not None
        self._gateway.stdin.close()
        self._gateway.wait()
        self._drain.join()
        assert self._gateway.stdout is not None
        self._gateway.stdout.close()


@pytest.fixture(scope="session")
def conformance(request: pytest.FixtureRequest) -> Iterator[Runs]:
    wanted = [
        (str(item.callspec.params["name"]), str(item.callspec.params["transport"]))
        for item in request.session.items
        if isinstance(item, pytest.Function)
        and item.originalname == "test_conformance"
        and not item.get_closest_marker("skip")
    ]
    runs = Runs(wanted)
    yield runs
    runs.close()


@pytest.mark.parametrize(("name", "transport"), list(scenarios()))
def test_conformance(name: str, transport: str, conformance: Runs) -> None:
    result = conformance.results[(name, transport)].result()
    if result["ok"] and not result["failures"]:
        return
    lines = [
        f"{each['step']}: expected {json.dumps(each['expected'])}, got {json.dumps(each['got'])}"
        for each in result["failures"]
    ]
    lines.append("transcript:")
    lines.extend(result["transcript"])
    pytest.fail("\n".join(lines), pytrace=False)
