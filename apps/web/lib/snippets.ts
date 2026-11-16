export type ProviderId = "openai" | "anthropic" | "gemini";
export type Mode = "sdk" | "gateway";

export const PROVIDER_LABEL: Record<ProviderId, string> = { openai: "OpenAI", anthropic: "Anthropic", gemini: "Google Gemini" };

interface Ctx {
  key: string;
  collectorUrl: string;
  gatewayUrl: string;
}

const MODEL: Record<ProviderId, string> = { openai: "gpt-4o-mini", anthropic: "claude-haiku-4-5", gemini: "gemini-2.5-flash" };

function sdkJs(p: ProviderId, c: Ctx): string {
  const head = `import { Marginly } from "@marginly/sdk";\n`;
  const init = `\nconst marginly = new Marginly({\n  apiKey: "${c.key}",\n  endpoint: "${c.collectorUrl}",\n});\n`;
  const ctx = (call: string) => `\n// Tag each request with the customer and feature it belongs to.\nawait marginly.withContext({ userId: "user_123", orgId: "org_42", feature: "chat" }, () =>\n  ${call}\n);\n`;
  if (p === "openai")
    return `${head}import OpenAI from "openai";\n${init}const openai = marginly.wrapOpenAI(new OpenAI());\n${ctx(`openai.chat.completions.create({\n    model: "${MODEL.openai}",\n    messages: [{ role: "user", content: "Hello" }],\n  })`)}`;
  if (p === "anthropic")
    return `${head}import Anthropic from "@anthropic-ai/sdk";\n${init}const anthropic = marginly.wrapAnthropic(new Anthropic());\n${ctx(`anthropic.messages.create({\n    model: "${MODEL.anthropic}",\n    max_tokens: 256,\n    messages: [{ role: "user", content: "Hello" }],\n  })`)}`;
  return `${head}import { GoogleGenAI } from "@google/genai";\n${init}const ai = marginly.wrapGemini(new GoogleGenAI({}));\n${ctx(`ai.models.generateContent({\n    model: "${MODEL.gemini}",\n    contents: "Hello",\n  })`)}`;
}

function sdkPy(p: ProviderId, c: Ctx): string {
  const init = `from marginly import Marginly\n\nmarginly = Marginly(\n    api_key="${c.key}",\n    endpoint="${c.collectorUrl}",\n)\n`;
  const ctx = (call: string) => `\n# Tag each request with the customer and feature it belongs to.\nwith marginly.context(user_id="user_123", org_id="org_42", feature="chat"):\n    ${call}\n`;
  if (p === "openai")
    return `from openai import OpenAI\n${init}client = marginly.wrap_openai(OpenAI())\n${ctx(`client.chat.completions.create(\n        model="${MODEL.openai}",\n        messages=[{"role": "user", "content": "Hello"}],\n    )`)}`;
  if (p === "anthropic")
    return `from anthropic import Anthropic\n${init}client = marginly.wrap_anthropic(Anthropic())\n${ctx(`client.messages.create(\n        model="${MODEL.anthropic}",\n        max_tokens=256,\n        messages=[{"role": "user", "content": "Hello"}],\n    )`)}`;
  return `from google import genai\n${init}client = marginly.wrap_gemini(genai.Client())\n${ctx(`client.models.generate_content(\n        model="${MODEL.gemini}",\n        contents="Hello",\n    )`)}`;
}

/** Sends one hand-written event: the fastest way to see the dashboard light up. */
function sdkCurl(p: ProviderId, c: Ctx): string {
  return `# Sends one usage event (metadata only). Works from any language.\ncurl -X POST ${c.collectorUrl}/v1/events \\\n  -H "Authorization: Bearer ${c.key}" \\\n  -H "Content-Type: application/json" \\\n  -d '{\n    "events": [{\n      "event_id": "'$(uuidgen | tr A-Z a-z)'",\n      "ts": '$(date +%s000)',\n      "provider": "${p}",\n      "model": "${MODEL[p]}",\n      "tokens_in": 1200,\n      "tokens_out": 350,\n      "user_id": "user_123",\n      "org_id": "org_42",\n      "feature": "chat"\n    }]\n  }'\n`;
}

const TAG_HEADERS_JS = `"x-marginly-user": "user_123", "x-marginly-org": "org_42", "x-marginly-feature": "chat"`;

