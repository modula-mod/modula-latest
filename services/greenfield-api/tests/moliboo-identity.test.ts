import {randomUUID} from 'node:crypto'
import {afterEach, describe, expect, it, vi} from 'vitest'
import {GreenfieldAIContextBuilder} from '../src/ai/context-builder.js'
import {
  MOLIBOO_IDENTITY_GUARDRAIL,
  MOLIBOO_IDENTITY_TEMPLATE_VERSION,
  MOLIBOO_PERSONA_MAX_CHARS,
  buildMolibooIdentityFragment,
  buildMolibooPersonaString,
  capMolibooPersona,
  molibooIdentityFragmentFor,
  type MolibooCompanionIdentity,
} from '../src/ai/moliboo-identity.js'
import {buildProviderMessages} from '../src/ai/provider-runtime-service.js'
import type {ProviderExecutionRequest} from '../src/ai/providers/contract.js'
import {OllamaGreenfieldAIProviderAdapter} from '../src/ai/providers/ollama-provider.js'
import {OpenAIGreenfieldAIProviderAdapter} from '../src/ai/providers/openai-provider.js'

// Clearly-fake placeholder credential, used only to exercise the OpenAI
// adapter against stubbed fetch. Never a real key.
const FAKE_API_KEY = 'sk-test-fake-moliboo-tools-000000000000000000000000'

const companion: MolibooCompanionIdentity = {
  registryId: 'MLB-GEN-11111111-2222-3333-4444-555555555555',
  name: 'Nebbi',
  characterLine: 'A Stardust Moliboo who collects quiet mornings.',
  traits: ['warm', 'curious', 'loyal'],
  persona: 'Speak plainly, like a friend.',
}

function executionRequest(messages: ProviderExecutionRequest['messages']): ProviderExecutionRequest {
  return {
    executionId: `ai-exec-${randomUUID()}`,
    requestId: `ai-request-${randomUUID()}`,
    accountId: `ai-account-${randomUUID().slice(0, 8)}`,
    moduleId: 'digital.modula.vault-notes',
    modelId: 'test-model',
    providerModelId: 'test-provider-model',
    messages,
    maxInputUnits: 4096,
    maxOutputUnits: 512,
    timeoutMs: 10_000,
    structuredOutput: false,
    stream: false,
    toolIds: [],
    metadata: {},
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {status, headers: {'content-type': 'application/json'}})
}

describe('Moliboo identity fragment assembly (moliboo-identity-v1)', () => {
  it('assembles the fragment from the Genesis companion, with the guardrail', () => {
    const fragment = buildMolibooIdentityFragment(companion)
    expect(fragment).toBe(
      "You are Nebbi, the user's Personal Moliboo (MLB-GEN-11111111-2222-3333-4444-555555555555). "
      + 'A Stardust Moliboo who collects quiet mornings. '
      + 'You are warm, curious and loyal. '
      + 'Persona: Speak plainly, like a friend. '
      + MOLIBOO_IDENTITY_GUARDRAIL,
    )
    expect(MOLIBOO_IDENTITY_TEMPLATE_VERSION).toBe('moliboo-identity-v1')
  })

  it('omits absent traits and persona instead of inventing them', () => {
    const fragment = buildMolibooIdentityFragment({
      registryId: 'MLB-GEN-00000000-0000-0000-0000-000000000000',
      name: 'Pip',
      characterLine: 'The first Moliboo.',
      traits: [],
    })
    expect(fragment).toBe(
      "You are Pip, the user's Personal Moliboo (MLB-GEN-00000000-0000-0000-0000-000000000000). "
      + 'The first Moliboo. '
      + MOLIBOO_IDENTITY_GUARDRAIL,
    )
    expect(fragment).not.toContain('Persona:')
  })

  it('requires a registry id and a name — identity is never fabricated', () => {
    expect(() => buildMolibooIdentityFragment({...companion, registryId: '  '})).toThrow(/registry id is required/)
    expect(() => buildMolibooIdentityFragment({...companion, name: ''})).toThrow(/name is required/)
    expect(molibooIdentityFragmentFor(null)).toBeUndefined()
    expect(molibooIdentityFragmentFor(undefined)).toBeUndefined()
    expect(buildMolibooPersonaString(null)).toBeUndefined()
    expect(buildMolibooPersonaString(undefined)).toBeUndefined()
  })

  it('caps the user persona at 400 chars inside the fragment', () => {
    const long = `x`.repeat(500)
    const fragment = buildMolibooIdentityFragment({...companion, persona: long})
    expect(fragment).toContain(`Persona: ${'x'.repeat(399)}….`)
    expect(fragment).not.toContain('x'.repeat(400))
  })

  it('builds the per-conversation persona string and caps it at 400 chars', () => {
    expect(buildMolibooPersonaString(companion)).toBe(
      'Nebbi, A Stardust Moliboo who collects quiet mornings., warm, curious and loyal, Speak plainly, like a friend.',
    )
    expect(buildMolibooPersonaString(companion, 'Be brief.')).toContain('Be brief.')
    const long = buildMolibooPersonaString({...companion, characterLine: 'y'.repeat(500)})
    expect(long!.length).toBeLessThanOrEqual(MOLIBOO_PERSONA_MAX_CHARS)
    expect(long!.endsWith('…')).toBe(true)
    expect(capMolibooPersona('short')).toBe('short')
    expect(capMolibooPersona('z'.repeat(401)).length).toBe(MOLIBOO_PERSONA_MAX_CHARS)
  })
})

