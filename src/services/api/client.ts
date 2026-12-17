import { translate, type TranslationMessage } from '../../i18n/index.js'
import { apiUrl, normalizeApiBaseUrl, type ApiConnection } from './config.js'
import { readMessageEvent } from './parseEvent.js'
import { readServerSentEvents } from './sse.js'
import type {
  ApiErrorBody,
  ApiModel,
  CreateMessageRequest,
  FileObject,
  FilePurpose,
  MessageStreamEvent,
} from './types.js'

/** 引用 Files API 上传的图片、调用 Anthropic 兼容 Files API 时必须携带 */
const FILES_BETA = 'files-api-2025-04-14'
/** 标准 Anthropic 兼容接口要求的版本头 */
const ANTHROPIC_VERSION = '2023-06-01'
/** 标准 Anthropic 接口默认输出上限与思考预算（max_tokens 必须大于 budget_tokens） */
const ANTHROPIC_MAX_TOKENS = 8192
const ANTHROPIC_THINKING_BUDGET = 2048

/**
 * 接口风格：
 * - deepseek：DeepSeek 扩展接口，/anthropic/v1/...，支持 safety_check、latest_reminder、deepseek_* 工具等；
 * - anthropic：标准 Anthropic 兼容接口，/v1/...，如第三方网关或 Anthropic 官方接口。
 */
type ApiStyle = 'deepseek' | 'anthropic'

const API_STYLES: readonly ApiStyle[] = ['deepseek', 'anthropic']

const API_ENDPOINTS: Record<ApiStyle, { models: string; messages: string; files: string }> = {
  deepseek: {
    models: '/models',
    messages: '/anthropic/v1/messages',
    files: '/anthropic/v1/files',
  },
  anthropic: {
    models: '/v1/models',
    messages: '/v1/messages',
    files: '/v1/files',
  },
}

/** 记录每个 API 地址实际可用的接口风格，后续请求优先使用；失败时再尝试另一种风格 */
const apiStyleCache = new Map<string, ApiStyle>()

const styleOrder = (baseUrl: string): ApiStyle[] => {
  const cached = apiStyleCache.get(normalizeApiBaseUrl(baseUrl))
  return cached ? [cached, ...API_STYLES.filter((style) => style !== cached)] : [...API_STYLES]
}

const rememberApiStyle = (baseUrl: string, style: ApiStyle) => {
  apiStyleCache.set(normalizeApiBaseUrl(baseUrl), style)
}

/** 路径不存在或返回了非协议响应时，换另一种接口风格再试 */
const isEndpointFallback = (error: unknown): boolean =>
  error instanceof ApiError &&
  (error.status === 404 ||
    error.status === 405 ||
    (error.kind === 'protocol' &&
      (error.status === undefined || (error.status >= 200 && error.status < 300))))

export type ApiErrorKind =
  /** 非 2xx 响应 */
  | 'http'
  /** 流中返回的错误帧（如等待生成超时），随后连接关闭 */
  | 'stream'
  /** 请求没有到达服务端（断网、跨域被拦截等） */
  | 'network'
  /** 流在 message_stop 之前结束 */
  | 'interrupted'
  /** 响应不符合协议（如非 SSE 响应） */
  | 'protocol'

export class ApiError extends Error {
  readonly localMessage?: TranslationMessage

  constructor(
    readonly kind: ApiErrorKind,
    message: string | TranslationMessage,
    readonly status?: number
  ) {
    super(typeof message === 'string' ? message : translate(message.key, message.params))
    this.name = 'ApiError'
    this.localMessage = typeof message === 'string' ? undefined : message
  }
}

const isErrorBody = (value: unknown): value is ApiErrorBody =>
  typeof value === 'object' &&
  value !== null &&
  'error' in value &&
  typeof (value as ApiErrorBody).error?.message === 'string'

const looksLikeHtml = (text: string, contentType: string | null) =>
  /text\/html/i.test(contentType ?? '') || /^\s*(?:<!doctype\s+html|<html[\s>])/i.test(text)

const readErrorResponse = async (
  response: Response,
  kind: 'http' | 'protocol' = 'http',
  fallback = response.statusText
): Promise<ApiError> => {
  const text = await response.text().catch(() => '')
  if (looksLikeHtml(text, response.headers.get('Content-Type'))) {
    return new ApiError(
      kind,
      { key: 'apiHtmlResponse', params: { status: response.status } },
      response.status
    )
  }
  let message = text || fallback
  try {
    const body: unknown = JSON.parse(text)
    if (isErrorBody(body)) {
      message = body.error.message
    }
  } catch {
    // 非 JSON 响应体直接展示原文
  }
  return new ApiError(kind, message, response.status)
}

