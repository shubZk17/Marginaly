import asyncio
import json
import re
import time
import unittest
from typing import Any, Dict, List, Optional, Tuple

from marginly import BudgetExceeded, Marginly, uuid7
from marginly import client as client_module


class FakeCollector:
    """Scriptable transport: records calls, answers from `snapshot` / `events_status`."""

    def __init__(self, snapshot: Optional[Dict[str, Any]] = None) -> None:
        self.calls: List[Tuple[str, str, Dict[str, str], Optional[Dict[str, Any]]]] = []
        self.snapshot = snapshot
        self.events_status = 202
        self.down = False

    def __call__(self, method: str, url: str, headers: Dict[str, str], body: Optional[bytes]) -> Tuple[int, Dict[str, str], bytes]:
        self.calls.append((method, url, headers, json.loads(body) if body else None))
        if self.down:
            raise ConnectionError("ECONNREFUSED")
        if url.endswith("/v1/budget-state"):
            if self.snapshot is None:
                return 503, {}, b""
            if headers.get("if-none-match") == '"e1"':
                return 304, {}, b""
            return 200, {"etag": '"e1"'}, json.dumps(self.snapshot).encode()
        return self.events_status, {}, b"{}"

    def events(self) -> List[Dict[str, Any]]:
        return [e for (_, url, _, body) in self.calls if url.endswith("/v1/events") and body for e in body["events"]]


SNAPSHOT: Dict[str, Any] = {
    "v": 1,
    "budgets": [{"id": "b1", "name": "Per-user cap", "scope": "user", "value": None, "window": "day", "limit_micro": "1000000", "fail_mode": "open", "reset_at": "2030-01-01T00:00:00.000Z"}],
    "usage": [],
    "blocks": [],
    "prices": {"openai/gpt-4o": ["2500000", "10000000", "1250000"]},
}


def make(collector: FakeCollector, **kwargs: Any) -> Marginly:
    opts: Dict[str, Any] = dict(enforce_budgets=False, flush_interval=3600.0, transport=collector)
    opts.update(kwargs)
    return Marginly("mk_test_key", "http://collector.test/", **opts)


class Obj:
    """Attribute bag, standing in for provider SDK response objects."""

    def __init__(self, **kw: Any) -> None:
        self.__dict__.update(kw)


