#!/usr/bin/env node
// trail: an always-on screen recorder that only keeps the last few minutes.
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'
import { capturePlan, isWayland, SEG_SECONDS } from './capture.mjs'

const HOME = path.resolve(process.env.TRAIL_HOME || path.join(os.homedir(), '.trail'))
const PID_FILE = path.join(HOME, 'pid.json')
const CONFIG_FILE = path.join(HOME, 'config.json')
const LOG_FILE = path.join(HOME, 'capture.log')
const SELF = fileURLToPath(import.meta.url)
const DEFAULTS = { minutes: 5, fps: 5, width: 1920, screen: 'all', backend: 'auto' }
const LABEL = 'dev.trail.recorder'

const HELP = `trail - keeps the last few minutes of your screens, on your machine only

  trail start [--minutes 5] [--fps 5] [--width 1920] [--screen all]
                           start recording in the background. Every screen is
                           recorded; --screen 0 records only the first one
              [--backend auto|native|ffmpeg]
                           prefer native capture, require it, or use compatibility
                           capture. On Wayland select displays in the system picker.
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
  if (value === true || !Number.isFinite(n) || n <= 0) die(`--${name} needs a positive number`)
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

function validate(cfg) {
  if (!['auto', 'native', 'ffmpeg'].includes(cfg.backend)) die('--backend must be auto, native or ffmpeg')
  if (!Number.isInteger(cfg.fps) || cfg.fps < 1 || cfg.fps > 120) die('--fps must be an integer from 1 to 120')
  if (!Number.isInteger(cfg.width) || cfg.width < 2 || cfg.width > 16384) die('--width must be an integer from 2 to 16384')
  if (cfg.screen !== 'all' && (!Number.isInteger(cfg.screen) || cfg.screen < 0)) die('--screen must be all or a zero-based display number')
  if (!Number.isFinite(cfg.minutes) || cfg.minutes <= 0 || cfg.minutes > 1440) die('--minutes must be positive and at most 1440')
  cfg.width -= cfg.width % 2
}

function screenNumber(value) {
  if (value === undefined || value === 'all') return 'all'
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) die('--screen needs a display number or all')
  return Number(value)
}

// A replacement records into the other ring until every display delivers
// data. The saved config selects both the footage and its playback clock.
function segmentDir(cfg) {
  return path.join(HOME, cfg.alternate ? 'segments-next' : 'segments')
}

function writeJson(file, value) {
  const tmp = `${file}.${process.pid}`
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2))
  fs.renameSync(tmp, file)
}

// Segments are a ring, so order them by when they were last written.
function freshSegments(config, screen) {
  const dir = path.join(segmentDir(config), `screen-${screen}`)
  if (!fs.existsSync(dir)) return []
  const oldest = Date.now() - (config.minutes * 60 + 2 * SEG_SECONDS) * 1000
  return fs
    .readdirSync(dir)
    .filter((name) => /^seg-\d+\.(ts|h264)$/.test(name))
    .map((name) => {
      const file = path.join(dir, name)
      const stat = fs.statSync(file, { throwIfNoEntry: false })
      return stat && { file, mtime: stat.mtimeMs, size: stat.size }
    })
    .filter((seg) => seg && seg.mtime >= oldest && seg.size > 0)
    .sort((a, b) => a.mtime - b.mtime)
}

// Screens that have footage right now, lowest number first.
function recordedScreens(config) {
  const dir = segmentDir(config)
  if (!fs.existsSync(dir)) return []
  return fs
    .readdirSync(dir)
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
  if (runningPids()) return console.log('already recording. To change settings: trail stop, then trail start again')
  const next = {
    minutes: num(args.minutes, DEFAULTS.minutes, 'minutes'),
    fps: num(args.fps, DEFAULTS.fps, 'fps'),
    width: num(args.width, DEFAULTS.width, 'width'),
    screen: screenNumber(args.screen),
    backend: args.backend ?? DEFAULTS.backend,
  }
  validate(next)
  needFfmpeg()
  fs.mkdirSync(HOME, { recursive: true, mode: 0o700 })
  if (process.platform === 'linux' && isWayland()) {
    if (next.backend === 'ffmpeg') die('Wayland requires portal capture. Use --backend native.')
    console.error('Select the displays to record in the system screen-sharing dialog.')
  }
  fs.writeFileSync(LOG_FILE, '')
  const log = fs.openSync(LOG_FILE, 'a')
  const child = spawn(process.execPath, [SELF, 'run', JSON.stringify(next)], { detached: true, stdio: ['ignore', log, log], windowsHide: true })
  fs.closeSync(log)
  child.unref()
  confirmRecording(next, 'recording', child.pid)
}

// Only say it is recording once frames from every screen have landed on disk.
function confirmRecording(cfg, message, expectedPid) {
  const deadline = Date.now() + (process.platform === 'linux' && isWayland() ? 120000 : 100000)
  const cancel = () => {
    if (expectedPid && runningPids()?.supervisor === expectedPid) stop()
    process.exit(130)
  }
  process.once('SIGINT', cancel)
  const poll = setInterval(() => {
    const state = runningPids()
    const wanted = state?.screens
    if (wanted?.length && (!expectedPid || state.supervisor === expectedPid) && alive(state.recorder)) {
      clearInterval(poll)
      process.removeListener('SIGINT', cancel)
      if (cfg.backend === 'auto' && ['gdigrab', 'avfoundation', 'x11grab'].includes(state.backend)) {
        console.error(`Using compatibility capture. See ${LOG_FILE} for details.`)
      }
      console.log(`${message}: ${wanted.length === 1 ? '1 screen' : `${wanted.length} screens`}, keeping the last ${cfg.minutes} min (${state.backend})`)
    } else if ((expectedPid && !alive(expectedPid)) || Date.now() > deadline) {
      clearInterval(poll)
      if (expectedPid && state?.supervisor === expectedPid) stop()
      const log = fs.existsSync(LOG_FILE) ? fs.readFileSync(LOG_FILE, 'utf8').trim().slice(-2000) : ''
      const hint = process.platform === 'darwin' && !log.includes('not found') ? '\nCheck Screen Recording permission. For compatibility capture use trail start --backend ffmpeg.' : ''
      die(`could not start recording.${log ? `\n${log}` : ''}${hint}`)
    }
  }, 300)
}

// A single recorder owns all displays. Helpers announce their selected
// screens after permission is granted; exit 75 requests rediscovery.
function run(cfg = config()) {
  validate(cfg)
  if (runningPids()) die('already recording')
  fs.mkdirSync(HOME, { recursive: true, mode: 0o700 })
  let child
  let timer
  let startup
  let pending
  const writeState = (state) => {
    writeJson(PID_FILE, { supervisor: process.pid, ...state })
  }
  const shutdown = (code = 0) => {
    child?.kill('SIGKILL')
    if (readJson(PID_FILE)?.supervisor === process.pid) {
      if (pending) fs.rmSync(pending, { recursive: true, force: true })
      fs.rmSync(PID_FILE, { force: true })
    }
    process.exit(code)
  }
  const launch = (backend = cfg.backend, skipGraphicsCapture = false) => {
    writeState({})
    const saved = config()
    const previous = segmentDir(saved)
    cfg.alternate = !saved.alternate && fs.existsSync(previous)
    const dir = segmentDir(cfg)
    let plan
    try {
      plan = capturePlan({ ...cfg, backend }, HOME, dir, skipGraphicsCapture)
    } catch (error) {
      console.error(error.message)
      return shutdown(1)
    }
    pending = dir
    fs.rmSync(dir, { recursive: true, force: true })
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    for (const screen of plan.screens || []) fs.mkdirSync(path.join(dir, `screen-${screen}`), { recursive: true })
    const log = fs.openSync(LOG_FILE, 'a')
    child = spawn(plan.command, plan.args, { stdio: ['ignore', plan.screens ? log : 'pipe', log], windowsHide: true })
    fs.closeSync(log)
    const state = { recorder: child.pid, backend: plan.backend }
    writeState(state)
    const announce = (screens) => {
      startup = setInterval(() => {
        if (!screens.every((i) => freshSegments(cfg, i).length)) return
        clearInterval(startup)
        if (readJson(PID_FILE)?.supervisor !== process.pid) return shutdown(1)
        writeJson(CONFIG_FILE, cfg)
        pending = null
        writeState({ ...state, screens })
        if (dir !== previous) fs.rmSync(previous, { recursive: true, force: true })
      }, 200)
    }
    if (plan.screens) announce(plan.screens)
    if (child.stdout) {
      const lines = createInterface({ input: child.stdout })
      lines.once('line', (line) => {
        try {
          const screens = JSON.parse(line)
          if (Array.isArray(screens) && screens.length && screens.every(Number.isInteger)) return announce(screens)
        } catch {}
        console.error('Invalid capture response')
        shutdown(1)
      })
    }
    let changed = false
    if (plan.changed) {
      timer = setInterval(() => {
        try {
          changed = plan.changed()
          if (changed) child.kill('SIGKILL')
        } catch {}
      }, 30000)
    }
    child.on('error', (error) => {
      console.error(error.message)
      shutdown(1)
    })
    child.on('close', (code) => {
      clearInterval(timer)
      clearInterval(startup)
      child = null
      // Never reopen the Wayland picker when the user stops sharing.
      if (plan.backend === 'pipewire' || (!plan.screens && code !== 75)) return shutdown(code || 0)
      if (plan.screens && !changed && pending) {
        // On hybrid GPUs DXGI may see only some outputs. Don't silently
        // substitute the entire desktop for an explicitly requested display.
        if (cfg.screen === 'all') {
          if (plan.backend === 'gfxcapture') return launch(backend, true)
          if (plan.backend === 'ddagrab' && backend === 'auto') return launch('ffmpeg')
        }
        return shutdown(1)
      }
      writeState({})
      setTimeout(launch, 3000)
    })
  }
  process.on('SIGTERM', () => shutdown())
  process.on('SIGINT', () => shutdown())
  launch()
}

function stop() {
  const pids = runningPids()
  if (!pids) return false
  // Also handle supervisors started by v0.1.0.
  for (const [pid, signal] of [[pids.supervisor, 'SIGTERM'], ...[pids.recorder ?? pids.ffmpeg].flat().map((pid) => [pid, 'SIGKILL'])]) {
    if (!pid) continue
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
  const pids = runningPids()
  const backend = pids?.backend ?? (pids?.ffmpeg ? 'ffmpeg' : null)
  const recording = alive(pids?.recorder ?? pids?.ffmpeg) && Boolean(pids?.ffmpeg || pids?.screens?.length)
  console.log(JSON.stringify({ recording, backend, keepsMinutes: cfg.minutes, screens, folder: HOME }, null, 2))
}

function stamp() {
  return new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
}

// Which screens a clip or frames command covers: all with footage, or --screen N.
function pickScreens(args) {
  const screen = screenNumber(args.screen)
  const recorded = recordedScreens(config())
  if (recorded.length === 0) die(runningPids() ? 'nothing buffered yet, wait a few seconds' : 'not recording. Run: trail start')
  if (screen === 'all') return recorded
  if (!recorded.includes(screen)) die(`no footage from screen ${args.screen} (have: ${recorded.join(', ')})`)
  return [screen]
}

// Joins one screen's newest segments and trims to the last N seconds.
function makeClip(seconds, out, screen) {
  const cfg = config()
  seconds = Math.min(seconds, cfg.minutes * 60)
  const segs = freshSegments(cfg, screen).slice(-(Math.ceil(seconds / SEG_SECONDS) + 1))
  if (!segs.length) die(`no footage from screen ${screen}`)
  fs.mkdirSync(path.dirname(out), { recursive: true })
  const list = path.join(HOME, `concat-${process.pid}.txt`)
  const paths = segs.map((seg) => path.relative(HOME, seg.file).split(path.sep).join('/'))
  fs.writeFileSync(list, paths.map((file) => `file '${file}'`).join('\n'))
  // An indexed intermediate lets a one-second export seek to a preceding
  // keyframe. Seeking directly in transport streams can yield an empty MP4.
  const joined = path.join(HOME, `joined-${process.pid}.mp4`)
  let failure
  try {
    // Give each raw frame one tick in both setts and the MP4 track. Keep
    // the movie clock divisible by the frame rate for frame-accurate seeks.
    const timing = segs[0].file.endsWith('.h264') ? [
      '-bsf:v', `setts=ts=N:duration=1:time_base=1/${cfg.fps}`,
      '-video_track_timescale', String(cfg.fps), '-movie_timescale', String(cfg.fps * 1000),
    ] : []
    let result = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'concat', '-i', list, '-c', 'copy', ...timing, joined], { encoding: 'utf8' })
    if (result.status !== 0) throw new Error(`could not read the recording\n${result.stderr}`)
    result = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-sseof', `-${seconds}`, '-i', joined, '-c', 'copy', '-movflags', '+faststart', out], { encoding: 'utf8' })
    if (result.status !== 0) throw new Error(`could not save the clip\n${result.stderr}`)
  } catch (error) {
    failure = error
  } finally {
    fs.rmSync(list, { force: true })
    fs.rmSync(joined, { force: true })
  }
  if (failure) die(failure.message)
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
  if (every < 0.001) die('--every must be at least 0.001 seconds')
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
      const ago = Math.max(0, length - index * every)
      const label = every < 1 ? ago.toFixed(3).padStart(7, '0') : String(Math.round(ago)).padStart(3, '0')
      const target = path.join(dir, `ago-${label}s${tag}.jpg`)
      fs.renameSync(path.join(dir, name), target)
      console.log(target)
    })
  }
}

function install() {
  if (process.platform === 'win32') die('Windows does not support automatic login capture. Use trail start.')
  if (process.platform === 'linux' && isWayland()) die('Wayland requires you to select displays. Use trail start after login.')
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
  case 'run': run(rest.length ? JSON.parse(rest[0]) : undefined); break
  case 'stop': console.log(stop() ? 'stopped' : 'not recording'); break
  case 'status': status(); break
  case 'clip': clip(args); break
  case 'frames': frames(args); break
  case 'install': install(); break
  case 'uninstall': uninstall(); break
  case 'wipe':
    if (process.platform === 'win32' && runningPids()) die('Run trail stop before wiping on Windows.')
    for (const name of ['clips', 'frames']) fs.rmSync(path.join(HOME, name), { recursive: true, force: true })
    for (const dir of [segmentDir({}), segmentDir({ alternate: true })]) {
      if (!fs.existsSync(dir)) continue
      for (const screen of fs.readdirSync(dir)) {
        for (const name of fs.readdirSync(path.join(dir, screen))) fs.rmSync(path.join(dir, screen, name), { force: true })
      }
    }
    console.log(runningPids() ? 'wiped (still recording)' : 'wiped')
    break
  default:
    console.log(HELP)
    process.exit(command && command !== 'help' && command !== '--help' && command !== '-h' ? 1 : 0)
}