/** 读取期望为 JSON 的响应；HTML 页面通常意味着地址或接口风格不匹配 */
const readJsonResponse = async (
  response: Response,
  invalid: TranslationMessage
): Promise<unknown> => {
  const text = await response.text().catch(() => '')
  try {
    return JSON.parse(text)
  } catch {
    if (looksLikeHtml(text, response.headers.get('Content-Type'))) {
      throw new ApiError('protocol', {
        key: 'apiHtmlResponse',
        params: { status: response.status },
      })
    }
    throw new ApiError('protocol', invalid)
  }
}

export const request = async (url: string, init: RequestInit): Promise<Response> => {
  let response: Response
  try {
    response = await fetch(url, init)
  } catch (error) {
    if (init.signal?.aborted) {
      throw error
    }
    throw new ApiError('network', error instanceof Error ? error.message : String(error))
  }
  if (!response.ok) {
    throw await readErrorResponse(response)
  }
  return response
}

const anthropicHeaders = (
  apiKey: string,
  beta: boolean,
  style: ApiStyle = 'deepseek'
): Record<string, string> => ({
  // DeepSeek 兼容接口与标准 Anthropic 接口均使用 x-api-key 鉴权。
  'x-api-key': apiKey,
  ...(style === 'anthropic' ? { 'anthropic-version': ANTHROPIC_VERSION } : {}),
  // Files API 和通过 file_id 引用图片时必传；纯文本聊天无需携带。
  ...(beta ? { 'anthropic-beta': FILES_BETA } : {}),
})

const modelRequestHeaders = (style: ApiStyle, apiKey: string): Record<string, string> =>
  style === 'anthropic'
    ? {
        // 兼容只认 Authorization 的网关，也兼容要求 x-api-key + anthropic-version 的 Anthropic 接口
        Authorization: `Bearer ${apiKey}`,
        ...anthropicHeaders(apiKey, false, style),
      }
    : { Authorization: `Bearer ${apiKey}` }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * 读取模型列表：兼容 OpenAI 风格的 { data: [...] }、{ models: [...] } 与直接返回数组。
 * 条目可以是模型 ID 字符串或带 id / name / display_name 的对象。
 */
const parseModels = (body: unknown): ApiModel[] | null => {
  const list = Array.isArray(body)
    ? body
    : isRecord(body) && Array.isArray(body.data)
      ? body.data
      : isRecord(body) && Array.isArray(body.models)
        ? body.models
        : null
  if (!list) {
    return null
  }
  const seen = new Set<string>()
  const models: ApiModel[] = []
  for (const value of list) {
    const record = isRecord(value) ? value : null
    const id =
      typeof value === 'string'
        ? value.trim()
        : typeof record?.id === 'string'
          ? record.id.trim()
          : typeof record?.name === 'string'
            ? record.name.trim()
            : ''
    if (!id || seen.has(id)) {
      continue
    }
    seen.add(id)
    const displayName =
      typeof record?.display_name === 'string' && record.display_name.trim()
        ? record.display_name.trim()
        : typeof record?.name === 'string' && record.name.trim() && record.name.trim() !== id
          ? record.name.trim()
          : id
    models.push({ id, name: displayName })
  }
  return models
}

/** 获取当前 API 服务可用的模型列表；同时识别 DeepSeek 与标准 Anthropic 兼容接口。 */
export const fetchModels = async (
  connection: ApiConnection,
  signal?: AbortSignal
): Promise<ApiModel[]> => {
  const styles = styleOrder(connection.baseUrl)
  let lastError: unknown
  for (const [index, style] of styles.entries()) {
    try {
      const response = await request(apiUrl(connection.baseUrl, API_ENDPOINTS[style].models), {
        method: 'GET',
        headers: modelRequestHeaders(style, connection.apiKey),
        signal,
      })
      const body = await readJsonResponse(response, { key: 'apiModelsInvalidResponse' })
      const models = parseModels(body)
      if (!models) {
        throw new ApiError('protocol', { key: 'apiModelsInvalidResponse' })
      }
      rememberApiStyle(connection.baseUrl, style)
      return models
    } catch (error) {
      if (signal?.aborted) {
        throw error
      }
      lastError = error
      if (!isEndpointFallback(error) || index === styles.length - 1) {
        throw error
      }
    }
  }
  throw lastError ?? new ApiError('protocol', { key: 'apiModelsInvalidResponse' })
}

