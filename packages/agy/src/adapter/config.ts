import type { Wire } from '../shared-server/connect'

type Level = { thinkingSuffix: string; thinkingDisplayName: string }
type Model = { displayName: string; model?: string; recommended?: boolean }
type Group = { displayName: string; supportedThinkingLevels?: Level[] }
type Selection = { model: string; thoughtLevel: string; mode: string }

export function presetToMode(preset: string) {
  switch (preset) {
    case 'AGENT_PERMISSION_PRESET_TURBO':
    case 'AGENT_PERMISSION_PRESET_AUTO':
      return 'auto'
    default:
      return 'accept-edits'
  }
}

export function buildModelCatalog(modelsResponse: Wire, settings: Wire) {
  const resp = modelsResponse?.response || modelsResponse || {}
  const modelsMap: Record<string, Model> = { __proto__: null, ...resp.models }
  const grouped: Record<string, Group> = { __proto__: null, ...resp.groupedModels }
  const sorts = Array.isArray(resp.agentModelSorts) ? resp.agentModelSorts : []

  const variantToGroup = new Map<string, { groupId: string; level: string }>()
  const groupDefaults = new Map<string, string>()
  for (const [groupId, info] of Object.entries(grouped)) {
    const levels = Array.isArray(info.supportedThinkingLevels)
      ? info.supportedThinkingLevels
      : []
    for (const lvl of levels) {
      const variantId = `${groupId}-${lvl.thinkingSuffix}`
      variantToGroup.set(variantId, { groupId, level: lvl.thinkingSuffix })
    }
    if (levels.length) {
      const preferred =
        levels.find((l) => l.thinkingSuffix === 'high') ||
        levels.find((l) => l.thinkingSuffix === 'medium') ||
        levels[0]
      groupDefaults.set(groupId, preferred.thinkingSuffix)
    }
  }

  const orderedIds: string[] = []
  const seen = new Set()
  for (const sort of sorts) {
    for (const g of sort.groups || []) {
      for (const id of g.modelIds || []) {
        const mapped = variantToGroup.get(id)?.groupId || id
        if (!seen.has(mapped)) {
          seen.add(mapped)
          orderedIds.push(mapped)
        }
      }
    }
  }
  for (const groupId of Object.keys(grouped)) {
    if (!seen.has(groupId)) {
      seen.add(groupId)
      orderedIds.push(groupId)
    }
  }
  for (const [id, info] of Object.entries(modelsMap)) {
    if (!info?.recommended || variantToGroup.has(id) || seen.has(id)) continue
    seen.add(id)
    orderedIds.push(id)
  }

  const modelOptions = orderedIds.map((id) => {
    if (grouped[id]) {
      return { value: id, name: grouped[id].displayName || id }
    }
    return { value: id, name: modelsMap[id]?.displayName || id }
  })

  function resolveInitialSelection(savedModel?: string) {
    if (savedModel) {
      const id = Object.keys(modelsMap).find(id =>
        id === savedModel || modelsMap[id].model === savedModel
      )
      const restored = id && resolveVariant(id, '')
      if (restored && seen.has(restored.model)) {
        return { model: restored.model, thoughtLevel: restored.thoughtLevel }
      }
    }
    const settingModel = typeof settings?.model === 'string' ? settings.model : ''
    let variantId = resp.defaultAgentModelId || ''
    if (settingModel) {
      if (modelsMap[settingModel]) {
        variantId = settingModel
      } else {
        for (const [id, info] of Object.entries(modelsMap)) {
          if (info?.displayName === settingModel) {
            variantId = id
            break
          }
        }
      }
    }
    if (variantToGroup.has(variantId)) {
      const { groupId, level } = variantToGroup.get(variantId)!
      return { model: groupId, thoughtLevel: level }
    }
    if (grouped[variantId]) {
      return { model: variantId, thoughtLevel: groupDefaults.get(variantId) || 'high' }
    }
    if (variantId && modelsMap[variantId]) {
      return { model: variantId, thoughtLevel: '' }
    }
    const first = modelOptions[0]?.value || ''
    return { model: first, thoughtLevel: groupDefaults.get(first) || '' }
  }

  function resolveVariant(modelId: string, thoughtLevel: string) {
    if (grouped[modelId]) {
      const levels = grouped[modelId].supportedThinkingLevels || []
      const level = levels.some((l) => l.thinkingSuffix === thoughtLevel)
        ? thoughtLevel
        : groupDefaults.get(modelId) || levels[0]?.thinkingSuffix || ''
      const variantId = level ? `${modelId}-${level}` : modelId
      return {
        model: modelId,
        thoughtLevel: level,
        variantId,
        protoModel: modelsMap[variantId]?.model || null
      }
    }
    if (variantToGroup.has(modelId)) {
      const info = variantToGroup.get(modelId)!
      return {
        model: info.groupId,
        thoughtLevel: info.level,
        variantId: modelId,
        protoModel: modelsMap[modelId]?.model || null
      }
    }
    if (modelsMap[modelId]) {
      return {
        model: modelId,
        thoughtLevel: '',
        variantId: modelId,
        protoModel: modelsMap[modelId]?.model || null
      }
    }
    return null
  }

  function buildConfigOptions(selection: Selection, v2 = false) {
    const options = []
    if (modelOptions.length) {
      options.push({
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: selection.model,
        options: modelOptions
      })
    }
    const groupInfo = grouped[selection.model]
    if (
      groupInfo &&
      Array.isArray(groupInfo.supportedThinkingLevels) &&
      groupInfo.supportedThinkingLevels.length
    ) {
      options.push({
        id: 'thought_level',
        name: 'Reasoning Effort',
        category: 'thought_level',
        type: 'select',
        currentValue: selection.thoughtLevel,
        options: groupInfo.supportedThinkingLevels.map((l) => ({
          value: l.thinkingSuffix,
          name: l.thinkingDisplayName || l.thinkingSuffix
        }))
      })
    }
    options.push({
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      currentValue: selection.mode,
      options: [
        { value: 'auto', name: 'Auto' },
        { value: 'accept-edits', name: 'Accept Edits' },
        { value: 'plan', name: 'Plan' }
      ]
    })
    return v2 ? options.map(({ id, ...rest }) => ({ configId: id, ...rest })) : options
  }

  return { resolveInitialSelection, resolveVariant, buildConfigOptions, grouped }
}
