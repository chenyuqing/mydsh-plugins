//#region lib/types/invariant.js
/** Package-owned invariant companion for @deepseek-ai/dsh-llm-claude. @module @deepseek-ai/dsh-llm-claude/invariant */
const PACKAGE_NAME = "tim-llm-claude";
const name = "tim-llm-claude-invariant";
const inject = ["invariants"];
const install = () => {};
const apply = (ctx) => Promise.resolve(ctx.invariants.register(PACKAGE_NAME, install));
//#endregion
export { apply, inject, name };
