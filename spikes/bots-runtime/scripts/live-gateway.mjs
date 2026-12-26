/**
 * Live BYO AI Gateway round trip, outside Workers (plain Node 22).
 *
 *   CF_ACCOUNT_ID=... CF_API_TOKEN=... CF_GATEWAY=... node scripts/live-gateway.mjs
 *   CF_MODEL=anthropic/claude-opus-5.6 ...   # optional catalog id
 *
 * The token needs a gateway permission (gateway-scoped "Individual AI Gateway
 * Run" or account-wide "AI Gateway Run"); Workers AI Read alone also works but
 * is broader and does not require the gateway header. Never commit the token.
 */
import { createAI } from "agents/models/ai-sdk";
import { generateText, streamText } from "ai";

const accountId = process.env.CF_ACCOUNT_ID;
const apiToken = process.env.CF_API_TOKEN;
const gateway = process.env.CF_GATEWAY;
const modelId = process.env.CF_MODEL || "@cf/zai-org/glm-4.7-flash";
if (!accountId || !apiToken || !gateway) {
  console.error("Need CF_ACCOUNT_ID, CF_API_TOKEN and CF_GATEWAY in the environment.");
  process.exit(1);
}

const ai = createAI({ accountId, apiToken, gateway });
const model = ai(modelId);
console.log("model", model.modelId, "provider", model.provider, "gateway", gateway);

const out = await generateText({ model, prompt: "Reply with the single word: pong", maxOutputTokens: 300 });
console.log("generateText:", JSON.stringify(out.text), "tokens", out.usage?.totalTokens);

let chunks = 0;
let text = "";
const result = streamText({ model, prompt: "Reply with the single word: stream", maxOutputTokens: 300 });
for await (const chunk of result.textStream) {
  chunks++;
  text += chunk;
}
console.log("streamText:", JSON.stringify(text), "chunks", chunks);
