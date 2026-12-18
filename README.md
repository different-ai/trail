# Trail

**Short-term screen memory for your agent.**

Trail keeps the last five minutes of your screen in a local rolling buffer.
When you hit a bug, save what just happened as a video or ask your agent to
look at the frames.

> “Check Trail. I clicked once and got two items. Find the bug.”

[![A clock runs backward as two mandarins jump out of a shopping basket](docs/rewind.webp)](https://github.com/different-ai/trail/releases/download/v0.1.0/trail-demo.mp4)

[Watch the 24-second demo](https://github.com/different-ai/trail/releases/download/v0.1.0/trail-demo.mp4) · [Download v0.1.0](https://github.com/different-ai/trail/releases/tag/v0.1.0)

## Quick start

You need Node.js 18+ and FFmpeg with `ffprobe` and `libx264`. On macOS,
`brew install node ffmpeg` installs both. Trail is one JavaScript file with
no npm dependencies.

```sh
npm install -g https://github.com/different-ai/trail/releases/download/v0.1.0/trail-recorder-0.1.0.tgz
trail start
trail status
```

On macOS, allow screen recording in **System Settings → Privacy & Security →
Screen & System Audio Recording** if prompted. Check `trail status` for a
buffer on each screen. Trail needs to be running **before** the bug happens.

Prefer to run from source? Clone the repo and run `node trail.mjs --help`,
or use `npm install -g .` from the checkout.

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
| `trail start --minutes 10 --screen 0` | Start with a ten-minute buffer on the first Mac display. |
| `trail status` | Show the recorder state and approximate buffer size per screen as JSON. |
| `trail stop` | Stop a manually started recorder. |
| `trail install` | Start now and at login using the last saved settings, or the defaults. |
| `trail uninstall` | Stop the login service and remove automatic startup. |
| `trail wipe` | Delete the buffer and default exports. Recording continues if still running. |

Stop before changing settings. If you used `trail install`, use
`trail uninstall` to stop: the login service can restart a stopped process.
Starting a new recording clears the previous buffer. Save clips you need first.

## What gets recorded?

Trail records the screen and pointer, without audio. All visible content,
including private messages and passwords, can appear in the recording. Trail
doesn't upload anything. An agent you ask to read the files may send them to
its model provider.

Recordings live under `~/.trail` by default. While recording, Trail overwrites
old segments in a ring. **Saved clips and frames persist** until you remove
them. To clear local history, stop recording and run `trail wipe`. Files you
saved elsewhere with `-o` are yours to remove separately.

## Platforms

- **macOS:** tested with two displays. Each gets its own video and frames,
  labeled `-screen0`, `-screen1`, and so on. Use `--screen` to select one.
- **Linux (X11):** experimental, captures the X desktop as one image.
  Login startup requires a systemd user session. Wayland isn't supported.
- **Windows:** experimental desktop capture. No automatic login service.

## License

[MIT](LICENSE)
