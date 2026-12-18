#!/usr/bin/env node
// trail: an always-on screen recorder that only keeps the last few minutes.
// One file, no dependencies besides ffmpeg. Nothing ever leaves the machine.
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HOME = process.env.TRAIL_HOME || path.join(os.homedir(), '.trail')
const SEG_DIR = path.join(HOME, 'segments')
const PID_FILE = path.join(HOME, 'pid.json')
const CONFIG_FILE = path.join(HOME, 'config.json')
const LOG_FILE = path.join(HOME, 'ffmpeg.log')
const SELF = fileURLToPath(import.meta.url)
const SEG_SECONDS = 10
const DEFAULTS = { minutes: 5, fps: 5, width: 1920, screen: 'all' }
const LABEL = 'dev.trail.recorder'

const HELP = `trail - keeps the last few minutes of your screens, on your machine only

  trail start [--minutes 5] [--fps 5] [--width 1920] [--screen all]
                           start recording in the background. Every screen is
                           recorded; --screen 0 records only the first one
  trail stop               stop recording
  trail status             is it running, and how much is buffered (JSON)
  trail clip   [--last 120] [--screen 0] [-o file.mp4]
                           save the last N seconds as a video, print its path
  trail frames [--last 60] [--every 2] [--screen 0] [-o dir]
                           save still images from the last N seconds, one every
                           few seconds, print their paths (oldest first)
  trail install            start automatically at login (macOS, Linux)
  trail uninstall          stop starting at login
  trail wipe               delete everything recorded

With more than one screen, clip and frames return one set per screen, with
-screen0, -screen1... in the file names.

For AI agents: you cannot watch video, so use "trail frames" and read the
images. File names say how long ago each one was taken (ago-042s.jpg = 42
seconds ago). Start wide (--last 120 --every 5), then zoom in on the moment
that matters (--last 20 --every 1). The mouse pointer is visible, which shows
which screen the person was working on.`

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '-o') out.out = argv[++i]
    else if (a.startsWith('--')) out[a.slice(2)] = argv[i + 1]?.startsWith('-') || argv[i + 1] === undefined ? true : argv[++i]
  }
  return out
}

function die(msg) {
  console.error(`trail: ${msg}`)
  process.exit(1)
}

function num(value, fallback, name) {
  if (value === undefined) return fallback
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) die(`--${name} needs a positive number`)
  return n
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

function alive(pid) {
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err.code === 'EPERM'
  }
}

function runningPids() {
  const pids = readJson(PID_FILE)
  return pids && alive(pids.supervisor) ? pids : null
}

function needFfmpeg() {
  if (spawnSync('ffmpeg', ['-version']).status !== 0) {
    die('ffmpeg not found. Install it first (macOS: brew install ffmpeg, Linux: apt install ffmpeg, Windows: winget install ffmpeg).')
  }
}

// How many separate screens can be recorded. Linux and Windows capture the
// whole desktop, every monitor included, as one picture.
function screenCount() {
  if (process.platform !== 'darwin') return 1
  const list = spawnSync('ffmpeg', ['-hide_banner', '-f', 'avfoundation', '-list_devices', 'true', '-i', ''], { encoding: 'utf8' }).stderr
  return [...list.matchAll(/\] Capture screen \d+/g)].length
}

// The screens this config asks for: every one, or just the one named.
function wantedScreens(config) {
  const count = screenCount()
  if (config.screen === 'all') return Array.from({ length: count }, (_, index) => index)
  if (!Number.isInteger(config.screen) || config.screen < 0 || config.screen >= count) die(`screen ${config.screen} not found (${count} available, numbered from 0)`)
  return [config.screen]
}

function captureInput(config, screen) {
  if (process.platform === 'darwin') return ['-f', 'avfoundation', '-capture_cursor', '1', '-framerate', String(config.fps), '-i', `Capture screen ${screen}:none`]
  if (process.platform === 'win32') return ['-f', 'gdigrab', '-framerate', String(config.fps), '-i', 'desktop']
  if (!process.env.DISPLAY) die('no X display found (Wayland is not supported yet)')
  return ['-f', 'x11grab', '-framerate', String(config.fps), '-i', process.env.DISPLAY]
}

function screenDir(screen) {
  return path.join(SEG_DIR, `screen-${screen}`)
}

