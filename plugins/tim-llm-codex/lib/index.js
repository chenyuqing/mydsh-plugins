import { deepEqualJson, installSettingsSection, settingsNamespace } from "@deepseek-ai/dsh-settings";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { CONTEXT_WINDOW_EXCEEDED_CODE, EMPTY_RESPONSE_CODE, INVALID_CREDENTIAL_CODE, LlmAdapter, LlmError, ReasoningEffortId, RetryPolicySchema, attributionHeaders, normalizeApiKey, offloadRequestImages, resolveRetryPolicy } from "@deepseek-ai/dsh-llm";
import z from "@deepseek-ai/schemastery";
import { credentialRef } from "@deepseek-ai/dsh-credentials";
import { MAX_TIMER_DELAY_MS } from "@deepseek-ai/dsh-timeout";
//#region lib/types/config.js
/** Codex CLI provider profiles and their load-time validation. @module dsh-llm-codex/config */
/** Provider route offered before the user creates any Codex profile. */
const DEFAULT_CODEX_PROVIDER = "codex";
/** Environment key injected only into the spawned Codex process. */
const CODEX_API_KEY_ENV = "DSH_CODEX_PROVIDER_API_KEY";
/** Default interval without a Codex JSONL event before the request fails. */
const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 3e5;
/** Default process-tree termination grace. */
const DEFAULT_DISPOSE_GRACE_MS = 3e3;
/** Provider ids are also TOML dotted-key segments and credential-name stems. */
const PROVIDER_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
/**
* The reasoning-effort ladder Codex CLI accepts, coarsest to finest. Sourced
* from the OpenAI Responses API's `reasoning_effort`: `none → low → medium →
* high → xhigh → max`. A model that does not disclose its own efforts is given
* the whole ladder so the model picker can offer every level rather than none,
* matching what the Codex backend honours; a model whose backend rejects a
* level surfaces that refusal at dispatch, not at configuration.
*/
const DEFAULT_REASONING_EFFORTS = [
	"none",
	"low",
	"medium",
	"high",
	"xhigh",
	"max"
];
/**
* The level a model falls back to when a request names none. `high` is a sound
* default for reasoning models: low enough to stay responsive, high enough to
* reason before answering rather than answer before reasoning.
*/
const DEFAULT_REASONING_EFFORT = "high";
/**
* Request modalities every Codex model declares unless its entry narrows them.
* The Codex CLI transport carries images by construction — `codex exec -i`
* attaches files to the initial prompt — so image input is the default, and a
* gateway whose backing model refuses vision opts out per model with
* `input: [text]`.
*/
const DEFAULT_CODEX_INPUT = ["text", "image"];
/**
* The window one spawned request declares through `-c model_context_window`
* when a model opts into the larger context — the value the Models page's
* per-model 1M switch writes.
*/
const CONTEXT_1M_WINDOW = 1e6;
/**
* Default request-level bound on the accumulated base64 image payload one
* Codex turn carries. Every admitted image rides every later request of its
* session, and Codex forwards what it is given to the backing endpoint, so the
* shared oldest-first offload policy trims history past this bound instead of
* letting one image-heavy session make every turn slower and easier to refuse.
*/
const DEFAULT_MAX_REQUEST_IMAGE_BYTES = 20 * 1024 * 1024;
const modelSchema = z.object({
	id: z.string().required(),
	name: z.string(),
	description: z.string(),
	contextWindow: z.number().step(1).min(1),
	maxTokens: z.number().step(1).min(1),
	context1m: z.boolean(),
	input: z.array(z.union(["text", "image"])).default([...DEFAULT_CODEX_INPUT]),
	reasoningEfforts: z.array(z.string()).default([...DEFAULT_REASONING_EFFORTS]),
	defaultReasoningEffort: z.string().default(DEFAULT_REASONING_EFFORT)
});
const providerSchema = z.object({
	displayName: z.string(),
	apiKeyEnv: z.string().role("credential-ref"),
	baseURL: z.string().required(),
	wireApi: z.const("responses").default("responses"),
	webSearch: z.boolean().default(false),
	multiAgent: z.boolean().default(false),
	models: z.array(modelSchema).required(),
	binary: z.string().default("codex"),
	cwd: z.string(),
	approval: z.union([
		"approve-for-me",
		"sandbox",
		"full-access",
		"none"
	]).default("approve-for-me"),
	sandbox: z.union([
		"read-only",
		"workspace-write",
		"danger-full-access"
	]).default("workspace-write"),
	ignoreUserConfig: z.boolean().default(true),
	ephemeral: z.boolean().default(true),
	skipGitRepoCheck: z.boolean().default(true),
	includeReasoning: z.boolean().default(true),
	streamIdleTimeoutMs: z.number().min(Number.MIN_VALUE).max(MAX_TIMER_DELAY_MS).default(DEFAULT_STREAM_IDLE_TIMEOUT_MS),
	disposeGraceMs: z.number().min(Number.MIN_VALUE).max(MAX_TIMER_DELAY_MS).default(DEFAULT_DISPOSE_GRACE_MS),
	maxRequestImageBytes: z.number().step(1).min(1).default(DEFAULT_MAX_REQUEST_IMAGE_BYTES),
	retryPolicy: RetryPolicySchema
});
const Config = z.object({ providers: z.dict(providerSchema).default({}) });
function nonEmpty(value, label) {
	const trimmed = value.trim();
	if (trimmed.length === 0) throw new Error(`llm-codex: ${label} must be non-empty`);
	return trimmed;
}
function resolveModel(provider, source, seen) {
	const id = nonEmpty(source.id, `provider "${provider}" model id`);
	if (seen.has(id)) throw new Error(`llm-codex: provider "${provider}" declares model "${id}" more than once`);
	seen.add(id);
	const efforts = (source.reasoningEfforts ?? DEFAULT_REASONING_EFFORTS).map((effort, index) => nonEmpty(effort, `provider "${provider}" model "${id}" reasoningEfforts[${String(index)}]`));
	if (new Set(efforts).size !== efforts.length) throw new Error(`llm-codex: provider "${provider}" model "${id}" has duplicate reasoning efforts`);
	const defaultEffort = source.defaultReasoningEffort ?? "high";
	if (!efforts.includes(defaultEffort)) throw new Error(`llm-codex: provider "${provider}" model "${id}" defaultReasoningEffort "${defaultEffort}" is not listed in reasoningEfforts`);
	if (source.input !== void 0 && source.input.length === 0) throw new Error(`llm-codex: provider "${provider}" model "${id}" declares an empty input modality list; omit input for the [text, image] default or name at least one modality`);
	return {
		id,
		name: source.name === void 0 ? id : nonEmpty(source.name, `provider "${provider}" model "${id}" name`),
		...source.description === void 0 ? {} : { description: source.description },
		...source.contextWindow === void 0 ? {} : { contextWindow: source.contextWindow },
		...source.maxTokens === void 0 ? {} : { maxTokens: source.maxTokens },
		inputModalities: source.input ?? DEFAULT_CODEX_INPUT,
		context1m: source.context1m === true,
		reasoningEfforts: efforts,
		defaultReasoningEffort: defaultEffort
	};
}
/** Resolve all provider profiles; invalid settings fail before registration or dispatch. */
function resolveProfiles(config) {
	const profiles = /* @__PURE__ */ new Map();
	for (const [provider, source] of Object.entries(config.providers ?? {})) {
		if (!PROVIDER_PATTERN.test(provider)) throw new Error(`llm-codex: provider "${provider}" must match ${String(PROVIDER_PATTERN)}`);
		const seen = /* @__PURE__ */ new Set();
		const models = source.models.map((model) => resolveModel(provider, model, seen));
		if (models.length === 0) throw new Error(`llm-codex: provider "${provider}" must declare at least one model`);
		const apiKeyEnv = source.apiKeyEnv === void 0 ? void 0 : credentialRef(source.apiKeyEnv);
		profiles.set(provider, {
			provider,
			displayName: source.displayName === void 0 ? provider : nonEmpty(source.displayName, `provider "${provider}" displayName`),
			...apiKeyEnv === void 0 ? {} : { apiKeyEnv },
			baseURL: nonEmpty(source.baseURL, `provider "${provider}" baseURL`),
			wireApi: source.wireApi ?? "responses",
			webSearch: source.webSearch ?? false,
			multiAgent: source.multiAgent ?? false,
			models,
			binary: nonEmpty(source.binary ?? "codex", `provider "${provider}" binary`),
			cwd: source.cwd === void 0 ? process.cwd() : nonEmpty(source.cwd, `provider "${provider}" cwd`),
			approval: source.approval ?? "approve-for-me",
			sandbox: source.sandbox ?? "workspace-write",
			ignoreUserConfig: source.ignoreUserConfig ?? true,
			ephemeral: source.ephemeral ?? true,
			skipGitRepoCheck: source.skipGitRepoCheck ?? true,
			includeReasoning: source.includeReasoning ?? true,
			streamIdleTimeoutMs: source.streamIdleTimeoutMs ?? 3e5,
			disposeGraceMs: source.disposeGraceMs ?? 3e3,
			maxRequestImageBytes: source.maxRequestImageBytes ?? 20971520,
			retryPolicy: resolveRetryPolicy(source.retryPolicy, `llm-codex: provider "${provider}" retryPolicy`)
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
/** Codex CLI request projection and JSONL stream adapter. @module dsh-llm-codex/adapter */
/** File extension Codex CLI expects for one stored image media type. */
const IMAGE_EXTENSIONS = {
	"image/png": ".png",
	"image/jpeg": ".jpg",
	"image/webp": ".webp",
	"image/gif": ".gif"
};
function object(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? value : void 0;
}
function string(value) {
	return typeof value === "string" ? value : void 0;
}
function number(value) {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}
function tomlString(value) {
	return JSON.stringify(value);
}
function configArg(key, value) {
	return `${key}=${typeof value === "boolean" || typeof value === "number" ? String(value) : tomlString(value)}`;
}
function renderBlock(block, images) {
	switch (block.type) {
		case "text": return block.text;
		case "reasoning": return;
		case "tool-call": return `[the outer harness called ${block.name} with ${block.arguments}]`;
		case "tool-result": return `[tool result${block.isError === true ? " failed" : ""}]\n${block.content.map((entry) => renderBlock(entry, images)).filter((entry) => entry !== void 0).join("\n")}`;
		case "image": {
			const ordinal = images?.get(block.attachment.attachmentId);
			return ordinal === void 0 ? "[image omitted: this attachment could not be staged for this Codex provider]" : `[attached image ${String(ordinal)}]`;
		}
		default: return;
	}
}
function renderPrompt(options, messages, images) {
	const sections = ["You are running as a delegated coding agent inside another agent harness (dsh). Complete the current task with your own tools, then return the final answer."];
	if (options.system?.trim()) sections.push(`[system]\n${options.system.trim()}`);
	const history = [...messages];
	const task = history.at(-1)?.role === "user" ? history.pop() : void 0;
	const context = history.map((message) => {
		const text = message.content.map((block) => renderBlock(block, images)).filter((entry) => entry !== void 0).join("\n").trim();
		return text.length === 0 ? void 0 : `[${message.role}]\n${text}`;
	}).filter((entry) => entry !== void 0);
	if (context.length > 0) sections.push("[conversation context]", ...context);
	const taskText = task?.content.map((block) => renderBlock(block, images)).filter((entry) => entry !== void 0).join("\n").trim();
	sections.push("[current task]", taskText?.length ? taskText : "Continue the task established above.");
	return sections.join("\n\n");
}
/** Collect every image reference in request and nested-block order. */
function collectImageRefs(messages) {
	const refs = [];
	const walk = (blocks) => {
		for (const block of blocks) if (block.type === "image") refs.push(block.attachment);
		else if (block.type === "tool-result") walk(block.content);
	};
	for (const message of messages) walk(message.content);
	return refs;
}
/**
* Stage every unique image into one private temp directory for `codex exec -i`.
* Codex attaches files to the initial prompt by path, so durable attachment
* bytes are materialized once per request and the directory is removed when
* the turn ends. Occurrence ordinals mark where each image sat in the prompt.
*/
async function stageImages(attachments, refs, signal) {
	const dir = await mkdtemp(join(tmpdir(), "dsh-codex-images-"));
	try {
		const files = [];
		const ordinals = /* @__PURE__ */ new Map();
		let next = 0;
		for (const ref of refs) {
			if (ordinals.has(ref.attachmentId)) continue;
			next += 1;
			ordinals.set(ref.attachmentId, next);
			const stored = await attachments.readImage(ref, signal);
			const file = join(dir, `image-${String(next)}${IMAGE_EXTENSIONS[stored.ref.mediaType]}`);
			await writeFile(file, stored.data);
			files.push(file);
		}
		return {
			dir,
			files,
			ordinals
		};
	} catch (error) {
		await rm(dir, {
			recursive: true,
			force: true
		});
		if (error instanceof LlmError) throw error;
		const detail = error instanceof Error ? error.message : String(error);
		throw new LlmError(`llm-codex: failed to stage ${String(refs.length)} attached image(s) for Codex: ${detail}`, "SERVER");
	}
}
function modelOf(profile, model) {
	const found = profile.models.find((candidate) => candidate.id === model);
	if (found === void 0) throw new LlmError(`llm-codex: provider "${profile.provider}" does not declare model "${model}"`, "INVALID_MODEL_INFO");
	return found;
}
function failure(message) {
	if (/429|rate.?limit|too many requests|concurrency/i.test(message)) return new LlmError(message, "RATE_LIMIT");
	if (/context.?length|context window|maximum context|token.?limit/i.test(message)) return new LlmError(message, CONTEXT_WINDOW_EXCEEDED_CODE);
	if (/auth|login|unauthorized|credential|api.?key/i.test(message)) return new LlmError(message, INVALID_CREDENTIAL_CODE);
	if (/timed? out|timeout/i.test(message)) return new LlmError(message, "TIMEOUT");
	return new LlmError(message, "SERVER");
}
function usageChunk(value) {
	const usage = object(value) ?? {};
	const input = number(usage.input_tokens);
	const cacheRead = number(usage.cached_input_tokens);
	return {
		type: "usage",
		usage: {
			inputTokens: Math.max(0, input - cacheRead),
			outputTokens: number(usage.output_tokens),
			...cacheRead === 0 ? {} : { cacheReadTokens: cacheRead },
			...number(usage.cache_write_input_tokens) === 0 ? {} : { cacheWriteTokens: number(usage.cache_write_input_tokens) },
			...number(usage.reasoning_output_tokens) === 0 ? {} : { reasoningTokens: number(usage.reasoning_output_tokens) }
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
function argv(profile, options, images) {
	const providerKey = `model_providers.${profile.provider}`;
	const args = [
		profile.binary,
		"exec",
		"--json"
	];
	if (profile.ignoreUserConfig) args.push("--ignore-user-config");
	if (profile.ephemeral) args.push("--ephemeral");
	if (profile.skipGitRepoCheck) args.push("--skip-git-repo-check");
	switch (profile.approval) {
		case "approve-for-me":
			args.push("--approve-for-me");
			break;
		case "sandbox":
			args.push("--sandbox", profile.sandbox);
			break;
		case "full-access":
			args.push("--dangerously-bypass-approvals-and-sandbox");
			break;
		case "none": break;
	}
	args.push("--model", options.model, "--config", configArg("model_provider", profile.provider), "--config", configArg(`${providerKey}.name`, profile.displayName), "--config", configArg(`${providerKey}.base_url`, profile.baseURL), "--config", configArg(`${providerKey}.env_key`, CODEX_API_KEY_ENV), "--config", configArg(`${providerKey}.wire_api`, profile.wireApi), "--config", configArg(`${providerKey}.requires_openai_auth`, false));
	if (!profile.multiAgent) args.push("--config", configArg("features.multi_agent", false));
	if (!profile.webSearch) args.push("--config", configArg("web_search", "disabled"));
	if (options.reasoningEffort !== void 0) args.push("--config", configArg("model_reasoning_effort", String(options.reasoningEffort)));
	if (modelOf(profile, options.model).context1m) args.push("--config", configArg("model_context_window", CONTEXT_1M_WINDOW));
	for (const image of images) args.push("--image", image);
	args.push("-");
	return args;
}
function stderrTail(child) {
	return Promise.resolve(child.collected.stderr?.readFrom(0).text.trim().slice(-4096) ?? "");
}
/** Adapter whose provider profiles are complete Codex CLI configurations owned by dsh. */
var CodexAdapter = class extends LlmAdapter {
	options;
	constructor(options) {
		super();
		this.options = options;
	}
	profile(provider) {
		const found = this.options.profiles().get(provider);
		if (found === void 0) throw new LlmError(`llm-codex: provider "${provider}" is not configured`, "NO_ADAPTER");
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
			inputModalities: model.inputModalities
		})));
	}
	resolveModel(provider, model) {
		const found = modelOf(this.profile(provider), model);
		return Promise.resolve({
			provider,
			id: model,
			name: found.name,
			...found.description === void 0 ? {} : { description: found.description },
			inputModalities: found.inputModalities,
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
		modelOf(profile, options.model);
		const ref = profile.apiKeyEnv;
		const credential = ref === void 0 ? void 0 : await this.options.ctx.credentials.resolve(ref);
		if (ref !== void 0 && credential === void 0) throw new LlmError(`llm-codex: credential ${String(ref)} is not configured for provider "${profile.provider}"`, "MISSING_CREDENTIAL");
		const messages = offloadRequestImages(options.messages, profile.maxRequestImageBytes);
		const refs = collectImageRefs(messages);
		let staged;
		if (refs.length > 0) {
			const attachments = this.options.resolveAttachments?.();
			if (attachments === void 0) throw new LlmError("llm-codex: image input requires the durable attachment service", "UNSUPPORTED_CONTENT");
			staged = await stageImages(attachments, refs, options.signal);
		}
		const idle = new AbortController();
		const signal = options.signal === void 0 ? idle.signal : AbortSignal.any([options.signal, idle.signal]);
		let timer;
		const arm = () => {
			clearTimeout(timer);
			timer = setTimeout(() => {
				idle.abort(new LlmError(`llm-codex: Codex emitted no JSONL event for ${String(profile.streamIdleTimeoutMs)} ms`, "TIMEOUT"));
			}, profile.streamIdleTimeoutMs);
			timer.unref();
		};
		try {
			const child = this.options.ctx.subprocess.spawn({
				argv: argv(profile, options, staged?.files ?? []),
				cwd: profile.cwd,
				stdio: {
					stdin: { data: renderPrompt(options, messages, staged?.ordinals ?? /* @__PURE__ */ new Map()) },
					stdout: "pipe",
					stderr: { maxBytes: 4096 }
				},
				graceMs: profile.disposeGraceMs,
				signal,
				env: credential === void 0 ? {} : { [CODEX_API_KEY_ENV]: credential.value }
			});
			const stdout = child.stdout;
			if (stdout === void 0) throw new LlmError("llm-codex: subprocess provider did not expose Codex stdout", "TRANSPORT");
			let outcome;
			let terminalFailure;
			let threadId;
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
						case "thread.started":
							threadId = string(event.thread_id);
							break;
						case "item.completed": {
							const item = object(event.item);
							const text = string(item?.text)?.trim();
							if (text === void 0 || text.length === 0) break;
							if (item?.type === "agent_message") {
								sawAnswer = true;
								yield* blockChunks(index++, "text", text);
							} else if (item?.type === "reasoning" && profile.includeReasoning) yield* blockChunks(index++, "reasoning", text);
							break;
						}
						case "turn.completed":
							yield usageChunk(event.usage);
							break;
						case "turn.failed":
							terminalFailure = string(object(event.error)?.message) ?? "Codex reported a failed turn";
							break;
						case "error":
							terminalFailure = string(event.message) ?? terminalFailure;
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
								message: "the Codex request was aborted",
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
							message: "the Codex request was aborted",
							code: "ABORTED"
						}
					}
				};
				return;
			}
			if (terminalFailure !== void 0) throw failure(terminalFailure);
			if (outcome.exitCode !== 0) {
				const tail = await stderrTail(child);
				throw failure(tail.length > 0 ? tail : `Codex exited with code ${String(outcome.exitCode)} and signal ${String(outcome.signal)}`);
			}
			if (!sawAnswer) throw new LlmError("llm-codex: Codex completed without a final answer", EMPTY_RESPONSE_CODE);
			yield {
				type: "finish",
				reason: { kind: "stop" },
				replayState: { response: {
					kind: "codex-cli",
					version: 1,
					...threadId === void 0 ? {} : { threadId }
				} }
			};
		} finally {
			if (staged !== void 0) await rm(staged.dir, {
				recursive: true,
				force: true
			});
		}
	}
};
//#endregion
//#region lib/types/discovery.js
/**
* Answering "which models can this provider serve?" for the configuration
* surface's "fetch available models" action.
*
* A Codex CLI provider's `baseURL` is an OpenAI-compatible endpoint, so its
* model listing is read from `GET {baseURL}/models` — the same shape a
* gateway, a self-hosted server, and the official endpoints all agree on.
* The Codex CLI binary is the chat transport, not a discovery surface; the
* listing endpoint is what the configuration page is editing, so the wire is
* the source of truth here rather than the spawned process.
*
* This is not a catalog refresh. Nothing here is stored: the request carries
* a draft the user is still editing, and the reply is candidate metadata the
* surface offers for adoption. `settings.yaml` remains the only thing that
* decides what a route serves.
*
* @module @deepseek-ai/dsh-llm-codex/discovery
*/
/**
* Endpoint replies larger than this are refused. The endpoint is whatever URL
* the user typed, so the ceiling holds on the bytes actually read rather than
* on the length the server claims — the same two-stage shape `dsh-web-fetch`
* uses for its own caller-supplied URLs, except that a truncated model listing
* is not parseable, so overflow rejects instead of truncating.
*/
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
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
* `https://gateway.example/openai/v1` keeps its segments instead of losing
* them to `URL` resolution.
*/
function listingUrl(baseURL) {
	return `${baseURL.replace(/\/+$/, "")}/models`;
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
* Read one OpenAI-compatible listing reply. Entries without a usable id are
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
* @param raw - the key typed into the form or read from storage.
* @returns the trimmed, usable key.
*/
function usableProbeKey(raw) {
	const checked = normalizeApiKey(raw);
	if (checked.ok) return checked.value;
	throw new LlmError(checked.reason === "empty" ? "this provider's API key is blank; enter it on the Models page, or clear it to probe unauthenticated" : "this provider's API key contains characters no HTTP header can carry; paste the raw key only", INVALID_CREDENTIAL_CODE);
}
/**
* Interrogate one draft Codex provider endpoint for the models it advertises.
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
	if (request.baseURL === void 0 || request.baseURL.length === 0) throw new LlmError("a Codex provider's models can only come from its endpoint; set a baseURL, or enter the provider's models by hand", "DISCOVERY_FAILED");
	const url = listingUrl(request.baseURL);
	const supplied = request.apiKey ?? await storedApiKey?.();
	const apiKey = supplied === void 0 ? void 0 : usableProbeKey(supplied);
	let response;
	try {
		response = await fetch(url, {
			method: "GET",
			headers: {
				accept: "application/json",
				...apiKey === void 0 ? {} : { authorization: `Bearer ${apiKey}` },
				...attributionHeaders()
			},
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
/** Configurable Codex CLI provider plugin. @module @deepseek-ai/dsh-llm-codex */
const name = "llm-codex";
const inject = [
	"llm",
	"subprocess",
	"credentials"
];
const SETTINGS_NAMESPACE = settingsNamespace("llm-codex");
function registrationFacts(profiles) {
	return [...profiles].map(([provider, profile]) => ({
		provider,
		displayName: profile.displayName,
		retryPolicy: profile.retryPolicy
	})).sort((left, right) => left.provider.localeCompare(right.provider));
}
function directoryEntries(profiles) {
	const entries = /* @__PURE__ */ new Map();
	entries.set(DEFAULT_CODEX_PROVIDER, {
		provider: DEFAULT_CODEX_PROVIDER,
		displayName: "Codex CLI",
		settingsNs: SETTINGS_NAMESPACE,
		settingsPath: ["providers", DEFAULT_CODEX_PROVIDER],
		declared: false
	});
	for (const [provider, profile] of profiles) entries.set(provider, {
		provider,
		displayName: profile.displayName,
		settingsNs: SETTINGS_NAMESPACE,
		settingsPath: ["providers", provider],
		declared: provider !== DEFAULT_CODEX_PROVIDER
	});
	return [...entries.values()];
}
/** Register the dormant configurable route and every configured Codex adapter route. */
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
	const adapter = new CodexAdapter({
		ctx,
		profiles,
		resolveAttachments: () => ctx.get("attachments")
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
				ctx.logger.error("llm-codex: keeping the previous adapter routes after a refused settings update");
				ctx.logger.error(error);
			}
			try {
				ensureDirectory();
			} catch (error) {
				ctx.logger.error("llm-codex: keeping the previous configurable-provider directory after a refused settings update");
				ctx.logger.error(error);
			}
		}
	});
}
//#endregion
export { CodexAdapter, Config, DEFAULT_CODEX_PROVIDER, SETTINGS_NAMESPACE, apply, inject, name };
