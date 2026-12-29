import type { Context } from '@deepseek-ai/cordis'
import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools'
import { callSkillApi, type SkillApiClient } from './http.ts'

// Only compact the display text. Keep the canonical result intact for callers.
function renderJson(_args: unknown, value: unknown) {
  const text = JSON.stringify(value, function (key, item) {
    if ((key === 'main_title' || key === 'h1_title') && item === this.title) return undefined
    if (key === 'total' && Array.isArray(this.documents) && item === this.documents.length) return undefined
    if (key === 'total_results' && Array.isArray(this.results) && item === this.results.length) return undefined
    return item
  })
  return [{ type: 'text' as const, text }]
}

const stringList = { type: 'array', items: { type: 'string' } } as const

function requireQueries(values: string[], field: string): void {
  if (!values.length || values.some(value => !value.trim())) {
    throw new ToolArgsError([`${field} must list at least one non-empty entry`])
  }
}

export function registerMiliastraTools(ctx: Context, client: SkillApiClient, timeoutMs: number, includeClientTools: boolean): void {
  const defaults = {
    output: { schema: { type: 'json' as const }, render: renderJson },
    timeoutMs,
    isConcurrencySafe: () => true,
  }

  function register(tool: ReturnType<typeof defineTool>) {
    // Attach after defineTool for compatibility with the pre-0.3 DSL.
    ctx.tools.register(Object.assign(tool, { host: 'independent' as const }))
  }

  function registerDocuments(listName: string, getName: string, scope: string) {
    register(defineTool({
      ...defaults,
      name: listName,
      description: `列出${scope}的文档标题（不含正文）。不确定文档名时先浏览标题，再用 ${getName} 获取全文。`,
      parameters: {
        keywords: {
          ...stringList,
          description: '模糊匹配标题和文件名，按关键词分组返回；省略或传空列表时列出全部文档。',
        },
      },
      execute({ keywords }, exec) {
        if (keywords?.length) requireQueries(keywords, 'keywords')
        return callSkillApi(client, listName, { keywords }, exec.signal)
      },
    }))
    register(defineTool({
      ...defaults,
      name: getName,
      description: `按标题获取${scope}的文档全文。若返回 too_many，请用更精确的标题重查。`,
      parameters: {
        titles: { ...stringList, required: true, description: '文档标题或关键词列表，支持模糊匹配和批量获取。' },
      },
      execute({ titles }, exec) {
        requireQueries(titles, 'titles')
        return callSkillApi(client, getName, { titles }, exec.signal)
      },
    }))
  }

  register(defineTool({
    ...defaults,
    name: 'get_node_info',
    description: '查询千星沙箱（原神千星奇域 UGC 编辑器）节点图节点的功能、参数、归属端（server/client/both）和来源文档。编辑器组件与功能章节请用 get_document 或 list_documents。',
    parameters: {
      names: { ...stringList, required: true, description: '节点名称列表，按标题连续子串匹配，不区分大小写。多个节点合并为一次调用。' },
    },
    execute({ names }, exec) {
      requireQueries(names, 'names')
      return callSkillApi(client, 'get_node_info', { names }, exec.signal)
    },
  }))

  registerDocuments('list_documents', 'get_document', '千星沙箱官方指南、教程和 FAQ（不含客户端控件与脚本）')

  register(defineTool({
    ...defaults,
    name: 'rag_search',
    description: '语义检索千星沙箱服务端文档片段，返回相似度和来源。适合开放问题与排障；已知节点名或文档名时优先用 get_node_info 或 get_document。',
    parameters: {
      queries: { ...stringList, required: true, description: '自然语言问题或描述列表，越具体越精准；多个独立问题合并为一次调用。' },
      top_k: { type: 'integer', description: '每个查询最多返回的结果条数，范围 1–20，默认 5。' },
    },
    execute({ queries, top_k }, exec) {
      requireQueries(queries, 'queries')
      if (top_k !== undefined && (top_k < 1 || top_k > 20)) {
        throw new ToolArgsError(['top_k must be between 1 and 20'])
      }
      return callSkillApi(client, 'rag_search', { queries, top_k }, exec.signal)
    },
  }))

  if (includeClientTools) {
    registerDocuments('list_client_documents', 'get_client_document', '千星奇域客户端控件与客户端脚本（仅 2D + Lua 界面编程）')
  }
}