// One ffmpeg for every screen: macOS stalls when two processes capture at once.
function ffmpegArgs(config, screens) {
  const args = ['-hide_banner', '-loglevel', 'warning', '-nostdin']
  for (const screen of screens) args.push(...captureInput(config, screen))
  screens.forEach((screen, input) => {
    args.push(
      '-map', `${input}:v`,
      '-vf', `fps=${config.fps},scale='min(${config.width},iw)':-2`,
      '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '30', '-pix_fmt', 'yuv420p',
      '-g', String(config.fps * 2),
      '-f', 'segment', '-segment_time', String(SEG_SECONDS),
      '-segment_wrap', String(Math.ceil((config.minutes * 60) / SEG_SECONDS) + 1),
      '-segment_format', 'mpegts', '-segment_format_options', 'flush_packets=1',
      path.join(screenDir(screen), 'seg-%04d.ts'),
    )
  })
  return args
}

// Segments are a ring, so order them by when they were last written.
function freshSegments(config, screen) {
  const dir = screenDir(screen)
  if (!fs.existsSync(dir)) return []
  const oldest = Date.now() - (config.minutes * 60 + 2 * SEG_SECONDS) * 1000
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.ts'))
    .map((name) => {
      const file = path.join(dir, name)
      const stat = fs.statSync(file)
      return { file, mtime: stat.mtimeMs, size: stat.size }
    })
    .filter((seg) => seg.mtime >= oldest && seg.size > 0)
    .sort((a, b) => a.mtime - b.mtime)
}

// Screens that have footage right now, lowest number first.
function recordedScreens(config) {
  if (!fs.existsSync(SEG_DIR)) return []
  return fs
    .readdirSync(SEG_DIR)
    .map((name) => /^screen-(\d+)$/.exec(name))
    .filter(Boolean)
    .map((match) => Number(match[1]))
    .filter((screen) => freshSegments(config, screen).length > 0)
    .sort((a, b) => a - b)
}

function config() {
  return { ...DEFAULTS, ...(readJson(CONFIG_FILE) || {}) }
}

// ---- commands ----

function start(args) {
  needFfmpeg()
  if (runningPids()) return console.log('already recording. To change settings: trail stop, then trail start again')
  const next = {
    minutes: num(args.minutes, DEFAULTS.minutes, 'minutes'),
    fps: num(args.fps, DEFAULTS.fps, 'fps'),
    width: num(args.width, DEFAULTS.width, 'width'),
    screen: args.screen === undefined || args.screen === 'all' ? 'all' : Number(args.screen),
  }
  wantedScreens(next)
  fs.mkdirSync(HOME, { recursive: true })
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(next, null, 2))
  const child = spawn(process.execPath, [SELF, 'run'], { detached: true, stdio: 'ignore', windowsHide: true })
  child.unref()
  confirmRecording(next, 'recording')
}

// Only say it is recording once frames from every screen have landed on disk.
function confirmRecording(cfg, message) {
  const wanted = wantedScreens(cfg)
  const deadline = Date.now() + 20000
  const poll = setInterval(() => {
    const missing = wanted.filter((screen) => freshSegments(cfg, screen).length === 0)
    if (missing.length === 0) {
      clearInterval(poll)
      console.log(`${message}: ${wanted.length === 1 ? '1 screen' : `${wanted.length} screens`}, keeping the last ${cfg.minutes} min`)
    } else if (Date.now() > deadline) {
      clearInterval(poll)
      const log = fs.existsSync(LOG_FILE) ? fs.readFileSync(LOG_FILE, 'utf8').trim() : ''
      const hint = process.platform === 'darwin' ? '\nOn macOS, allow screen recording under System Settings > Privacy & Security > Screen & System Audio Recording, then try again.' : ''
      console.error(`trail: nothing has been recorded yet from screen ${missing.join(', ')}.${hint}${log ? `\n${log}` : ''}`)
      process.exit(1)
    }
  }, 500)
}

