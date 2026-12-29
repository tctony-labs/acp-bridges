// Mask single-line literals before looking at shell operators. Keep quoted words opaque
// even if they look like a program or a recipe. Reject syntax we cannot balance locally.
function shellLine(line: string) {
  const literals = /'[^']*'|"(?:[^"\\`]|\\.)*"|\\.|(?<=^|[ \t;|&()])#.*$/g
  const masked = line.replace(literals, token => token.startsWith('#') ? '' : '?')
  if (/['"\\`]/.test(masked)) return
  return masked.trim()
}

// Only accept a standalone final exec after complete setup statements. A last line
// alone can be cleanup, data for another command, or part of a conditional.
function mainCommand(lines: string[]) {
  const blocks: string[] = []
  let heredoc: { delimiter: string; stripTabs: boolean } | undefined
  let command: string | undefined
  for (const raw of lines) {
    if (heredoc) {
      const text = heredoc.stripTabs ? raw.replace(/^\t+/, '') : raw
      if (text === heredoc.delimiter) heredoc = undefined
      continue
    }

    // Leave the operator visible so a comment cannot introduce a fake heredoc.
    const here = /(?<!<)<<(-?)[ \t]*(['"]?)(\w+)\2[ \t]*$/.exec(raw)
    let line = shellLine(here ? raw.slice(0, here.index + 2) : raw)
    if (line === undefined) return
    if (!line) continue
    if (command) return
    if (here && line.endsWith('<<')) {
      heredoc = { delimiter: here[3], stripTabs: !!here[1] }
      line = line.slice(0, -2).trimEnd()
    }
    if (line.includes('<<')) return

    if (!heredoc && /^exec[ \t]+/.test(line)) {
      if (blocks.length) return
      command = line
      continue
    }

    // Allow simple substitutions and numeric ranges in setup (e.g. for loops).
    const setup = line.replace(/\$\([^()]*\)|\{\d+\.\.\d+\}/g, '?')
    if (/[(){}]|(?:&&|\|)$/.test(setup)) return
    for (const part of setup.split(/[;&|]/)) {
      const head = part.trim().split(/[ \t]/, 1)[0]
      if (head === 'if') blocks.push('fi')
      if (['for', 'while', 'until'].includes(head)) blocks.push('done')
      if (['fi', 'done'].includes(head) && blocks.pop() !== head) return
      if (['case', 'select', 'function', 'exec'].includes(head)) return
    }
  }
  if (!heredoc && !blocks.length) return command
}

export function backgroundCommandTitle(value: unknown): string | undefined {
  if (typeof value !== 'string' || /\0|\r(?!\n)/.test(value)) return
  const lines = value.trim().split(/\r?\n/)
  const command = lines.length === 1 ? shellLine(lines[0]) : mainCommand(lines)
  if (!command || /[;&|<>]/.test(command)) return

  const [program, recipe] = command.replace(/^exec[ \t]+/, '').split(/[ \t]+/, 2)
  if (!/^[\w.+/-]+$/.test(program)) return
  const name = program.split('/').pop()
  if (!name || !/^[\w][\w.+-]{0,47}$/.test(name)) return
  if (/^(set|export|cd|exec|if|for|while|until|case|then|do|else|elif|fi|done)$/.test(name)) return

  // A literal just recipe identifies the task. All other arguments stay private.
  if (name === 'just' && recipe && /^[a-zA-Z_][\w-]{0,39}$/.test(recipe)) {
    return 'just ' + recipe
  }
  return name
}
