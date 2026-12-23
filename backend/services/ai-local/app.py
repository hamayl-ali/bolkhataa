"""
BolKhata Optional Local AI Microservice (FastAPI)
- Stage A (STT): facebook/mms-1b-all supporting all 6 Pakistani ISO 639-3 codes:
  urd (Urdu), pan (Punjabi), pbt (Pashto), snd (Sindhi), skr (Saraiki), bal (Balochi)
- Stage B (Translation): facebook/nllb-200-distilled-600M (CC-BY-NC 4.0)
Models are lazy-loaded on first request so startup stays fast.
"""

from __future__ import annotations

import io
import os
from functools import lru_cache
from typing import Literal

from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from pydantic import BaseModel, Field

SUPPORTED_MMS_LANGS = {"urd", "pan", "pbt", "snd", "skr", "bal"}
# Verified adapter keys inside facebook/mms-1b-all (1,198 vocab adapters)
MMS_ADAPTER_MAP: dict[str, str] = {
    "urd": "urd-script_arabic",
    "pan": "pan",
    "pbt": "pus",
    "snd": "snd",
    "skr": "urd-script_arabic",
    "bal": "urd-script_arabic",
}
DEFAULT_MMS_MODEL = os.getenv("MMS_MODEL_ID", "facebook/mms-1b-all")
DEFAULT_NLLB_MODEL = os.getenv("NLLB_MODEL_ID", "facebook/nllb-200-distilled-600M")

app = FastAPI(title="BolKhata Local AI Service", version="0.1.0")


class TranslateRequest(BaseModel):
    text: str = Field(..., min_length=1, max_length=2000)
    source_lang: str = Field(default="urd_Arab")
    target_lang: str = Field(default="eng_Latn")


class TranslateResponse(BaseModel):
    englishText: str
    translated_text: str
    engine: str


class SttResponse(BaseModel):
    transcript: str
    confidence: float
    language: Literal["urd", "pan", "pbt", "snd", "skr", "bal"]
    engine: str


def _resolve_device() -> str:
    requested = os.getenv("AI_DEVICE", "cpu").strip().lower()
    if requested == "cuda":
        import torch
        return "cuda" if torch.cuda.is_available() else "cpu"
    return "cpu"


@lru_cache(maxsize=1)
def _load_mms():
    import torch
    from transformers import AutoProcessor, Wav2Vec2ForCTC

    device = _resolve_device()
    dtype = torch.float16 if device == "cuda" else torch.float32
    processor = AutoProcessor.from_pretrained(DEFAULT_MMS_MODEL)
    model = Wav2Vec2ForCTC.from_pretrained(DEFAULT_MMS_MODEL, torch_dtype=dtype)
    model.to(device)
    model.eval()
    return processor, model, device


@lru_cache(maxsize=1)
def _load_nllb():
    import torch
    from transformers import AutoModelForSeq2SeqLM, AutoTokenizer

    device = _resolve_device()
    dtype = torch.float16 if device == "cuda" else torch.float32
    tokenizer = AutoTokenizer.from_pretrained(DEFAULT_NLLB_MODEL)
    model = AutoModelForSeq2SeqLM.from_pretrained(DEFAULT_NLLB_MODEL, torch_dtype=dtype)
    model.to(device)
    model.eval()
    return tokenizer, model, device


@app.get("/health")
def health():
    return {
        "status": "ok",
        "supported_mms_languages": sorted(SUPPORTED_MMS_LANGS),
        "models": {
            "stt": DEFAULT_MMS_MODEL,
            "translate": DEFAULT_NLLB_MODEL,
        },
    }


@app.post("/stt", response_model=SttResponse)
async def transcribe(
    file: UploadFile = File(...),
    language: str = Form("urd"),
):
    if language not in SUPPORTED_MMS_LANGS:
        raise HTTPException(
            status_code=400,
            detail=f"Unsupported language '{language}'. Allowed: {sorted(SUPPORTED_MMS_LANGS)}",
        )

    raw_bytes = await file.read()
    if not raw_bytes:
        raise HTTPException(status_code=400, detail="Uploaded audio file is empty")

    try:
        import subprocess
        import tempfile
        import soundfile as sf
        import torch

        suffix = os.path.splitext(file.filename or "audio.webm")[1] or ".webm"
        with tempfile.NamedTemporaryFile(delete=False, suffix=suffix) as tmp_in:
            tmp_in.write(raw_bytes)
            in_path = tmp_in.name
        wav_path = f"{in_path}.wav"

        try:
            proc = subprocess.run(
                [
                    "ffmpeg",
                    "-y",
                    "-loglevel",
                    "error",
                    "-i",
                    in_path,
                    "-ar",
                    "16000",
                    "-ac",
                    "1",
                    "-f",
                    "wav",
                    wav_path,
                ],
                capture_output=True,
                text=True,
                timeout=30,
            )
            if proc.returncode != 0:
                raise RuntimeError(f"ffmpeg decode failed: {proc.stderr.strip()}")
            waveform, _ = sf.read(wav_path, dtype="float32")
        finally:
            for p in (in_path, wav_path):
                if os.path.exists(p):
                    os.unlink(p)
        processor, model, device = _load_mms()

        adapter_lang = MMS_ADAPTER_MAP[language]
        processor.tokenizer.set_target_lang(adapter_lang)
        model.load_adapter(adapter_lang)

        inputs = processor(waveform, sampling_rate=16000, return_tensors="pt")
        inputs = {k: v.to(device) for k, v in inputs.items()}

        with torch.no_grad():
            logits = model(**inputs).logits
            probs = torch.softmax(logits, dim=-1)
            max_probs, pred_ids = torch.max(probs, dim=-1)

        transcript = processor.batch_decode(pred_ids)[0].strip()
        confidence = float(max_probs.mean().item())

        return SttResponse(
            transcript=transcript,
            confidence=round(min(max(confidence, 0.0), 1.0), 3),
            language=language,  # type: ignore[arg-type]
            engine=DEFAULT_MMS_MODEL,
        )
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"MMS transcription failed: {exc}") from exc


@app.post("/translate", response_model=TranslateResponse)
def translate(payload: TranslateRequest):
    try:
        import torch

        tokenizer, model, device = _load_nllb()
        tokenizer.src_lang = payload.source_lang

        encoded = tokenizer(payload.text, return_tensors="pt", truncation=True, max_length=512)
        encoded = {k: v.to(device) for k, v in encoded.items()}

        forced_bos_token_id = tokenizer.convert_tokens_to_ids(payload.target_lang)
        with torch.no_grad():
            generated = model.generate(
                **encoded,
                forced_bos_token_id=forced_bos_token_id,
                max_new_tokens=256,
            )

        translated = tokenizer.batch_decode(generated, skip_special_tokens=True)[0].strip()
        return TranslateResponse(
            englishText=translated,
            translated_text=translated,
            engine=DEFAULT_NLLB_MODEL,
        )
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"NLLB translation failed: {exc}") from exc