// Foreground loop: keeps ffmpeg alive (it exits on sleep, display changes...)
// and restarts it when a screen is plugged in or removed.
function run() {
  needFfmpeg()
  const cfg = config()
  fs.rmSync(SEG_DIR, { recursive: true, force: true })
  fs.mkdirSync(SEG_DIR, { recursive: true })
  let child = null
  let recording = ''
  let stopping = false
  const wanted = () => {
    const count = screenCount()
    if (cfg.screen === 'all') return Array.from({ length: count }, (_, index) => index)
    return cfg.screen < count ? [cfg.screen] : []
  }
  const launch = () => {
    if (stopping) return
    const screens = wanted()
    if (screens.length === 0) return setTimeout(launch, 10000)
    for (const screen of screens) fs.mkdirSync(screenDir(screen), { recursive: true })
    const log = fs.openSync(LOG_FILE, 'w')
    child = spawn('ffmpeg', ffmpegArgs(cfg, screens), { stdio: ['ignore', log, log], windowsHide: true })
    fs.closeSync(log)
    recording = screens.join()
    fs.writeFileSync(PID_FILE, JSON.stringify({ supervisor: process.pid, ffmpeg: child.pid }))
    child.on('exit', () => setTimeout(launch, 3000))
  }
  const shutdown = () => {
    stopping = true
    child?.kill('SIGKILL')
    fs.rmSync(PID_FILE, { force: true })
    process.exit(0)
  }
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)
  launch()
  setInterval(() => {
    if (wanted().join() !== recording) child?.kill('SIGKILL')
  }, 30000)
}

function stop() {
  const pids = readJson(PID_FILE)
  if (!pids) return false
  // ffmpeg can hang on a capture that never delivers frames, so do not ask nicely.
  for (const [pid, signal] of [[pids.supervisor, 'SIGTERM'], ...[pids.ffmpeg].flat().map((pid) => [pid, 'SIGKILL'])]) {
    try {
      process.kill(pid, signal)
    } catch {}
  }
  fs.rmSync(PID_FILE, { force: true })
  return true
}

function status() {
  const cfg = config()
  const screens = recordedScreens(cfg).map((screen) => {
    const segs = freshSegments(cfg, screen)
    return {
      screen,
      bufferedSeconds: Math.min(segs.length * SEG_SECONDS, cfg.minutes * 60),
      megabytes: Math.round(segs.reduce((sum, seg) => sum + seg.size, 0) / 1e5) / 10,
    }
  })
  console.log(JSON.stringify({ recording: Boolean(runningPids()), keepsMinutes: cfg.minutes, screens, folder: HOME }, null, 2))
}

function stamp() {
  return new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
}

// Which screens a clip or frames command covers: all with footage, or --screen N.
function pickScreens(args) {
  const recorded = recordedScreens(config())
  if (recorded.length === 0) die(runningPids() ? 'nothing buffered yet, wait a few seconds' : 'not recording. Run: trail start')
  if (args.screen === undefined || args.screen === 'all') return recorded
  const screen = Number(args.screen)
  if (!recorded.includes(screen)) die(`no footage from screen ${args.screen} (have: ${recorded.join(', ')})`)
  return [screen]
}

// Joins one screen's newest segments and trims to the last N seconds.
function makeClip(seconds, out, screen) {
  const segs = freshSegments(config(), screen).slice(-(Math.ceil(seconds / SEG_SECONDS) + 1))
  fs.mkdirSync(path.dirname(out), { recursive: true })
  const list = path.join(HOME, `concat-${process.pid}.txt`)
  fs.writeFileSync(list, segs.map((seg) => `file '${seg.file.replace(/'/g, "'\\''")}'`).join('\n'))
  const joined = path.join(HOME, `joined-${process.pid}.ts`)
  try {
    let result = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', joined], { encoding: 'utf8' })
    if (result.status !== 0) die(`could not read the recording\n${result.stderr}`)
    result = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-sseof', `-${seconds}`, '-i', joined, '-c', 'copy', '-movflags', '+faststart', out], { encoding: 'utf8' })
    if (result.status !== 0) die(`could not save the clip\n${result.stderr}`)
  } finally {
    fs.rmSync(list, { force: true })
    fs.rmSync(joined, { force: true })
  }
  return out
}

function duration(file) {
  const result = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], { encoding: 'utf8' })
  return Number(result.stdout.trim()) || 0
}

function clip(args) {
  needFfmpeg()
  const seconds = num(args.last, 120, 'last')
  const screens = pickScreens(args)
  const out = path.resolve(typeof args.out === 'string' ? args.out : path.join(HOME, 'clips', `clip-${stamp()}.mp4`))
  const ext = path.extname(out)
  for (const screen of screens) {
    const file = screens.length === 1 ? out : `${out.slice(0, out.length - ext.length)}-screen${screen}${ext}`
    console.log(makeClip(seconds, file, screen))
  }
}

