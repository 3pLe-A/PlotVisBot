// Natural language -> PlotBot math dialect, via a language model.
// PLOTBOT_PROVIDER picks Claude (the default) through the Anthropic API, or any service
// that speaks the OpenAI-compatible chat completions API (OpenAI, Gemini, Mistral,
// DeepSeek, OpenRouter, Groq, xAI, a local Ollama, or a custom address).
// The model only writes text in the math dialect; the client parses it with the same
// whitelist parser as typed math, so model output is never executed.

import { readFileSync } from "node:fs";
import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";

// Prompt, examples and provider presets are shared with bot (../shared/nl).
const shared = new URL("../../shared/nl/", import.meta.url);
const read = (name) => readFileSync(new URL(name, shared), "utf8");
const SYSTEM = read("system.txt");
const JSON_FORMAT = read("json-format.txt");
export const PROVIDERS = Object.fromEntries(
  Object.entries(JSON.parse(read("providers.json"))).filter(([k]) => !k.startsWith("_")));
const EXAMPLES = JSON.parse(read("examples.json")).map((e) => [e.prompt, JSON.stringify(e.answer)]);

const Translation = z.object({ ok: z.boolean(), math: z.string(), explanation: z.string() });

/** Read the JSON object out of a model's reply, tolerating code fences and reasoning tags. */
export function parseReply(text) {
  const s = String(text ?? "").replace(/<think>[\s\S]*?<\/think>/g, "");
  const start = s.indexOf("{"), end = s.lastIndexOf("}");
  if (start < 0 || end < start) throw new Error("the model did not answer with JSON");
  let data;
  try { data = JSON.parse(s.slice(start, end + 1)); } catch { throw new Error("the model did not answer with valid JSON"); }
  const parsed = Translation.safeParse(data);
  if (!parsed.success) throw new Error("the model's answer did not have the expected fields");
  return parsed.data;
}

/** Settings from the environment: PLOTBOT_PROVIDER, PLOTBOT_API_KEY, PLOTBOT_MODEL, PLOTBOT_BASE_URL. */
export function translatorFromEnv(env) {
  const provider = (env.PLOTBOT_PROVIDER || "anthropic").trim().toLowerCase();
  // ANTHROPIC_API_KEY still works for Claude, so existing .env files need no change.
  const apiKey = env.PLOTBOT_API_KEY || (provider === "anthropic" ? env.ANTHROPIC_API_KEY : undefined);
  return new Translator({ provider, apiKey, model: env.PLOTBOT_MODEL, baseUrl: env.PLOTBOT_BASE_URL });
}

export class Translator {
  constructor({ provider = "anthropic", apiKey, model, baseUrl } = {}) {
    this.provider = String(provider).trim().toLowerCase();
    const preset = PROVIDERS[this.provider];
    if (!preset) throw new Error(`unknown PLOTBOT_PROVIDER "${provider}"; use one of: ${Object.keys(PROVIDERS).join(", ")}`);
    this.apiKey = apiKey || null;
    this.model = model || preset.default_model || null;
    this.baseUrl = (baseUrl || preset.base_url || "").replace(/\/+$/, "") || null;
    this.jsonMode = true;

    if (preset.key_required && !this.apiKey) this.disabledReason = `no API key is set for provider "${this.provider}" (PLOTBOT_API_KEY)`;
    else if (!this.model) this.disabledReason = `PLOTBOT_MODEL is not set; provider "${this.provider}" has no default model`;
    else if (this.provider !== "anthropic" && !this.baseUrl) this.disabledReason = "PLOTBOT_BASE_URL is not set; provider \"custom\" needs the server's address";
    else this.disabledReason = null;
    this.enabled = this.disabledReason === null;
    this.client = this.enabled && this.provider === "anthropic"
      ? new Anthropic({ apiKey: this.apiKey, ...(this.baseUrl ? { baseURL: this.baseUrl } : {}) })
      : null;
  }

  describe() {
    return `${this.provider} / ${this.model}` + (this.provider === "anthropic" ? "" : ` at ${this.baseUrl}`);
  }

  async translate(prompt) {
    if (!this.enabled) throw new Error("natural-language translation is disabled");
    const messages = EXAMPLES.flatMap(([q, a]) => [{ role: "user", content: q }, { role: "assistant", content: a }]);
    messages.push({ role: "user", content: String(prompt).slice(0, 2000) });
    if (this.provider === "anthropic") return this.anthropic(messages);
    return parseReply(await this.chat(messages));
  }

  async anthropic(messages) {
    const response = await this.client.beta.messages.parse({
      model: this.model,
      max_tokens: 2000,
      system: SYSTEM,
      messages,
      output_config: { effort: "low", format: betaZodOutputFormat(Translation) },
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
    });
    if (response.stop_reason === "refusal" || !response.parsed_output) throw new Error("the request was declined");
    return response.parsed_output;
  }

  /** One OpenAI-compatible chat completion; returns the reply text. */
  async chat(messages) {
    const headers = { "Content-Type": "application/json" };
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
    const body = { model: this.model, messages: [{ role: "system", content: SYSTEM + JSON_FORMAT }, ...messages] };
    let res, text;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (this.jsonMode) body.response_format = { type: "json_object" };
      else delete body.response_format;
      res = await fetch(`${this.baseUrl}/chat/completions`, {
        method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(120_000),
      });
      text = await res.text();
      // Some servers or models reject JSON mode: drop it once and rely on the prompt.
      if ((res.status === 400 || res.status === 422) && this.jsonMode) { this.jsonMode = false; continue; }
      break;
    }
    if (res.status !== 200) throw new Error(`${this.provider} answered HTTP ${res.status}: ${text.slice(0, 300)}`);
    let choice;
    try { choice = JSON.parse(text).choices[0]; } catch { throw new Error(`${this.provider} sent an unexpected response`); }
    const message = choice?.message ?? {};
    if (choice?.finish_reason === "content_filter" || message.refusal) throw new Error("the request was declined");
    return message.content ?? "";
  }
}
