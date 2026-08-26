import { deepEqualJson, installSettingsSection, settingsNamespace } from "@deepseek-ai/dsh-settings";
import { createInterface } from "node:readline";
import { CONTEXT_WINDOW_EXCEEDED_CODE, EMPTY_RESPONSE_CODE, INVALID_CREDENTIAL_CODE, LlmAdapter, LlmError, ReasoningEffortId, RetryPolicySchema, attributionHeaders, normalizeApiKey, resolveRetryPolicy } from "@deepseek-ai/dsh-llm";
import z from "@deepseek-ai/schemastery";
import { credentialRef } from "@deepseek-ai/dsh-credentials";
import { MAX_TIMER_DELAY_MS } from "@deepseek-ai/dsh-timeout";
//#region lib/types/config.js
/** Claude Code CLI provider profiles and their load-time validation. @module dsh-llm-claude/config */
/** Provider route offered before the user creates any Claude profile. */
const DEFAULT_CLAUDE_PROVIDER = "claude";
/** Environment key carrying the resolved credential into the spawned CLI only. */
const CLAUDE_AUTH_TOKEN_ENV = "ANTHROPIC_AUTH_TOKEN";
/** Environment key pointing the spawned CLI at the provider endpoint. */
const CLAUDE_BASE_URL_ENV = "ANTHROPIC_BASE_URL";
/**
* The 1M-token-context beta. Endpoints gate requests sized past the standard
* window behind this opt-in, so the adapter appends it automatically for every
* model whose id starts with `claude`.
*/
const CONTEXT_1M_BETA = "context-1m-2025-08-07";
/** Default interval without a stream-json event before the request fails. */
const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 3e5;
/** Default process-tree termination grace. */
const DEFAULT_DISPOSE_GRACE_MS = 3e3;
/** Provider ids are also credential-name stems and settings-path segments. */
const PROVIDER_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
/**
* The effort ladder the Claude Code CLI accepts through `--effort`, coarsest to
* finest. A model that does not disclose its own efforts is given the whole
* ladder so the model picker can offer every level rather than none; a level
* the backing endpoint rejects surfaces that refusal at dispatch, not at
* configuration.
*/
const DEFAULT_REASONING_EFFORTS = [
	"low",
	"medium",
	"high",
	"xhigh",
	"max"
];
/**
* The level a model falls back to when a request names none. `high` matches the
* other CLI-backed adapters: responsive by default, still reasoning before
* answering.
*/
const DEFAULT_REASONING_EFFORT = "high";
const modelSchema = z.object({
	id: z.string().required(),
	name: z.string(),
	description: z.string(),
	contextWindow: z.number().step(1).min(1),
	maxTokens: z.number().step(1).min(1),
	context1m: z.boolean(),
	reasoningEfforts: z.array(z.string()).default([...DEFAULT_REASONING_EFFORTS]),
	defaultReasoningEffort: z.string().default(DEFAULT_REASONING_EFFORT)
});
const providerSchema = z.object({
	displayName: z.string(),
	apiKeyEnv: z.string().role("credential-ref"),
	baseURL: z.string(),
	models: z.array(modelSchema).required(),
	binary: z.string().default("claude"),
	cwd: z.string(),
	isolateUserConfig: z.boolean().default(true),
	toolsMode: z.union(["none", "default"]).default("none"),
	allowedTools: z.array(z.string()),
	disallowedTools: z.array(z.string()),
	permissionMode: z.union([
		"acceptEdits",
		"auto",
		"bypassPermissions",
		"manual",
		"dontAsk",
		"plan"
	]),
	betas: z.array(z.string()),
	includeReasoning: z.boolean().default(true),
	streamIdleTimeoutMs: z.number().min(Number.MIN_VALUE).max(MAX_TIMER_DELAY_MS).default(DEFAULT_STREAM_IDLE_TIMEOUT_MS),
	disposeGraceMs: z.number().min(Number.MIN_VALUE).max(MAX_TIMER_DELAY_MS).default(DEFAULT_DISPOSE_GRACE_MS),
	retryPolicy: RetryPolicySchema
});
const Config = z.object({ providers: z.dict(providerSchema).default({}) });
function nonEmpty(value, label) {
	const trimmed = value.trim();
	if (trimmed.length === 0) throw new Error(`llm-claude: ${label} must be non-empty`);
	return trimmed;
}
function resolveModel(provider, source, seen) {
	const id = nonEmpty(source.id, `provider "${provider}" model id`);
	if (seen.has(id)) throw new Error(`llm-claude: provider "${provider}" declares model "${id}" more than once`);
	seen.add(id);
	const efforts = (source.reasoningEfforts ?? DEFAULT_REASONING_EFFORTS).map((effort, index) => nonEmpty(effort, `provider "${provider}" model "${id}" reasoningEfforts[${String(index)}]`));
	if (new Set(efforts).size !== efforts.length) throw new Error(`llm-claude: provider "${provider}" model "${id}" has duplicate reasoning efforts`);
	const defaultEffort = source.defaultReasoningEffort ?? "high";
	if (!efforts.includes(defaultEffort)) throw new Error(`llm-claude: provider "${provider}" model "${id}" defaultReasoningEffort "${defaultEffort}" is not listed in reasoningEfforts`);
	return {
		id,
		name: source.name === void 0 ? id : nonEmpty(source.name, `provider "${provider}" model "${id}" name`),
		...source.description === void 0 ? {} : { description: source.description },
		...source.contextWindow === void 0 ? {} : { contextWindow: source.contextWindow },
		...source.maxTokens === void 0 ? {} : { maxTokens: source.maxTokens },
		context1m: source.context1m === true,
		reasoningEfforts: efforts,
		defaultReasoningEffort: defaultEffort
	};
}
/** Resolve all provider profiles; invalid settings fail before registration or dispatch. */
function resolveProfiles(config) {
	const profiles = /* @__PURE__ */ new Map();
	for (const [provider, source] of Object.entries(config.providers ?? {})) {
		if (!PROVIDER_PATTERN.test(provider)) throw new Error(`llm-claude: provider "${provider}" must match ${String(PROVIDER_PATTERN)}`);
		const seen = /* @__PURE__ */ new Set();
		const models = source.models.map((model) => resolveModel(provider, model, seen));
		if (models.length === 0) throw new Error(`llm-claude: provider "${provider}" must declare at least one model`);
		const apiKeyEnv = source.apiKeyEnv === void 0 ? void 0 : credentialRef(source.apiKeyEnv);
		profiles.set(provider, {
			provider,
			displayName: source.displayName === void 0 ? provider : nonEmpty(source.displayName, `provider "${provider}" displayName`),
			...apiKeyEnv === void 0 ? {} : { apiKeyEnv },
			...source.baseURL === void 0 ? {} : { baseURL: nonEmpty(source.baseURL, `provider "${provider}" baseURL`) },
			models,
			binary: nonEmpty(source.binary ?? "claude", `provider "${provider}" binary`),
			cwd: source.cwd === void 0 ? process.cwd() : nonEmpty(source.cwd, `provider "${provider}" cwd`),
			isolateUserConfig: source.isolateUserConfig ?? true,
			toolsMode: source.toolsMode ?? "none",
			allowedTools: (source.allowedTools ?? []).map((tool, index) => nonEmpty(tool, `provider "${provider}" allowedTools[${String(index)}]`)),
			disallowedTools: (source.disallowedTools ?? []).map((tool, index) => nonEmpty(tool, `provider "${provider}" disallowedTools[${String(index)}]`)),
			permissionMode: source.permissionMode,
			betas: (source.betas ?? []).map((beta, index) => nonEmpty(beta, `provider "${provider}" betas[${String(index)}]`)),
			includeReasoning: source.includeReasoning ?? true,
			streamIdleTimeoutMs: source.streamIdleTimeoutMs ?? 3e5,
			disposeGraceMs: source.disposeGraceMs ?? 3e3,
			retryPolicy: resolveRetryPolicy(source.retryPolicy, `llm-claude: provider "${provider}" retryPolicy`)
		});
	}
	return profiles;
}
/** Settings validator used by the live namespace. */
function assertServiceable(config) {
	resolveProfiles(config);
}
//#endregion
//#region lib/types/adapter.js
/** Claude Code CLI request projection and stream-json adapter. @module dsh-llm-claude/adapter */
function object(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? value : void 0;
}
function string(value) {
	return typeof value === "string" ? value : void 0;
}
function number(value) {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}
function renderBlock(block) {
	switch (block.type) {
		case "text": return block.text;
		case "reasoning": return;
		case "tool-call": return `[the outer harness called ${block.name} with ${block.arguments}]`;
		case "tool-result": return `[tool result${block.isError === true ? " failed" : ""}]\n${block.content.map((entry) => renderBlock(entry)).filter((entry) => entry !== void 0).join("\n")}`;
		case "image": return "[image omitted: this attachment could not be staged for this Claude provider]";
		default: return;
	}
}
function renderPrompt(options, messages) {
	const sections = ["You are running as a delegated coding agent inside another agent harness (dsh). Complete the current task with your own tools, then return the final answer."];
	if (options.system?.trim()) sections.push(`[system]\n${options.system.trim()}`);
	const history = [...messages];
	const task = history.at(-1)?.role === "user" ? history.pop() : void 0;
	const context = history.map((message) => {
		const text = message.content.map((block) => renderBlock(block)).filter((entry) => entry !== void 0).join("\n").trim();
		return text.length === 0 ? void 0 : `[${message.role}]\n${text}`;
	}).filter((entry) => entry !== void 0);
	if (context.length > 0) sections.push("[conversation context]", ...context);
	const taskText = task?.content.map((block) => renderBlock(block)).filter((entry) => entry !== void 0).join("\n").trim();
	sections.push("[current task]", taskText?.length ? taskText : "Continue the task established above.");
	return sections.join("\n\n");
}
function modelOf(profile, model) {
	const found = profile.models.find((candidate) => candidate.id === model);
	if (found === void 0) throw new LlmError(`llm-claude: provider "${profile.provider}" does not declare model "${model}"`, "INVALID_MODEL_INFO");
	return found;
}
function failure(message) {
	if (/not logged in|authentication|unauthorized|invalid api.?key|api.?key|credential/i.test(message)) return new LlmError(message, INVALID_CREDENTIAL_CODE);
	if (/429|rate.?limit|too many requests|concurrency/i.test(message)) return new LlmError(message, "RATE_LIMIT");
	if (/context.?length|context window|maximum context|token.?limit/i.test(message)) return new LlmError(message, CONTEXT_WINDOW_EXCEEDED_CODE);
	if (/timed? out|timeout/i.test(message)) return new LlmError(message, "TIMEOUT");
	return new LlmError(message, "SERVER");
}
function usageChunk(value) {
	const usage = object(value) ?? {};
	const input = number(usage.input_tokens);
	const cacheRead = number(usage.cache_read_input_tokens);
	return {
		type: "usage",
		usage: {
			inputTokens: Math.max(0, input - cacheRead),
			outputTokens: number(usage.output_tokens),
			...cacheRead === 0 ? {} : { cacheReadTokens: cacheRead },
			...number(usage.cache_creation_input_tokens) === 0 ? {} : { cacheWriteTokens: number(usage.cache_creation_input_tokens) }
		}
	};
}
function blockChunks(index, type, text) {
	return [
		{
			type: "block-start",
			index,
			blockType: type
		},
		type === "reasoning" ? {
			type: "reasoning-delta",
			index,
			text
		} : {
			type: "text-delta",
			index,
			text
		},
		{
			type: "block-end",
			index,
			block: {
				type,
				text
			}
		}
	];
}
/**
* The beta list one request carries: the configured entries, plus the 1M-context
* opt-in for every `claude`-prefixed model and for any row whose Models-page 1M
* switch is checked — unless the configuration already names the beta. Every
* other row carries only what was configured.
*/
function effectiveBetas(configured, modelId, forceContext1m) {
	if (!modelId.startsWith("claude") && !forceContext1m || configured.includes("context-1m-2025-08-07")) return configured;
	return [...configured, CONTEXT_1M_BETA];
}
function argv(profile, options, model) {
	const args = [
		profile.binary,
		"-p",
		"--output-format",
		"stream-json",
		"--verbose",
		"--no-session-persistence"
	];
	if (profile.isolateUserConfig) args.push("--setting-sources", "");
	args.push("--strict-mcp-config");
	switch (profile.toolsMode) {
		case "none":
			args.push("--tools", "");
			break;
		case "default": break;
	}
	if (profile.allowedTools.length > 0) args.push("--allowedTools", profile.allowedTools.join(","));
	if (profile.disallowedTools.length > 0) args.push("--disallowedTools", profile.disallowedTools.join(","));
	args.push("--model", options.model);
	if (options.reasoningEffort !== void 0) args.push("--effort", String(options.reasoningEffort));
	const betas = effectiveBetas(profile.betas, model.id, model.context1m);
	if (betas.length > 0) args.push("--betas", ...betas);
	if (profile.permissionMode !== void 0) args.push("--permission-mode", profile.permissionMode);
	return args;
}
function stderrTail(child) {
	return Promise.resolve(child.collected.stderr?.readFrom(0).text.trim().slice(-4096) ?? "");
}
function assistantContent(raw) {
	const block = object(raw);
	if (block === void 0) return void 0;
	const text = string(block.text);
	if (block.type === "text" && text !== void 0) return {
		kind: "text",
		text
	};
	const thinking = string(block.thinking);
	if (block.type === "thinking" && thinking !== void 0) return {
		kind: "thinking",
		text: thinking
	};
}
/** Adapter whose provider profiles are complete Claude Code CLI configurations owned by dsh. */
var ClaudeAdapter = class extends LlmAdapter {
	options;
	constructor(options) {
		super();
		this.options = options;
	}
	profile(provider) {
		const found = this.options.profiles().get(provider);
		if (found === void 0) throw new LlmError(`llm-claude: provider "${provider}" is not configured`, "NO_ADAPTER");
		return found;
	}
	providerInfo(provider) {
		return {
			id: provider,
			name: this.profile(provider).displayName
		};
	}
	providerRetryPolicy(provider) {
		return this.profile(provider).retryPolicy;
	}
	listModels(provider) {
		const profile = this.profile(provider);
		return Promise.resolve(profile.models.map((model) => ({
			provider,
			id: model.id,
			name: model.name,
			...model.description === void 0 ? {} : { description: model.description },
			inputModalities: ["text"]
		})));
	}
	resolveModel(provider, model) {
		const found = modelOf(this.profile(provider), model);
		return Promise.resolve({
			provider,
			id: model,
			name: found.name,
			...found.description === void 0 ? {} : { description: found.description },
			inputModalities: ["text"],
			...found.contextWindow === void 0 ? {} : { context: { contextWindow: found.contextWindow } },
			...found.maxTokens === void 0 ? {} : { defaultMaxTokens: found.maxTokens },
			...found.reasoningEfforts.length === 0 ? {} : { reasoning: {
				efforts: found.reasoningEfforts.map((id) => ({
					id: ReasoningEffortId(id),
					name: id
				})),
				defaultEffort: ReasoningEffortId(found.defaultReasoningEffort)
			} }
		});
	}
	async *stream(options) {
		const profile = this.profile(options.provider);
		const found = modelOf(profile, options.model);
		const ref = profile.apiKeyEnv;
		const credential = ref === void 0 ? void 0 : await this.options.ctx.credentials.resolve(ref);
		if (ref !== void 0 && credential === void 0) throw new LlmError(`llm-claude: credential ${String(ref)} is not configured for provider "${profile.provider}"`, "MISSING_CREDENTIAL");
		const idle = new AbortController();
		const signal = options.signal === void 0 ? idle.signal : AbortSignal.any([options.signal, idle.signal]);
		let timer;
		const arm = () => {
			clearTimeout(timer);
			timer = setTimeout(() => {
				idle.abort(new LlmError(`llm-claude: Claude emitted no stream-json event for ${String(profile.streamIdleTimeoutMs)} ms`, "TIMEOUT"));
			}, profile.streamIdleTimeoutMs);
			timer.unref();
		};
		try {
			const child = this.options.ctx.subprocess.spawn({
				argv: argv(profile, options, found),
				cwd: profile.cwd,
				stdio: {
					stdin: { data: renderPrompt(options, options.messages) },
					stdout: "pipe",
					stderr: { maxBytes: 4096 }
				},
				graceMs: profile.disposeGraceMs,
				signal,
				env: {
					...profile.baseURL === void 0 ? {} : { [CLAUDE_BASE_URL_ENV]: profile.baseURL },
					...credential === void 0 ? {} : { [CLAUDE_AUTH_TOKEN_ENV]: credential.value }
				}
			});
			const stdout = child.stdout;
			if (stdout === void 0) throw new LlmError("llm-claude: subprocess provider did not expose Claude stdout", "TRANSPORT");
			let outcome;
			let terminalFailure;
			let sessionId;
			let sawAnswer = false;
			let index = 0;
			arm();
			try {
				const lines = createInterface({
					input: stdout,
					crlfDelay: Infinity
				});
				for await (const line of lines) {
					arm();
					if (!line.startsWith("{")) continue;
					let event;
					try {
						event = object(JSON.parse(line)) ?? {};
					} catch {
						continue;
					}
					switch (event.type) {
						case "system":
							sessionId ??= string(event.session_id);
							break;
						case "assistant": {
							const message = object(event.message);
							if (message === void 0) break;
							const synthetic = event.is_api_error_message === true || message.model === "<synthetic>";
							const content = Array.isArray(message.content) ? message.content : [];
							if (synthetic) {
								const text = content.map((entry) => assistantContent(entry)).filter((entry) => entry?.kind === "text").map((entry) => entry.text).join("\n").trim();
								terminalFailure = text.length > 0 ? text : "Claude reported an API error";
								break;
							}
							for (const raw of content) {
								const entry = assistantContent(raw);
								if (entry === void 0) continue;
								if (entry.kind === "text") {
									if (entry.text.trim().length === 0) continue;
									sawAnswer = true;
									yield* blockChunks(index++, "text", entry.text);
								} else if (profile.includeReasoning && entry.text.trim().length > 0) yield* blockChunks(index++, "reasoning", entry.text);
							}
							break;
						}
						case "result":
							sessionId ??= string(event.session_id);
							if (event.is_error === true) {
								const text = string(event.result)?.trim();
								terminalFailure = text !== void 0 && text.length > 0 ? text : terminalFailure ?? "Claude reported a failed turn";
							} else {
								if (object(event.usage) !== void 0) yield usageChunk(event.usage);
								const subtype = string(event.subtype);
								if (subtype?.startsWith("error")) terminalFailure ??= `Claude ended the turn with result subtype "${subtype}"`;
							}
							break;
					}
				}
				outcome = await child.done;
			} catch (error) {
				if (idle.signal.aborted) throw idle.signal.reason;
				if (options.signal?.aborted === true) {
					yield {
						type: "finish",
						reason: {
							kind: "aborted",
							failure: {
								message: "the Claude request was aborted",
								code: "ABORTED"
							}
						}
					};
					return;
				}
				throw error;
			} finally {
				clearTimeout(timer);
			}
			if (options.signal?.aborted === true) {
				yield {
					type: "finish",
					reason: {
						kind: "aborted",
						failure: {
							message: "the Claude request was aborted",
							code: "ABORTED"
						}
					}
				};
				return;
			}
			if (terminalFailure !== void 0) throw failure(terminalFailure);
			if (outcome.exitCode !== 0) {
				const tail = await stderrTail(child);
				throw failure(tail.length > 0 ? tail : `Claude exited with code ${String(outcome.exitCode)} and signal ${String(outcome.signal)}`);
			}
			if (!sawAnswer) throw new LlmError("llm-claude: Claude completed without a final answer", EMPTY_RESPONSE_CODE);
			yield {
				type: "finish",
				reason: { kind: "stop" },
				replayState: { response: {
					kind: "claude-cli",
					version: 1,
					...sessionId === void 0 ? {} : { sessionId }
				} }
			};
		} finally {
			clearTimeout(timer);
		}
	}
};
//#endregion
//#region lib/types/discovery.js
/**
* Answering "which models can this provider serve?" for the configuration
* surface's "fetch available models" action.
*
* A Claude provider's `baseURL` is an Anthropic-compatible endpoint, so its
* model listing is read from `GET {baseURL}/v1/models` — the path the official
* endpoint and the OpenRouter-style gateways agree on when the base names the
* API root. The Claude CLI binary is the chat transport, not a discovery
* surface; the listing endpoint is what the configuration page is editing, so
* the wire is the source of truth here rather than the spawned process.
*
* This is not a catalog refresh. Nothing here is stored: the request carries
* a draft the user is still editing, and the reply is candidate metadata the
* surface offers for adoption. `settings.yaml` remains the only thing that
* decides what a route serves.
*
* @module @deepseek-ai/dsh-llm-claude/discovery
*/
/**
* Endpoint replies larger than this are refused. The endpoint is whatever URL
* the user typed, so the ceiling holds on the bytes actually read rather than
* on the length the server claims — the same two-stage shape `dsh-web-fetch`
* uses for its own caller-supplied URLs, except that a truncated model listing
* is not parseable, so overflow rejects instead of truncating.
*/
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
/** The listing request pins one Anthropic API version. */
const ANTHROPIC_VERSION = "2023-06-01";
/** A positive integer field of a listing entry, or `undefined` when absent or unusable. */
function capacity(...candidates) {
	for (const candidate of candidates) if (typeof candidate === "number" && Number.isInteger(candidate) && candidate > 0) return candidate;
}
/** A non-empty string field of a listing entry, or `undefined`. */
function label(...candidates) {
	for (const candidate of candidates) if (typeof candidate === "string" && candidate.length > 0) return candidate;
}
/**
* Join the endpoint base with the listing path. The base is treated as a
* prefix rather than a URL to resolve against, so a deployment path such as
* `https://gateway.example/anthropic` keeps its segments instead of losing
* them to `URL` resolution; a base that already ends in `/v1` names the
* versioned root and takes only `/models`.
*/
function listingUrl(baseURL) {
	const base = baseURL.replace(/\/+$/, "");
	return base.endsWith("/v1") ? `${base}/models` : `${base}/v1/models`;
}
/**
* Read a reply body, refusing one that outgrows the ceiling. A declared length
* is checked first so an honest server is turned away without transferring
* anything; the accumulated total is what actually enforces the bound, because
* a server that under-declares (or streams) tells us nothing up front.
*/
async function readBounded(response, url) {
	const oversized = () => new LlmError(`${url} answered with more than ${MAX_RESPONSE_BYTES} bytes`, "DISCOVERY_FAILED");
	const declared = Number(response.headers.get("content-length") ?? NaN);
	if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
		await response.body?.cancel();
		throw oversized();
	}
	/* v8 ignore next -- fetch always exposes a body stream on a 2xx Response; the null guard is defensive. */
	if (response.body === null) return "";
	const reader = response.body.getReader();
	const chunks = [];
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			total += value.byteLength;
			if (total > MAX_RESPONSE_BYTES) throw oversized();
			chunks.push(value);
		}
	} finally {
		/* v8 ignore next 4 -- cancel() after a completed or abandoned read settles without rejecting; unobserved best-effort cleanup. */
		await reader.cancel().catch(() => {});
	}
	const body = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		body.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return new TextDecoder().decode(body);
}
/**
* Read one Anthropic-compatible listing reply. Entries without a usable id are
* skipped rather than failing the whole interrogation: a single malformed row
* should not deny the user the rest of a working endpoint's catalog.
*/
function readListing(body) {
	const data = body?.data;
	if (!Array.isArray(data)) throw new LlmError("the endpoint's model listing has no \"data\" array; enter this provider's models by hand", "DISCOVERY_FAILED");
	const models = [];
	for (const raw of data) {
		const entry = raw;
		const id = label(entry?.id);
		if (id === void 0) continue;
		const name = label(entry?.name, entry?.display_name);
		const contextWindow = capacity(entry?.context_window, entry?.context_length);
		const maxTokens = capacity(entry?.max_output_tokens, entry?.max_tokens);
		models.push({
			id,
			...name === void 0 ? {} : { name },
			...contextWindow === void 0 ? {} : { contextWindow },
			...maxTokens === void 0 ? {} : { maxTokens }
		});
	}
	return models;
}
/**
* Accept one probe key, or refuse it before the header is built. Without this
* the `fetch` below would throw a ByteString `TypeError` that this function's
* catch reports as `could not reach <url>` — blaming the network for a local,
* deterministic fault.
*/
function usableProbeKey(raw) {
	const checked = normalizeApiKey(raw);
	if (checked.ok) return checked.value;
	throw new LlmError(checked.reason === "empty" ? "this provider's API key is blank; enter it on the Models page, or clear it to probe unauthenticated" : "this provider's API key contains characters no HTTP header can carry; paste the raw key only", INVALID_CREDENTIAL_CODE);
}
/** Headers one Anthropic-compatible listing request carries. */
function probeHeaders(apiKey) {
	return {
		accept: "application/json",
		"anthropic-version": ANTHROPIC_VERSION,
		...apiKey === void 0 ? {} : {
			"x-api-key": apiKey,
			authorization: `Bearer ${apiKey}`
		},
		...attributionHeaders()
	};
}
/**
* Interrogate one draft Claude provider endpoint for the models it advertises.
* @param request - the endpoint and one-shot credential to use.
* @param storedApiKey - the credential the named route already stored, asked
*   for only when the draft carries none and only on the path that reaches the
*   network. A configuration surface never holds a stored secret — it edits a
*   redacted descriptor — so without this an already-configured route would be
*   interrogated unauthenticated and answer 401.
* @returns the advertised models in endpoint order.
* @throws LlmError when the endpoint refuses or fails the request, or the
*   reply is not a model listing.
*/
async function discoverModels(request, storedApiKey) {
	if (request.baseURL === void 0 || request.baseURL.length === 0) throw new LlmError("a Claude provider's models can only come from its endpoint; set a baseURL, or enter the provider's models by hand", "DISCOVERY_FAILED");
	const url = listingUrl(request.baseURL);
	const supplied = request.apiKey ?? await storedApiKey?.();
	const apiKey = supplied === void 0 ? void 0 : usableProbeKey(supplied);
	let response;
	try {
		response = await fetch(url, {
			method: "GET",
			headers: probeHeaders(apiKey),
			...request.signal === void 0 ? {} : { signal: request.signal }
		});
	} catch (error) {
		if (request.signal?.aborted) throw new LlmError("model discovery aborted by caller", "ABORTED", { cause: error });
		throw new LlmError(`could not reach ${url}`, "DISCOVERY_FAILED", { cause: error });
	}
	if (!response.ok) throw new LlmError(`${url} answered ${response.status}${response.status === 401 || response.status === 403 ? "; check the API key" : ""}`, "DISCOVERY_FAILED");
	let text;
	try {
		text = await readBounded(response, url);
	} catch (error) {
		if (request.signal?.aborted) throw new LlmError("model discovery aborted by caller", "ABORTED", { cause: error });
		throw error;
	}
	let body;
	try {
		body = JSON.parse(text);
	} catch (error) {
		throw new LlmError(`${url} did not answer with JSON`, "DISCOVERY_FAILED", { cause: error });
	}
	return readListing(body);
}
//#endregion
//#region lib/types/index.js
/** Configurable Claude Code CLI provider plugin. @module @deepseek-ai/dsh-llm-claude */
const name = "llm-claude";
const inject = [
	"llm",
	"subprocess",
	"credentials"
];
const SETTINGS_NAMESPACE = settingsNamespace("llm-claude");
function registrationFacts(profiles) {
	return [...profiles].map(([provider, profile]) => ({
		provider,
		displayName: profile.displayName,
		retryPolicy: profile.retryPolicy
	})).sort((left, right) => left.provider.localeCompare(right.provider));
}
function directoryEntries(profiles) {
	const entries = /* @__PURE__ */ new Map();
	entries.set(DEFAULT_CLAUDE_PROVIDER, {
		provider: DEFAULT_CLAUDE_PROVIDER,
		displayName: "Claude Code",
		settingsNs: SETTINGS_NAMESPACE,
		settingsPath: ["providers", DEFAULT_CLAUDE_PROVIDER],
		declared: false
	});
	for (const [provider, profile] of profiles) entries.set(provider, {
		provider,
		displayName: profile.displayName,
		settingsNs: SETTINGS_NAMESPACE,
		settingsPath: ["providers", provider],
		declared: provider !== DEFAULT_CLAUDE_PROVIDER
	});
	return [...entries.values()];
}
/** Register the dormant configurable route and every configured Claude adapter route. */
function apply(ctx, config) {
	let current = () => config;
	let lastRaw;
	let memoized;
	const profiles = () => {
		const raw = current();
		if (raw === lastRaw && memoized !== void 0) return memoized;
		const next = resolveProfiles(raw);
		lastRaw = raw;
		memoized = next;
		return next;
	};
	profiles();
	const adapter = new ClaudeAdapter({
		ctx,
		profiles
	});
	const directory = ctx.llm.registerConfigurableProviders(directoryEntries(profiles()));
	let directoryFacts = directoryEntries(profiles());
	let registration;
	let registeredFacts;
	const ensureRegistration = () => {
		const facts = registrationFacts(profiles());
		if (deepEqualJson(facts, registeredFacts)) return;
		const routes = [...profiles().keys()];
		if (registration === void 0) {
			if (routes.length > 0) registration = ctx.llm.registerAdapter(routes, adapter);
		} else registration.replace(routes);
		registeredFacts = facts;
	};
	const ensureDirectory = () => {
		const entries = directoryEntries(profiles());
		if (deepEqualJson(entries, directoryFacts)) return;
		directory.replace(entries);
		directoryFacts = entries;
	};
	ensureRegistration();
	const storedApiKey = async (provider) => {
		if (provider === void 0) return void 0;
		const profile = profiles().get(provider);
		if (profile === void 0) return void 0;
		const ref = profile.apiKeyEnv;
		if (ref === void 0) return void 0;
		const credentials = ctx.get("credentials");
		if (credentials === void 0) return void 0;
		return (await credentials.resolve(ref))?.value;
	};
	ctx.llm.registerModelDiscovery(SETTINGS_NAMESPACE, (request) => discoverModels(request, () => storedApiKey(request.provider)));
	installSettingsSection(ctx, SETTINGS_NAMESPACE, Config, config, {
		validate: assertServiceable,
		setSource: (source) => {
			current = source;
		},
		onChange: () => {
			try {
				ensureRegistration();
			} catch (error) {
				ctx.logger.error("llm-claude: keeping the previous adapter routes after a refused settings update");
				ctx.logger.error(error);
			}
			try {
				ensureDirectory();
			} catch (error) {
				ctx.logger.error("llm-claude: keeping the previous configurable-provider directory after a refused settings update");
				ctx.logger.error(error);
			}
		}
	});
}
//#endregion
export { ClaudeAdapter, Config, DEFAULT_CLAUDE_PROVIDER, SETTINGS_NAMESPACE, apply, inject, name };
