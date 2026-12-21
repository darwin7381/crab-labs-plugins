// A static screen, or the echoing terminal used by typed-command tests.
import './fixture-guard.mjs'

const screen = process.argv[2]
if (screen != null) {
  process.stdout.write(screen)
  setInterval(() => {}, 60_000)
} else {
  process.on('SIGINT', () => {}) // the session switch sends C-c
  process.stdin.pipe(process.stdout)
}
