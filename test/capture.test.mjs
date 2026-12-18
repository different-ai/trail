import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { ffmpegArgs, isWayland, windowsBackend } from '../capture.mjs'

const cli = fileURLToPath(new URL('../trail.mjs', import.meta.url))

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "trail's test-"))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const trail = (...args) => execFileSync(process.execPath, [cli, ...args], {
    env: { ...process.env, TRAIL_HOME: home }, encoding: 'utf8', stdio: 'pipe',
  }).trim()
  return { home, trail }
}

function probe(file) {
  return JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-count_frames', '-show_entries',
    'stream=width,height,nb_read_frames,codec_name,r_frame_rate', '-of', 'json', file])).streams[0]
}

test('Wayland takes precedence over a simultaneous XWayland display', () => {
  assert.equal(isWayland({ DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0' }), true)
  assert.equal(isWayland({ DISPLAY: ':0', XDG_SESSION_TYPE: 'wayland' }), true)
  assert.equal(isWayland({ DISPLAY: ':0' }), false)
})

test('native and older buffers export at their original clock, including a one-second tail', (t) => {
  const { home, trail } = fixture(t)
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ fps: 7, minutes: 1 }))
  for (const [screen, format, ext] of [[0, 'h264', 'h264'], [1, 'mpegts', 'ts']]) {
    const dir = path.join(home, 'segments', `screen-${screen}`)
    fs.mkdirSync(dir, { recursive: true })
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=128x96:rate=7',
      // End the native stream one frame into a second, like a live export.
      '-frames:v', format === 'h264' ? '85' : '91', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '14',
      '-x264-params', 'repeat-headers=1:scenecut=0', '-f', 'segment',
      '-segment_time', '10', '-segment_format', format, path.join(dir, `seg-%04d.${ext}`)])
    // The last write wrapped around to the lowest slot number.
    const old = path.join(dir, `seg-0010.${ext}`)
    fs.renameSync(path.join(dir, `seg-0000.${ext}`), old)
    const time = new Date(Date.now() - 3500)
    fs.utimesSync(old, time, time)
    fs.writeFileSync(path.join(dir, 'seg-0000.part'), 'incomplete')
  }
  assert.throws(() => trail('clip', '--last', '1', '--screen', '-2'), /--screen needs/)
  assert.throws(() => trail('frames', '--screen'), /--screen needs/)
  const clips = trail('clip', '--last', '1').split(/\r?\n/)
  assert.equal(clips.length, 2)
  for (const [index, clip] of clips.entries()) {
    assert.ok(clip.endsWith(`-screen${index}.mp4`))
    const stream = probe(clip)
    assert.equal(stream.r_frame_rate, '7/1')
    assert.equal(Number(stream.nb_read_frames), 7)
  }
  const clip = trail('clip', '--last', '11', '--screen', '0')
  assert.equal(Number(probe(clip).nb_read_frames), 77)
  assert.equal(trail('frames', '--last', '8', '--every', '2').split(/\r?\n/).length, 8)
  const stills = trail('frames', '--last', '4', '--screen', '0', '--every', '0.5').split(/\r?\n/)
  assert.equal(new Set(stills).size, 8)
  assert.ok(stills.every((file) => fs.statSync(file).size > 0))
  trail('wipe')
  assert.deepEqual(JSON.parse(trail('status')).screens, [])
})

test('Windows chooses Graphics Capture, then DXGI, and records both outputs independently', (t) => {
  const { home } = fixture(t)
  assert.equal(windowsBackend(' ... ddagrab\n ... gfxcapture '), 'gfxcapture')
  assert.equal(windowsBackend(' ... ddagrab\n ... gfxcapture ', true), 'ddagrab')
  assert.equal(windowsBackend(' ... ddagrab '), 'ddagrab')
  assert.throws(() => windowsBackend(' ... buffer '), /gfxcapture/)
  for (const backend of ['gfxcapture', 'ddagrab']) {
    const dir = path.join(home, backend)
    for (const i of [0, 1]) fs.mkdirSync(path.join(dir, `screen-${i}`), { recursive: true })
    const args = ffmpegArgs(backend, { minutes: 1, fps: 5, width: 320 }, [0, 1], dir)
    const graph = args.indexOf('-filter_complex') + 1
    // Replace just the Windows-only D3D inputs. Run the real downstream
    // filter graph, scaling, output mapping and segmentation on any OS.
    args[graph] = args[graph].split(';').map((chain, i) => {
      assert.ok(chain.startsWith(backend === 'gfxcapture'
        ? `gfxcapture=monitor_idx=${i}:max_framerate=5` : `ddagrab=output_idx=${i}:framerate=5`))
      return chain.replace(/^.*?hwdownload,format=bgra,/, `testsrc2=size=640x${i ? 480 : 360}:rate=10:duration=2,`)
    }).join(';')
    execFileSync('ffmpeg', args)
    for (const i of [0, 1]) {
      const stream = probe(path.join(dir, `screen-${i}`, 'seg-0000.ts'))
      assert.equal(stream.width, 320)
      assert.equal(stream.height, i ? 240 : 180)
      assert.equal(stream.r_frame_rate, '5/1')
      assert.equal(stream.codec_name, 'h264')
    }
  }
})