class TrackingTests(unittest.TestCase):
    def test_sends_metadata_with_context_tags_and_uuid7(self) -> None:
        c = FakeCollector()
        m = make(c)
        with m.context(user_id="u1", org_id="o1", feature="chat", tags={"region": "eu"}):
            m.track("OpenAI", "gpt-4o", tokens_in=100, tokens_out=20, tokens_cached=500, latency_ms=321)
        m.flush()
        (event,) = c.events()
        self.assertEqual(c.calls[0][2]["authorization"], "Bearer mk_test_key")
        self.assertEqual(c.calls[0][1], "http://collector.test/v1/events")
        self.assertEqual(
            {k: event[k] for k in ("provider", "model", "tokens_in", "tokens_out", "tokens_cached", "latency_ms", "status", "user_id", "org_id", "feature", "tags")},
            {"provider": "openai", "model": "gpt-4o", "tokens_in": 100, "tokens_out": 20, "tokens_cached": 100, "latency_ms": 321, "status": "ok", "user_id": "u1", "org_id": "o1", "feature": "chat", "tags": {"region": "eu"}},
        )
        self.assertRegex(event["event_id"], r"^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")
        self.assertIsInstance(event["ts"], int)
        m.shutdown()

    def test_context_is_restored_and_nests(self) -> None:
        m = make(FakeCollector())
        with m.context(user_id="outer", feature="a"):
            with m.context(user_id="inner"):
                self.assertEqual(m.current_context(), {"user_id": "inner", "feature": "a"})
            self.assertEqual(m.current_context()["user_id"], "outer")
        self.assertEqual(m.current_context(), {})
        m.shutdown()

    def test_overflow_drops_oldest(self) -> None:
        c = FakeCollector()
        m = make(c, max_buffer_size=3)
        for i in range(5):
            m.track("openai", f"m{i}")
        self.assertEqual(m.dropped_events, 2)
        m.flush()
        self.assertEqual([e["model"] for e in c.events()], ["m2", "m3", "m4"])
        m.shutdown()

    def test_retry_resends_identical_events(self) -> None:
        c = FakeCollector()
        c.events_status = 503
        m = make(c)
        m.track("openai", "gpt-4o")
        m.flush()
        c.events_status = 202
        m.flush()
        self.assertEqual(len(c.calls), 2)
        self.assertEqual(c.calls[0][3], c.calls[1][3])
        m.shutdown()

    def test_circuit_breaker_stops_calls_after_repeated_failures(self) -> None:
        c = FakeCollector()
        c.down = True
        errors: List[Exception] = []
        m = make(c, on_error=errors.append)
        m.track("openai", "gpt-4o")
        for _ in range(3):
            m._drain()
        self.assertEqual(len(c.calls), 3)
        for _ in range(5):
            m._drain()  # breaker open: no network calls
        self.assertEqual(len(c.calls), 3)
        self.assertEqual(len(errors), 3)
        c.down = False
        m.shutdown()  # an explicit flush resets the breaker
        self.assertEqual(len(c.events()), 1 + 3)  # three failed attempts recorded + the successful one

    def test_invalid_batches_are_dropped_not_retried(self) -> None:
        c = FakeCollector()
        c.events_status = 400
        m = make(c)
        m.track("openai", "gpt-4o")
        m.flush()
        m.flush()
        self.assertEqual(len(c.calls), 1)
        self.assertEqual(m.dropped_events, 1)
        m.shutdown()

    def test_never_raises(self) -> None:
        c = FakeCollector()
        c.down = True

        def bad_handler(_: Exception) -> None:
            raise RuntimeError("handler exploded")

        m = make(c, on_error=bad_handler, enforce_budgets=True)
        m.track(None, None, tokens_in=float("nan"), tokens_out=-5)  # type: ignore[arg-type]
        m.flush()
        m.sync_budget_state()
        m.check_budget()
        m.shutdown()

    def test_background_thread_flushes_on_interval(self) -> None:
        c = FakeCollector()
        m = make(c, flush_interval=0.05)
        m.track("openai", "gpt-4o")
        deadline = time.time() + 3
        while not c.events() and time.time() < deadline:
            time.sleep(0.02)
        self.assertEqual(len(c.events()), 1)
        m.shutdown()

    def test_uuid7_is_time_ordered(self) -> None:
        self.assertLess(uuid7(1000), uuid7(2000))
        self.assertEqual(int(uuid7(1_700_000_000_000).replace("-", "")[:12], 16), 1_700_000_000_000)