function gatewayJs(p: ProviderId, c: Ctx): string {
  if (p === "openai")
    return `import OpenAI from "openai";\n\n// Point the OpenAI client at Marginly. Your provider key stays in Marginly (Connections).\nconst openai = new OpenAI({\n  apiKey: "${c.key}",\n  baseURL: "${c.gatewayUrl}/openai/v1",\n});\n\nawait openai.chat.completions.create(\n  { model: "${MODEL.openai}", messages: [{ role: "user", content: "Hello" }] },\n  { headers: { ${TAG_HEADERS_JS} } },\n);\n`;
  if (p === "anthropic")
    return `import Anthropic from "@anthropic-ai/sdk";\n\n// Point the Anthropic client at Marginly. Your provider key stays in Marginly (Connections).\nconst anthropic = new Anthropic({\n  apiKey: "${c.key}",\n  baseURL: "${c.gatewayUrl}/anthropic",\n});\n\nawait anthropic.messages.create(\n  { model: "${MODEL.anthropic}", max_tokens: 256, messages: [{ role: "user", content: "Hello" }] },\n  { headers: { ${TAG_HEADERS_JS} } },\n);\n`;
  return `import { GoogleGenAI } from "@google/genai";\n\n// Point the Gemini client at Marginly. Your provider key stays in Marginly (Connections).\nconst ai = new GoogleGenAI({\n  apiKey: "${c.key}",\n  httpOptions: { baseUrl: "${c.gatewayUrl}/gemini", headers: { ${TAG_HEADERS_JS} } },\n});\n\nawait ai.models.generateContent({ model: "${MODEL.gemini}", contents: "Hello" });\n`;
}

const TAG_HEADERS_PY = `{"x-marginly-user": "user_123", "x-marginly-org": "org_42", "x-marginly-feature": "chat"}`;

function gatewayPy(p: ProviderId, c: Ctx): string {
  if (p === "openai")
    return `from openai import OpenAI\n\n# Point the OpenAI client at Marginly. Your provider key stays in Marginly (Connections).\nclient = OpenAI(api_key="${c.key}", base_url="${c.gatewayUrl}/openai/v1")\n\nclient.chat.completions.create(\n    model="${MODEL.openai}",\n    messages=[{"role": "user", "content": "Hello"}],\n    extra_headers=${TAG_HEADERS_PY},\n)\n`;
  if (p === "anthropic")
    return `from anthropic import Anthropic\n\n# Point the Anthropic client at Marginly. Your provider key stays in Marginly (Connections).\nclient = Anthropic(api_key="${c.key}", base_url="${c.gatewayUrl}/anthropic")\n\nclient.messages.create(\n    model="${MODEL.anthropic}",\n    max_tokens=256,\n    messages=[{"role": "user", "content": "Hello"}],\n    extra_headers=${TAG_HEADERS_PY},\n)\n`;
  return `from google import genai\nfrom google.genai import types\n\n# Point the Gemini client at Marginly. Your provider key stays in Marginly (Connections).\nclient = genai.Client(\n    api_key="${c.key}",\n    http_options=types.HttpOptions(base_url="${c.gatewayUrl}/gemini", headers=${TAG_HEADERS_PY}),\n)\n\nclient.models.generate_content(model="${MODEL.gemini}", contents="Hello")\n`;
}

function gatewayCurl(p: ProviderId, c: Ctx): string {
  const tags = `  -H "x-marginly-user: user_123" -H "x-marginly-org: org_42" -H "x-marginly-feature: chat" \\\n`;
  if (p === "openai")
    return `curl ${c.gatewayUrl}/openai/v1/chat/completions \\\n  -H "Authorization: Bearer ${c.key}" \\\n${tags}  -H "Content-Type: application/json" \\\n  -d '{"model": "${MODEL.openai}", "messages": [{"role": "user", "content": "Hello"}]}'\n`;
  if (p === "anthropic")
    return `curl ${c.gatewayUrl}/anthropic/v1/messages \\\n  -H "x-api-key: ${c.key}" \\\n  -H "anthropic-version: 2023-06-01" \\\n${tags}  -H "Content-Type: application/json" \\\n  -d '{"model": "${MODEL.anthropic}", "max_tokens": 256, "messages": [{"role": "user", "content": "Hello"}]}'\n`;
  return `curl "${c.gatewayUrl}/gemini/v1beta/models/${MODEL.gemini}:generateContent" \\\n  -H "x-goog-api-key: ${c.key}" \\\n${tags}  -H "Content-Type: application/json" \\\n  -d '{"contents": [{"parts": [{"text": "Hello"}]}]}'\n`;
}

export function snippets(provider: ProviderId, mode: Mode, ctx: Ctx): { id: string; label: string; code: string }[] {
  const install = mode === "sdk" ? { js: "npm install @marginly/sdk\n\n", py: "pip install marginly\n\n" } : { js: "", py: "" };
  return mode === "sdk"
    ? [
        { id: "js", label: "JavaScript", code: `// ${install.js.trim()}\n${sdkJs(provider, ctx)}` },
        { id: "py", label: "Python", code: `# ${install.py.trim()}\n${sdkPy(provider, ctx)}` },
        { id: "curl", label: "curl", code: sdkCurl(provider, ctx) },
      ]
    : [
        { id: "js", label: "JavaScript", code: gatewayJs(provider, ctx) },
        { id: "py", label: "Python", code: gatewayPy(provider, ctx) },
        { id: "curl", label: "curl", code: gatewayCurl(provider, ctx) },
      ];
}