function frames(args) {
  needFfmpeg()
  const seconds = num(args.last, 60, 'last')
  const every = num(args.every, 2, 'every')
  const screens = pickScreens(args)
  const dir = path.resolve(typeof args.out === 'string' ? args.out : path.join(HOME, 'frames', stamp()))
  fs.mkdirSync(dir, { recursive: true })
  for (const screen of screens) {
    const tag = screens.length === 1 ? '' : `-screen${screen}`
    const video = makeClip(seconds, path.join(dir, `clip${tag}.mp4`), screen)
    const length = duration(video) || seconds
    const result = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', video, '-vf', `fps=1/${every}`, '-q:v', '4', path.join(dir, 'raw-%04d.jpg')], { encoding: 'utf8' })
    if (result.status !== 0) die(`could not save images\n${result.stderr}`)
    const raw = fs.readdirSync(dir).filter((name) => name.startsWith('raw-')).sort()
    raw.forEach((name, index) => {
      const ago = Math.max(0, Math.round(length - index * every))
      const target = path.join(dir, `ago-${String(ago).padStart(3, '0')}s${tag}.jpg`)
      fs.renameSync(path.join(dir, name), target)
      console.log(target)
    })
  }
}

function install() {
  needFfmpeg()
  fs.mkdirSync(HOME, { recursive: true })
  if (!fs.existsSync(CONFIG_FILE)) fs.writeFileSync(CONFIG_FILE, JSON.stringify(DEFAULTS, null, 2))
  stop()
  if (process.platform === 'darwin') {
    const plist = path.join(os.homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`)
    const xml = (text) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;')
    fs.mkdirSync(path.dirname(plist), { recursive: true })
    fs.writeFileSync(
      plist,
      `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key><array><string>${xml(process.execPath)}</string><string>${xml(SELF)}</string><string>run</string></array>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>${xml(process.env.PATH || '')}</string><key>TRAIL_HOME</key><string>${xml(HOME)}</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
</dict></plist>
`,
    )
    spawnSync('launchctl', ['unload', plist])
    const result = spawnSync('launchctl', ['load', plist], { encoding: 'utf8' })
    if (result.status !== 0) die(`could not register with launchd\n${result.stderr}`)
    return confirmRecording(config(), 'installed: recording now and at every login')
  }
  if (process.platform === 'linux') {
    const unit = path.join(os.homedir(), '.config', 'systemd', 'user', 'trail.service')
    fs.mkdirSync(path.dirname(unit), { recursive: true })
    fs.writeFileSync(
      unit,
      `[Unit]\nDescription=trail screen buffer\n\n[Service]\nExecStart="${process.execPath}" "${SELF}" run\nEnvironment=DISPLAY=${process.env.DISPLAY || ':0'} TRAIL_HOME=${HOME}\nRestart=always\n\n[Install]\nWantedBy=default.target\n`,
    )
    const result = spawnSync('systemctl', ['--user', 'enable', '--now', 'trail.service'], { encoding: 'utf8' })
    if (result.status !== 0) die(`could not register with systemd\n${result.stderr}`)
    return confirmRecording(config(), 'installed: recording now and at every login')
  }
  die('start at login is not supported on this system yet. Use: trail start')
}

function uninstall() {
  if (process.platform === 'darwin') {
    const plist = path.join(os.homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`)
    spawnSync('launchctl', ['unload', plist])
    fs.rmSync(plist, { force: true })
  } else if (process.platform === 'linux') {
    spawnSync('systemctl', ['--user', 'disable', '--now', 'trail.service'])
    fs.rmSync(path.join(os.homedir(), '.config', 'systemd', 'user', 'trail.service'), { force: true })
  }
  stop()
  console.log('uninstalled')
}

const [command, ...rest] = process.argv.slice(2)
const args = parseArgs(rest)
switch (command) {
  case 'start': start(args); break
  case 'run': run(); break
  case 'stop': console.log(stop() ? 'stopped' : 'not recording'); break
  case 'status': status(); break
  case 'clip': clip(args); break
  case 'frames': frames(args); break
  case 'install': install(); break
  case 'uninstall': uninstall(); break
  case 'wipe':
    for (const name of ['clips', 'frames']) fs.rmSync(path.join(HOME, name), { recursive: true, force: true })
    if (fs.existsSync(SEG_DIR)) {
      for (const screen of fs.readdirSync(SEG_DIR)) {
        for (const name of fs.readdirSync(path.join(SEG_DIR, screen))) fs.rmSync(path.join(SEG_DIR, screen, name), { force: true })
      }
    }
    console.log(runningPids() ? 'wiped (still recording)' : 'wiped')
    break
  default:
    console.log(HELP)
    process.exit(command && command !== 'help' && command !== '--help' && command !== '-h' ? 1 : 0)
}
