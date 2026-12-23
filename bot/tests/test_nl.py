import asyncio
import json

import pytest
from aiohttp import web

from plotbot.nl import Translator, parse_reply


def test_parse_reply_tolerates_fences_and_think_tags():
    text = '<think>{"no": 1}</think>```json\n{"ok": true, "math": "y = sin(k x), k=2", "explanation": "Sine."}\n```'
    r = parse_reply(text)
    assert r.ok and r.math.startswith("y = sin")
    with pytest.raises(RuntimeError):
        parse_reply("sorry, no JSON here")
    with pytest.raises(RuntimeError):
        parse_reply('{"ok": true}')


def test_provider_settings():
    assert Translator(None, "k", None).model == "claude-opus-5-5"
    assert not Translator("anthropic", None, None).enabled
    t = Translator("gemini", "k", None)
    assert not t.enabled and "PLOTBOT_MODEL" in t.disabled_reason
    t = Translator("Gemini", "k", "some-model")
    assert t.enabled and t.base_url.startswith("https://generativelanguage.googleapis.com")
    assert not Translator("openai", None, "m").enabled
    assert Translator("ollama", None, "llama").enabled
    assert not Translator("custom", None, "m").enabled
    assert Translator("custom", None, "m", "http://host:8000/v1/").base_url == "http://host:8000/v1"
    with pytest.raises(ValueError):
        Translator("nope", "k", "m")


def test_openai_compatible_round_trip():
    seen = []

    async def handler(request):
        body = await request.json()
        seen.append((request.headers.get("Authorization"), body))
        if "response_format" in body:  # behave like a server without JSON mode
            return web.json_response({"error": "response_format not supported"}, status=400)
        answer = {"ok": True, "math": "x^2 + y^2 + z^2 = R^2, R=5", "explanation": "Sphere."}
        return web.json_response({"choices": [{"finish_reason": "stop",
                                               "message": {"role": "assistant", "content": json.dumps(answer)}}]})

    async def main():
        app = web.Application()
        app.router.add_post("/v1/chat/completions", handler)
        runner = web.AppRunner(app)
        await runner.setup()
        site = web.TCPSite(runner, "127.0.0.1", 0)
        await site.start()
        port = site._server.sockets[0].getsockname()[1]
        try:
            t = Translator("custom", "secret", "test-model", f"http://127.0.0.1:{port}/v1")
            r = await t.translate("sphere of radius 5")
            assert r.ok and "R=5" in r.math
            r = await t.translate("again")  # JSON mode stays off after the first rejection
        finally:
            await runner.cleanup()

    asyncio.run(main())
    assert len(seen) == 3 and "response_format" in seen[0][1] and "response_format" not in seen[2][1]
    auth, body = seen[1]
    assert auth == "Bearer secret" and body["model"] == "test-model"
    assert body["messages"][0]["role"] == "system" and "JSON" in body["messages"][0]["content"]
    assert body["messages"][-1] == {"role": "user", "content": "sphere of radius 5"}
