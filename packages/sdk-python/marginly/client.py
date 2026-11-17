from __future__ import annotations

import atexit
import contextvars
import inspect
import json
import os
import re
import threading
import time
import urllib.error
import urllib.request
from collections import deque
from contextlib import contextmanager
from datetime import datetime
from typing import Any, Callable, Deque, Dict, Iterator, List, Optional, Tuple

MTOK = 1_000_000
LOCAL_SPEND_GRACE_S = 10.0
BREAKER_THRESHOLD = 3
BREAKER_MAX_BACKOFF_S = 60.0
REQUEST_TIMEOUT_S = 5.0

_context: contextvars.ContextVar[Dict[str, Any]] = contextvars.ContextVar("marginly_context", default={})


def uuid7(now_ms: Optional[int] = None) -> str:
    """RFC 9562 UUIDv7 (time-ordered). Generated client-side so retries are idempotent."""
    ms = int(time.time() * 1000) if now_ms is None else now_ms
    b = bytearray(os.urandom(16))
    b[0:6] = ms.to_bytes(6, "big")
    b[6] = (b[6] & 0x0F) | 0x70
    b[8] = (b[8] & 0x3F) | 0x80
    h = b.hex()
    return f"{h[0:8]}-{h[8:12]}-{h[12:16]}-{h[16:20]}-{h[20:32]}"


class BudgetExceeded(Exception):
    """Raised before an LLM call when a hard cap is reached, the caller is blocked,
    or a fail-closed budget cannot be checked.

    reason: "budget_exceeded" | "blocked" | "state_unavailable"
    """

    def __init__(
        self,
        message: str,
        *,
        reason: str,
        budget_id: Optional[str] = None,
        budget_name: Optional[str] = None,
        dimension: Optional[str] = None,
        value: Optional[str] = None,
        limit_micro_usd: Optional[int] = None,
        spent_micro_usd: Optional[int] = None,
        reset_at: Optional[datetime] = None,
    ) -> None:
        super().__init__(message)
        self.reason = reason
        self.budget_id = budget_id
        self.budget_name = budget_name
        self.dimension = dimension
        self.value = value
        self.limit_micro_usd = limit_micro_usd
        self.spent_micro_usd = spent_micro_usd
        self.reset_at = reset_at


def _num(v: Any) -> int:
    return int(v) if isinstance(v, (int, float)) and not isinstance(v, bool) and v > 0 else 0


def _get(obj: Any, name: str) -> Any:
    """Read a field from either a dict or an SDK object."""
    if obj is None:
        return None
    if isinstance(obj, dict):
        return obj.get(name)
    return getattr(obj, name, None)


def _model_candidates(model: str) -> List[str]:
    m = re.sub(r"^models/", "", model.strip().lower())
    stripped = re.sub(r"[-@](\d{4}-\d{2}-\d{2}|\d{8})$", "", m)
    stripped = re.sub(r"-(latest|preview(-\d{2}-\d{2,4})?|exp(-\d{2}-?\d{2})?|\d{3})$", "", stripped)
    return [m, stripped] if stripped and stripped != m else [m]


def _parse_iso(s: Optional[str]) -> Optional[datetime]:
    if not s:
        return None
    try:
        return datetime.fromisoformat(s.replace("Z", "+00:00"))
    except ValueError:
        return None


class _Usage:
    __slots__ = ("model", "tokens_in", "tokens_out", "tokens_cached")

    def __init__(self, model: Optional[str]) -> None:
        self.model = model
        self.tokens_in = 0
        self.tokens_out = 0
        self.tokens_cached = 0


def _read_openai(payload: Any, acc: _Usage) -> None:
    body = payload
    if _get(payload, "type") == "response.completed" and _get(payload, "response") is not None:
        body = _get(payload, "response")
    model = _get(body, "model")
    if isinstance(model, str):
        acc.model = model
    u = _get(body, "usage")
    if u is None:
        return
    if _get(u, "prompt_tokens") is not None or _get(u, "completion_tokens") is not None:
        acc.tokens_in = _num(_get(u, "prompt_tokens"))
        acc.tokens_out = _num(_get(u, "completion_tokens"))
        acc.tokens_cached = _num(_get(_get(u, "prompt_tokens_details"), "cached_tokens"))
    else:
        acc.tokens_in = _num(_get(u, "input_tokens"))
        acc.tokens_out = _num(_get(u, "output_tokens"))
        acc.tokens_cached = _num(_get(_get(u, "input_tokens_details"), "cached_tokens"))


