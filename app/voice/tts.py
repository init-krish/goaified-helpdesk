import base64
import logging
import time

from app.config import get_settings
from app.groq_pool import get_groq_pool

logger = logging.getLogger(__name__)


def synthesize_speech(text: str) -> tuple[str | None, int]:
    """Synthesize speech with Groq Orpheus (wav -> base64) using key-pool failover; returns None on failure."""
    settings = get_settings()
    pool = get_groq_pool()
    if pool.size == 0 or not text.strip():
        return None, 0

    t0 = time.perf_counter()
    try:
        response = pool.execute(
            lambda client: client.audio.speech.create(
                model=settings.tts_model,
                voice=settings.tts_voice,
                input=text[:1000],
                response_format="wav",
            )
        )
        audio_bytes = response.read()
        latency_ms = int((time.perf_counter() - t0) * 1000)
        b64 = base64.b64encode(audio_bytes).decode("ascii")
        logger.info("TTS completed in %dms (%d bytes)", latency_ms, len(audio_bytes))
        return b64, latency_ms
    except Exception as exc:
        latency_ms = int((time.perf_counter() - t0) * 1000)
        logger.warning("TTS failed in %dms (browser speechSynthesis fallback will be used): %s", latency_ms, exc)
        return None, latency_ms
