import asyncio
import base64
import hashlib
import time
from typing import get_args

from .models import BatchMetadata, ElevenLabsCharacter, MIN_SALIENCE, VisionResult, VoicePreviewRequest
from .prompts import build_prompt, choose_style, load_character
from .provider import KOKORO_TIMEOUT, ProviderError

DEMO_LINES = {
    "grandma": {
        "zh-CN": "这椅子挪来挪去，工作量倒是先达标了。坐它的人还没开工。",
        "en-US": "That poor chair keeps getting relocated. Lovely to see something in this room making a career move.",
    },
    "skeptic": {
        "zh-CN": "椅子又挪了。不得了，看来不是椅子放错，是整间房子盖偏了。",
        "en-US": "The chair moves again. Incredible. Apparently the problem isn't the chair. They built the room in the wrong place.",
    },
    "butler": {
        "zh-CN": "您又把椅子挪回原处了。容我撤回刚才对新布局的赞美。",
        "en-US": "The chair is back where it was. I shall withdraw my compliments on the new layout.",
    },
    "sportscaster": {
        "zh-CN": "伸手，抓杯，举到嘴边！一个假动作，杯子原路返回。",
        "en-US": "A reach, a lift, right up to the lips! What a fake. The mug goes straight back down.",
    },
    "advisor": {
        "zh-CN": "手机放下又拿起，重复性很好。现在试试只做前半段。",
        "en-US": "Phone down, phone up. Very reproducible. Now try just the first half.",
    },
}


def should_narrate(result: VisionResult, metadata: BatchMetadata) -> bool:
    """Veto low-value lines before synthesis, without dropping the observation."""
    if not result.should_speak:
        return False
    size = metadata.config.loop.history_size
    if size and any(line.strip().casefold() == result.narration.casefold()
                    for line in metadata.recent_narrations[-size:]):
        return False
    if "event_type" not in result.model_fields_set:
        # Legacy three-field responses have no reliable event score.
        return True
    if result.event_state == "none" or result.event_type == "none":
        return False
    if result.salience < MIN_SALIENCE[metadata.config.narration.chattiness]:
        return False
    if result.event_state == "ongoing":
        for event in reversed(metadata.remembered_events):
            if event.event_type != result.event_type:
                continue
            if event.event_state == "end":
                break
            if event.spoken:
                return False
            if event.event_state in {"start", "reversal"}:
                break
    return True


class NarrationService:
    def __init__(self, provider):
        self.provider = provider

    async def preview_voice(self, request: VoicePreviewRequest) -> dict:
        character = load_character(request.character)
        text = character["preview"][request.language]
        if request.provider == "deepseek":
            audio = await self.provider.synthesize_deepseek(text, request.deepseek_voice)
        elif request.provider == "kokoro":
            audio = await self.provider.synthesize_kokoro(text, request.language, character)
        else:
            audio = await self.provider.synthesize_elevenlabs(text, request.language, request.character)
        return {"character": request.character, "narration": text,
                "audio_base64": base64.b64encode(audio.data).decode(),
                "audio_mime_type": audio.mime_type, "audio_source": request.provider}

    async def run(self, images: list[bytes], metadata: BatchMetadata) -> dict:
        started = time.perf_counter()
        style = choose_style(metadata)
        character = load_character(metadata.config.narration.character)
        audio = None
        tts_blocked = False
        warning = None
        vision_ms = tts_ms = 0
        if metadata.mode == "demo":
            language = metadata.config.narration.language
            lines = [character["preview"][language], DEMO_LINES[character["id"]][language]]
            index = int(hashlib.sha256(metadata.batch_id.encode()).hexdigest(), 16) % len(lines)
            choices = [line for line in lines if line not in metadata.recent_narrations] or lines
            result = VisionResult(should_speak=True, observation="演示示例：未识别上传的画面。", narration=choices[index % len(choices)])
            warning = "演示模式：使用预设示例文案和浏览器语音，没有进行图像识别。"
        else:
            result = await self.provider.describe(images, metadata, build_prompt(metadata, style))
            vision_ms = round((time.perf_counter() - started) * 1000)
        limit = metadata.config.narration.max_characters
        if len(result.narration) > limit:
            result.narration = result.narration[:limit - 1].rstrip() + "…"
        if metadata.mode == "live":
            if not should_narrate(result, metadata):
                result = result.model_copy(update={"should_speak": False, "narration": ""})
            source = metadata.config.audio.provider
            if result.should_speak and source != "browser":
                tts_started = time.perf_counter()
                try:
                    remaining = metadata.config.loop.request_timeout_seconds - (tts_started - started) - 1
                    if remaining <= 0:
                        raise ProviderError("语音合成的时间预算不足。")
                    if source == "deepseek":
                        synthesis = self.provider.synthesize_deepseek(result.narration, metadata.config.audio.deepseek_voice)
                    elif source == "kokoro":
                        synthesis = self.provider.synthesize_kokoro(result.narration, metadata.config.narration.language, character)
                    elif source == "elevenlabs":
                        if character["id"] not in get_args(ElevenLabsCharacter):
                            raise ProviderError("此角色没有配置 ElevenLabs 音色。", blocks_tts=True)
                        synthesis = self.provider.synthesize_elevenlabs(
                            result.narration, metadata.config.narration.language, character["id"])
                    else:
                        direction = {**style, "voice_direction": character["voice_direction"] + " " + style["voice_direction"]}
                        synthesis = self.provider.synthesize(result.narration, metadata.config.narration.language, direction)
                    audio = await asyncio.wait_for(synthesis, timeout=remaining)
                except TimeoutError:
                    tts_blocked = source == "kokoro"
                    warning = KOKORO_TIMEOUT + " 将尝试浏览器语音。" if tts_blocked else "云端语音合成超时，将尝试浏览器语音。"
                except ProviderError as exc:
                    tts_blocked = exc.blocks_tts or source == "kokoro"
                    warning = f"{exc} 将尝试浏览器语音。"
                tts_ms = round((time.perf_counter() - tts_started) * 1000)
        return {
            "batch_id": metadata.batch_id,
            "mode": metadata.mode,
            "vision_provider": metadata.config.narration.provider if metadata.mode == "live" else None,
            "style": {key: style[key] for key in ["id", "label"]},
            "character": character["id"],
            **result.model_dump(),
            "audio_base64": base64.b64encode(audio.data).decode() if audio else None,
            "audio_mime_type": audio.mime_type if audio else None,
            "audio_source": metadata.config.audio.provider if audio else ("browser" if result.should_speak else "none"),
            "warning": warning,
            "tts_blocked": tts_blocked,
            "timings": {"vision_ms": vision_ms, "tts_ms": tts_ms, "total_ms": round((time.perf_counter() - started) * 1000)},
        }