/** 用模型列表接口校验 API 地址与 Key（不产生费用），并识别接口风格 */
export const verifyApiConnection = async (
  connection: ApiConnection,
  signal?: AbortSignal
): Promise<void> => {
  await fetchModels(connection, signal)
}

/**
 * POST /anthropic/v1/files 或 POST /v1/files 上传附件（不设过期时间，会话里的历史附件一直可用）。
 * DeepSeek 的 purpose 为 null 时不传该字段（图片）；purpose 必须排在 file 之前，标准 Anthropic 接口不传 purpose。
 */
export const uploadFile = async (
  connection: ApiConnection,
  file: File,
  purpose: FilePurpose | null,
  signal?: AbortSignal
): Promise<FileObject> => {
  const styles = styleOrder(connection.baseUrl)
  let lastError: unknown
  for (const [index, style] of styles.entries()) {
    const form = new FormData()
    if (style === 'deepseek' && purpose) {
      form.append('purpose', purpose)
    }
    form.append('file', file)
    try {
      const response = await request(apiUrl(connection.baseUrl, API_ENDPOINTS[style].files), {
        method: 'POST',
        headers: anthropicHeaders(connection.apiKey, true, style),
        body: form,
        signal,
      })
      const body = await readJsonResponse(response, { key: 'apiInvalidResponse' })
      if (
        typeof body !== 'object' ||
        body === null ||
        typeof (body as FileObject).id !== 'string' ||
        !(body as FileObject).id
      ) {
        throw new ApiError('protocol', { key: 'apiInvalidResponse' })
      }
      rememberApiStyle(connection.baseUrl, style)
      return body as FileObject
    } catch (error) {
      if (signal?.aborted) {
        throw error
      }
      lastError = error
      if (!isEndpointFallback(error) || index === styles.length - 1) {
        throw error
      }
    }
  }
  throw lastError ?? new ApiError('protocol', { key: 'apiInvalidResponse' })
}

/** DELETE /anthropic/v1/files/{file_id} 或 DELETE /v1/files/{file_id} */
export const deleteFile = async (connection: ApiConnection, fileId: string): Promise<void> => {
  const styles = styleOrder(connection.baseUrl)
  let lastError: unknown
  for (const [index, style] of styles.entries()) {
    try {
      await request(
        apiUrl(connection.baseUrl, `${API_ENDPOINTS[style].files}/${encodeURIComponent(fileId)}`),
        {
          method: 'DELETE',
          headers: anthropicHeaders(connection.apiKey, true, style),
        }
      )
      rememberApiStyle(connection.baseUrl, style)
      return
    } catch (error) {
      lastError = error
      if (!isEndpointFallback(error) || index === styles.length - 1) {
        throw error
      }
    }
  }
  throw lastError
}

const hasFile = (body: CreateMessageRequest) =>
  body.messages.some(
    (message) =>
      typeof message.content !== 'string' &&
      message.content.some((block) => block.type === 'image' || block.type === 'document')
  )

/**
 * 标准 Anthropic 接口不接受 DeepSeek 扩展角色与工具块：
 * 去掉 latest_reminder 角色，assistant 历史只保留正文与思考块。
 */
const toAnthropicMessages = (messages: CreateMessageRequest['messages']) => {
  const result: CreateMessageRequest['messages'] = []
  for (const message of messages) {
    if (message.role === 'latest_reminder') {
      continue
    }
    if (message.role === 'assistant') {
      const content: typeof message.content = []
      for (const block of message.content) {
        if (block.type === 'text' || block.type === 'thinking') {
          content.push(block)
        }
      }
      if (content.length > 0) {
        result.push({ role: 'assistant', content })
      }
      continue
    }
    result.push(message)
  }
  return result
}

const buildMessageBody = (style: ApiStyle, body: CreateMessageRequest) => {
  if (style === 'deepseek') {
    return { ...body, stream: true }
  }
  return {
    model: body.model,
    ...(body.system ? { system: body.system } : {}),
    messages: toAnthropicMessages(body.messages),
    max_tokens: ANTHROPIC_MAX_TOKENS,
    ...(body.thinking?.type === 'enabled'
      ? { thinking: { type: 'enabled' as const, budget_tokens: ANTHROPIC_THINKING_BUDGET } }
      : {}),
    stream: true,
  }
}

