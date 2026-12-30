export type LlmChatRole = 'user' | 'assistant' | 'system'

export type LlmChatMessage = {
  role: LlmChatRole
  content: string
}

export type LlmCompleteOptions = {
  json?: boolean
}

export type LlmToolParameter = {
  type: 'string' | 'integer'
  description?: string
  enum?: string[]
}

export type LlmToolDefinition = {
  name: string
  description: string
  parameters: {
    type: 'object'
    properties: Record<string, LlmToolParameter>
    required?: string[]
  }
}

export type LlmToolCall = {
  name: string
  args: Record<string, unknown>
}

export type LlmToolLoopOptions = {
  temperature?: number
  /** The tool that ends the loop. After `finalAfter` rounds only this one may be called. */
  finalTool?: string
  finalAfter?: number
  /** How many times the model may call tools before giving up. */
  maxRounds?: number
  /** The model must answer through a tool, never with loose text. */
  requireTool?: boolean
  /** Stops the loop after a tool round. The result text is then empty. */
  isDone?: () => boolean
}

export interface LlmProvider {
  complete(
    systemPrompt: string,
    history: LlmChatMessage[],
    options?: LlmCompleteOptions
  ): Promise<string>
  completeWithTools?(
    systemPrompt: string,
    history: LlmChatMessage[],
    tools: LlmToolDefinition[],
    runTool: (call: LlmToolCall) => Promise<unknown>,
    options?: LlmToolLoopOptions
  ): Promise<string>
}
