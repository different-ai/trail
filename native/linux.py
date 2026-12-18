"""Capture X11 monitors or user-selected Wayland streams with GStreamer."""

import json
import os
import re
import subprocess
import sys
import uuid
from pathlib import Path

try:
    import gi
    gi.require_version("Gst", "1.0")
    from gi.repository import Gio, GLib, Gst
except (ImportError, ValueError):
    sys.exit("Install Python 3, PyGObject and the GStreamer 1.0 introspection bindings.")


PORTAL = "org.freedesktop.portal.Desktop"
DESKTOP = "/org/freedesktop/portal/desktop"
SCREENCAST = "org.freedesktop.portal.ScreenCast"


def request(bus, method, signature, args, options):
    """Subscribe before sending the request, including for immediate replies."""
    token = "trail" + uuid.uuid4().hex
    options["handle_token"] = GLib.Variant("s", token)
    sender = bus.get_unique_name()[1:].replace(".", "_")
    expected = f"{DESKTOP}/request/{sender}/{token}"
    loop = GLib.MainLoop()
    response = []

    def received(_bus, _sender, path, _interface, _signal, parameters):
        if path == expected:
            response.extend(parameters.unpack())
            loop.quit()

    subscription = bus.signal_subscribe(PORTAL, "org.freedesktop.portal.Request", "Response",
                                        None, None, Gio.DBusSignalFlags.NONE, received)
    try:
        result = bus.call_sync(PORTAL, DESKTOP, SCREENCAST, method,
                               GLib.Variant(signature, (*args, options)), None,
                               Gio.DBusCallFlags.NONE, 10000, None)
        expected = result.unpack()[0]
        loop.run()
    finally:
        bus.signal_unsubscribe(subscription)
    if response[0] != 0:
        raise RuntimeError(f"Screen sharing cancelled or denied ({method})")
    return response[1]


def portal_sources(bus, closed):
    session = request(bus, "CreateSession", "(a{sv})", (), {
        "session_handle_token": GLib.Variant("s", "trail" + uuid.uuid4().hex),
    })["session_handle"]
    bus.signal_subscribe(PORTAL, "org.freedesktop.portal.Session", "Closed", session,
                         None, Gio.DBusSignalFlags.NONE, closed)
    modes = bus.call_sync(PORTAL, DESKTOP, "org.freedesktop.DBus.Properties", "Get",
                          GLib.Variant("(ss)", (SCREENCAST, "AvailableCursorModes")),
                          None, Gio.DBusCallFlags.NONE, 10000, None).unpack()[0]
    options = {"types": GLib.Variant("u", 1), "multiple": GLib.Variant("b", True)}
    if modes & 2:
        options["cursor_mode"] = GLib.Variant("u", 2)
    request(bus, "SelectSources", "(oa{sv})", (session,), options)
    streams = request(bus, "Start", "(osa{sv})", (session, ""), {})["streams"]
    handle, fds = bus.call_with_unix_fd_list_sync(
        PORTAL, DESKTOP, SCREENCAST, "OpenPipeWireRemote", GLib.Variant("(oa{sv})", (session, {})),
        None, Gio.DBusCallFlags.NONE, 10000, None, None)
    # The portal grants a restricted PipeWire connection. Keep the session
    # and its FD alive, and share the same connection across all the streams.
    fd = fds.get(handle.unpack()[0])
    sources = []
    for node, properties in streams:
        serial = properties.get("pipewire-serial")
        target = f"target-object={int(serial)}" if serial else f"path={int(node)}"
        sources.append(f"pipewiresrc fd={fd} {target} do-timestamp=true keepalive-time=200 ! "
                       "video/x-raw,pixel-aspect-ratio=1/1 ! videorate")
    return sources


def x11_sources():
    text = subprocess.check_output(["xrandr", "--listactivemonitors"], text=True, timeout=5)
    geometry = re.findall(r"(\d+)/\d+x(\d+)/\d+([+-]\d+)([+-]\d+)", text)
    sources = []
    for rect in geometry:
        width, height, x, y = map(int, rect)
        if x < 0 or y < 0:
            raise RuntimeError("X11 monitor has a negative root coordinate")
        sources.append(f"ximagesrc show-pointer=true use-damage=true startx={x} starty={y} "
                       f"endx={x + width - 1} endy={y + height - 1}")
    if not sources:
        raise RuntimeError("No active XRandR monitors")
    return sources


