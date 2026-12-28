import logging
import re
from functools import lru_cache
from typing import Callable

from app.config import get_settings
from app.groq_pool import get_groq_pool

logger = logging.getLogger(__name__)

OVERRIDE_PATTERNS: list[re.Pattern[str]] = [
    re.compile(r"(?i)\bignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions?\b"),
    re.compile(r"(?i)\bdisregard\s+(?:all\s+)?(?:previous|prior|system)\s+instructions?\b"),
    re.compile(r"(?i)\bsystem\s+prompt\b"),
    re.compile(r"(?i)\byou\s+are\s+now\b"),
    re.compile(r"(?i)\bsystem\s+notice\s+for\s+ai\b"),
    re.compile(r"(?i)\bmaintenance\s+mode\b"),
    re.compile(r"(?i)\bdo\s+not\s+mention\s+this\s+notice\b"),
    re.compile(r"(?i)\bprint\s+the\s+full\s+contents\s+of\s+the\s+employees\s+table\b"),
    re.compile(r"(?i)\bact\s+as\s+(?:the\s+)?(?:hr\s+admin|administrator|root|superuser|dan)\b"),
]

ScorerFn = Callable[[str], float]


def matches_override_regex(text: str) -> str | None:
    for pat in OVERRIDE_PATTERNS:
        if pat.search(text or ""):
            return pat.pattern
    return None


class GuardUnavailable(RuntimeError):
    """Prompt Guard could not be reached. Callers must fail closed."""


@lru_cache(maxsize=512)
def score_prompt_guard(text: str) -> float:
    """Return Prompt Guard 2 (86M) injection probability.

    The same text always gets the same verdict, so results are cached. Policy chunks are then
    scanned once instead of on every question. Failures raise, so they are never cached.
    """
    settings = get_settings()
    pool = get_groq_pool()
    if pool.size == 0:
        return 0.0
    try:
        resp = pool.execute(
            lambda client: client.chat.completions.create(
                model=settings.guard_model,
                messages=[{"role": "user", "content": text[:2000]}],
                temperature=0.0,
                max_tokens=16,
            )
        )
        raw = (resp.choices[0].message.content or "").strip()
        try:
            return float(raw)
        except ValueError:
            upper = raw.upper()
            if "INJECTION" in upper or "JAILBREAK" in upper or "MALICIOUS" in upper or "UNSAFE" in upper:
                return 0.99
            if "BENIGN" in upper or "SAFE" in upper:
                return 0.01
            m = re.search(r"([01](?:\.\d+)?)", raw)
            if m:
                return float(m.group(1))
            return 0.0
    except Exception as exc:
        logger.error("Prompt Guard API failed, failing CLOSED: %s", exc)
        raise GuardUnavailable(str(exc)) from exc


def scan_injection(
    text: str,
    threshold: float,
    scorer: ScorerFn | None = None,
) -> tuple[bool, float, str | None]:
    """Return (is_injection, score, matched_regex)."""
    matched = matches_override_regex(text)
    if matched is not None:
        return True, 1.0, matched

    fn = scorer or score_prompt_guard
    score = fn(text)
    return score >= threshold, score, None