class WrapperTests(unittest.TestCase):
    def setUp(self) -> None:
        self.c = FakeCollector()
        self.m = make(self.c)

    def tearDown(self) -> None:
        self.m.shutdown()

    def test_openai_non_streaming_returns_original_response(self) -> None:
        response = Obj(model="gpt-4o-2024-08-06", usage=Obj(prompt_tokens=1200, completion_tokens=300, prompt_tokens_details=Obj(cached_tokens=200)))
        seen: Dict[str, Any] = {}

        def create(**kwargs: Any) -> Any:
            seen.update(kwargs)
            return response

        client = self.m.wrap_openai(Obj(chat=Obj(completions=Obj(create=create))))
        with self.m.context(user_id="u9"):
            out = client.chat.completions.create(model="gpt-4o", messages=[{"role": "user", "content": "PROMPT TEXT"}])
        self.assertIs(out, response)
        self.m.flush()
        (event,) = self.c.events()
        self.assertEqual((event["model"], event["tokens_in"], event["tokens_out"], event["tokens_cached"], event["user_id"]), ("gpt-4o-2024-08-06", 1200, 300, 200, "u9"))
        self.assertNotIn("PROMPT TEXT", json.dumps(self.c.calls, default=str))

    def test_openai_streaming_requests_usage_and_records_once(self) -> None:
        chunks = [Obj(choices=[1], usage=None), Obj(choices=[], usage=Obj(prompt_tokens=50, completion_tokens=7, prompt_tokens_details=None), model="gpt-4o")]
        seen: Dict[str, Any] = {}

        def create(**kwargs: Any) -> Any:
            seen.update(kwargs)
            return iter(chunks)

        client = self.m.wrap_openai(Obj(chat=Obj(completions=Obj(create=create))))
        got = list(client.chat.completions.create(model="gpt-4o", stream=True))
        self.assertEqual(seen["stream_options"], {"include_usage": True})
        self.assertEqual(got, chunks)
        self.m.flush()
        (event,) = self.c.events()
        self.assertEqual((event["tokens_in"], event["tokens_out"], event["status"]), (50, 7, "ok"))

    def test_provider_error_is_recorded_and_reraised_unchanged(self) -> None:
        boom = RuntimeError("429 from provider")

        def create(**_: Any) -> Any:
            raise boom

        client = self.m.wrap_anthropic(Obj(messages=Obj(create=create)))
        with self.assertRaises(RuntimeError) as ctx:
            client.messages.create(model="claude-sonnet-4-6")
        self.assertIs(ctx.exception, boom)
        self.m.flush()
        self.assertEqual([(e["status"], e["model"]) for e in self.c.events()], [("error", "claude-sonnet-4-6")])

    def test_anthropic_totals_include_cache_tokens_and_streaming_output(self) -> None:
        def create(**kwargs: Any) -> Any:
            if kwargs.get("stream"):
                return iter([
                    Obj(type="message_start", message=Obj(model="claude-haiku-4-5", usage=Obj(input_tokens=10, cache_read_input_tokens=0, cache_creation_input_tokens=0, output_tokens=1))),
                    Obj(type="content_block_delta"),
                    Obj(type="message_delta", usage=Obj(output_tokens=42)),
                ])
            return Obj(model="claude-sonnet-4-6", usage=Obj(input_tokens=100, cache_read_input_tokens=400, cache_creation_input_tokens=50, output_tokens=30))

        client = self.m.wrap_anthropic(Obj(messages=Obj(create=create)))
        client.messages.create(model="claude-sonnet-4-6")
        for _ in client.messages.create(model="claude-haiku-4-5", stream=True):
            pass
        self.m.flush()
        a, b = self.c.events()
        self.assertEqual((a["tokens_in"], a["tokens_cached"], a["tokens_out"]), (550, 400, 30))
        self.assertEqual((b["model"], b["tokens_in"], b["tokens_out"]), ("claude-haiku-4-5", 10, 42))

    def test_gemini_sync_and_stream(self) -> None:
        models = Obj(
            generate_content=lambda **_: Obj(model_version="gemini-2.5-flash", usage_metadata=Obj(prompt_token_count=200, candidates_token_count=40, thoughts_token_count=60, cached_content_token_count=20)),
            generate_content_stream=lambda **_: iter([Obj(usage_metadata=Obj(prompt_token_count=10, candidates_token_count=1, thoughts_token_count=None, cached_content_token_count=None)), Obj(usage_metadata=Obj(prompt_token_count=10, candidates_token_count=9, thoughts_token_count=None, cached_content_token_count=None))]),
        )
        client = self.m.wrap_gemini(Obj(models=models))
        client.models.generate_content(model="gemini-2.5-flash", contents="hi")
        list(client.models.generate_content_stream(model="gemini-2.5-flash", contents="hi"))
        self.m.flush()
        a, b = self.c.events()
        self.assertEqual((a["provider"], a["tokens_in"], a["tokens_out"], a["tokens_cached"]), ("gemini", 200, 100, 20))
        self.assertEqual((b["tokens_in"], b["tokens_out"]), (10, 9))

    def test_async_client_and_async_stream(self) -> None:
        async def create(**kwargs: Any) -> Any:
            if kwargs.get("stream"):
                async def gen() -> Any:
                    yield Obj(choices=[1], usage=None)
                    yield Obj(choices=[], usage=Obj(prompt_tokens=5, completion_tokens=6, prompt_tokens_details=None))
                return gen()
            return Obj(model="gpt-4o", usage=Obj(prompt_tokens=11, completion_tokens=22, prompt_tokens_details=None))

        client = self.m.wrap_openai(Obj(chat=Obj(completions=Obj(create=create))))

        async def run() -> None:
            with self.m.context(user_id="async-user"):
                await client.chat.completions.create(model="gpt-4o")
                stream = await client.chat.completions.create(model="gpt-4o", stream=True)
                async for _ in stream:
                    pass

        asyncio.run(run())
        self.m.flush()
        a, b = self.c.events()
        self.assertEqual((a["tokens_in"], a["tokens_out"], a["user_id"]), (11, 22, "async-user"))
        self.assertEqual((b["tokens_in"], b["tokens_out"], b["user_id"]), (5, 6, "async-user"))

    def test_provider_call_succeeds_when_marginly_is_down(self) -> None:
        self.c.down = True
        client = self.m.wrap_openai(Obj(chat=Obj(completions=Obj(create=lambda **_: Obj(model="gpt-4o", usage=None)))))
        started = time.perf_counter()
        self.assertEqual(client.chat.completions.create(model="gpt-4o").model, "gpt-4o")
        self.assertLess(time.perf_counter() - started, 0.05)  # no network wait in the call path

    def test_wrapping_twice_does_not_double_count(self) -> None:
        client = Obj(chat=Obj(completions=Obj(create=lambda **_: Obj(usage=None))))
        self.m.wrap_openai(self.m.wrap_openai(client))
        client.chat.completions.create(model="gpt-4o")
        self.m.flush()
        self.assertEqual(len(self.c.events()), 1)


