"""Natural language -> PlotBot math dialect, via a language model.

The provider is chosen with PLOTBOT_PROVIDER: Claude (the default) through the
Anthropic API, or any service that speaks the OpenAI-compatible chat completions
API (OpenAI, Gemini, Mistral, DeepSeek, OpenRouter, Groq, xAI, a local Ollama, or
a custom address). The model only writes text in the bot's math dialect. That text
then goes through the same whitelist parser as typed math, so model output is
never executed.
"""

from __future__ import annotations

import json
import re
from pathlib import Path

import aiohttp
import anthropic
from pydantic import BaseModel, ValidationError

# Prompt, examples and provider presets are shared with activity-type (../shared/nl).
SHARED = Path(__file__).resolve().parents[2] / "shared" / "nl"
SYSTEM = (SHARED / "system.txt").read_text(encoding="utf-8")
JSON_FORMAT = (SHARED / "json-format.txt").read_text(encoding="utf-8")
PROVIDERS = {k: v for k, v in json.loads((SHARED / "providers.json").read_text(encoding="utf-8")).items()
             if not k.startswith("_")}
EXAMPLES = [(e["prompt"], json.dumps(e["answer"], ensure_ascii=False))
            for e in json.loads((SHARED / "examples.json").read_text(encoding="utf-8"))]

_THINK = re.compile(r"<think>.*?</think>", re.S)


class Translation(BaseModel):
    ok: bool
    math: str
    explanation: str


def parse_reply(text: str) -> Translation:
    """Read the JSON object out of a model's reply, tolerating code fences and reasoning tags."""
    text = _THINK.sub("", text or "")
    start, end = text.find("{"), text.rfind("}")
    if start < 0 or end < start:
        raise RuntimeError("the model did not answer with JSON")
    try:
        return Translation.model_validate_json(text[start:end + 1])
    except ValidationError as exc:
        raise RuntimeError("the model's answer did not have the expected fields") from exc


class Translator:
    def __init__(self, provider: str | None, api_key: str | None, model: str | None,
                 base_url: str | None = None) -> None:
        self.provider = (provider or "anthropic").strip().lower()
        if self.provider not in PROVIDERS:
            raise ValueError(f"unknown PLOTBOT_PROVIDER {provider!r}; use one of: {', '.join(PROVIDERS)}")
        preset = PROVIDERS[self.provider]
        self.api_key = api_key or None
        self.model = model or preset.get("default_model")
        self.base_url = (base_url or preset.get("base_url") or "").rstrip("/") or None
        self._json_mode = True
        self._client = None

        if preset["key_required"] and not self.api_key:
            self.disabled_reason = f"no API key is set for provider {self.provider!r} (PLOTBOT_API_KEY)"
        elif not self.model:
            self.disabled_reason = f"PLOTBOT_MODEL is not set; provider {self.provider!r} has no default model"
        elif self.provider != "anthropic" and not self.base_url:
            self.disabled_reason = "PLOTBOT_BASE_URL is not set; provider 'custom' needs the server's address"
        else:
            self.disabled_reason = None
        self.enabled = self.disabled_reason is None
        if self.enabled and self.provider == "anthropic":
            kwargs = {"base_url": self.base_url} if self.base_url else {}
            self._client = anthropic.AsyncAnthropic(api_key=self.api_key, **kwargs)

    def describe(self) -> str:
        return f"{self.provider} / {self.model}" + (f" at {self.base_url}" if self.provider != "anthropic" else "")

    @staticmethod
    def _examples() -> list[dict]:
        messages = []
        for q, a in EXAMPLES:
            messages += [{"role": "user", "content": q}, {"role": "assistant", "content": a}]
        return messages

    async def translate(self, prompt: str) -> Translation:
        if not self.enabled:
            raise RuntimeError("natural-language translation is disabled")
        messages = self._examples() + [{"role": "user", "content": prompt[:2000]}]
        if self.provider == "anthropic":
            return await self._anthropic(messages)
        return parse_reply(await self._chat(messages))

    async def _anthropic(self, messages: list[dict]) -> Translation:
        response = await self._client.beta.messages.parse(
            model=self.model,
            max_tokens=2000,
            system=SYSTEM,
            messages=messages,
            output_format=Translation,
            output_config={"effort": "low"},
            betas=["server-side-fallback-2026-07-01"],
            fallbacks="default",
        )
        if response.stop_reason == "refusal" or response.parsed_output is None:
            raise RuntimeError("the request was declined")
        return response.parsed_output

    async def _chat(self, messages: list[dict]) -> str:
        """One OpenAI-compatible chat completion; returns the reply text."""
        headers = {"Content-Type": "application/json"}
        if self.api_key:
            headers["Authorization"] = f"Bearer {self.api_key}"
        body = {"model": self.model, "messages": [{"role": "system", "content": SYSTEM + JSON_FORMAT}, *messages]}
        timeout = aiohttp.ClientTimeout(total=120)
        async with aiohttp.ClientSession(timeout=timeout) as session:
            for _ in range(2):
                if self._json_mode:
                    body["response_format"] = {"type": "json_object"}
                else:
                    body.pop("response_format", None)
                async with session.post(f"{self.base_url}/chat/completions", json=body, headers=headers) as r:
                    text = await r.text()
                    # Some servers or models reject JSON mode: drop it once and rely on the prompt.
                    if r.status in (400, 422) and self._json_mode:
                        self._json_mode = False
                        continue
                    if r.status != 200:
                        raise RuntimeError(f"{self.provider} answered HTTP {r.status}: {text[:300]}")
                    break
        try:
            choice = json.loads(text)["choices"][0]
        except (ValueError, KeyError, IndexError, TypeError) as exc:
            raise RuntimeError(f"{self.provider} sent an unexpected response") from exc
        message = choice.get("message") or {}
        if choice.get("finish_reason") == "content_filter" or message.get("refusal"):
            raise RuntimeError("the request was declined")
        return message.get("content") or ""
