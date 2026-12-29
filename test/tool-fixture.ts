import type { AgentTool } from '@earendil-works/pi-agent-core'
import { toToolDeclaration } from '@earendil-works/pi-ai'
import type { ChatSession } from '../src/runtime/session.ts'

// Install the fixture only in sessions that exercise tool calls or their persistence.
export function installFixture(session: ChatSession) {
  const tool: AgentTool = {
    name: 'fixture',
    label: 'Test fixture',
    description: 'Return the test fixture.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute() {
      return { content: [{ type: 'text', text: 'fixture response' }], details: null }
    },
  }
  const state = session.agent.state
  const system = state.messages[0]
  if (system?.role !== 'system') throw new Error('The test session requires an initial system message.')
  state.tools = [tool]
  state.messages = [{ ...system, toolsAdded: [toToolDeclaration(tool)] }, ...state.messages.slice(1)]
}
