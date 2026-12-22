import type { Wire } from '../app-server/client'

const modes = [
  {
    id: 'read-only', name: 'Read-only',
    description: 'Requires approval to edit files and access the internet.'
  },
  {
    id: 'workspace-write', name: 'Workspace access',
    description: 'Edit workspace files; ask before writing outside the workspace or ' +
      'accessing the network.'
  },
  {
    id: 'agent', name: 'Auto review',
    description: 'Only ask for actions detected as potentially unsafe'
  },
  {
    id: 'agent-full-access', name: 'Full access',
    description: 'Unrestricted access to the internet and any file on your computer'
  }
]

export class Options {
  model: string
  effort: string
  mode: string
  collaboration = 'default'
  fast: boolean

  constructor(
    private models: Wire[],
    private version: number,
    private boolean: boolean,
    setup: Wire
  ) {
    this.model = setup.model || models.find(m => m.isDefault)?.id || models[0]?.id
    this.effort = setup.reasoningEffort ?? this.current?.defaultReasoningEffort
    this.collaboration = setup.collaborationMode?.mode ?? 'default'
    this.fast = ['fast', 'priority'].includes(setup.serviceTier)
    this.mode = setup.sandbox?.type === 'readOnly' ? 'read-only'
      : setup.sandbox?.type === 'dangerFullAccess' ? 'agent-full-access'
      : setup.approvalsReviewer === 'user' ? 'workspace-write' : 'agent'
  }

  private get current() {
    return this.models.find(m => m.id === this.model || m.model === this.model)
  }

  hasModel(model: string) {
    return this.models.some(m => m.model === model)
  }

  get configOptions() {
    const options: Wire[] = []
    const select = (id: string, name: string, description: string, currentValue: unknown,
      values: Wire[], category = id) => {
      options.push({
        [this.version === 1 ? 'id' : 'configId']: id, name, description, category,
        type: values.length ? 'select' : 'boolean', currentValue,
        ...(values.length && { options: values })
      })
    }
    if (this.models.length) {
      select('model', 'Model', 'Model Codex uses for the session', this.model,
        this.models.map(m => ({
          value: m.id, name: (m.displayName || m.id).replace(/^GPT-/i, ''),
          description: m.description || undefined
        })))
    }
    const levels = this.current?.supportedReasoningEfforts ?? []
    if (levels.length) {
      select('reasoning_effort', 'Reasoning effort',
        'How much reasoning effort the model should use', this.effort,
        levels.map(({ reasoningEffort: value, description }: Wire) => ({
          value, name: value[0].toUpperCase() + value.slice(1), description
        })), 'thought_level')
    }
    select('mode', 'Mode', 'Approval and sandboxing preset for the session', this.mode,
      modes.map(({ id, ...rest }) => ({ value: id, ...rest })))
    select('collaboration_mode', 'Collaboration mode',
      'How Codex collaborates for subsequent turns', this.collaboration, [
        { value: 'default', name: 'Default' },
        { value: 'plan', name: 'Plan', description: 'Plan before making changes' }
      ])
    if (this.current?.additionalSpeedTiers?.includes('fast')) {
      const flag = this.version === 2 || this.boolean
      select('fast-mode', 'Fast mode', '1.5x speed, increased usage',
        flag ? this.fast : this.fast ? 'on' : 'off',
        flag ? [] : [{ value: 'on', name: 'On' }, { value: 'off', name: 'Off' }], 'speed')
    }
    return options
  }

  setup(preview = false) {
    const configOptions = this.configOptions
    if (this.version === 2) return { configOptions }
    const availableModels = this.models.flatMap(m =>
      (m.supportedReasoningEfforts ?? []).map(({ reasoningEffort, description }: Wire) => ({
        modelId: m.id + '[' + reasoningEffort + ']',
        name: (m.displayName || m.id).replace(/^GPT-/i, '') + ' (' + reasoningEffort + ')',
        description: m.description + ' ' + description
      })))
    return {
      ...(!preview && { models: {
        availableModels, currentModelId: this.model + (this.effort ? '[' + this.effort + ']' : '')
      } }),
      modes: { availableModes: modes, currentModeId: this.mode },
      configOptions
    }
  }

  set(key: string, value: any) {
    const option = this.configOptions.find(o => (o.id ?? o.configId) === key)
    if (!option) return false
    if (option.type === 'boolean' ? typeof value !== 'boolean'
      : !option.options.some((o: Wire) => o.value === value)) return false
    switch (key) {
      case 'model': {
        this.model = value
        const model = this.current
        const levels = model?.supportedReasoningEfforts ?? []
        if (!levels.some((e: Wire) => e.reasoningEffort === this.effort)) {
          this.effort = model?.defaultReasoningEffort
        }
        break
      }
      case 'mode': this.mode = value; break
      case 'collaboration_mode': this.collaboration = value; break
      case 'reasoning_effort': this.effort = value; break
      case 'fast-mode': this.fast = value === true || value === 'on'; break
    }
    return true
  }

  collaborationMode(mode: string) {
    return {
      mode, settings: {
        model: this.model, reasoning_effort: this.effort, developer_instructions: null
      }
    }
  }

  turn(roots: string[]) {
    const full = this.mode === 'agent-full-access'
    const sandboxPolicy = full ? { type: 'dangerFullAccess' }
      : this.mode === 'read-only' ? { type: 'readOnly', networkAccess: false }
      : {
          type: 'workspaceWrite', writableRoots: roots, networkAccess: false,
          excludeTmpdirEnvVar: false, excludeSlashTmp: false
        }
    return {
      model: this.model, effort: this.effort, summary: 'auto',
      serviceTier: this.fast && this.current?.additionalSpeedTiers?.includes('fast')
        ? 'fast' : null,
      approvalPolicy: full ? 'never' : 'on-request',
      approvalsReviewer: this.mode === 'agent' ? 'auto_review' : 'user', sandboxPolicy,
      ...(this.collaboration === 'plan' && { collaborationMode: this.collaborationMode('plan') })
    }
  }
}
