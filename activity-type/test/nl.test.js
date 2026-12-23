import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { Translator, translatorFromEnv, parseReply } from "../server/nl.js";

test("parseReply tolerates fences and think tags", () => {
  const r = parseReply('<think>{"no":1}</think>```json\n{"ok":true,"math":"y = sin(k x)","explanation":"Sine."}\n```');
  assert.equal(r.math, "y = sin(k x)");
  assert.throws(() => parseReply("no JSON"));
  assert.throws(() => parseReply('{"ok":true}'));
});

test("provider settings", () => {
  assert.equal(translatorFromEnv({}).model, "claude-opus-5-5");
  assert.equal(translatorFromEnv({ ANTHROPIC_API_KEY: "k" }).enabled, true);
  assert.equal(translatorFromEnv({ PLOTBOT_PROVIDER: "openai", ANTHROPIC_API_KEY: "k", PLOTBOT_MODEL: "m" }).enabled, false);
  const g = translatorFromEnv({ PLOTBOT_PROVIDER: "gemini", PLOTBOT_API_KEY: "k" });
  assert.equal(g.enabled, false);
  assert.match(g.disabledReason, /PLOTBOT_MODEL/);
  assert.equal(new Translator({ provider: "ollama", model: "llama" }).enabled, true);
  assert.equal(new Translator({ provider: "custom", model: "m" }).enabled, false);
  assert.throws(() => new Translator({ provider: "nope" }));
});

test("OpenAI-compatible round trip, dropping JSON mode when refused", async () => {
  const seen = [];
  const server = createServer((req, res) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      const body = JSON.parse(data);
      seen.push({ auth: req.headers.authorization, body });
      res.setHeader("Content-Type", "application/json");
      if (body.response_format) { res.statusCode = 400; return res.end('{"error":"unsupported"}'); }
      const answer = { ok: true, math: "x^2 + y^2 + z^2 = R^2, R=5", explanation: "Sphere." };
      res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { role: "assistant", content: JSON.stringify(answer) } }] }));
    });
  }).listen(0);
  try {
    const t = new Translator({ provider: "custom", apiKey: "secret", model: "test-model",
      baseUrl: `http://127.0.0.1:${server.address().port}/v1/` });
    const r = await t.translate("sphere of radius 5");
    assert.equal(r.ok, true);
    assert.match(r.math, /R=5/);
  } finally { server.close(); }
  assert.equal(seen.length, 2);
  assert.equal(seen[1].auth, "Bearer secret");
  assert.equal(seen[1].body.model, "test-model");
  assert.equal(seen[1].body.messages[0].role, "system");
  assert.deepEqual(seen[1].body.messages.at(-1), { role: "user", content: "sphere of radius 5" });
});
