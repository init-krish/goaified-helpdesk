import asyncio
import logging
import re
import threading
import time
from typing import Any, Callable, TypeVar

from groq import Groq, RateLimitError
from langchain_groq import ChatGroq

from app.config import get_settings

logger = logging.getLogger(__name__)
T = TypeVar("T")


MAX_RETRY_WAIT_SECONDS = 6.0


def is_rate_limit(exc: Exception) -> bool:
    msg = str(exc).lower()
    return isinstance(exc, RateLimitError) or "429" in msg or "rate_limit" in msg


def parse_reset_seconds(val: str | None) -> float:
    if not val:
        return 30.0
    s = str(val).strip().lower()
    if s.endswith("ms"):
        try:
            return float(s[:-2]) / 1000.0
        except ValueError:
            return 30.0
    total = 0.0
    matched = False
    for num, unit in re.findall(r"(\d+(?:\.\d+)?)\s*(h|m|s)", s):
        matched = True
        v = float(num)
        if unit == "h":
            total += v * 3600.0
        elif unit == "m":
            total += v * 60.0
        else:
            total += v
    if matched:
        return total
    try:
        return float(s)
    except ValueError:
        return 30.0


class GroqKeyPool:
    """Thread-safe Groq API key pool with automatic 429 rate-limit failover."""

    def __init__(self, keys: list[str]) -> None:
        deduped: list[str] = []
        seen: set[str] = set()
        for raw in keys:
            k = (raw or "").strip()
            if k and k not in seen:
                seen.add(k)
                deduped.append(k)
        self._keys = deduped
        self._cooldown_until: dict[str, float] = {}
        self._idx = 0
        self._lock = threading.Lock()

    @property
    def size(self) -> int:
        return len(self._keys)

    def candidate_keys(self) -> list[str]:
        if not self._keys:
            return []
        now = time.monotonic()
        with self._lock:
            n = len(self._keys)
            ordered = [self._keys[(self._idx + i) % n] for i in range(n)]
            self._idx = (self._idx + 1) % n
        ready = [k for k in ordered if self._cooldown_until.get(k, 0.0) <= now]
        cooling = [k for k in ordered if self._cooldown_until.get(k, 0.0) > now]
        return ready + cooling

    def mark_rate_limited(self, key: str, retry_after: str | None = None) -> None:
        wait = max(1.0, parse_reset_seconds(retry_after))
        with self._lock:
            self._cooldown_until[key] = time.monotonic() + wait
        logger.warning("Groq key cooled down for %.1fs after 429 rate limit.", wait)

    def execute(self, fn: Callable[[Groq], T]) -> T:
        """Try every key once; if all are rate limited, wait briefly and try them once more."""
        try:
            return self._execute_once(fn)
        except Exception as exc:
            if not is_rate_limit(exc):
                raise
            time.sleep(self.retry_wait())
            return self._execute_once(fn)

    def retry_wait(self) -> float:
        """Seconds until the first key is usable again, capped so one turn cannot hang."""
        now = time.monotonic()
        waits = [max(0.0, self._cooldown_until.get(k, 0.0) - now) for k in self._keys]
        return min(min(waits, default=0.0), MAX_RETRY_WAIT_SECONDS)

    def _execute_once(self, fn: Callable[[Groq], T]) -> T:
        candidates = self.candidate_keys()
        if not candidates:
            raise RuntimeError("No GROQ_API_KEY configured.")
        last_exc: Exception | None = None
        for idx, key in enumerate(candidates):
            # max_retries=0: the pool does the failover, the SDK's own backoff only adds delay
            client = Groq(api_key=key, max_retries=0, timeout=20.0)
            try:
                return fn(client)
            except RateLimitError as exc:
                last_exc = exc
                retry_hdr = None
                resp = getattr(exc, "response", None)
                if resp is not None and hasattr(resp, "headers"):
                    retry_hdr = resp.headers.get("retry-after") or resp.headers.get("x-ratelimit-reset-tokens")
                self.mark_rate_limited(key, retry_hdr)
                logger.warning("Groq 429 on key #%d/%d; failing over.", idx + 1, len(candidates))
            except Exception as exc:
                last_exc = exc
                if "429" in str(exc) or "rate_limit" in str(exc).lower():
                    self.mark_rate_limited(key)
                    continue
                raise
        assert last_exc is not None
        raise last_exc


class FailoverChatGroq:
    """Async LangChain ChatGroq wrapper that fails over across GroqKeyPool on 429."""

    def __init__(self, pool: GroqKeyPool, model: str, temperature: float = 0.0, timeout: float = 15.0) -> None:
        self._pool = pool
        self._model = model
        self._temperature = temperature
        self._timeout = timeout
        self._tools: list[Any] = []

    def bind_tools(self, tools: list[Any]) -> "FailoverChatGroq":
        clone = FailoverChatGroq(self._pool, self._model, self._temperature, self._timeout)
        clone._tools = list(tools)
        return clone

    async def ainvoke(self, messages: list[Any]) -> Any:
        try:
            return await self._ainvoke_once(messages)
        except Exception as exc:
            if not is_rate_limit(exc):
                raise
            await asyncio.sleep(self._pool.retry_wait())
            return await self._ainvoke_once(messages)

    async def _ainvoke_once(self, messages: list[Any]) -> Any:
        candidates = self._pool.candidate_keys()
        if not candidates:
            raise RuntimeError("No GROQ_API_KEY configured.")
        last_exc: Exception | None = None
        for idx, key in enumerate(candidates):
            llm = ChatGroq(
                api_key=key,
                model=self._model,
                temperature=self._temperature,
                timeout=self._timeout,
                max_retries=0,
            )
            runnable = llm.bind_tools(self._tools) if self._tools else llm
            try:
                return await runnable.ainvoke(messages)
            except Exception as exc:
                last_exc = exc
                if is_rate_limit(exc):
                    resp = getattr(exc, "response", None)
                    self._pool.mark_rate_limited(key, resp.headers.get("retry-after") if resp is not None else None)
                    logger.warning("ChatGroq 429 on key #%d/%d; failing over.", idx + 1, len(candidates))
                    continue
                raise
        assert last_exc is not None
        raise last_exc


_pool: GroqKeyPool | None = None


def get_groq_pool() -> GroqKeyPool:
    global _pool
    if _pool is None:
        settings = get_settings()
        keys: list[str] = []
        if settings.groq_api_keys:
            keys.extend(settings.groq_api_keys.split(","))
        if settings.groq_api_key:
            keys.append(settings.groq_api_key)
        _pool = GroqKeyPool(keys)
        logger.info("Initialized GroqKeyPool with %d key(s).", _pool.size)
    return _pool
