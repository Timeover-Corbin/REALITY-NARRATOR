import json
from unittest.mock import AsyncMock

import pytest
from pydantic import ValidationError

from app.models import VisionResult, VoicePreviewRequest
from app.provider import AudioResult, ProviderError, parse_vision_result
from app.service import NarrationService
from test_pipeline import config, metadata, wav_bytes
from test_providers import VISION


EVENT = {"event_type": "lift_cup", "event_state": "start", "salience": 2,
         "observation": "earlier blue mug ${language}", "age_seconds": 6, "spoken": True}


async def narrate(batch, **changes):
    provider = AsyncMock()
    provider.describe.return_value = VisionResult(**(VISION | changes))
    provider.synthesize.return_value = AudioResult(wav_bytes())
    result = await NarrationService(provider).run([b"frame"] * 12, batch)
    provider.describe.assert_awaited_once()
    return result, provider


@pytest.mark.parametrize("settings", [
    {"event_type": "not a tag"}, {"event_type": "x" * 49}, {"event_state": "later"},
    {"salience": True}, {"salience": 4}, {"observation": "x" * 161},
    {"age_seconds": -1}, {"age_seconds": 61}, {"spoken": "false"},
])
def test_event_memory_rejects_invalid_fields(config, settings):
    with pytest.raises(ValidationError):
        metadata(config, recent_events=[EVENT | settings])


def test_memory_bounded_and_chronological(config):
    metadata(config, recent_events=[EVENT | {"age_seconds": t} for t in [60, 50, 40, 30, 20, 10, 5, 0]])
    for events in ([EVENT] * 9, [EVENT, EVENT | {"age_seconds": 10}]):
        with pytest.raises(ValidationError):
            metadata(config, recent_events=events)


@pytest.mark.parametrize("missing", ["event_type", "event_state", "salience"])
def test_partial_event_is_not_legacy(missing):
    with pytest.raises(ProviderError, match="事件字段不完整"):
        parse_vision_result(json.dumps({k: v for k, v in VISION.items() if k != missing}), "GPT", "batch")


def test_legacy_narration_is_preserved_without_inventing_memory():
    legacy = {k: VISION[k] for k in ("should_speak", "observation", "narration")}
    result = parse_vision_result(json.dumps(legacy), "DeepSeek", "batch")
    assert result.model_dump() == {**legacy, "event_type": "none", "event_state": "none", "salience": 0}


@pytest.mark.parametrize("mode,minimum", [("quiet", 3), ("normal", 2), ("unhinged", 1)])
async def test_speech_threshold_is_applied_before_cloud_tts(config, mode, minimum):
    config["narration"].update(chattiness=mode, smart_silence=False)
    config["audio"]["provider"] = "openai"
    for score in range(4):
        result, provider = await narrate(metadata(config), salience=score)
        assert result["should_speak"] is (score >= minimum)
        assert provider.synthesize.await_count == int(score >= minimum)
        assert result["audio_source"] == ("openai" if score >= minimum else "none")
        assert result["narration"] == (VISION["narration"] if score >= minimum else "")
        assert result["salience"] == score
        assert result["observation"] == "a cup"
        assert result["event_type"] == "lift_cup"


@pytest.mark.parametrize("state,expected", [
    ("ongoing", False), ("end", True), ("reversal", True), ("none", False),
])
async def test_repeated_action_vs_callback(config, state, expected):
    continuing = EVENT | {"spoken": False, "event_state": "ongoing", "age_seconds": 2}
    result, provider = await narrate(metadata(config, recent_events=[EVENT, continuing]), event_state=state)
    assert result["should_speak"] is expected
    assert result["event_state"] == state
    prompt = provider.describe.await_args.args[2]
    assert EVENT["observation"] in prompt and '"spoken":false' in prompt


@pytest.mark.parametrize("event", [{"spoken": False}, {"event_state": "end"}, {"event_type": "read_book"}])
async def test_unspoken_or_separate_event_does_not_mute_new_action(config, event):
    result, _ = await narrate(metadata(config, recent_events=[EVENT | event]), event_state="ongoing")
    assert result["should_speak"]


@pytest.mark.parametrize("memory,size", [(False, 4), (True, 0)])
async def test_memory_off_excludes_event_from_prompt_and_veto(config, memory, size):
    config["narration"]["event_memory"] = memory
    config["loop"]["history_size"] = size
    result, provider = await narrate(metadata(config, recent_events=[EVENT]), event_state="ongoing")
    assert result["should_speak"]
    assert EVENT["observation"] not in provider.describe.await_args.args[2]


async def test_model_silence_and_recent_line_are_always_respected(config):
    config["narration"]["chattiness"] = "unhinged"
    config["audio"]["provider"] = "elevenlabs"
    for batch, speak in [(metadata(config), False),
                         (metadata(config, recent_narrations=[VISION["narration"].upper()]), True)]:
        result, provider = await narrate(batch, should_speak=speak, salience=3)
        assert result["narration"] == "" and not result["should_speak"]
        provider.synthesize_elevenlabs.assert_not_awaited()


@pytest.mark.parametrize("role", ["butler", "sportscaster", "advisor"])
async def test_roles_without_elevenlabs_voices(config, role):
    with pytest.raises(ValidationError):
        VoicePreviewRequest(character=role)
    config["narration"]["character"] = role
    config["audio"]["provider"] = "elevenlabs"
    result, provider = await narrate(metadata(config))
    assert result["audio_source"] == "browser" and result["tts_blocked"]
    provider.synthesize_elevenlabs.assert_not_awaited()
