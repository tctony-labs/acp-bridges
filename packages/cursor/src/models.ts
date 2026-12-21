import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { RpcError, type Rpc, type Wire } from './connect'

type Parameter = { id: string; value: string }
type Selection = { modelId: string; parameters?: Parameter[]; maxMode?: boolean }
type Field = { id: string; options?: { value: string; displayName?: string }[] }
type Model = {
  modelId: string
  displayName?: string
  parameters?: Field[]
  variants?: Wire[]
  maxModeOnly?: boolean
}

const effortIds = ['reasoning_effort', 'reasoning', 'effort']

function cliSelection(): Selection | undefined {
  try {
    const path = join(homedir(), '.cursor', 'cli-config.json')
    const selected = JSON.parse(readFileSync(path, 'utf8'))?.selectedModel
    if (typeof selected?.modelId !== 'string') return
    const parameters = Array.isArray(selected.parameters) ? selected.parameters : []
    return {
      modelId: selected.modelId,
      parameters: parameters.filter((p: Wire) =>
        typeof p?.id === 'string' && typeof p.value === 'string'
      ).map(({ id, value }: Parameter) => ({ id, value }))
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.error('cursor-acp: could not read CLI model settings, using Cursor defaults')
    }
  }
}

export function validInitialOptions(entries: Wire[]) {
  if (!Array.isArray(entries)) return false
  const seen = new Set<string>()
  for (const entry of entries) {
    if (typeof entry?.configId !== 'string' || seen.has(entry.configId)) return false
    seen.add(entry.configId)
    if (entry.type === 'boolean') {
      if (typeof entry.value !== 'boolean') return false
    } else if ((entry.type !== undefined && entry.type !== 'select') ||
               typeof entry.value !== 'string') return false
  }
  return true
}

function effortField(model?: Model) {
  return model?.parameters?.find(p => effortIds.includes(p.id))
}

export class ModelConfig {
  private models: Model[]
  private fallback?: Model
  requested?: Selection

  constructor(private rpc: Rpc, catalog: Wire) {
    this.models = catalog.models ?? []
    this.fallback = this.models.find(m => m.modelId === catalog.defaultModelId)
  }

  private find(id?: string) {
    return this.models.find(m => m.modelId === id)
  }

  async setup(sessionId?: string, entries: Wire[] = [], active?: ModelConfig) {
    let found = true
    if (active) {
      this.requested = active.requested
    } else {
      let previous: Selection | undefined
      if (sessionId) {
        const list = await this.rpc.call('ListSessions', {
          local: {}, sessionId, allWorkspaces: true, includeArchived: true
        })
        const saved = list.sessions?.find((s: Wire) => s.sessionId === sessionId)
        found = !!saved
        previous = saved?.requestedModel
        if (!previous && saved?.modelId) previous = { modelId: saved.modelId }
      } else {
        previous = cliSelection()
      }
      const model = this.find(previous?.modelId)
      if (model) this.requested = await this.resolve(model, previous)
      if (previous && !this.requested) {
        console.error('cursor-acp: saved model unavailable, using Cursor defaults')
      }
      if (!this.requested && this.fallback) this.requested = await this.resolve(this.fallback)
    }
    // ACP setup applies entries in order and ignores unavailable choices.
    for (const { configId, value } of entries) await this.change(configId, value)
    return found
  }

  private async resolve(model: Model, current?: Selection, change?: Parameter) {
    const { modelId } = model
    if (!model.parameters?.length && !model.variants?.length && !model.maxModeOnly) {
      return { modelId }
    }
    try {
      const result = await this.rpc.call('ResolveModel', {
        modelId, currentParameters: current?.parameters,
        changedParameters: change && [change], maxMode: current?.maxMode
      })
      const selected: Selection = result.requestedModel
      if (selected?.modelId !== modelId || result.unappliedParameterIds?.length) return
      if (change && !selected.parameters?.some(p =>
        p.id === change.id && p.value === change.value
      )) return
      return selected
    } catch (error) {
      if (error instanceof RpcError &&
          ['not_found', 'invalid_argument'].includes(error.code)) return
      throw error
    }
  }

  get configOptions() {
    if (!this.models.length) return []
    const options = this.models.map(m => ({
      value: m.modelId, name: m.displayName || m.modelId
    }))
    if (!this.fallback || !this.requested) options.unshift({ value: '', name: 'Cursor default' })
    const config: Wire[] = [{
      id: 'model', category: 'model', type: 'select', name: 'Model', options,
      currentValue: this.requested?.modelId ?? ''
    }]
    const field = effortField(this.find(this.requested?.modelId))
    const level = this.requested?.parameters?.find(p => p.id === field?.id)?.value
    if (field?.options?.some(o => o.value === level)) {
      config.push({
        id: 'reasoning_effort', category: 'thought_level', type: 'select',
        name: 'Reasoning effort', currentValue: level,
        options: field.options.map(o => ({ value: o.value, name: o.displayName || o.value }))
      })
    }
    return config
  }

  async change(id: string, value: string) {
    const current = this.requested
    const model = this.find(id === 'model' ? value : current?.modelId)
    if (id === 'model' && value === '' && !this.fallback) {
      this.requested = undefined
      return true
    }
    if (!model) return false
    const field = effortField(model)
    let next
    if (id === 'model') {
      if (value === current?.modelId) return true
      // Carry compatible context and effort across models, not model-specific speed settings.
      const parameters: Parameter[] = []
      for (const p of current?.parameters ?? []) {
        const target = p.id === 'context' ? model.parameters?.find(f => f.id === p.id)
          : effortIds.includes(p.id) ? field : undefined
        if (target?.options?.some(o => o.value === p.value)) {
          parameters.push({ id: target.id, value: p.value })
        }
      }
      next = await this.resolve(model, { modelId: value, parameters })
    } else if (id === 'reasoning_effort' && field?.options?.some(o => o.value === value)) {
      next = await this.resolve(model, current, { id: field.id, value })
    }
    if (!next) return false
    this.requested = next
    return true
  }
}
