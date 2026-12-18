import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const macSource = fileURLToPath(new URL('./native/mac.swift', import.meta.url))
const linuxSource = fileURLToPath(new URL('./native/linux.py', import.meta.url))
export const SEG_SECONDS = 10

function probe(command, args, timeout = 10000) {
  return spawnSync(command, args, { encoding: 'utf8', windowsHide: true, timeout })
}

function macRecorder(home) {
  if (Number(os.release().split('.')[0]) < 22) throw new Error('ScreenCaptureKit requires macOS 13+ in Trail')
  const digest = createHash('sha256').update(fs.readFileSync(macSource)).digest('hex').slice(0, 16)
  const binary = path.join(home, 'bin', `capture-${process.arch}-${digest}`)
  if (fs.existsSync(binary)) return binary
  if (probe('/usr/bin/xcode-select', ['-p']).status !== 0) throw new Error('Install the Apple Command Line Tools with xcode-select --install')
  fs.mkdirSync(path.dirname(binary), { recursive: true, mode: 0o700 })
  const tmp = `${binary}.${process.pid}`
  const arch = process.arch === 'arm64' ? 'arm64' : 'x86_64'
  const build = probe('/usr/bin/xcrun', ['swiftc', '-O', '-parse-as-library', '-target', `${arch}-apple-macos13.0`, macSource, '-o', tmp], 90000)
  if (build.status !== 0) {
    fs.rmSync(tmp, { force: true })
    throw new Error(`Could not build ScreenCaptureKit helper: ${build.error?.message || build.stderr.trim()}`)
  }
  fs.renameSync(tmp, binary)
  return binary
}

function screensFor(screen, count) {
  if (!count) throw new Error('No active screens found')
  if (screen === 'all') return Array.from({ length: count }, (_, i) => i)
  if (!Number.isInteger(screen) || screen < 0 || screen >= count) throw new Error(`Screen ${screen} not found (${count} available)`)
  return [screen]
}

function ffmpegDisplays(backend) {
  if (backend === 'avfoundation') {
    const result = probe('ffmpeg', ['-hide_banner', '-f', 'avfoundation', '-list_devices', 'true', '-i', ''])
    return [...(result.stderr || '').matchAll(/\] Capture screen \d+/g)].length
  }
  if (backend === 'gfxcapture' || backend === 'ddagrab') {
    const result = probe('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      'Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Screen]::AllScreens.Length'])
    if (!Number.isInteger(Number(result.stdout)) || !Number(result.stdout)) {
      throw new Error('Could not enumerate Windows displays. Try --backend ffmpeg for desktop capture.')
    }
    return Number(result.stdout)
  }
  return 1
}

function slots(config) {
  return Math.ceil(config.minutes * 60 / SEG_SECONDS) + 1
}

// Windows.Graphics.Capture and DXGI deliver GPU surfaces. Download only
// after capture, then use the same scaling and segment muxer as legacy inputs.
export function ffmpegArgs(backend, cfg, screens, dir) {
  const args = ['-hide_banner', '-loglevel', 'warning', '-nostdin']
  const rate = String(cfg.fps)
  const scale = `fps=${rate},scale='trunc(min(${cfg.width},iw)/2)*2':-2`
  const gpu = backend === 'gfxcapture' || backend === 'ddagrab'
  if (gpu) {
    const graphs = screens.map((screen) => {
      const source = backend === 'gfxcapture'
        ? `gfxcapture=monitor_idx=${screen}:max_framerate=${rate}:capture_cursor=1`
        : `ddagrab=output_idx=${screen}:framerate=${rate}:draw_mouse=1`
      return `${source},hwdownload,format=bgra,${scale}[screen${screen}]`
    })
    args.push('-filter_complex', graphs.join(';'))
  } else {
    for (const screen of screens) {
      if (backend === 'avfoundation') args.push('-f', backend, '-capture_cursor', '1', '-framerate', rate, '-i', `Capture screen ${screen}:none`)
      else args.push('-f', backend, '-framerate', rate, '-i', backend === 'gdigrab' ? 'desktop' : process.env.DISPLAY)
    }
  }
  screens.forEach((screen, input) => {
    args.push('-map', gpu ? `[screen${screen}]` : `${input}:v`)
    if (!gpu) args.push('-vf', scale)
    args.push(
      '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-crf', '30', '-pix_fmt', 'yuv420p',
      '-g', String(cfg.fps * 2), '-f', 'segment', '-segment_time', String(SEG_SECONDS),
      '-segment_wrap', String(slots(cfg)), '-segment_format', 'mpegts', '-segment_format_options', 'flush_packets=1',
      path.join(dir, `screen-${screen}`, 'seg-%04d.ts'),
    )
  })
  return args
}

function ffmpegPlan(backend, cfg, dir) {
  if (cfg.screen !== 'all' && ['gdigrab', 'x11grab'].includes(backend)) {
    throw new Error(`${backend} records the entire desktop. Use --backend native to select a display.`)
  }
  const count = ffmpegDisplays(backend)
  const screens = screensFor(cfg.screen, count)
  return {
    backend, command: 'ffmpeg', args: ffmpegArgs(backend, cfg, screens, dir), screens,
    changed: () => ffmpegDisplays(backend) !== count,
  }
}

export function isWayland(env = process.env) {
  return env.XDG_SESSION_TYPE === 'wayland' || Boolean(env.WAYLAND_DISPLAY)
}

export function windowsBackend(filters, skipGraphicsCapture = false) {
  if (!skipGraphicsCapture && /\bgfxcapture\b/.test(filters)) return 'gfxcapture'
  if (/\bddagrab\b/.test(filters)) return 'ddagrab'
  throw new Error('Install FFmpeg with gfxcapture or ddagrab support')
}

export function capturePlan(cfg, home, dir, skipGraphicsCapture = false) {
  const args = [dir, cfg.fps, cfg.width, SEG_SECONDS, slots(cfg), cfg.screen].map(String)
  const legacy = cfg.backend === 'ffmpeg'
  const wayland = process.platform === 'linux' && isWayland()
  if (wayland && legacy) throw new Error('Wayland requires portal capture. Use --backend native.')
  if (process.platform === 'linux' && !wayland && !process.env.DISPLAY) throw new Error('No graphical Linux session found')
  if (!legacy) {
    try {
      if (process.platform === 'darwin') return { backend: 'screencapturekit', command: macRecorder(home), args }
      if (process.platform === 'linux') {
        const backend = wayland ? 'pipewire' : 'x11'
        const prefix = ['-I', linuxSource, backend]
        const check = probe('python3', [...prefix, '--check'])
        if (check.status !== 0) throw new Error(check.error?.message || check.stderr.trim())
        return { backend, command: 'python3', args: [...prefix, ...args] }
      }
      if (process.platform === 'win32') {
        const filters = probe('ffmpeg', ['-hide_banner', '-filters'])
        return ffmpegPlan(windowsBackend(filters.stdout || '', skipGraphicsCapture), cfg, dir)
      }
    } catch (error) {
      if (cfg.backend === 'native' || wayland || (cfg.screen !== 'all' && process.platform !== 'darwin')) throw error
      console.error(`Native capture unavailable: ${error.message}. Using compatibility capture.`)
    }
  }
  const fallback = { darwin: 'avfoundation', linux: 'x11grab', win32: 'gdigrab' }[process.platform]
  if (!fallback) throw new Error(`Unsupported platform: ${process.platform}`)
  return ffmpegPlan(fallback, cfg, dir)
}