def _read_anthropic(payload: Any, acc: _Usage) -> None:
    message = payload
    if _get(payload, "type") == "message_start" and _get(payload, "message") is not None:
        message = _get(payload, "message")
    model = _get(message, "model")
    if isinstance(model, str):
        acc.model = model
    u = _get(message, "usage")
    if u is None:
        return
    if _get(u, "input_tokens") is not None:
        cache_read = _num(_get(u, "cache_read_input_tokens"))
        # Anthropic reports uncached, cache-read and cache-write input separately; tokens_in is the total.
        acc.tokens_in = _num(_get(u, "input_tokens")) + cache_read + _num(_get(u, "cache_creation_input_tokens"))
        acc.tokens_cached = cache_read
    if _get(u, "output_tokens") is not None:
        acc.tokens_out = _num(_get(u, "output_tokens"))


def _read_gemini(payload: Any, acc: _Usage) -> None:
    model = _get(payload, "model_version") or _get(payload, "modelVersion")
    if isinstance(model, str):
        acc.model = model
    u = _get(payload, "usage_metadata") or _get(payload, "usageMetadata")
    if u is None:
        return
    acc.tokens_in = _num(_get(u, "prompt_token_count") or _get(u, "promptTokenCount"))
    # Thinking tokens are billed as output.
    acc.tokens_out = _num(_get(u, "candidates_token_count") or _get(u, "candidatesTokenCount")) + _num(
        _get(u, "thoughts_token_count") or _get(u, "thoughtsTokenCount")
    )
    acc.tokens_cached = _num(_get(u, "cached_content_token_count") or _get(u, "cachedContentTokenCount"))


class _SyncStream:
    """Transparent proxy around a provider stream that observes chunks as the caller iterates."""

    def __init__(self, inner: Any, observe: Callable[[Any], None], finish: Callable[[str], None]) -> None:
        self._inner = inner
        self._observe = observe
        self._finish = finish
        self._iter: Optional[Iterator[Any]] = None

    def __iter__(self) -> "_SyncStream":
        return self

    def __next__(self) -> Any:
        if self._iter is None:
            self._iter = iter(self._inner)
        try:
            chunk = next(self._iter)
        except StopIteration:
            self._finish("ok")
            raise
        except BaseException:
            self._finish("error")
            raise
        self._observe(chunk)
        return chunk

    def __enter__(self) -> "_SyncStream":
        if hasattr(self._inner, "__enter__"):
            self._inner.__enter__()
        return self

    def __exit__(self, *exc: Any) -> Any:
        self._finish("error" if exc and exc[0] is not None else "ok")
        if hasattr(self._inner, "__exit__"):
            return self._inner.__exit__(*exc)
        return None

    def __getattr__(self, name: str) -> Any:
        return getattr(self._inner, name)


class _AsyncStream:
    def __init__(self, inner: Any, observe: Callable[[Any], None], finish: Callable[[str], None]) -> None:
        self._inner = inner
        self._observe = observe
        self._finish = finish
        self._iter: Any = None

    def __aiter__(self) -> "_AsyncStream":
        return self

    async def __anext__(self) -> Any:
        if self._iter is None:
            self._iter = self._inner.__aiter__()
        try:
            chunk = await self._iter.__anext__()
        except StopAsyncIteration:
            self._finish("ok")
            raise
        except BaseException:
            self._finish("error")
            raise
        self._observe(chunk)
        return chunk

    async def __aenter__(self) -> "_AsyncStream":
        if hasattr(self._inner, "__aenter__"):
            await self._inner.__aenter__()
        return self

    async def __aexit__(self, *exc: Any) -> Any:
        self._finish("error" if exc and exc[0] is not None else "ok")
        if hasattr(self._inner, "__aexit__"):
            return await self._inner.__aexit__(*exc)
        return None

    def __getattr__(self, name: str) -> Any:
        return getattr(self._inner, name)