class Ring:
    def __init__(self, directory, frames, slots):
        self.directory = directory
        directory.mkdir(parents=True, exist_ok=True)
        self.frames = frames
        self.slots = slots
        self.count = 0
        self.file = None

    def write(self, sink):
        # Only compressed H.264 access units cross into Python. Write through
        # immediately so clips include the most recent, still-open segment.
        sample = sink.emit("pull-sample")
        buf = sample.get_buffer()
        try:
            data = buf.extract_dup(0, buf.get_size())
            if self.count % self.frames == 0:
                if buf.has_flags(Gst.BufferFlags.DELTA_UNIT):
                    raise RuntimeError("Expected an H.264 keyframe")
                if self.file:
                    self.file.close()
                slot = self.count // self.frames % self.slots
                path = self.directory / f"seg-{slot:04d}.h264"
                tmp = path.with_suffix(".part")
                tmp.write_bytes(data)
                tmp.replace(path)
                self.file = path.open("ab", buffering=0)
            else:
                self.file.write(data)
            self.count += 1
            return Gst.FlowReturn.OK
        except Exception as error:
            print(error, file=sys.stderr)
            return Gst.FlowReturn.ERROR


def pipeline(source, fps, width, ring):
    # Disable scene-cut keyframes so the two-second GOP divides each slot.
    pipe = Gst.parse_launch(
        f"{source} ! video/x-raw,framerate={fps}/1 ! videoscale ! "
        f"video/x-raw,width=(int)[2,{width},2],height=(int)[2,16384,2],pixel-aspect-ratio=1/1 ! "
        "videoconvert ! video/x-raw,format=I420 ! "
        f"x264enc tune=zerolatency speed-preset=ultrafast pass=qual quantizer=28 key-int-max={fps * 2} "
        "option-string=scenecut=0 byte-stream=true ! video/x-h264,stream-format=byte-stream,alignment=au ! "
        "appsink name=frames sync=false emit-signals=true enable-last-sample=false")
    pipe.get_by_name("frames").connect("new-sample", ring.write)
    return pipe


def main(mode, directory=None, fps=None, width=None, seconds=None, slots=None, screen=None):
    wayland = mode == "pipewire"
    if not wayland:
        import ctypes
        ctypes.CDLL("libX11.so.6").XInitThreads()
    Gst.init(None)
    required = ["x264enc", "videoscale", "videoconvert", "appsink"]
    required += ["videorate", "pipewiresrc"] if wayland else ["ximagesrc"]
    missing = [name for name in required if not Gst.ElementFactory.find(name)]
    if missing:
        raise RuntimeError("Missing GStreamer plugins: " + ", ".join(missing))
    if directory == "--check":
        if not wayland:
            x11_sources()
        return

    loop = GLib.MainLoop()
    parent = os.getppid()
    exit_code = 0

    def finish(code):
        nonlocal exit_code
        exit_code = code
        loop.quit()
        return False

    def message(_bus, event):
        if event.type == Gst.MessageType.ERROR:
            print(event.parse_error()[0].message, file=sys.stderr)
            finish(1)
        elif event.type == Gst.MessageType.EOS:
            finish(0 if wayland else 75)

    if wayland:
        bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
        sources = portal_sources(bus, lambda *_: finish(0))
    else:
        sources = x11_sources()
    selected = [i for i in range(len(sources)) if screen in ("all", str(i))]
    if not selected:
        raise RuntimeError(f"Screen {screen} not found ({len(sources)} available)")

    def watch():
        if os.getppid() != parent:
            return finish(0)
        try:
            if not wayland and sources != x11_sources():
                return finish(75)
        except (OSError, subprocess.SubprocessError, RuntimeError):
            return finish(75)
        return True

    pipelines = []
    try:
        for index in selected:
            ring = Ring(Path(directory) / f"screen-{index}", int(fps) * int(seconds), int(slots))
            pipe = pipeline(sources[index], int(fps), int(width), ring)
            pipelines.append(pipe)
            pipe.get_bus().add_signal_watch()
            pipe.get_bus().connect("message", message)
            if pipe.set_state(Gst.State.PLAYING) == Gst.StateChangeReturn.FAILURE:
                raise RuntimeError(f"Cannot start capture on screen {index}")
        print(json.dumps(selected), flush=True)
        GLib.timeout_add_seconds(5, watch)
        loop.run()
    finally:
        for pipe in pipelines:
            pipe.set_state(Gst.State.NULL)
    return exit_code


if __name__ == "__main__":
    try:
        sys.exit(main(*sys.argv[1:]))
    except Exception as error:
        sys.exit(str(error))
