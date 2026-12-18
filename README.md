# Trail

**Short-term screen memory for your agent.**

Trail keeps the last five minutes of your screens on your machine. When a bug
happens, save an MP4 or give your agent a sequence of screenshots. You don't
have to reproduce it to show what happened.

> “Check Trail. And fix the bug I just saw”

[![A clock runs backward as two mandarins jump out of a shopping basket](docs/rewind.webp)](https://github.com/different-ai/trail/releases/download/v0.1.0/trail-demo.mp4)

[Watch the 24-second demo](https://github.com/different-ai/trail/releases/download/v0.1.0/trail-demo.mp4) · [Platform setup and test coverage](#capture-backends)

## Quick start

Install Node.js 18+ with npm and a recent FFmpeg with `ffprobe`, `setts` and
`libx264`. Trail has no npm dependencies.

- **[macOS 13+](#macos-13):** `brew install node ffmpeg`. For native capture,
  install the Apple Command Line Tools with `xcode-select --install`.
- **[Linux](#linux):** Install the GStreamer packages for X11 or Wayland.
- **[Windows](#windows):** Use an FFmpeg build with `gfxcapture` or `ddagrab`.

Install Trail from GitHub for native capture. **Start it before the bug
happens.** Already using v0.1.0? [Follow the upgrade steps](#upgrading-from-v010).

```sh
npm install -g https://github.com/different-ai/trail/archive/refs/heads/main.tar.gz
trail start
trail status
```

Grant screen recording permission if prompted. On Wayland, select the displays
to share. In `trail status`, look for `"recording": true`, the active `backend`
and an entry under `screens` for each recorded display.

## When something goes wrong

```sh
trail clip --last 120                # Save the last two minutes as MP4
trail frames --last 30               # Sample the last 30 seconds as JPEGs
trail frames --last 20 --every 1     # Inspect the last 20 seconds more closely
trail clip --last 60 --screen 1 -o bug.mp4
```

Each command prints local paths. `--last` and `--every` are in seconds.
`frames` also saves the source clip in the output directory. A filename like
`ago-042s-screen1.jpg` means roughly 42 seconds before the end of the
export on the second screen. Clip boundaries can vary slightly with keyframes.

### Give your agent context

Use an agent that can run local commands and read images. Try this prompt:

> Check Trail for the export bug I just hit. Run `trail frames --last 120
> --every 5`, review the images in order, and tell me what happened just
> before the error. Then check the code for the cause.

Trail supplies the recording. Your agent handles the diagnosis, issue report
or code change.

## Recording controls

| Command | What it does |
| --- | --- |
| `trail start` | Start in the background. Defaults: 5 minutes, 5 fps, up to 1920 pixels wide, all screens. |
| `trail start --minutes 10 --screen 0` | Keep ten minutes from the first display. |
| `trail start --backend native` | Require native capture; report an error if setup is missing. |
| `trail start --backend ffmpeg` | Use the compatibility recorder on macOS, X11 or Windows. |
| `trail status` | Show the active backend and approximate buffer size per screen as JSON. |
| `trail stop` | Stop a manually started recorder. |
| `trail install` | Start now and at login on macOS or Linux X11 using the last saved settings. |
| `trail uninstall` | Stop the login service and remove automatic startup. |
| `trail wipe` | Delete the buffer and default exports. On Windows, stop recording first. |

Stop before changing settings. If you used `trail install`, use
`trail uninstall` to stop: the login service can restart a stopped process.
A new recording replaces the previous buffer once every selected screen has
delivered footage. A failed start keeps the previous settings and buffer.

### Upgrading from v0.1.0

The [v0.1.0 release](https://github.com/different-ai/trail/releases/tag/v0.1.0)
uses the older recorder. **Save any footage you need first.** For the default
five-minute buffer, run `trail clip --last 300`.

1. Run `trail stop`, or `trail uninstall` if you set up recording at login.
2. Run the `npm install` command in [Quick start](#quick-start).
3. Run `trail start` with your preferred settings, or `trail install` to
   restore recording at login. A plain `trail start` records all screens.
4. Check `trail status` to see which recorder started.

## What gets recorded?

Trail records the screen and, when supported, the pointer, without audio. All visible content,
including private messages and passwords, can appear in the recording. Trail
doesn't upload anything. An agent you ask to read the files may send them to
its model provider.

Recordings live under `~/.trail` by default. While recording, Trail overwrites
old segments in a ring. **Saved clips and frames persist** until you remove
them. To clear local history, stop recording and run `trail wipe`. Files you
saved elsewhere with `-o` are yours to remove separately.

## Capture backends

| Platform | Tested | Coverage |
| --- | --- | --- |
| macOS | Yes | ScreenCaptureKit and VideoToolbox on Apple silicon, one display. |
| Windows | Yes | GDI fallback on Windows Server 2025. Graphics Capture and DXGI still need a Direct3D desktop test. |
| Linux | Yes | Two virtual X11 monitors. PipeWire tested with two streams and a simulated portal, not the desktop picker. |

`trail start` defaults to `--backend auto`, which prefers native capture.
Use `trail start --backend native` to require it. Native capture records all
selected displays at once, with separate `-screen0`, `-screen1`, … exports.
Use `--screen N` to pick one at recording or export time, starting at `0`.
Reconnecting monitors can change their numbers and restart the buffer.

### macOS 13+

On first start, Trail uses the Apple Command Line Tools or Xcode to compile
its Swift helper and caches it in `~/.trail/bin`. Allow screen recording in
**System Settings → Privacy & Security → Screen & System Audio Recording**.
Look for `"backend": "screencapturekit"` in `trail status`.

**ScreenCaptureKit** sends frames to the **VideoToolbox** hardware H.264
encoder. FFmpeg runs at setup and export time. Here's how the two recorders
compared in a 34-second test on one Apple silicon Mac (one display, 1920
pixels wide, 5 fps):

| Recorder | Memory | CPU (% of one core) |
| --- | ---: | ---: |
| ScreenCaptureKit + VideoToolbox | 26 MB | 0.24% |
| AVFoundation + FFmpeg | 615 MB | 8.82% |

These measurements cover Trail's processes and exclude macOS graphics and
encoding services.

### Linux

The native helper uses Python 3, PyGObject, GStreamer and `x264enc`.
On recent Debian or Ubuntu systems:

```sh
sudo apt install python3-gi gir1.2-gstreamer-1.0 gstreamer1.0-plugins-base \
  gstreamer1.0-plugins-good gstreamer1.0-plugins-ugly gstreamer1.0-pipewire x11-xserver-utils
```

- **Wayland** (`pipewire`): run `trail start` in your graphical session.
  Your desktop needs a working ScreenCast portal and PipeWire. Choose all
  desired displays in the system picker. `--screen N` indexes that selection.
  Ending the share stops Trail. There is no automatic login capture or
  XWayland fallback.
- **X11** (`x11`): XRandR enumerates monitors; `ximagesrc` uses XDamage
  where available. Login startup requires a systemd user session.
  Compatibility capture (`x11grab`) records the whole desktop as one image.

### Windows

Use an FFmpeg build with `gfxcapture` (Windows.Graphics.Capture) or
`ddagrab` (DXGI Desktop Duplication). Trail uses PowerShell to count displays
and FFmpeg to run the native capture filters and encode with `libx264`.
For all-screen capture, Trail tries Graphics Capture, then DXGI, then GDI
in auto mode. DXGI may miss displays attached to a different GPU or rotate
portrait displays. GDI captures the desktop as one image and rejects single
display requests. Windows requires `trail stop` before `trail wipe` and
does not support automatic login capture.

## Test Trail with your agent

> Test Trail in a fresh temporary `TRAIL_HOME`. Check each display, export
> a clip and frames, then stop the test recorder and remove its files.
> If anything fails, report the OS, backend from `trail status`, steps to
> reproduce, and expected vs. actual behavior. Open a PR with a regression
> test if you have a fix. Keep recordings and private paths out of the report.

[Report a bug](https://github.com/different-ai/trail/issues/new) ·
[Open a pull request](https://github.com/different-ai/trail/compare)

## Development

From a checkout, run `node trail.mjs --help` or `npm install -g .` to
use the local code as `trail`.

`npm run check` runs the CLI and export tests against synthetic video.
For a live test, set `TRAIL_HOME` to a fresh directory in your shell before
running `trail start --backend native`. Use the same directory for `status`,
`clip`, `frames`, `stop` and `wipe` so the test has its own buffer.

## License

[MIT](LICENSE)
