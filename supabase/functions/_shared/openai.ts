// Shared OpenAI Responses API helper (POST /v1/responses).
// Docs: https://developers.openai.com/api/docs/guides/migrate-to-responses

export const OPENAI_URL = "https://api.openai.com/v1/responses";
export const IMAGES_URL = "https://api.openai.com/v1/images/generations";
export const IMAGE_EDITS_URL = "https://api.openai.com/v1/images/edits";
export const DEFAULT_MODEL = "gpt-6-astra";
export const DEFAULT_IMAGE_MODEL = "gpt-image-2.6-flare";

/**
 * Bring-your-own-key: the end user's OpenAI key (and optional model names) arrive per request in headers.
 * There is no server-side fallback key, and the key is never stored or logged.
 */
export interface OpenAIAuth {
  apiKey?: string;
  model?: string;
  imageModel?: string;
}

const MAX_HEADER = 300;
const clean = (v: string | null): string | undefined => {
  const t = (v ?? "").trim();
  return t && t.length <= MAX_HEADER && !/[\s\r\n]/.test(t) ? t : undefined;
};

/** Reads the caller's OpenAI key and optional model names from the request headers. */
export function readOpenAIAuth(req: Request): OpenAIAuth {
  const apiKey = clean(req.headers.get("x-openai-key"));
  return {
    apiKey: apiKey && apiKey.startsWith("sk-") ? apiKey : undefined,
    model: clean(req.headers.get("x-openai-model")),
    imageModel: clean(req.headers.get("x-openai-image-model")),
  };
}

export const KEY_REQUIRED_MESSAGE = "OpenAI key required: add your own key in Settings";
export const KEY_REQUIRED_CODE = "OPENAI_KEY_REQUIRED";

export type Effort = "none" | "low" | "medium" | "high" | "xhigh" | "max";

export interface ResponsesOptions {
  instructions: string;
  input: string;
  /** JSON Schema (strict). Top level must be an object with additionalProperties:false. */
  schema?: { name: string; schema: Record<string, unknown> };
  effort?: Effort;
  maxOutputTokens?: number;
  /** Enable the built-in web search tool (true, or tool options). */
  webSearch?: boolean | WebSearchOptions;
  /** "required" forces at least one search. */
  toolChoice?: "auto" | "required";
  /** The caller's key and models (BYOK). */
  auth?: OpenAIAuth;
  fetchImpl?: typeof fetch;
}

export interface WebSearchOptions {
  searchContextSize?: "low" | "medium" | "high";
  userLocation?: { country?: string; city?: string; region?: string; timezone?: string };
  allowedDomains?: string[];
  blockedDomains?: string[];
}

export class OpenAIError extends Error {
  constructor(message: string, public status?: number) {
    super(message);
    this.name = "OpenAIError";
  }
}

/** True when OpenAI rejected the caller's own key (401): report it instead of returning a fallback. */
export const isKeyRejected = (error: unknown): boolean => error instanceof OpenAIError && error.status === 401;

/** The 503 body used when a request carries no OpenAI key. */
export const keyRequiredBody = () => ({ error: KEY_REQUIRED_MESSAGE, code: KEY_REQUIRED_CODE });

export function hasOpenAIKey(auth?: OpenAIAuth): boolean {
  return Boolean(auth?.apiKey);
}

/** OpenAI's own message can be about the key; never pass the key back, and make a rejected key clear. */
function openAIFailure(data: any, status: number, what: string): OpenAIError {
  if (status === 401) return new OpenAIError("OpenAI rejected your API key. Check the key in Settings.", 401);
  return new OpenAIError(data?.error?.message ?? `${what} (${status})`, status);
}

