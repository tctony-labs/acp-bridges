import { HostError, type Wire } from './host'

export class Models {
  private list: Wire[]
  readonly current: Wire
  private maxMode: boolean
  readonly parameters: Wire[]

  constructor(catalog: Wire, saved?: Wire) {
    this.list = catalog.models ?? []
    const fallback = this.list.find(m => m.modelId === catalog.defaultModelId) ?? this.list[0]
    if (!fallback) throw new HostError('No models available')
    this.current = this.list.find(m => m.modelId === saved?.modelId) ?? fallback
    const variants: Wire[] = this.current.variants ?? []
    this.maxMode = !!this.current.maxModeOnly ||
      (saved?.modelId === this.current.modelId && !!saved?.maxMode)
    const defaults = variants.find(v => this.maxMode ? v.isDefaultMax : v.isDefaultNonMax)
      ?? variants.find(v => !!v.isMaxMode === this.maxMode)
    const values: Wire[] = saved?.parameters ?? []
    this.parameters = []
    for (const p of this.current.parameters ?? []) {
      if (!p.options?.length) continue
      const preferred = values.find(v => v.id === p.id)?.value
      const option = p.options.find((o: Wire) => o.value === preferred)
      const value = option?.value ??
        defaults?.parameters?.find((v: Wire) => v.id === p.id)?.value ?? p.options[0].value
      this.parameters.push({ id: p.id, value })
    }
    // A context change can move the same model between standard and Max variants.
    const match = variants.find(v => v.parameters?.length === this.parameters.length &&
      this.parameters.every(p => v.parameters.some((q: Wire) =>
        p.id === q.id && p.value === q.value)))
    if (match) this.maxMode = !!(this.current.maxModeOnly || match.isMaxMode)
  }

  get requested() {
    return {
      modelId: this.current.modelId, parameters: this.parameters,
      maxMode: this.maxMode
    }
  }

  get options() {
    const options: Wire[] = [{
      id: 'model', name: 'Model', category: 'model', type: 'select',
      currentValue: this.current.modelId,
      options: this.list.map(m => ({ value: m.modelId, name: m.displayName || m.modelId }))
    }]
    for (const { id, value } of this.parameters) {
      const param = this.current.parameters.find((p: Wire) => p.id === id)
      options.push({
        id, type: 'select', name: param.displayName || id, currentValue: value,
        category: ['reasoning_effort', 'reasoning', 'effort'].includes(id)
          ? 'thought_level' : ['fast', 'speed'].includes(id) ? 'speed' : 'model_config',
        options: param.options.map((o: Wire) => ({
          value: o.value, name: o.displayName || o.value
        }))
      })
    }
    return options
  }

  restore(saved: Wire) {
    return new Models({ models: this.list, defaultModelId: this.current.modelId }, saved)
  }

  configOptions(v2: boolean, plan = false): Wire[] {
    const options: Wire[] = [...this.options, {
      id: 'mode', category: 'mode', type: 'select', name: 'Mode',
      currentValue: plan ? 'plan' : 'agent',
      options: [{ value: 'agent', name: 'Agent' }, { value: 'plan', name: 'Plan' }]
    }]
    return v2 ? options.map(({ id, ...rest }) => ({ configId: id, ...rest })) : options
  }

  select(configId: string, value: string) {
    const option = this.options.find(o => o.id === configId)
    if (!option?.options.some((o: Wire) => o.value === value)) {
      throw new HostError('Invalid model or parameter', -32602)
    }
    const next = this.requested
    if (configId === 'model') {
      if (next.modelId !== value) next.maxMode = false
      next.modelId = value
    } else next.parameters = next.parameters.map(p => p.id === configId ? { ...p, value } : p)
    return new Models({ models: this.list }, next)
  }
}
