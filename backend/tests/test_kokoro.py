import asyncio
import base64
import json
from typing import get_args
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi.testclient import TestClient

from app.main import create_app
from app.models import CharacterId, VisionResult
from app.prompts import load_character
from app.provider import AIProvider, KOKORO_TIMEOUT, KOKORO_UNAVAILABLE
from app.service import NarrationService
from app.settings import Settings
from test_pipeline import config, metadata, wav_bytes
from test_providers import VISION


def mock_kokoro(monkeypatch, handler):
    """Replace only the loopback transport, without binding or contacting a socket."""
    original = httpx.AsyncClient

    def client(**kwargs):
        assert kwargs == {"trust_env": False, "follow_redirects": False, "timeout": 12}
        return original(**kwargs, transport=httpx.MockTransport(handler))

    monkeypatch.setattr(httpx, "AsyncClient", client)


def service(speak=True):
    provider = AIProvider(Settings(), None)
    provider.describe = AsyncMock(return_value=VisionResult(**(VISION | {"should_speak": speak})))
    return NarrationService(provider)


@pytest.mark.parametrize("character", get_args(CharacterId))
@pytest.mark.parametrize("language", ["en-US", "zh-CN"])
def test_preview_is_fixed_local_and_keyless(monkeypatch, character, language):
    role = load_character(character)
    requests = []

    def handler(request):
        requests.append(request)
        assert request.method == "POST"
        assert str(request.url) == "http://127.0.0.1:8880/v1/audio/speech"
        assert "authorization" not in request.headers and "xi-api-key" not in request.headers
        assert json.loads(request.content) == {
            "model": "kokoro", "input": role["preview"][language],
            "voice": role["kokoro"][language], "response_format": "pcm",
        }
        return httpx.Response(200, content=bytes(480), headers={"content-type": "audio/pcm"})

    with TestClient(create_app(Settings(), service())) as client:
        mock_kokoro(monkeypatch, handler)
        payload = {"provider": "kokoro", "language": language, "character": character}
        response = client.post("/api/voices/preview", json=payload)
        assert client.post("/api/voices/preview", json={**payload, "text": "custom"}).status_code == 422
    assert response.status_code == 200 and len(requests) == 1
    assert response.json()["audio_source"] == "kokoro"
    assert base64.b64decode(response.json()["audio_base64"]) == wav_bytes()


async def test_live_sends_only_narration_and_skips_silence(monkeypatch, config):
    config["audio"]["provider"] = "kokoro"
    calls = []

    def handler(request):
        calls.append(json.loads(request.content))
        return httpx.Response(200, content=bytes(480), headers={"content-type": "application/octet-stream"})

    mock_kokoro(monkeypatch, handler)
    live = await service().run([], metadata(config))
    assert live["audio_source"] == "kokoro" and not live["tts_blocked"]
    assert base64.b64decode(live["audio_base64"]) == wav_bytes()
    assert (await service(False).run([], metadata(config)))["audio_source"] == "none"
    assert (await service().run([], metadata(config, mode="demo")))["audio_source"] == "browser"
    assert len(calls) == 1 and calls[0]["input"] == VISION["narration"]


@pytest.mark.parametrize("status,mime,data", [
    (307, "audio/pcm", b"redirect"), (500, "audio/pcm", b"private"),
    (200, "application/json", b"{}"), (200, "text/html", b"<html>"),
    (200, "audio/wav", wav_bytes()), (200, "application/octet-stream", wav_bytes()),
    (200, "application/octet-stream", b'{"error":"secret"}'),
    (200, "audio/pcm", b"  <html>"), (200, "audio/pcm", b""), (200, "audio/pcm", b"x"),
    (200, "audio/pcm", bytes(24000 * 2 * 90 + 2)),
], ids=["redirect", "error", "json", "html", "wav", "binary-wav", "binary-json", "binary-html",
        "empty", "odd", "too-long"])
async def test_invalid_local_response_disables_session_voice(monkeypatch, config, status, mime, data):
    config["audio"]["provider"] = "kokoro"
    mock_kokoro(monkeypatch, lambda request: httpx.Response(status, content=data, headers={"content-type": mime}))
    result = await service().run([], metadata(config))
    assert result["tts_blocked"] and result["audio_source"] == "browser"
    assert result["narration"] == VISION["narration"]
    assert result["warning"] == KOKORO_UNAVAILABLE + " 将尝试浏览器语音。"


@pytest.mark.parametrize("error,status,message", [
    (httpx.ConnectError, 502, KOKORO_UNAVAILABLE), (httpx.ReadTimeout, 504, KOKORO_TIMEOUT),
])
def test_preview_reports_failure_instead_of_faking_local_voice(monkeypatch, error, status, message):
    def handler(request):
        raise error("private", request=request)

    with TestClient(create_app(Settings(), service())) as client:
        mock_kokoro(monkeypatch, handler)
        response = client.post("/api/voices/preview", json={"provider": "kokoro", "character": "advisor"})
    assert response.status_code == status and response.json() == {"detail": message}


async def test_cancel_stops_local_synthesis(monkeypatch, config):
    config["audio"]["provider"] = "kokoro"
    started, stopped = asyncio.Event(), asyncio.Event()

    async def handler(request):
        started.set()
        try:
            await asyncio.Event().wait()
        finally:
            stopped.set()

    mock_kokoro(monkeypatch, handler)
    task = asyncio.create_task(service().run([], metadata(config)))
    await asyncio.wait_for(started.wait(), 1)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert stopped.is_set()