export function buildRequestBody(opts: ResponsesOptions, model: string): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model,
    instructions: opts.instructions,
    input: opts.input,
    store: false,
    reasoning: { effort: opts.effort ?? "low" },
  };
  if (opts.maxOutputTokens) body.max_output_tokens = opts.maxOutputTokens;
  if (opts.schema) {
    body.text = {
      format: { type: "json_schema", name: opts.schema.name, strict: true, schema: opts.schema.schema },
    };
  }
  if (opts.webSearch) {
    const o: WebSearchOptions = typeof opts.webSearch === "object" ? opts.webSearch : {};
    const tool: Record<string, unknown> = { type: "web_search" };
    if (o.searchContextSize) tool.search_context_size = o.searchContextSize;
    if (o.userLocation) tool.user_location = { type: "approximate", ...o.userLocation };
    if (o.allowedDomains?.length || o.blockedDomains?.length) {
      tool.filters = {
        ...(o.allowedDomains?.length ? { allowed_domains: o.allowedDomains.slice(0, 100) } : {}),
        ...(o.blockedDomains?.length ? { blocked_domains: o.blockedDomains.slice(0, 100) } : {}),
      };
    }
    body.tools = [tool];
    if (opts.toolChoice) body.tool_choice = opts.toolChoice;
    // Full list of URLs the model consulted (citations alone can be empty with structured output).
    body.include = ["web_search_call.action.sources"];
  }
  return body;
}

/** Extract text from a Responses payload (output_text helper or output[] items). */
export function extractText(data: any): string {
  if (typeof data?.output_text === "string" && data.output_text) return data.output_text;
  const parts: string[] = [];
  for (const item of data?.output ?? []) {
    if (item?.type !== "message") continue;
    for (const c of item.content ?? []) {
      if (c?.type === "output_text" && typeof c.text === "string") parts.push(c.text);
    }
  }
  return parts.join("").trim();
}

/** Collect url_citation annotations from a Responses payload. */
export function extractCitations(data: any): { title: string; url: string }[] {
  const seen = new Map<string, string>();
  for (const item of data?.output ?? []) {
    for (const c of item?.content ?? []) {
      for (const a of c?.annotations ?? []) {
        if (a?.type === "url_citation" && a.url && !seen.has(a.url)) seen.set(a.url, a.title ?? a.url);
      }
    }
  }
  return [...seen].map(([url, title]) => ({ url, title }));
}

/** Sources consulted by web search (web_search_call.action.sources) merged with url_citation annotations. */
export function extractSources(data: any): { title: string; url: string }[] {
  const seen = new Map<string, string>();
  for (const c of extractCitations(data)) seen.set(c.url, c.title);
  for (const item of data?.output ?? []) {
    if (item?.type !== "web_search_call") continue;
    for (const src of item.action?.sources ?? []) {
      if (src?.url && !seen.has(src.url)) seen.set(src.url, src.title ?? src.url);
    }
  }
  return [...seen].map(([url, title]) => ({ url, title }));
}

export async function callResponses(opts: ResponsesOptions): Promise<{ text: string; data: any }> {
  const key = opts.auth?.apiKey;
  if (!key) throw new OpenAIError(KEY_REQUIRED_MESSAGE);
  const model = opts.auth?.model ?? Deno.env.get("OPENAI_MODEL") ?? DEFAULT_MODEL;
  const res = await (opts.fetchImpl ?? fetch)(OPENAI_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify(buildRequestBody(opts, model)),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw openAIFailure(data, res.status, "OpenAI request failed");
  }
  if (data?.status === "incomplete") {
    console.warn("OpenAI response incomplete:", data.incomplete_details);
  }
  const text = extractText(data);
  if (!text) throw new OpenAIError("OpenAI returned no text output");
  return { text, data };
}

/** Call with a JSON schema and return the parsed object. */
export async function callResponsesJson<T = any>(opts: ResponsesOptions): Promise<T> {
  return (await callResponsesJsonWithData<T>(opts)).value;
}

/** Same as callResponsesJson, but also returns the raw payload (for sources/citations). */
export async function callResponsesJsonWithData<T = any>(opts: ResponsesOptions): Promise<{ value: T; data: any }> {
  const { text, data } = await callResponses(opts);
  try {
    return { value: JSON.parse(text) as T, data };
  } catch {
    throw new OpenAIError("OpenAI returned invalid JSON");
  }
}

export interface ImageOptions {
  prompt: string;
  size?: string;
  quality?: "low" | "medium" | "high" | "xhigh" | "max" | "auto";
  outputFormat?: "png" | "jpeg" | "webp";
  background?: "transparent" | "opaque" | "auto";
  /** Stable, privacy-preserving end-user id (<=128 chars). */
  safetyIdentifier?: string;
  /** Reference image(s) for /v1/images/edits. */
  referenceImages?: { bytes: Uint8Array; type: string; name: string }[];
  /** The caller's key and models (BYOK). */
  auth?: OpenAIAuth;
  fetchImpl?: typeof fetch;
}

