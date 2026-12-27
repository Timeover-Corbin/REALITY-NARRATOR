import asyncio
import base64
import json
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError

from app.main import create_app
from app.models import AudioConfig, VisionResult, VoicePreviewRequest
from app.prompts import load_character
from app.provider import AIProvider, ProviderError
from app.service import NarrationService
from app.settings import Settings
from test_pipeline import config, metadata, wav_bytes
from test_providers import VISION, vision_response


@pytest.mark.parametrize("base", ["https://api.deepseek.com", "https://api.deepseek.com/v1/"])
@pytest.mark.parametrize("voice", ["stella", "tide"])
async def test_deepseek_single_key_and_fixed_tts_path(config, base, voice):
    config["narration"]["provider"] = "deepseek"
    config["audio"].update(provider="deepseek", deepseek_voice=voice)
    calls = []

    def handler(request):
        calls.append(request)
        assert request.headers["authorization"] == "Bearer test-key"
        if len(calls) == 1:
            return httpx.Response(200, json=vision_response("deepseek"))
        assert request.method == "POST"
        assert str(request.url) == "https://api.deepseek.com/v1/tools/tts"
        assert json.loads(request.content) == {
            "text": VISION["narration"], "voice_id": voice, "format": "pcm", "filter_markdown": False,
        }
        return httpx.Response(200, content=bytes(480), headers={"content-type": "audio/pcm"})

    settings = Settings(deepseek_api_key="test-key", deepseek_api_base=base)
    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        result = await NarrationService(AIProvider(settings, client)).run([], metadata(config))
    assert len(calls) == 2 and result["audio_source"] == "deepseek"
    assert base64.b64decode(result["audio_base64"]) == wav_bytes()


def test_preview_accepts_only_fixed_text_and_known_voices(config):
    calls = []

    def handler(request):
        calls.append(json.loads(request.content))
        return httpx.Response(200, content=bytes(480), headers={"content-type": "application/octet-stream"})

    settings = Settings(deepseek_api_key="test-key")
    service = NarrationService(AIProvider(settings, httpx.AsyncClient(transport=httpx.MockTransport(handler))))
    with TestClient(create_app(settings, service)) as client:
        payload = {"provider": "deepseek", "character": "advisor", "language": "zh-CN"}
        for extra in [{"text": "custom"}, {"deepseek_voice": "anything"}]:
            assert client.post("/api/voices/preview", json=payload | extra).status_code == 422
        response = client.post("/api/voices/preview", json=payload)
    assert response.status_code == 200 and response.json()["audio_source"] == "deepseek"
    assert len(calls) == 1 and calls[0]["voice_id"] == "stella"
    assert calls[0]["text"] == load_character("advisor")["preview"]["zh-CN"]
    with pytest.raises(ValidationError):
        AudioConfig(**(config["audio"] | {"deepseek_voice": "other"}))


@pytest.mark.parametrize("status", [401, 402, 403, 429, 500])
async def test_live_tts_failure_preserves_line_and_preview_never_fakes_audio(config, status):
    config["audio"]["provider"] = "deepseek"
    transport = httpx.MockTransport(lambda req: httpx.Response(status, text="secret upstream data"))
    async with httpx.AsyncClient(transport=transport) as client:
        provider = AIProvider(Settings(deepseek_api_key="secret-key"), client)
        provider.describe = AsyncMock(return_value=VisionResult(**VISION))
        service = NarrationService(provider)
        result = await service.run([], metadata(config))
        assert result["audio_source"] == "browser" and result["narration"] == VISION["narration"]
        assert result["tts_blocked"] == (status in {401, 402, 403})
        assert "secret" not in result["warning"]
        with pytest.raises(ProviderError) as error:
            await service.preview_voice(VoicePreviewRequest(provider="deepseek", character="advisor"))
        assert "secret" not in str(error.value)


@pytest.mark.parametrize("data,length", [(b"", 0), (b"x", 1), (b"abcd", 6), (b"{}", 2), (wav_bytes(), 524)])
async def test_invalid_and_truncated_pcm_is_dropped(data, length):
    headers = {"content-type": "audio/pcm", "content-length": str(length)}
    transport = httpx.MockTransport(lambda req: httpx.Response(200, content=data, headers=headers))
    async with httpx.AsyncClient(transport=transport) as client:
        with pytest.raises(ProviderError):
            await AIProvider(Settings(deepseek_api_key="key"), client).synthesize_deepseek("hello", "stella")


async def test_missing_key_skips_tts_and_blocks_repeated_attempts():
    with pytest.raises(ProviderError, match="DEEPSEEK_API_KEY") as error:
        await AIProvider(Settings(openai_api_key="other"), None).synthesize_deepseek("hello", "tide")
    assert error.value.blocks_tts


@pytest.mark.parametrize("cancel", [True, False])
async def test_cancel_or_stream_interruption_discards_partial_pcm(cancel):
    started, stopped = asyncio.Event(), asyncio.Event()

    class Stream(httpx.AsyncByteStream):
        async def __aiter__(self):
            yield bytes(65536)
            started.set()
            try:
                if cancel:
                    await asyncio.Event().wait()
                raise httpx.ReadError("private failed stream")
            finally:
                stopped.set()

    transport = httpx.MockTransport(lambda req: httpx.Response(200, headers={"content-type": "audio/pcm"}, stream=Stream()))
    async with httpx.AsyncClient(transport=transport) as client:
        provider = AIProvider(Settings(deepseek_api_key="key"), client)
        task = asyncio.create_task(provider.synthesize_deepseek("hello", "stella"))
        await asyncio.wait_for(started.wait(), 1)
        if cancel:
            task.cancel()
        with pytest.raises(asyncio.CancelledError if cancel else ProviderError) as error:
            await task
        assert "private" not in str(error.value) and stopped.is_set()
