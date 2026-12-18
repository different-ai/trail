// Run inside a disposable 1280x480 Xvfb display, never a user's X session.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

assert.ok(process.env.XAUTHORITY?.includes('xvfb-run.'), 'Run with xvfb-run')
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'trail-x11-'))
const env = { ...process.env, TRAIL_HOME: home, XDG_SESSION_TYPE: 'x11', WAYLAND_DISPLAY: '' }
const cli = (...args) => execFileSync(process.execPath, ['trail.mjs', ...args], {
  env, encoding: 'utf8', timeout: 30000, stdio: 'pipe',
}).trim()
const settings = () => fs.readFileSync(path.join(home, 'config.json'), 'utf8')
const status = () => JSON.parse(cli('status'))

try {
  const output = execFileSync('xrandr', ['--query'], { encoding: 'utf8' }).match(/^(\S+) connected/m)[1]
  execFileSync('xrandr', ['--setmonitor', 'Left', '640/169x480/127+0+0', output])
  execFileSync('xrandr', ['--setmonitor', 'Right', '640/169x480/127+640+0', 'none'])
  console.log(cli('start', '--backend', 'native', '--minutes', '0.2', '--fps', '5'))
  assert.equal(status().backend, 'x11')
  assert.deepEqual(status().screens.map((s) => s.screen), [0, 1])
  await delay(13000)
  console.log(cli('stop'))
  const before = settings()
  assert.throws(() => cli('start', '--backend', 'native', '--screen', '999', '--fps', '10'), /Screen 999 not found/)
  assert.equal(settings(), before)
  assert.equal(status().recording, false)
  const clips = cli('clip', '--last', '11').split('\n')
  assert.equal(clips.length, 2)
  for (const clip of clips) {
    const { streams } = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-count_frames',
      '-show_entries', 'stream=width,height,nb_read_frames', '-of', 'json', clip]))
    console.log(path.basename(clip), streams)
    assert.deepEqual(streams, [{ width: 640, height: 480, nb_read_frames: '55' }])
  }
  console.log(cli('start', '--screen', '1', '--backend', 'native'))
  assert.deepEqual(status().screens.map((s) => s.screen), [1])
} finally {
  cli('stop')
  fs.rmSync(home, { recursive: true, force: true })
}