/** 打开消息流：按接口风格顺序尝试路径，返回首个 SSE 响应流 */
const openEventStream = async (
  connection: ApiConnection,
  buildBody: (style: ApiStyle) => unknown,
  hasFile: boolean,
  signal: AbortSignal
): Promise<ReadableStream<Uint8Array>> => {
  const styles = styleOrder(connection.baseUrl)
  let lastError: unknown
  for (const [index, style] of styles.entries()) {
    try {
      const response = await request(apiUrl(connection.baseUrl, API_ENDPOINTS[style].messages), {
        method: 'POST',
        headers: {
          ...anthropicHeaders(connection.apiKey, hasFile, style),
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
        },
        body: JSON.stringify(buildBody(style)),
        signal,
      })
      const contentType = response.headers.get('Content-Type') ?? ''
      if (response.body && contentType.includes('text/event-stream')) {
        rememberApiStyle(connection.baseUrl, style)
        return response.body
      }
      const error = await readErrorResponse(response, 'protocol', '')
      lastError = error
      if (!isEndpointFallback(error) || index === styles.length - 1) {
        throw error
      }
    } catch (error) {
      if (signal.aborted) {
        throw error
      }
      if (!(error instanceof ApiError)) {
        throw error
      }
      lastError = error
      if (!isEndpointFallback(error) || index === styles.length - 1) {
        throw error
      }
    }
  }
  throw lastError ?? new ApiError('interrupted', '')
}

/** 解析 SSE 流中的协议事件；无法识别的数据静默跳过，流在 message_stop 前结束按中断处理。 */
async function* readMessageEvents(
  stream: ReadableStream<Uint8Array>,
  signal: AbortSignal
): AsyncGenerator<MessageStreamEvent> {
  for await (const { event: eventName, data } of readServerSentEvents(stream, signal)) {
    let payload: unknown
    try {
      payload = JSON.parse(data)
    } catch {
      if (eventName !== 'error') {
        continue
      }
    }
    if (isErrorBody(payload)) {
      throw new ApiError('stream', payload.error.message)
    }
    if (eventName === 'error') {
      throw new ApiError('stream', data)
    }
    const event = readMessageEvent(payload)
    if (!event) {
      continue
    }
    yield event
    if (event.type === 'message_stop') {
      return
    }
  }
  // 服务端没有提供错误内容时保持为空，不推测断流原因。
  throw new ApiError('interrupted', '')
}

/**
 * POST /anthropic/v1/messages 或 POST /v1/messages（stream: true），逐个产出流式事件，收到 message_stop 时结束。
 * ping、保活注释与无法解析的内容不产出；中止请求时抛出 signal 的 AbortError。
 */
export async function* streamMessage(
  connection: ApiConnection,
  body: CreateMessageRequest,
  signal: AbortSignal
): AsyncGenerator<MessageStreamEvent> {
  const stream = await openEventStream(
    connection,
    (style) => buildMessageBody(style, body),
    hasFile(body),
    signal
  )
  yield* readMessageEvents(stream, signal)
}

/** 第三方接口没有服务端标题时，用模型根据首条消息生成标题 */
const TITLE_SYSTEM_PROMPT =
  '你是一个对话标题生成助手。根据用户的第一条消息生成一个简短、准确的对话标题，使用与用户消息相同的语言，不超过 16 个字，不要使用引号、书名号、句号或解释，只输出标题本身。'

/** 生成对话标题：使用标准 Messages 请求，兼容 DeepSeek 与第三方 Anthropic 兼容接口 */
export const generateConversationTitle = async (
  connection: ApiConnection,
  model: string,
  question: string,
  signal: AbortSignal
): Promise<string> => {
  const stream = await openEventStream(
    connection,
    () => ({
      model,
      system: TITLE_SYSTEM_PROMPT,
      messages: [{ role: 'user', content: question }],
      max_tokens: 128,
      stream: true,
    }),
    false,
    signal
  )
  let title = ''
  for await (const event of readMessageEvents(stream, signal)) {
    if (event.type === 'content_block_start' && event.content_block.type === 'text') {
      title += event.content_block.text
    } else if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
      title += event.delta.text
    }
    if (event.type === 'message_stop') {
      break
    }
  }
  return title
}
