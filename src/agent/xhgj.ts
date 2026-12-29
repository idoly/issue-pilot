import { createHash } from "node:crypto";
import type { Api, ProviderClassifier, AnyModel, AuthOperationOptions, ImageContent, Model, ModelType, ProviderImages } from "@earendil-works/pi-ai";
import { parsePiUsage } from "@earendil-works/pi-ai/api/json-request";
import { openAIDecisionsApi } from "@earendil-works/pi-ai/api/openai-decisions.lazy";
import { getBuiltinClassifierModel, getBuiltinImageModel, getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import { type LoadExtensionsResult, ModelRegistry, type ModelRuntime } from "@earendil-works/pi-coding-agent";
import { arr, compile, int, obj, opt, str, unknown as unknownSchema } from "@earendil-works/pi-schema";

import { issuePilotConfig } from "../../issue-pilot.config.ts";

const config = issuePilotConfig.runtime.xhgj;
const { agentImage, modelCatalog } = issuePilotConfig.limits;
const provider = "xhgj";
const { baseUrl } = config;
const root = baseUrl.replace(/\/v1$/, "");
const routes = new Map([
  ["openai-responses", { url: baseUrl, endpoints: ["openai-response", "openai"] }],
  ["openai-completions", { url: baseUrl, endpoints: ["openai"] }],
  ["anthropic-messages", { url: root, endpoints: ["anthropic"] }],
  ["google-generative-ai", { url: `${root}/v1beta`, endpoints: ["gemini"] }],
]);

// An existing Operator provider at a different destination keeps its own routing and credentials.
export function usesTeamXhgj(providers: Record<string, unknown> = {}) {
  const existing = providers[provider];
  return existing === undefined || (typeof existing === "object" && existing !== null && "baseUrl" in existing && existing.baseUrl === baseUrl);
}

export const xhgjChats = config.chat.map(([source, id]) => {
  const models: Model<Api>[] = getBuiltinModels(source);
  const model = models.find((candidate) => candidate.id === id);
  const route = model && routes.get(model.api);
  if (!model || !route) throw new Error(`Unknown Pi chat model: ${source}/${id}`);
  // XHGJ rejects explicit cache options on summaries and long-retention Responses requests.
  const chat = { ...model, provider, baseUrl: route.url };
  if (model.api === "openai-responses") chat.compat = { ...model.compat, supportsExplicitPromptCacheMode: false, supportsLongCacheRetention: false };
  return chat;
});

// Read at most the decompressed budget. Never propagate error bodies or invalid JSON containing credentials.
async function gatewayJson(path: string, key: string, signal: AbortSignal, bytes: number, body?: string): Promise<unknown> {
  signal.throwIfAborted();
  const response = await fetch(`${baseUrl}/${path}`, {
    redirect: "error",
    signal,
    headers: { authorization: `Bearer ${key}`, ...(body && { "content-type": "application/json" }) },
    ...(body && { method: "POST", body }),
  }).catch(() => {
    signal.throwIfAborted();
    throw new Error("xhgj_request_failed");
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error(`xhgj_http_${response.status}`);
  }
  const chunks: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.length;
    if (length > bytes) throw new Error("xhgj_response_too_large");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new Error("xhgj_invalid_response");
  }
}

const open = { open: true };
const catalog = compile(obj({ data: arr(obj({ id: str(), supported_endpoint_types: opt(arr(str())) }, open)) }, open));
const cache = new Map<string, { expires: number; models: AnyModel[] }>();

async function authorizedModels(key: string, signal?: AbortSignal): Promise<AnyModel[]> {
  signal?.throwIfAborted();
  const scope = createHash("sha256").update(key).digest("hex");
  for (const [id, entry] of cache) if (entry.expires <= Date.now()) cache.delete(id);
  const cached = cache.get(scope);
  if (cached) return cached.models;
  const timeout = AbortSignal.timeout(modelCatalog.timeoutMs);
  const raw = await gatewayJson("models", key, signal ? AbortSignal.any([signal, timeout]) : timeout, modelCatalog.responseBytes).catch((error) => {
    signal?.throwIfAborted();
    if (error.message === "xhgj_http_401" || error.message === "xhgj_http_403") throw new Error("configured_model_unavailable");
    throw new Error("xhgj_catalog_unavailable");
  });
  if (!catalog.check(raw)) throw new Error("xhgj_catalog_unavailable");
  const endpoints = new Map<string, Set<string>>();
  for (const entry of raw.data) {
    const types = endpoints.get(entry.id) ?? new Set<string>();
    for (const type of entry.supported_endpoint_types ?? []) types.add(type);
    endpoints.set(entry.id, types);
  }
  const models: AnyModel[] = xhgjChats.filter(({ id, api }) => {
    const types = endpoints.get(id);
    return types && (!types.size || routes.get(api)!.endpoints.some((type) => types.has(type)));
  });
  if (!models.length) throw new Error("configured_model_unavailable");
  if (endpoints.get(config.image)?.has("image-generation")) {
    models.push({ ...getBuiltinImageModel("radius", config.image), api: "xhgj-image", provider, baseUrl });
  }
  const decisions = endpoints.get(config.classifier);
  if (decisions?.has("openai-decisions") || decisions?.has("decisions")) {
    models.push({ ...getBuiltinClassifierModel("openai", config.classifier), provider, baseUrl });
  }
  cache.set(scope, { expires: Date.now() + modelCatalog.cacheMs, models });
  return models;
}

// Let Pi implement Decisions. Gateway diagnostics may echo credentials into nested tool results.
const classify: ProviderClassifier["classify"] = async (model, context, options) => {
  const result = await openAIDecisionsApi().classify(model, context, {
    ...options,
    fetch: (url, init) => fetch(url, { ...init, redirect: "error" }),
  });
  if (result.stopReason === "error") result.errorMessage = "xhgj_decision_failed";
  return result;
};

export async function registerXhgj(runtime: ModelRuntime, key: string, signal?: AbortSignal) {
  const models = await authorizedModels(key, signal);
  runtime.registerProvider(provider, {
    baseUrl,
    models,
    ...(models.some((m) => m.type === "image") && { images: { "xhgj-image": { generateImages } } }),
    ...(models.some((m) => m.type === "classifier") && { classifiers: { "openai-decisions": { classify } } }),
  });
}

// Before binding, unregisterProvider clears only queued extension registrations. The keyed
// runtime already owns the team's grants, endpoints and protocol compatibility settings.
export function preserveTeamXhgj(runtime: ModelRuntime, selected: string, extensions: LoadExtensionsResult) {
  if (selected === provider && runtime.getRegisteredProviderConfig(provider)?.baseUrl === baseUrl) extensions.runtime.unregisterProvider(provider);
}

// Pi resolves every script-supplied reference again by type/provider/id before dispatch.
// Limit both discovery and lookup to the selected provider, including when a host has other credentials.
class XhgjRegistry extends ModelRegistry {
  override getModelsOfType<T extends ModelType>(type: T, name = provider) {
    return name === provider ? super.getModelsOfType(type, provider) : [];
  }
  override async getAvailableOfType<T extends ModelType>(type: T, name = provider, options?: AuthOperationOptions) {
    return name === provider ? super.getAvailableOfType(type, provider, options) : [];
  }
  override getModelOfType<T extends ModelType>(type: T, name: string, id: string) {
    return name === provider ? super.getModelOfType(type, provider, id) : undefined;
  }
}

export function xhgjCodemodeRegistry(runtime: ModelRuntime, selected: string) {
  if (selected !== provider) return;
  const registered = runtime.getRegisteredProviderConfig(provider);
  if (registered?.images || registered?.classifiers) return new XhgjRegistry(runtime);
}

// XHGJ uses pixel dimensions aligned to 16, with a 3840px long-edge ceiling.
const budgets = new Map([
  ["1K", 1024 ** 2],
  ["2K", 2048 ** 2],
  ["4K", 3840 * 2160],
]);
function imageSize(aspectRatio?: string, size?: string) {
  if (!aspectRatio && !size) return "auto";
  const pixels = budgets.get(size ?? "1K");
  const parts = (aspectRatio ?? "1:1").match(/^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/);
  const ratio = Number(parts?.[1]) / Number(parts?.[2]);
  if (!pixels || !(ratio >= 1 / 3 && ratio <= 3)) throw new Error("xhgj_invalid_image_size");
  if (pixels === 1024 ** 2 && ratio === 3 / 2) return "1536x1024";
  if (pixels === 1024 ** 2 && ratio === 2 / 3) return "1024x1536";
  const scale = Math.max(ratio, 1 / ratio);
  const align = (n: number) => Math.floor(n / 16) * 16;
  const short = align(Math.min(Math.sqrt(pixels / scale), 3840 / scale));
  const long = align(short * scale);
  return ratio >= 1 ? `${long}x${short}` : `${short}x${long}`;
}

function imageBlock({ b64_json: data }: { b64_json: string }): ImageContent {
  if (Buffer.byteLength(data, "base64") > agentImage.fileBytes) throw new Error("agent_image_limit_exceeded");
  const head = Buffer.from(data.slice(0, 16), "base64");
  let mimeType;
  if (head.toString("hex", 0, 8) === "89504e470d0a1a0a") mimeType = "image/png";
  else if (head.toString("hex", 0, 3) === "ffd8ff") mimeType = "image/jpeg";
  else if (head.toString("ascii", 0, 4) === "RIFF" && head.toString("ascii", 8, 12) === "WEBP") mimeType = "image/webp";
  else throw new Error("xhgj_invalid_image");
  return { type: "image", data, mimeType };
}

const tokens = int({ minimum: 0 });
const imageResponse = compile(obj({ data: arr(obj({ b64_json: str() }, open), { minItems: 1, maxItems: agentImage.files }), usage: opt(unknownSchema()) }, open));
const imageUsage = compile(
  obj(
    {
      input_tokens: tokens,
      output_tokens: tokens,
      total_tokens: opt(tokens),
      input_tokens_details: opt(obj({ cached_tokens: opt(tokens), cache_write_tokens: opt(tokens) }, open)),
      output_tokens_details: opt(obj({ image_tokens: opt(tokens) }, open)),
    },
    open,
  ),
);

const generateImages: ProviderImages["generateImages"] = async (model, { input }, options) => {
  if (!options?.apiKey) throw new Error("model_api_key_not_configured");
  const prompt = input
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n")
    .trim();
  if (!prompt) throw new Error("xhgj_image_prompt_required");
  const images = input.filter((block) => block.type === "image").map((block) => ({ image_url: `data:${block.mimeType};base64,${block.data}` }));
  const body = JSON.stringify({ model: model.id, prompt, size: imageSize(options.aspectRatio, options.size), images: images.length ? images : undefined });
  if (Buffer.byteLength(body) > agentImage.requestBytes) throw new Error("agent_image_limit_exceeded");
  const timeout = AbortSignal.timeout(300_000);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const raw = await gatewayJson(images.length ? "images/edits" : "images/generations", options.apiKey, signal, agentImage.requestBytes, body);
  if (!imageResponse.check(raw)) throw new Error("xhgj_invalid_image_response");
  const counts = imageUsage.check(raw.usage) ? raw.usage : undefined;
  const cacheRead = counts?.input_tokens_details?.cached_tokens ?? 0;
  const cacheWrite = counts?.input_tokens_details?.cache_write_tokens ?? 0;
  const usage =
    counts &&
    parsePiUsage(
      {
        input: counts.input_tokens - cacheRead - cacheWrite,
        output: counts.output_tokens,
        cacheRead,
        cacheWrite,
        imageOutput: counts.output_tokens_details?.image_tokens,
        totalTokens: counts.total_tokens,
      },
      model,
    );
  return { api: model.api, provider, model: model.id, timestamp: Date.now(), stopReason: "stop", output: raw.data.map(imageBlock), ...(usage && { usage }) };
};
