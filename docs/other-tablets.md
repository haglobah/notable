# Notable on a tablet that is not a Boox

Notable is built around the Onyx SDK: on a Boox the firmware reads the pen, draws its ink on the
e-ink panel and hands the app the finished gesture. Any other Android tablet has none of that: a
pen arrives as ordinary `MotionEvent`s and the screen is an LCD the app draws itself. This is how
the app works there. The first such tablet is a TCL NXTPAPER 14 (Android 14, an active pen with
pressure and two side buttons, a 60 Hz LCD).

Which path a device takes is `DeviceCompat.isOnyxDevice` (`editor/utils/einkHelper.kt`).
Everything below is the path of a device where it is false; a Boox runs none of it.

## The pen

```
MotionEvent (stylus) ─ DrawCanvas.dispatchTouchEvent ─ StylusInputHandler
                                                          │ while the pen is down: LiveInk
                                                          │ pen up: the gesture's points
Boox firmware ─ RawInputCallback ─────────────────────────┤
                                                          ▼
                          OnyxInputHandler.commitPenGesture / commitEraseGesture
                          (stroke, line, erase, lasso, scribble to erase)
```

- **`StylusInputHandler`** (`editor/canvas/`) follows one gesture from pen down to pen up, with
  every sample the tablet batched in between, and hands its points to the code a Boox's raw input
  ends in. So what a gesture *does* is the same on every device: the toolbar's mode decides, the
  page it began on is the page it lands on, scribble to erase works.
- A point carries what the pen reports: pressure (0 to 1), tilt (`tiltXY`), time. They are stored
  as a Boox's are.
- The pen **erases** with its eraser end (`TOOL_TYPE_ERASER`) or while a side button is held
  (`BUTTON_STYLUS_PRIMARY`/`SECONDARY`), decided when it touches down.
- The pen does not write on the toolbar's strip or a floating control (`penExcludedAreas`, the
  same areas a Boox's raw drawing leaves out), nor while a menu, a dialog or a selection is open
  (`ToolbarUiState.isDrawing`). The toolbar's buttons take pen taps themselves.

## Live ink

**`LiveInk`** draws the line under the pen into a front buffer over the canvas
(`androidx.graphics.lowlatency.CanvasFrontBufferedRenderer`): the display reads that buffer while
it is written, so the line does not wait for a frame.

- It is only what the pen leaves while it is down. When it lifts, the stroke is drawn into the
  page bitmap by the page's own renderer, the surface takes the bitmap, and the live ink is taken
  off about three frames later (`pagePosted`, `HANDOVER_MS`), so the two overlap and nothing
  flickers. If the pen is down again by then, the old live ink stays under the new stroke until
  the pen rests.
- Its look is an estimate (`LiveInkStyle`): a ballpen is exact; a pressure pen is as wide as its
  pressure says (`pressureStrokeWidth`, the web reader's formula), so a fountain or brush stroke
  changes a little when the pen lifts; a highlighter is see-through until then; the eraser shows
  its swath, the lasso a dashed outline.
- No prediction of where the pen goes next: a wrong guess cannot be taken back out of a front
  buffer. `androidx.input.motionprediction` is a dependency already, if it is wanted later.

## The hand that holds the pen

`PenPresence` knows whether a pen touches the screen or hovers over it (MainActivity reports every
motion event). While it does, and 200 ms after, the page's finger gestures are dropped
(`GestureContext.shouldAbort`): what touches the glass then is the writing hand. Android 13 and
later also cancel a touch when a pen comes down; this covers the moment before, and tablets whose
pens hover.

## What else differs

- **Screen size.** `SCREEN_WIDTH`/`SCREEN_HEIGHT` are the whole display (`DeviceCompat.screenSize`),
  set before sync starts (`NotableApp.knowScreenSize`): a page is as wide as the shorter side, and
  the app's share of the display would leave out the navigation bar, at another side in each
  orientation. Sync scales every stroke by this width (`NotableSyncClient.canvasWidth`).
- **Pens.** Fountain pen, brush, charcoal and calligraphy strokes are drawn by the Onyx pen
  library (`libneopen_jni`, ARM only). It is plain drawing code and should load on any ARM
  tablet; where it does not, `OnyxStrokeRenderer` draws them with `drawPressureStroke` instead of
  crashing on every page that holds one.
- **Welcome screen.** No refresh mode, no "unfreeze" step.
- **Not done:** the look is the e-ink theme (black on white, no animation); the refresh code
  (`EpdController`, `EpdRefreshArbiter`) still runs and does nothing.

## Reading what a pen does

Pens differ: the pressure range, whether they report tilt, how the buttons arrive, whether a pen
that only hovers already counts as down. `PenDiagnostics` writes that to the log under the tag
`PenInput`: once what the digitizer says about itself, then a line for each of the first 300
gestures (every 25th after), with the hover that came before it. With Settings → Debug → "Send
logs to cirdan" the log reaches Flow (`logs/LogShipper.kt`); each batch starts with a line naming
the tablet.

```
PenInput: pen device on TCL … "…" pressure=0.0..1.0 tilt=… distance=…
PenInput: gesture #12 draw: samples=148 ms=612 hz=241 len=930px tool=stylus buttons=0x0 …
          pressure min=0.021 med=0.412 max=0.880 first=… last=… tilt<=38deg …
          hover: n=31 distance=0.0..0.6 pressure<=0.000 last 4ms before down
```

## Trying it without the tablet

An emulator stands in for the tablet's input path: `nix develop .#emulator` has the Android
emulator, an Android 11 system image and adb.

```bash
nix develop .#emulator
avdmanager create avd -n tab -k "system-images;android-30;default;x86_64" -d pixel_c
# a portrait tablet, small enough to draw without a GPU: in ~/.android/avd/tab.avd/config.ini set
#   hw.lcd.width=800  hw.lcd.height=1280  hw.lcd.density=160  hw.ramSize=3072
emulator -avd tab -no-window -no-audio -no-boot-anim -gpu swiftshader_indirect &   # without KVM: -accel off
adb wait-for-device && adb root
adb install -r -g app/build/outputs/apk/debug/app-debug.apk
adb shell appops set tools.humane.notable MANAGE_EXTERNAL_STORAGE allow
adb shell am start -n tools.humane.notable/com.ethran.notable.MainActivity
scripts/emulator/pen.py line:150,400,600,500 b:line:300,350,300,550 loop:400,300,60
adb exec-out screencap -p > shot.png
adb logcat -d -s PenInput
```

- **`scripts/emulator/pen.py`** is the pen: it writes stylus input into the emulator's touch
  device (as root), so the app gets `TOOL_TYPE_STYLUS` with pressure, hover before each stroke,
  the side button (`b:`) and the eraser end (`e:`), and a finger (`finger:`) for the gestures.
  `adb shell input stylus swipe` cannot stand in for it: on Android 11 it sets no tool type, and
  the events go to the finger gestures. Gestures are in screen pixels (`PEN_SCREEN`, 800x1280
  unless set; `PEN_ROT=1` when the screen is turned to landscape); the touch device is the one
  `adb shell getevent -pl` calls `virtio_input_multi_touch_1` (`PEN_DEV`).
- Without KVM (`-accel off`) Android 11 boots in about eight minutes and a stroke takes ten
  seconds; Android 14's image does not boot at all that way (its APEX mounts time out).
- The x86 emulator has no `libneopen_jni`: pressure pens show the fallback there.
- What an emulator cannot tell: latency, how the ink feels, and what a real pen sends. That is
  what the `PenInput` lines are for.
