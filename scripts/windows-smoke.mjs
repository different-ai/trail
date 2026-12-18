// Run on an isolated Windows desktop. Only metadata reaches the CI log.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

assert.equal(process.platform, 'win32')
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'trail-windows-'))
const env = { ...process.env, TRAIL_HOME: home }
const powershell = ['-NoProfile', '-NonInteractive', '-STA', '-Command']
function run(command, ...args) {
  return execFileSync(command, args, { env, timeout: 110000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}
const trail = (...args) => run(process.execPath, 'trail.mjs', ...args)
const status = () => JSON.parse(trail('status'))

const pattern = spawn('powershell.exe', [...powershell, `
  Add-Type -AssemblyName System.Windows.Forms
  $form = New-Object System.Windows.Forms.Form
  $form.FormBorderStyle = 'None'
  $form.Bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
  $form.StartPosition = 'Manual'
  $form.TopMost = $true
  $form.BackColor = 'Red'
  $timer = New-Object System.Windows.Forms.Timer
  $timer.Interval = 1000
  $timer.add_Tick({ if ($form.BackColor.R -gt 100) { $form.BackColor = 'Blue' } else { $form.BackColor = 'Red' } })
  $timer.Start()
  [System.Windows.Forms.Application]::Run($form)
`], { env, stdio: 'inherit' })

function checkPattern(clip) {
  const pixels = execFileSync('ffmpeg', ['-v', 'error', '-i', clip, '-vf', 'scale=1:1',
    '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'], { env, timeout: 10000 })
  let red = 0
  let blue = 0
  for (let i = 0; i < pixels.length; i += 3) {
    if (pixels[i] > pixels[i + 2] + 60) red++
    if (pixels[i + 2] > pixels[i] + 60) blue++
  }
  console.log('Decoded pattern frames:', { red, blue })
  assert.ok(red >= 3 && blue >= 3, 'The desktop pattern was not visible in the clip')
}

try {
  console.log('Windows', os.release(), 'session', run('powershell.exe', ...powershell, '(Get-Process -Id $PID).SessionId'))
  console.log(run('ffmpeg', '-hide_banner', '-filters').split(/\r?\n/).filter(x => /gfxcapture|ddagrab/.test(x)))
  await delay(2000)
  assert.equal(pattern.exitCode, null)
  console.log(trail('start', '--width', '640', '--minutes', '0.5'))
  const { backend, recording, screens } = status()
  console.log({ backend, recording, screens })
  assert.ok(recording && screens.length)
  await delay(12500)
  const clip = trail('clip', '--last', '8', '--screen', '0')
  const { streams } = JSON.parse(run('ffprobe', '-v', 'error', '-count_frames', '-show_entries',
    'stream=codec_name,width,height,r_frame_rate,nb_read_frames', '-of', 'json', clip))
  console.log(streams)
  assert.equal(streams.length, 1)
  assert.equal(streams[0].codec_name, 'h264')
  assert.ok(Number(streams[0].nb_read_frames) >= 39)
  checkPattern(clip)
  const jpgs = trail('frames', '--last', '6', '--every', '2', '--screen', '0').split(/\r?\n/)
  assert.equal(jpgs.length, 3)
  for (const file of jpgs) assert.equal(fs.readFileSync(file).readUInt16BE(0), 0xffd8)
  console.log(`${backend}: verified MP4 and ${jpgs.length} JPEGs`)
  assert.throws(() => trail('wipe'), /trail stop before wiping/)
  assert.ok(status().recording)
  console.log(trail('stop'))
  assert.equal(status().recording, false)
  assert.throws(() => trail('start', '--backend', 'ffmpeg', '--screen', '0'), /entire desktop/)
  assert.equal(status().screens.length, screens.length)
  console.log(trail('wipe'))
  assert.deepEqual(status().screens, [])
  if (process.env.GITHUB_STEP_SUMMARY) {
    const description = backend === 'gdigrab' ? 'GDI fallback (Direct3D capture not verified)' : backend
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `Windows: ${description}. Verified changing colors in MP4, JPEG extraction, stop and wipe.\n`)
  }
} catch (error) {
  if (error.stderr) console.error(error.stderr.slice(-800))
  throw error
} finally {
  pattern.kill()
  try { trail('stop') } finally {
    const log = path.join(home, 'capture.log')
    if (fs.existsSync(log)) console.log(fs.readFileSync(log, 'utf8').slice(-1200))
    fs.rmSync(home, { force: true, recursive: true, maxRetries: 5 })
  }
}