class Marginly:
    def __init__(
        self,
        api_key: str,
        endpoint: Optional[str] = None,
        *,
        flush_interval: float = 2.0,
        max_batch_size: int = 100,
        max_buffer_size: int = 10_000,
        enforce_budgets: bool = True,
        budget_poll_interval: float = 30.0,
        openai_stream_usage: bool = True,
        on_error: Optional[Callable[[Exception], None]] = None,
        transport: Optional[Callable[[str, str, Dict[str, str], Optional[bytes]], Tuple[int, Dict[str, str], bytes]]] = None,
    ) -> None:
        if not api_key:
            raise ValueError("Marginly: api_key is required")
        endpoint = endpoint or os.environ.get("MARGINLY_ENDPOINT")
        if not endpoint:
            raise ValueError("Marginly: endpoint is required (or set MARGINLY_ENDPOINT)")
        self._api_key = api_key
        self._endpoint = endpoint.rstrip("/")
        self._flush_interval = flush_interval
        self._max_batch = min(max_batch_size, 1000)
        self._enforce = enforce_budgets
        self._poll_interval = budget_poll_interval
        self._openai_stream_usage = openai_stream_usage
        self._on_error = on_error
        self._transport = transport or self._urllib_transport

        # deque(maxlen=N) drops the OLDEST item when full: exactly the overflow policy we want.
        self._buffer: Deque[Dict[str, Any]] = deque(maxlen=max_buffer_size)
        self._lock = threading.Lock()
        self._wake = threading.Event()
        self._stop = threading.Event()
        self._failures = 0
        self._breaker_until = 0.0
        self.dropped_events = 0

        self._snapshot: Optional[Dict[str, Any]] = None
        self._etag: Optional[str] = None
        self._last_sync = 0.0
        self._sync_lock = threading.Lock()
        self._local_spend: List[Tuple[str, int, float]] = []

        self._thread = threading.Thread(target=self._run, name="marginly-flush", daemon=True)
        self._thread.start()
        atexit.register(self.shutdown)

    # ------------------------------------------------------------ context

    @contextmanager
    def context(
        self,
        user_id: Optional[str] = None,
        org_id: Optional[str] = None,
        feature: Optional[str] = None,
        tags: Optional[Dict[str, Any]] = None,
    ) -> Iterator[None]:
        """Attach tags to every LLM call made inside the block (works across threads' own contexts and asyncio tasks)."""
        current = dict(_context.get())
        merged_tags = {**current.get("tags", {}), **(tags or {})}
        for k, v in (("user_id", user_id), ("org_id", org_id), ("feature", feature)):
            if v is not None:
                current[k] = v
        if merged_tags:
            current["tags"] = merged_tags
        token = _context.set(current)
        try:
            yield
        finally:
            _context.reset(token)

    def current_context(self) -> Dict[str, Any]:
        return dict(_context.get())

    # ------------------------------------------------------------ tracking

    def track(
        self,
        provider: str,
        model: str,
        tokens_in: int = 0,
        tokens_out: int = 0,
        tokens_cached: int = 0,
        latency_ms: Optional[int] = None,
        status: str = "ok",
        user_id: Optional[str] = None,
        org_id: Optional[str] = None,
        feature: Optional[str] = None,
        tags: Optional[Dict[str, Any]] = None,
        _ctx: Optional[Dict[str, Any]] = None,
    ) -> None:
        """Record one LLM call. Never raises and never blocks: the event is buffered and sent by a background thread."""
        try:
            if self._stop.is_set():
                return
            ctx = _ctx if _ctx is not None else _context.get()
            t_in = _num(tokens_in)
            event: Dict[str, Any] = {
                "event_id": uuid7(),
                "ts": int(time.time() * 1000),
                "provider": str(provider).lower(),
                "model": str(model),
                "tokens_in": t_in,
                "tokens_out": _num(tokens_out),
                "tokens_cached": min(_num(tokens_cached), t_in),
                "status": "error" if status == "error" else "ok",
            }
            if latency_ms is not None:
                event["latency_ms"] = _num(latency_ms)
            for key, explicit in (("user_id", user_id), ("org_id", org_id), ("feature", feature)):
                v = explicit if explicit is not None else ctx.get(key)
                if v:
                    event[key] = str(v)[:256]
            merged = {**ctx.get("tags", {}), **(tags or {})}
            if merged:
                event["tags"] = merged
            with self._lock:
                if len(self._buffer) == self._buffer.maxlen:
                    self.dropped_events += 1
                self._buffer.append(event)
                full = len(self._buffer) >= self._max_batch
            self._add_local_spend(event)
            if full:
                self._wake.set()
        except Exception as exc:  # noqa: BLE001 - tracking must never break the host application
            self._report(exc)

    def flush(self) -> None:
        """Send buffered events now (blocking). Never raises."""
        try:
            self._breaker_until = 0.0
            self._drain()
        except Exception as exc:  # noqa: BLE001
            self._report(exc)

    def shutdown(self) -> None:
        """Flush and stop the background thread."""
        if self._stop.is_set():
            return
        self.flush()
        self._stop.set()
        self._wake.set()

    def _report(self, exc: Exception) -> None:
        if self._on_error is None:
            return
        try:
            self._on_error(exc)
        except Exception:  # noqa: BLE001
            pass

    def _run(self) -> None:
        next_poll = 0.0
        while not self._stop.is_set():
            self._wake.wait(self._flush_interval)
            self._wake.clear()
            if self._stop.is_set():
                return
            try:
                self._drain()
                if self._enforce and time.monotonic() >= next_poll:
                    self.sync_budget_state()
                    next_poll = time.monotonic() + self._next_poll_interval()
            except Exception as exc:  # noqa: BLE001
                self._report(exc)

    def _urllib_transport(self, method: str, url: str, headers: Dict[str, str], body: Optional[bytes]) -> Tuple[int, Dict[str, str], bytes]:
        req = urllib.request.Request(url, data=body, method=method, headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=REQUEST_TIMEOUT_S) as res:  # noqa: S310 - endpoint is operator-configured
                return res.status, {k.lower(): v for k, v in res.headers.items()}, res.read()
        except urllib.error.HTTPError as err:
            return err.code, {k.lower(): v for k, v in err.headers.items()}, err.read()

    def _drain(self) -> None:
        while True:
            # Circuit breaker: after repeated failures, stop calling the collector until the backoff passes.
            if time.monotonic() < self._breaker_until:
                return
            with self._lock:
                if not self._buffer:
                    return
                batch = [self._buffer.popleft() for _ in range(min(self._max_batch, len(self._buffer)))]
            try:
                status, _, _ = self._transport(
                    "POST",
                    f"{self._endpoint}/v1/events",
                    {"content-type": "application/json", "authorization": f"Bearer {self._api_key}"},
                    json.dumps({"events": batch}).encode(),
                )
                # 5xx, 408 and 429 are worth retrying; other 4xx mean the batch itself is unacceptable.
                if status >= 500 or status in (408, 429):
                    raise RuntimeError(f"collector answered HTTP {status}")
                if status >= 400:
                    self.dropped_events += len(batch)
                    self._report(RuntimeError(f"Marginly rejected {len(batch)} events (HTTP {status})"))
                self._failures = 0
            except Exception as exc:  # noqa: BLE001
                # Put the batch back at the front (events keep their id and ts, so a resend is idempotent).
                with self._lock:
                    room = (self._buffer.maxlen or 0) - len(self._buffer)
                    keep = batch[-room:] if room > 0 else []
                    self.dropped_events += len(batch) - len(keep)
                    self._buffer.extendleft(reversed(keep))
                self._failures += 1
                if self._failures >= BREAKER_THRESHOLD:
                    backoff = min(2.0 ** (self._failures - BREAKER_THRESHOLD), BREAKER_MAX_BACKOFF_S)
                    self._breaker_until = time.monotonic() + backoff
                self._report(exc)
                return

    # ------------------------------------------------------------ budgets

    def _next_poll_interval(self) -> float:
        """Poll faster once any tracked subject is past 80% of its limit."""
        snap = self._snapshot
        if snap and any(int(u["spent_micro"]) * 100 >= int(u["limit_micro"]) * 80 for u in snap.get("usage", [])):
            return min(5.0, self._poll_interval)
        return self._poll_interval

    def sync_budget_state(self) -> None:
        """Fetch the budget-state snapshot (conditional GET). Never raises. Calls are serialized."""
        with self._sync_lock:
            self._sync_budget_state()

    def _sync_budget_state(self) -> None:
        try:
            headers = {"authorization": f"Bearer {self._api_key}"}
            if self._etag:
                headers["if-none-match"] = self._etag
            status, res_headers, body = self._transport("GET", f"{self._endpoint}/v1/budget-state", headers, None)
            if status == 304:
                self._last_sync = time.monotonic()
            elif 200 <= status < 300:
                self._snapshot = json.loads(body)
                self._etag = res_headers.get("etag")
                self._last_sync = time.monotonic()
            else:
                raise RuntimeError(f"budget-state answered HTTP {status}")
            cutoff = self._last_sync - LOCAL_SPEND_GRACE_S
            self._local_spend = [s for s in self._local_spend if s[2] > cutoff]
        except Exception as exc:  # noqa: BLE001
            self._report(exc)

    def _price_of(self, provider: str, model: str) -> Optional[Tuple[int, int, int]]:
        prices = (self._snapshot or {}).get("prices") or {}
        for m in _model_candidates(model):
            p = prices.get(f"{provider}/{m}")
            if p:
                return int(p[0]), int(p[1]), int(p[2])
        return None

    @staticmethod
    def _value_for(scope: str, tags: Dict[str, Any]) -> Optional[str]:
        if scope == "project":
            return ""
        key = {"user": "user_id", "org": "org_id", "feature": "feature"}.get(scope)
        return (tags.get(key) or None) if key else None

    def _add_local_spend(self, event: Dict[str, Any]) -> None:
        """Remember what this process just spent, so a burst between syncs still trips the cap."""
        snap = self._snapshot
        if not self._enforce or not snap or not snap.get("budgets"):
            return
        price = self._price_of(event["provider"], event["model"])
        if not price:
            return
        cached = event["tokens_cached"]
        cost = ((event["tokens_in"] - cached) * price[0] + event["tokens_out"] * price[1] + cached * price[2] + MTOK // 2) // MTOK
        if cost <= 0:
            return
        now = time.monotonic()
        for b in snap["budgets"]:
            if b["scope"] == "plan":
                for u in snap.get("usage", []):
                    if u["budget_id"] == b["id"] and self._value_for(u["dimension"], event) == u["value"]:
                        self._local_spend.append((f'{b["id"]}|{u["dimension"]}|{u["value"]}', cost, now))
                continue
            value = self._value_for(b["scope"], event)
            if value is None or (b["value"] is not None and b["value"] != value):
                continue
            self._local_spend.append((f'{b["id"]}|{b["scope"]}|{value}', cost, now))

    def check_budget(self, tags: Optional[Dict[str, Any]] = None) -> None:
        """Raise BudgetExceeded if a hard cap applies to these tags (defaults to the current context).

        Local and non-blocking: reads the cached snapshot plus this process's own recent spend.
        If budget state is stale or unreachable the check passes (fail-open), unless a matching
        budget is configured fail-closed.
        """
        if not self._enforce:
            return
        snap = self._snapshot
        if not snap:
            return  # never synced: nothing is known, fail-open
        tags = tags if tags is not None else _context.get()
        now_wall = time.time()

        for block in snap.get("blocks", []):
            until = _parse_iso(block.get("until"))
            if until is not None and until.timestamp() <= now_wall:
                continue
            if self._value_for(block["dimension"], tags) == block["value"]:
                raise BudgetExceeded(
                    f'Marginly: {block["dimension"]} {block["value"]} is blocked',
                    reason="blocked", dimension=block["dimension"], value=block["value"], reset_at=until,
                )

        stale = time.monotonic() - self._last_sync > max(self._poll_interval * 3, 15.0)
        for b in snap.get("budgets", []):
            candidates: List[Tuple[str, str, int, int, bool]] = []
            if b["scope"] == "plan":
                for u in snap.get("usage", []):
                    if u["budget_id"] == b["id"] and self._value_for(u["dimension"], tags) == u["value"]:
                        candidates.append((u["dimension"], u["value"], int(u["spent_micro"]), int(u["limit_micro"]), bool(u["enforce"])))
            else:
                value = self._value_for(b["scope"], tags)
                if value is None or (b["value"] is not None and b["value"] != value):
                    continue
                u = next((x for x in snap.get("usage", []) if x["budget_id"] == b["id"] and x["dimension"] == b["scope"] and x["value"] == value), None)
                candidates.append((b["scope"], value, int(u["spent_micro"]) if u else 0, int(u["limit_micro"]) if u else int(b["limit_micro"]), bool(u["enforce"]) if u else True))
            for dimension, value, spent, limit, enforce in candidates:
                if not enforce:
                    continue
                if stale:
                    if b["fail_mode"] == "closed":
                        raise BudgetExceeded(
                            f'Marginly: budget "{b["name"]}" is fail-closed and its state could not be refreshed',
                            reason="state_unavailable", budget_id=b["id"], budget_name=b["name"], dimension=dimension, value=value, limit_micro_usd=limit,
                        )
                    continue  # fail-open
                key = f'{b["id"]}|{dimension}|{value}'
                total = spent + sum(c for k, c, _ in self._local_spend if k == key)
                if total >= limit:
                    who = "this project" if dimension == "project" else f"{dimension} {value}"
                    raise BudgetExceeded(
                        f'Marginly: budget "{b["name"]}" exceeded for {who}',
                        reason="budget_exceeded", budget_id=b["id"], budget_name=b["name"], dimension=dimension, value=value,
                        limit_micro_usd=limit, spent_micro_usd=total, reset_at=_parse_iso(b.get("reset_at")),
                    )

    # ------------------------------------------------------------ provider wrappers

    def wrap_openai(self, client: Any) -> Any:
        """Instrument an OpenAI / AsyncOpenAI client (chat.completions.create, responses.create; streaming included)."""

        def prepare(kwargs: Dict[str, Any]) -> Dict[str, Any]:
            # Without include_usage, OpenAI streams carry no token counts at all.
            if self._openai_stream_usage and kwargs.get("stream") is True and not kwargs.get("stream_options"):
                return {**kwargs, "stream_options": {"include_usage": True}}
            return kwargs

        completions = getattr(getattr(client, "chat", None), "completions", None)
        if completions is not None:
            self._patch(completions, "create", "openai", _read_openai, prepare)
        responses = getattr(client, "responses", None)
        if responses is not None:
            self._patch(responses, "create", "openai", _read_openai)
        return client

    def wrap_anthropic(self, client: Any) -> Any:
        """Instrument an Anthropic / AsyncAnthropic client (messages.create with or without stream=True)."""
        messages = getattr(client, "messages", None)
        if messages is not None:
            self._patch(messages, "create", "anthropic", _read_anthropic)
        return client

    def wrap_gemini(self, client: Any) -> Any:
        """Instrument a google-genai client (client.models and client.aio.models: generate_content[_stream])."""
        for models in (getattr(client, "models", None), getattr(getattr(client, "aio", None), "models", None)):
            if models is None:
                continue
            for method in ("generate_content", "generate_content_stream"):
                if hasattr(models, method):
                    self._patch(models, method, "gemini", _read_gemini)
        return client

    def _patch(
        self,
        target: Any,
        method: str,
        provider: str,
        read: Callable[[Any, _Usage], None],
        prepare: Optional[Callable[[Dict[str, Any]], Dict[str, Any]]] = None,
    ) -> None:
        original = getattr(target, method, None)
        if original is None or getattr(original, "__marginly__", False):
            return
        sdk = self
        is_async = inspect.iscoroutinefunction(original)

        def begin(kwargs: Dict[str, Any]) -> Tuple[Dict[str, Any], _Usage, Callable[[Any], None], Callable[[str], None]]:
            # The one intentional raise: a hard cap. Everything else in here is best-effort.
            sdk.check_budget()
            ctx = dict(_context.get())
            started = time.monotonic()
            acc = _Usage(kwargs.get("model") if isinstance(kwargs.get("model"), str) else None)
            done = {"v": False}

            def observe(payload: Any) -> None:
                try:
                    read(payload, acc)
                except Exception as exc:  # noqa: BLE001
                    sdk._report(exc)

            def finish(status: str) -> None:
                if done["v"]:
                    return
                done["v"] = True
                sdk.track(
                    provider, acc.model or "unknown", acc.tokens_in, acc.tokens_out, acc.tokens_cached,
                    latency_ms=int((time.monotonic() - started) * 1000), status=status, _ctx=ctx,
                )

            if prepare is not None:
                try:
                    kwargs = prepare(kwargs)
                except Exception as exc:  # noqa: BLE001
                    sdk._report(exc)
            return kwargs, acc, observe, finish

        def is_stream(result: Any, kwargs: Dict[str, Any]) -> bool:
            return kwargs.get("stream") is True or method.endswith("_stream")

        if is_async:

            async def async_wrapper(*args: Any, **kwargs: Any) -> Any:
                kwargs, _acc, observe, finish = begin(kwargs)
                try:
                    result = await original(*args, **kwargs)
                except BaseException:
                    finish("error")
                    raise
                if is_stream(result, kwargs) and hasattr(result, "__aiter__"):
                    return _AsyncStream(result, observe, finish)
                observe(result)
                finish("ok")
                return result

            async_wrapper.__marginly__ = True  # type: ignore[attr-defined]
            setattr(target, method, async_wrapper)
            return

        def wrapper(*args: Any, **kwargs: Any) -> Any:
            kwargs, _acc, observe, finish = begin(kwargs)
            try:
                result = original(*args, **kwargs)
            except BaseException:
                finish("error")
                raise
            if is_stream(result, kwargs):
                if hasattr(result, "__aiter__") and not hasattr(result, "__iter__"):
                    return _AsyncStream(result, observe, finish)
                if hasattr(result, "__iter__"):
                    return _SyncStream(result, observe, finish)
            observe(result)
            finish("ok")
            return result

        wrapper.__marginly__ = True  # type: ignore[attr-defined]
        setattr(target, method, wrapper)
