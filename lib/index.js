import Schema from "@deepseek-ai/schemastery";
import { readFileSync } from "node:fs";
import { ToolArgsError, defineTool } from "@deepseek-ai/dsh-tools";
import { setTimeout } from "node:timers/promises";
//#region src/skill.ts
/**
* Model-facing usage guidance for the general knowledge base (server-side
* node graphs, systems, troubleshooting), based on the upstream
* `Miliastra-toolbox/skills/miliastra-knowledge/SKILL.md` with a dual-mode calling section: native
* tools when the plugin registers them, HTTP curl as the fallback for
* tool-less skill-only setups. Kept as a sibling markdown file so syncing
* against upstream stays a diff. Deliberately unaware of the client tools.
*/
const knowledgeContent = readFileSync(new URL("../skill.md", import.meta.url), "utf8");
/**
* Model-facing guidance for the client-side scenario only: 2D + lua script
* game making (client UI programming). A separate skill so the model loads
* it only in that scenario, and so the general skill never routes to the
* client-only tools.
*/
const luaContent = readFileSync(new URL("../skill-lua.md", import.meta.url), "utf8");
const knowledgeSkill = {
	name: "miliastra-knowledge",
	description: "查询千星沙箱（原神千星奇域 UGC 编辑器）知识库：节点用法与参数、官方指南/教程/FAQ 文档、语义检索。当用户询问千星沙箱节点（触发器、运动器、造物、仇恨、商店、背包等）、编辑器功能配置、\"为什么不触发/不生效\"类排障问题，或需要把玩法需求拆解为具体节点与参考文档时使用。仅覆盖服务端节点图与玩法逻辑，不含客户端控件与客户端脚本（lua）——客户端界面编程问题用 miliastra-knowledge-lua。",
	source: "runtime",
	content: knowledgeContent
};
const luaSkill = {
	name: "miliastra-knowledge-lua",
	description: "千星奇域 2D + lua 脚本游戏制作（客户端 UI 编程）专用：查询客户端控件与客户端脚本文档——客户端控件容器、文本视窗控件、预设按钮控件、按键提示控件、光标检测区域控件、网格视窗控件、模板引用控件、容器节点控件，以及客户端控件 API 与 lua 脚本接口。仅当用户进行客户端脚本（lua）编程、制作 2D 界面/HUD 或配置客户端控件时使用；服务端节点图与玩法逻辑问题不用本技能。",
	source: "runtime",
	content: luaContent
};
/**
* Register the runtime skills so the model discovers the routing guidance
* through the skill catalog and loads the full body on demand. The two
* skills are scenario-partitioned: `miliastra-knowledge` covers server-side
* gameplay, `miliastra-knowledge-lua` owns the 2D + lua client scenario and
* the client-only tools.
*/
function registerMiliastraSkill(ctx) {
	ctx.skills.register(knowledgeSkill);
	ctx.skills.register(luaSkill);
}
//#endregion
//#region src/http.ts
const transientStatus = /* @__PURE__ */ new Set([
	502,
	503,
	504
]);
const transientCodes = /* @__PURE__ */ new Set([
	"ECONNRESET",
	"ECONNREFUSED",
	"EPIPE",
	"ETIMEDOUT",
	"EAI_AGAIN",
	"ENETUNREACH",
	"EHOSTUNREACH",
	"UND_ERR_SOCKET",
	"UND_ERR_CONNECT_TIMEOUT",
	"UND_ERR_HEADERS_TIMEOUT",
	"UND_ERR_BODY_TIMEOUT"
]);
function isNetworkFailure(error) {
	if (!(error instanceof Error)) return false;
	const cause = error.cause ?? error;
	if (typeof cause === "object" && cause && "code" in cause) return transientCodes.has(String(cause.code));
	return error instanceof TypeError && error.message === "fetch failed";
}
async function request(url, tool, init, signal) {
	for (let attempt = 0;; attempt++) {
		signal.throwIfAborted();
		try {
			const response = await fetch(url, {
				...init,
				signal
			});
			if (response.ok) return await response.json();
			await response.body?.cancel();
			if (attempt || !transientStatus.has(response.status)) throw new Error(`miliastra-knowledge ${tool}: HTTP ${response.status}`);
		} catch (error) {
			if (attempt || signal.aborted || !isNetworkFailure(error)) throw error;
		}
		await setTimeout(250, void 0, { signal });
	}
}
/**
* Invoke one Skill API tool and unwrap its envelope.
*
* @param client - resolved plugin connection settings.
* @param tool - endpoint name, e.g. `get_node_info`.
* @param body - JSON request body forwarded verbatim.
* @param signal - aborts the in-flight request on tool cancellation.
* @returns the unwrapped `data.result` payload (`null` when absent).
* @throws On transport failure, non-2xx status, or a `success: false`
*   envelope, so the tool registry marks the call `isError`.
*/
async function callSkillApi(client, tool, body, signal) {
	const envelope = await request(`${client.baseUrl}/api/v1/skills/miliastra-knowledge/tools/${tool}`, tool, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Accept: "application/json"
		},
		body: JSON.stringify(body)
	}, signal);
	if (!envelope.success) {
		const detail = typeof envelope.error === "string" ? envelope.error : JSON.stringify(envelope.error);
		throw new Error(`miliastra-knowledge ${tool}: ${detail ?? "request rejected"}`);
	}
	return envelope.data?.result ?? null;
}
//#endregion
//#region src/tools.ts
function renderJson(_args, value) {
	return [{
		type: "text",
		text: JSON.stringify(value, function(key, item) {
			if ((key === "main_title" || key === "h1_title") && item === this.title) return void 0;
			if (key === "total" && Array.isArray(this.documents) && item === this.documents.length) return void 0;
			if (key === "total_results" && Array.isArray(this.results) && item === this.results.length) return void 0;
			return item;
		})
	}];
}
const stringList = {
	type: "array",
	items: { type: "string" }
};
function requireQueries(values, field) {
	if (!values.length || values.some((value) => !value.trim())) throw new ToolArgsError([`${field} must list at least one non-empty entry`]);
}
function registerMiliastraTools(ctx, client, timeoutMs, includeClientTools) {
	const defaults = {
		output: {
			schema: { type: "json" },
			render: renderJson
		},
		timeoutMs,
		isConcurrencySafe: () => true
	};
	function register(tool) {
		ctx.tools.register(Object.assign(tool, { host: "independent" }));
	}
	function registerDocuments(listName, getName, scope) {
		register(defineTool({
			...defaults,
			name: listName,
			description: `列出${scope}的文档标题（不含正文）。不确定文档名时先浏览标题，再用 ${getName} 获取全文。`,
			parameters: { keywords: {
				...stringList,
				description: "模糊匹配标题和文件名，按关键词分组返回；省略或传空列表时列出全部文档。"
			} },
			execute({ keywords }, exec) {
				if (keywords?.length) requireQueries(keywords, "keywords");
				return callSkillApi(client, listName, { keywords }, exec.signal);
			}
		}));
		register(defineTool({
			...defaults,
			name: getName,
			description: `按标题获取${scope}的文档全文。若返回 too_many，请用更精确的标题重查。`,
			parameters: { titles: {
				...stringList,
				required: true,
				description: "文档标题或关键词列表，支持模糊匹配和批量获取。"
			} },
			execute({ titles }, exec) {
				requireQueries(titles, "titles");
				return callSkillApi(client, getName, { titles }, exec.signal);
			}
		}));
	}
	register(defineTool({
		...defaults,
		name: "get_node_info",
		description: "查询千星沙箱（原神千星奇域 UGC 编辑器）节点图节点的功能、参数、归属端（server/client/both）和来源文档。编辑器组件与功能章节请用 get_document 或 list_documents。",
		parameters: { names: {
			...stringList,
			required: true,
			description: "节点名称列表，按标题连续子串匹配，不区分大小写。多个节点合并为一次调用。"
		} },
		execute({ names }, exec) {
			requireQueries(names, "names");
			return callSkillApi(client, "get_node_info", { names }, exec.signal);
		}
	}));
	registerDocuments("list_documents", "get_document", "千星沙箱官方指南、教程和 FAQ（不含客户端控件与脚本）");
	register(defineTool({
		...defaults,
		name: "rag_search",
		description: "语义检索千星沙箱服务端文档片段，返回相似度和来源。适合开放问题与排障；已知节点名或文档名时优先用 get_node_info 或 get_document。",
		parameters: {
			queries: {
				...stringList,
				required: true,
				description: "自然语言问题或描述列表，越具体越精准；多个独立问题合并为一次调用。"
			},
			top_k: {
				type: "integer",
				description: "每个查询最多返回的结果条数，范围 1–20，默认 5。"
			}
		},
		execute({ queries, top_k }, exec) {
			requireQueries(queries, "queries");
			if (top_k !== void 0 && (top_k < 1 || top_k > 20)) throw new ToolArgsError(["top_k must be between 1 and 20"]);
			return callSkillApi(client, "rag_search", {
				queries,
				top_k
			}, exec.signal);
		}
	}));
	if (includeClientTools) registerDocuments("list_client_documents", "get_client_document", "千星奇域客户端控件与客户端脚本（仅 2D + Lua 界面编程）");
}
//#endregion
//#region src/index.ts
const name = "miliastra-knowledge";
const inject = ["tools", "skills"];
const Config = Schema.object({
	baseUrl: Schema.string().default("https://ugc.070077.xyz"),
	timeoutMs: Schema.number().default(3e4),
	clientTools: Schema.boolean().default(true)
});
function apply(ctx, config) {
	registerMiliastraTools(ctx, { baseUrl: config.baseUrl.replace(/\/+$/, "") }, config.timeoutMs, config.clientTools !== false);
	registerMiliastraSkill(ctx);
}
//#endregion
export { Config, apply, inject, name };