class BudgetTests(unittest.TestCase):
    def sdk(self, snapshot: Dict[str, Any], **kw: Any) -> Tuple[Marginly, FakeCollector]:
        c = FakeCollector(snapshot)
        m = make(c, enforce_budgets=True, budget_poll_interval=60.0, **kw)
        m.sync_budget_state()
        self.addCleanup(m.shutdown)
        return m, c

    def check(self, m: Marginly, user: str) -> None:
        with m.context(user_id=user):
            m.check_budget()

    def test_hard_cap_raises_typed_error(self) -> None:
        snap = {**SNAPSHOT, "usage": [{"budget_id": "b1", "dimension": "user", "value": "u1", "spent_micro": "1000000", "limit_micro": "1000000", "enforce": True}]}
        m, _ = self.sdk(snap)
        self.check(m, "u2")
        with self.assertRaises(BudgetExceeded) as ctx:
            self.check(m, "u1")
        e = ctx.exception
        self.assertEqual((e.reason, e.budget_id, e.dimension, e.value, e.limit_micro_usd, e.spent_micro_usd), ("budget_exceeded", "b1", "user", "u1", 1_000_000, 1_000_000))
        self.assertEqual(e.reset_at.year, 2030)  # type: ignore[union-attr]

    def test_wrapped_call_is_blocked_before_reaching_provider(self) -> None:
        snap = {**SNAPSHOT, "usage": [{"budget_id": "b1", "dimension": "user", "value": "u1", "spent_micro": "2000000", "limit_micro": "1000000", "enforce": True}]}
        m, _ = self.sdk(snap)
        called: List[int] = []
        client = m.wrap_openai(Obj(chat=Obj(completions=Obj(create=lambda **_: called.append(1)))))
        with m.context(user_id="u1"), self.assertRaises(BudgetExceeded):
            client.chat.completions.create(model="gpt-4o")
        self.assertEqual(called, [])

    def test_local_spend_between_syncs_trips_the_cap(self) -> None:
        m, _ = self.sdk(SNAPSHOT)
        for _ in range(2):
            with m.context(user_id="u1"):
                m.track("openai", "gpt-4o", tokens_in=100_000, tokens_out=10_000)  # $0.35 each
        self.check(m, "u1")
        with m.context(user_id="u1"):
            m.track("openai", "gpt-4o", tokens_in=100_000, tokens_out=10_000)
        with self.assertRaises(BudgetExceeded):
            self.check(m, "u1")
        self.check(m, "u2")

    def test_overrides_and_blocks(self) -> None:
        snap = {
            **SNAPSHOT,
            "usage": [{"budget_id": "b1", "dimension": "user", "value": "vip", "spent_micro": "9000000", "limit_micro": "1000000", "enforce": False}],
            "blocks": [{"dimension": "user", "value": "loop", "until": "2099-01-01T00:00:00Z"}, {"dimension": "user", "value": "old", "until": "2020-01-01T00:00:00Z"}],
        }
        m, _ = self.sdk(snap)
        self.check(m, "vip")
        self.check(m, "old")
        with self.assertRaises(BudgetExceeded) as ctx:
            self.check(m, "loop")
        self.assertEqual(ctx.exception.reason, "blocked")

    def test_fail_open_when_stale_or_never_synced(self) -> None:
        exceeded = {**SNAPSHOT, "usage": [{"budget_id": "b1", "dimension": "user", "value": "u1", "spent_micro": "5000000", "limit_micro": "1000000", "enforce": True}]}
        c = FakeCollector(exceeded)
        c.down = True
        m = make(c, enforce_budgets=True, budget_poll_interval=60.0)
        self.addCleanup(m.shutdown)
        m.sync_budget_state()
        self.check(m, "u1")  # never synced: nothing known
        c.down = False
        m.sync_budget_state()
        with self.assertRaises(BudgetExceeded):
            self.check(m, "u1")
        m._last_sync -= 4 * 60  # no successful sync for more than 3 poll intervals
        self.check(m, "u1")

    def test_fail_closed_budget_blocks_when_stale(self) -> None:
        closed = {**SNAPSHOT, "budgets": [{**SNAPSHOT["budgets"][0], "fail_mode": "closed"}]}
        m, _ = self.sdk(closed)
        self.check(m, "u1")
        m._last_sync -= 4 * 60
        with self.assertRaises(BudgetExceeded) as ctx:
            self.check(m, "u1")
        self.assertEqual(ctx.exception.reason, "state_unavailable")

    def test_etag_and_faster_polling_past_80_percent(self) -> None:
        snap = {**SNAPSHOT, "usage": [{"budget_id": "b1", "dimension": "user", "value": "u1", "spent_micro": "850000", "limit_micro": "1000000", "enforce": True}]}
        m, c = self.sdk(snap)
        m.sync_budget_state()
        polls = [call for call in c.calls if call[1].endswith("/v1/budget-state")]
        self.assertEqual(polls[-1][2].get("if-none-match"), '"e1"')
        self.assertEqual(m._next_poll_interval(), 5.0)


class HygieneTests(unittest.TestCase):
    def test_sdk_has_no_third_party_imports(self) -> None:
        with open(client_module.__file__, encoding="utf-8") as f:
            source = f.read()
        imported = set(re.findall(r"^(?:from|import) ([a-zA-Z_]+)", source, re.M))
        stdlib = {"__future__", "atexit", "contextvars", "inspect", "json", "os", "re", "threading", "time", "urllib", "collections", "contextlib", "datetime", "typing"}
        self.assertEqual(imported - stdlib, set())


if __name__ == "__main__":
    unittest.main()
