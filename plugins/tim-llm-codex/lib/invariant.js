//#region lib/types/invariant.js
/** Package-owned invariant companion for @deepseek-ai/dsh-llm-codex. @module @deepseek-ai/dsh-llm-codex/invariant */
const PACKAGE_NAME = "tim-llm-codex";
const name = "tim-llm-codex-invariant";
const inject = ["invariants"];
const install = () => {};
const apply = (ctx) => Promise.resolve(ctx.invariants.register(PACKAGE_NAME, install));
//#endregion
export { apply, inject, name };