describe('Moliboo identity through buildProviderMessages', () => {
  it('renders the identity as a second system message, provider-neutrally', () => {
    const fragment = buildMolibooIdentityFragment(companion)
    const messages = buildProviderMessages({
      promptVariables: {},
      moduleId: 'digital.modula.vault-notes',
      contextFragments: [],
      molibooIdentityFragment: fragment,
    })
    expect(messages[0]?.role).toBe('system')
    expect(messages[1]).toEqual({role: 'system', content: fragment})
    expect(messages[2]?.role).toBe('developer')
    expect(messages.at(-1)?.role).toBe('user')
  })

  it('keeps the previous shape when no companion is present (notBorn)', () => {
    const messages = buildProviderMessages({
      promptVariables: {},
      moduleId: 'digital.modula.vault-notes',
      contextFragments: [],
    })
    expect(messages[0]?.role).toBe('system')
    expect(messages[1]?.role).toBe('developer')
    expect(messages.some(message => message.content.includes('Moliboo'))).toBe(false)
  })

  it('carries the identity fragment through the context builder, redacted and token-counted', async () => {
    const builder = new GreenfieldAIContextBuilder({} as never)
    const fragment = buildMolibooIdentityFragment(companion)
    const built = await builder.build({
      accountId: 'ai-account-test',
      moduleId: 'digital.modula.vault-notes',
      requestId: 'req-test',
      correlationId: 'corr-test',
      molibooIdentityFragment: fragment,
    })
    expect(built.molibooIdentityFragment).toBe(fragment)
    expect(built.tokenEstimate).toBeGreaterThan(0)
    expect(built.allowedFragments).toEqual([])
  })

  it('redacts an inline secret smuggled into a caller-supplied fragment', async () => {
    const builder = new GreenfieldAIContextBuilder({} as never)
    const built = await builder.build({
      accountId: 'ai-account-test',
      moduleId: 'digital.modula.vault-notes',
      requestId: 'req-test',
      correlationId: 'corr-test',
      molibooIdentityFragment: 'You are Nebbi. api-key: sk-live-should-not-leak',
    })
    expect(built.molibooIdentityFragment).not.toContain('sk-live-should-not-leak')
    expect(built.molibooIdentityFragment).toContain('[redacted]')
  })
})

describe('Moliboo identity invariance across the adapters on main', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('carries the identical identity text through OpenAI and Ollama (identity rule)', async () => {
    const fragment = buildMolibooIdentityFragment(companion)
    const messages = buildProviderMessages({
      promptVariables: {},
      moduleId: 'digital.modula.vault-notes',
      contextFragments: [],
      molibooIdentityFragment: fragment,
    })
    const seen: Array<{provider: string; body: Record<string, unknown>}> = []

    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>
      if (String(url).includes('api.openai.com')) {
        seen.push({provider: 'openai', body})
        return jsonResponse({id: 'resp-test', output_text: 'Hello, friend.', usage: {input_tokens: 12, output_tokens: 4}})
      }
      seen.push({provider: 'ollama', body})
      return jsonResponse({message: {role: 'assistant', content: 'Hello, friend.'}, prompt_eval_count: 12, eval_count: 4})
    }))

    const request = executionRequest(messages)
    const openai = await new OpenAIGreenfieldAIProviderAdapter('provider:openai').execute(request, {
      providerId: 'provider:openai',
      credentials: {apiKey: FAKE_API_KEY},
    })
    expect(openai.outputText).toBe('Hello, friend.')
    const ollama = await new OllamaGreenfieldAIProviderAdapter('provider:ollama').execute(request, {
      providerId: 'provider:ollama',
      credentials: {},
    })
    expect(ollama.outputText).toBe('Hello, friend.')

    expect(seen).toHaveLength(2)
    const openaiIdentity = (seen.find(item => item.provider === 'openai')!.body.input as Array<{role: string; content: string}>)
      .find(message => message.role === 'system' && message.content.includes('Personal Moliboo'))?.content
    const ollamaIdentity = (seen.find(item => item.provider === 'ollama')!.body.messages as Array<{role: string; content: string}>)
      .find(message => message.role === 'system' && message.content.includes('Personal Moliboo'))?.content
    expect(openaiIdentity).toBe(fragment)
    expect(ollamaIdentity).toBe(fragment)
    expect(openaiIdentity).toBe(ollamaIdentity)
  })
})
