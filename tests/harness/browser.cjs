const fs = require('node:fs')
const { join } = require('node:path')

function browser(home) {
  const path = join(home, process.platform === 'darwin' ? 'open' : 'xdg-open')
  fs.writeFileSync(path, '#!/bin/sh\n' +
    '[ "$1" = "https://example.invalid/login?state=private-value" ] || exit 1\n' +
    'echo opened >> "$HOME/opened"\n', { mode: 0o700 })
  return () => fs.existsSync(join(home, 'opened'))
}

module.exports = { browser }
