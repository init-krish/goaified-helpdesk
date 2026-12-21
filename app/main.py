import asyncio
import logging
import uuid
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from app.agent.graph import build_agent_graph, run_agent_turn
from app.config import get_settings
from app.gate.audit import fetch_audit_rows
from app.tools.client import get_mcp_manager
from app.voice.stt import transcribe_audio
from app.voice.tts import synthesize_speech

settings = get_settings()
logging.basicConfig(
    level=getattr(logging, settings.log_level.upper(), logging.INFO),
    format="%(asctime)s %(levelname)s %(name)s: %(message)s",
)
logger = logging.getLogger(__name__)

STATIC_DIR = Path(__file__).resolve().parents[1] / "static"

_VALID_DEMO_EMPLOYEES = {"E101", "E102", "E103", "E104", "E105"}


@asynccontextmanager
async def lifespan(app: FastAPI):
    manager = get_mcp_manager()
    await manager.start()
    app.state.agent_graph = build_agent_graph()
    try:
        yield
    finally:
        await manager.stop()


app = FastAPI(title="GoAified HR/IT Helpdesk Agent", lifespan=lifespan)


class ChatRequest(BaseModel):
    employee_id: str = Field(default="E103")
    text: str = Field(..., min_length=1, max_length=4000)


class TTSRequest(BaseModel):
    text: str = Field(..., min_length=1, max_length=1500)


@app.post("/api/tts")
async def api_tts(payload: TTSRequest) -> dict[str, Any]:
    audio_b64, tts_ms = await asyncio.to_thread(synthesize_speech, payload.text)
    return {"audio_b64": audio_b64, "tts_ms": tts_ms}


@app.get("/health")
async def health() -> dict[str, str]:
    return {"status": "ok"}


@app.post("/api/chat")
async def api_chat(payload: ChatRequest) -> dict[str, Any]:
    emp_id = payload.employee_id.strip().upper()
    if emp_id not in _VALID_DEMO_EMPLOYEES:
        raise HTTPException(status_code=400, detail=f"Unknown session employee_id: {emp_id}")

    request_id = str(uuid.uuid4())
    result = await run_agent_turn(
        employee_id=emp_id,
        question=payload.text,
        channel="typed",
        request_id=request_id,
        graph=app.state.agent_graph,
    )
    return {
        "request_id": result["request_id"],
        "answer": result["answer"],
        "citations": result["citations"],
        "decisions": result["decisions"],
        "audio_b64": None,
    }


@app.post("/api/voice")
async def api_voice(
    file: UploadFile = File(...),
    employee_id: str = Form(default="E103"),
) -> dict[str, Any]:
    emp_id = employee_id.strip().upper()
    if emp_id not in _VALID_DEMO_EMPLOYEES:
        raise HTTPException(status_code=400, detail=f"Unknown session employee_id: {emp_id}")

    audio_bytes = await file.read()
    if not audio_bytes:
        raise HTTPException(status_code=400, detail="Empty audio upload.")

    try:
        transcript, stt_ms = await asyncio.to_thread(
            transcribe_audio, audio_bytes, file.filename or "recording.webm"
        )
    except Exception as exc:
        logger.exception("Voice transcription failed")
        raise HTTPException(status_code=502, detail=f"Transcription failed: {exc}") from exc

    if not transcript:
        raise HTTPException(status_code=400, detail="Could not recognise speech in audio.")

    request_id = str(uuid.uuid4())
    result = await run_agent_turn(
        employee_id=emp_id,
        question=transcript,
        channel="voice",
        request_id=request_id,
        graph=app.state.agent_graph,
    )
    audio_b64, tts_ms = await asyncio.to_thread(synthesize_speech, result["answer"])

    return {
        "request_id": result["request_id"],
        "transcript": transcript,
        "answer": result["answer"],
        "citations": result["citations"],
        "decisions": result["decisions"],
        "audio_b64": audio_b64,
        "timings_ms": {"stt": stt_ms, "tts": tts_ms},
    }


@app.get("/api/audit/{request_id}")
async def api_audit(request_id: str) -> dict[str, Any]:
    try:
        uuid.UUID(request_id)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail="Invalid request_id UUID.") from exc

    rows = await asyncio.to_thread(fetch_audit_rows, request_id)
    return {"rows": rows}


POLICIES_DIR = Path(__file__).resolve().parents[1] / "data" / "policies"


@app.get("/api/policies/{doc_id}")
async def api_policy_doc(doc_id: str) -> dict[str, str]:
    safe_id = doc_id.strip().lower()
    if not safe_id.replace("-", "").isalnum():
        raise HTTPException(status_code=400, detail="Invalid policy doc_id.")
    path = POLICIES_DIR / f"{safe_id}.md"
    if not path.is_file():
        raise HTTPException(status_code=404, detail="Policy document not found.")
    return {"doc_id": safe_id, "file_path": f"data/policies/{safe_id}.md", "content": path.read_text(encoding="utf-8")}


app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")


@app.get("/")
async def index() -> FileResponse:
    return FileResponse(STATIC_DIR / "index.html")
