#!/usr/bin/env python3
"""A pen for the emulator: writes real stylus input into its touch device (as root), so the app
gets what a tablet's digitizer sends: TOOL_TYPE_STYLUS with pressure, hover, the side button and
the eraser end. `input stylus swipe` on API 30 sets no tool type, so it cannot stand in for one.

  pen.py gesture...
  gesture:  line:x0,y0,x1,y1[,points]   zig:x0,y0,x1,y1,turns[,points]   loop:cx,cy,r[,points]   tap:x,y
            hover:x0,y0,x1,y1  finger:x0,y0,x1,y1   wait:seconds
            prefix e: = eraser end, b: = side button held
Screen coordinates (PEN_SCREEN=WxH, default 800x1280); device PEN_DEV (default /dev/input/event2).
"""
import math, os, struct, subprocess, sys, time

W, H = (int(v) for v in os.environ.get("PEN_SCREEN", "800x1280").split("x"))
DEV = os.environ.get("PEN_DEV", "/dev/input/event2")
EV_SYN, EV_KEY, EV_ABS = 0, 1, 3
SLOT, MAJOR, X, Y, TOOL, ID, PRESSURE = 0x2f, 0x30, 0x35, 0x36, 0x37, 0x39, 0x3a
BTN_TOOL_RUBBER, BTN_STYLUS = 0x141, 0x14b
FRAME = 10  # events per frame, padded: the guest writes one frame per dd

def frame(*ev):
    ev = list(ev)
    assert len(ev) < FRAME
    slot = ev[0] if ev and ev[0][1] == SLOT else (EV_ABS, SLOT, 0)
    ev = ev + [slot] * (FRAME - 1 - len(ev)) + [(EV_SYN, 0, 0)]
    return b"".join(struct.pack("<qqHHi", 0, 0, t, c, v) for t, c, v in ev)

ROT = int(os.environ.get("PEN_ROT", "0"))  # 1: the screen is turned to landscape (ROTATION_90); gestures are in its coordinates
def raw(x, y):
    if ROT == 1: x, y = W - y, x
    return int(x * 32767 / W), int(y * 32767 / H)

def stroke(points, kind="pen", button=False, hover=False):
    slot = {"pen": 0, "eraser": 1, "finger": 2}[kind]
    frames = []
    x, y = raw(*points[0])
    first = [(EV_ABS, SLOT, slot), (EV_ABS, ID, 100 + slot)]
    if kind == "pen": first.append((EV_ABS, TOOL, 1))
    if kind == "finger": first += [(EV_ABS, TOOL, 0), (EV_ABS, MAJOR, 40)]
    # In range first, at no pressure: a hover.
    if kind != "finger":
        if kind == "eraser": frames.append(frame((EV_ABS, SLOT, slot), (EV_KEY, BTN_TOOL_RUBBER, 1)))
        frames.append(frame(*first, (EV_ABS, X, x), (EV_ABS, Y, y), (EV_ABS, PRESSURE, 0)))
        first = [(EV_ABS, SLOT, slot)]
        if button: frames.append(frame((EV_ABS, SLOT, slot), (EV_KEY, BTN_STYLUS, 1)))
    n = len(points)
    for i, p in enumerate(points):
        x, y = raw(*p)
        pressure = 0 if hover else int(150 + 800 * math.sin(math.pi * (i + 0.5) / n))
        frames.append(frame(*first, (EV_ABS, X, x), (EV_ABS, Y, y), (EV_ABS, PRESSURE, pressure)))
        first = [(EV_ABS, SLOT, slot)]
    if kind != "finger" and not hover:
        frames.append(frame((EV_ABS, SLOT, slot), (EV_ABS, PRESSURE, 0)))
    if button: frames.append(frame((EV_ABS, SLOT, slot), (EV_KEY, BTN_STYLUS, 0)))
    frames.append(frame((EV_ABS, SLOT, slot), (EV_ABS, ID, -1)))
    if kind == "eraser": frames.append(frame((EV_ABS, SLOT, slot), (EV_KEY, BTN_TOOL_RUBBER, 0)))
    return frames

def send(frames):
    local = "/tmp/pen-%d.bin" % os.getpid()
    remote = "/data/local/tmp/pen-%d.bin" % os.getpid()
    open(local, "wb").write(b"".join(frames))
    subprocess.run(["adb", "push", local, remote], check=True, capture_output=True)
    size = FRAME * 24
    subprocess.run(["adb", "shell", f"i=0; while [ $i -lt {len(frames)} ]; do dd if={remote} of={DEV} bs={size} skip=$i count=1 2>/dev/null; i=$((i+1)); done; rm {remote}"], check=True)
    os.remove(local)

for g in sys.argv[1:]:
    kind, button = "pen", False
    while g[:2] in ("e:", "b:"):
        if g[0] == "e": kind = "eraser"
        else: button = True
        g = g[2:]
    name, _, args = g.partition(":")
    a = [float(v) for v in args.split(",")] if args else []
    if name == "wait": time.sleep(a[0]); continue
    if name == "tap": pts = [(a[0], a[1])] * 2
    elif name in ("line", "hover", "finger"):
        n = int(a[4]) if len(a) > 4 else 24
        pts = [(a[0] + (a[2] - a[0]) * i / n, a[1] + (a[3] - a[1]) * i / n) for i in range(n + 1)]
        if name == "finger": kind = "finger"
    elif name == "zig":
        k = int(a[4]); n = int(a[5]) if len(a) > 5 else 60
        pts = []
        for i in range(n + 1):
            t = i / n
            seg = min(k - 1, int(t * k)); f = t * k - seg
            xa, xb = (a[0], a[2]) if seg % 2 == 0 else (a[2], a[0])
            pts.append((xa + (xb - xa) * f, a[1] + (a[3] - a[1]) * t))
    elif name == "loop":
        n = int(a[3]) if len(a) > 3 else 28
        pts = [(a[0] + a[2] * math.cos(2 * math.pi * i / n), a[1] + a[2] * math.sin(2 * math.pi * i / n)) for i in range(n + 2)]
    else: sys.exit(f"unknown gesture {g}")
    send(stroke(pts, kind, button, hover=name == "hover"))
    time.sleep(1.0)