export function buildImageBody(opts: ImageOptions, model: string): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model,
    prompt: opts.prompt,
    size: opts.size ?? "1024x1024",
    quality: opts.quality ?? "medium",
    output_format: opts.outputFormat ?? "webp",
  };
  if (opts.background) body.background = opts.background;
  if (opts.safetyIdentifier) body.safety_identifier = opts.safetyIdentifier.slice(0, 128);
  return body;
}

/** Generate (or edit, when referenceImages is given) an image. Returns raw bytes. */
export async function callImages(opts: ImageOptions): Promise<{ bytes: Uint8Array; contentType: string; revisedPrompt?: string }> {
  const key = opts.auth?.apiKey;
  if (!key) throw new OpenAIError(KEY_REQUIRED_MESSAGE);
  const model = opts.auth?.imageModel ?? Deno.env.get("OPENAI_IMAGE_MODEL") ?? DEFAULT_IMAGE_MODEL;
  const body = buildImageBody(opts, model);
  const doFetch = opts.fetchImpl ?? fetch;

  let res: Response;
  if (opts.referenceImages?.length) {
    const form = new FormData();
    for (const [k, v] of Object.entries(body)) form.append(k, String(v));
    for (const img of opts.referenceImages) {
      form.append("image[]", new Blob([img.bytes], { type: img.type }), img.name);
    }
    res = await doFetch(IMAGE_EDITS_URL, { method: "POST", headers: { Authorization: `Bearer ${key}` }, body: form });
  } else {
    res = await doFetch(IMAGES_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw openAIFailure(data, res.status, "OpenAI image request failed");
  const b64: string | undefined = data?.data?.[0]?.b64_json;
  if (!b64) throw new OpenAIError("OpenAI returned no image data");
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const fmt = String(body.output_format);
  return { bytes, contentType: `image/${fmt}`, revisedPrompt: data?.data?.[0]?.revised_prompt };
}

/** Parse one SSE block ("event: x\ndata: {...}") into its JSON payload. */
export function parseSseData(block: string): any | null {
  const dataLines = block.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim());
  if (!dataLines.length) return null;
  const raw = dataLines.join("\n");
  if (raw === "[DONE]") return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * Stream a Responses API call. Emits SSE lines to the browser:
 *   data: {"content":"<delta>"}   (matches src/services/streamingClient.ts)
 *   data: {"done":true,"citations":[...]}  at the end, or {"error":"..."} on failure.
 */
export function streamResponses(opts: ResponsesOptions): ReadableStream<Uint8Array> {
  const key = opts.auth?.apiKey;
  const model = opts.auth?.model ?? Deno.env.get("OPENAI_MODEL") ?? DEFAULT_MODEL;
  const enc = new TextEncoder();
  const send = (c: ReadableStreamDefaultController<Uint8Array>, obj: unknown) =>
    c.enqueue(enc.encode(`data: ${JSON.stringify(obj)}\n\n`));

  return new ReadableStream({
    async start(controller) {
      try {
        if (!key) throw new OpenAIError(KEY_REQUIRED_MESSAGE);
        const res = await (opts.fetchImpl ?? fetch)(OPENAI_URL, {
          method: "POST",
          headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
          body: JSON.stringify({ ...buildRequestBody(opts, model), stream: true }),
        });
        if (!res.ok || !res.body) {
          const data = await res.json().catch(() => ({}));
          throw openAIFailure(data, res.status, "OpenAI request failed");
        }
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = "";
        let final: any = null;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          const blocks = buf.split("\n\n");
          buf = blocks.pop() ?? "";
          for (const block of blocks) {
            const ev = parseSseData(block);
            if (!ev) continue;
            if (ev.type === "response.output_text.delta" && ev.delta) send(controller, { content: ev.delta });
            else if (ev.type === "response.completed") final = ev.response;
            else if (ev.type === "response.failed" || ev.type === "error") {
              throw new OpenAIError(ev.error?.message ?? ev.response?.error?.message ?? "OpenAI stream failed");
            }
          }
        }
        send(controller, { done: true, citations: final ? extractSources(final) : [] });
      } catch (error) {
        send(controller, { error: (error as Error).message });
      } finally {
        controller.close();
      }
    },
  });
}
