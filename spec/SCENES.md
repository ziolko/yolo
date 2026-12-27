# Scenes: 3D in a tool's panel (M607–M610)

A tool describes a scene (`std/scene`, `std/space`, both pure) and draws it on its panel's stage (`Stage` in `std/grant`, from `panel.stage()`). No word of this names a graphics system, and a tool never asks which one it is on.

## What every system agrees on

Each line has a test: in `tests/unit/library/space.yolo`, or as pixels in `tests/scene`.

- Right-handed: x right, y up, z towards the viewer. The camera looks along -z of its own space. A unit is a metre, angles are radians (`degrees(90.0)` makes them).
- A turn goes counter-clockwise seen from the end of its axis. `a.times(b)` does `b` first, for matrices and turns.
- `Mat4.m` is kept by columns; the last four numbers are the move.
- The front of a triangle is the side its corners go round counter-clockwise on. The back is not seen, unless the look says `bothSides`.
- In the picture x and y go from -1 to 1, y up. Depth goes from 0 at `near` to 1 at `far`.
- A texture's first row is its top. u goes right from 0 to 1, v down.
- Colours are `0xRRGGBBAA`, sRGB, the alpha not multiplied in. Light is added and see-through things are mixed as light (linear), so half white over black is `0xBCBCBC`.
- A scene's size is that of its element, in CSS pixels; it is drawn at the window's scale, which need not be whole and may change. `Camera.rayAt` takes CSS pixels from the element's top left corner. All the scenes of a panel together have 8.3 million pixels; asked for more, they are drawn smaller and stretched.

## What a scene is made of

- A `Mesh` is corners and triangles, with normals, uvs and colours for the corners if it has them: `box`, `plane`, `sphere`, `cylinder`, or any lists of numbers. `stage.mesh` puts it on the card once; `stage.setMesh` gives it other triangles later (ground that is dug, water that moves).
- A texture is an `Image`: `stage.texture(image, smooth:, repeat:)`, and `stage.setTexture` for another picture. Smaller copies are made for far away.
- A `Thing` is a mesh at a `Place` (where, turned how, how large, a tint) with a `Look`. `Place.within(parent)` says a place relative to another: a wheel on a car.
- `Many` is one mesh at all the places of a crowd (`stage.crowd`, `stage.setCrowd`), which stay on the card: thousands cost a frame what one does.
- A `Look` has a colour, a texture or none, and: `unlit`; `seeThrough` (mixed by alpha, drawn from back to front after everything else; crowds too, by each place); `bothSides`; `shine` from 0 to 1, a bright spot where a light is mirrored; `glow`, light of its own whatever the lights; `part`, one picture of a sheet of them (`cell(n, columns, rows)`), which animates a texture by changing a number; `faceCamera`, flat towards the eye wherever it is (sparks, far trees, marks).
- Light: one `Sun`, an ambient colour, up to 8 `Lamp`s with a reach, `Fog` from a distance to another.
- Shadows: `Sun(shadows: true, reach: 40.0)`. Things that are lit and not seen through keep the sun off what is behind them, as far as `reach` metres from the camera; a texture's cut-out pixels cast none. One picture of 2048 by 2048 holds them, so a larger reach has softer edges.
- `Camera.rayAt(x, y, width, height)` gives the ray under a point of the element (what was clicked), `Camera.spot(point, width, height)` where a point of the world is in it (a label over a thing). `Ray.plane`, `ball`, `box` and `triangle` and `Mesh.hit(ray, place)` say how far along a ray something is.

## Where it lies

`scene.view("div#world")` is an element like any other: sized by CSS and layout, scrolled, clipped, with round corners, `.on`, `.onDrag` and `.onHover`. The scene is under the window's picture, which has a see-through hole there; what lies over the element is drawn over the scene, half see-through or not. So two things cannot be: a scene that is see-through itself, and something behind it that shows.

`stage.draw(id, world)` lays out and paints nothing else. A scene whose element changes its size is drawn again by itself.

While the tool is not the one in sight nothing is drawn: `draw` keeps the world, takes a tenth of a second, and the world is shown when the tool is seen again. When the window is busy a frame is left out; that is no error.

## Keys, the clock and the mouse (M608)

A game waits for three things at once, and asks again only for the one that came:

```
import std/grant.{PanelEvent, Stage, Clicked, Closed}
import std/keys.{Held, Input, MovedBy}
import std/scene.{World, Camera, Sun, Thing, Place, Look, box, plane}
import std/space.{Vec3, turnY}
import std/task
import std/ui/item.{el, span}

enum Next {
  Did(PanelEvent)
  Got(Input)
  Shown(Float)
}

pub async func main() -> Result<Unit, String> {
  let panel = (await grant.panel())?
  let stage = (await panel.stage())?
  let cube = (await stage.mesh(box(1.0, 1.0, 1.0)))?
  let ground = (await stage.mesh(plane(40.0, 40.0)))?
  await panel.holdKeys(true)
  await panel.show(el("div.relative.flex-1", [
    scene.view("div#world.absolute.inset-0").on("look"),
    span("div.absolute", "W A S D move the box; click to look round").css("left: 12px; top: 8px; color: white")
  ]))
  let! held = Held()
  let! at = Vec3(0.0, 0.5, 0.0)
  let! yaw = 0.0
  let! event = panel.event().then(Did)
  let! input = panel.input().then(Got)
  let! frame = panel.frame().then(Shown)
  while true {
    match await task.first([event, input, frame]) {
      Did(Closed) => return Ok(())
      Did(Clicked("look")) => {
        let kept = await panel.captureMouse()
        event = panel.event().then(Did)
      }
      Did(_) => { event = panel.event().then(Did) }
      Got(let what) => {
        held.took!(what)
        match what {
          MovedBy(let right, _) => { yaw -= right * 0.003 }
          _ => {}
        }
        input = panel.input().then(Got)
      }
      Shown(let ms) => {
        let down = held
        let go: (String, String) -> Float = (more, less) => (if down.has(more) { 1.0 } else { 0.0 }) - (if down.has(less) { 1.0 } else { 0.0 })
        at = at.plus(turnY(yaw).of(Vec3(go("KeyD", "KeyA"), 0.0, go("KeyS", "KeyW"))).times(4.0 * ms / 1000.0))
        let eye = at.plus(turnY(yaw).of(Vec3(0.0, 3.0, 6.0)))
        (await stage.draw("world", World(Camera(eye, target: at), sun: Some(Sun(toward: Vec3(-0.4, -1.0, -0.3), shadows: true)), things: [
          Thing(ground, Place(Vec3(0.0, 0.0, 0.0)), Look(color: 0x6B8E4EFF)),
          Thing(cube, Place(at, turn: turnY(yaw)), Look(color: 0xFF7A45FF, shine: 0.5))
        ])))?
        frame = panel.frame().then(Shown)
      }
    }
  }
  Ok(())
}
```

- `panel.holdKeys(true)`: each key is told once when it goes down and once when it comes up, however long it is held, as `KeyDown(k)` and `KeyUp(k)` from `panel.input()`. `k.place` is the key itself by the web's names (`"KeyW"`, `"ArrowLeft"`, `"Space"`, `"ShiftLeft"`), the same on every keyboard; `k.name` is what it says. `Held` keeps which are down. Only while the panel has the keyboard and no field of it has the focus; when the keys go elsewhere (another window, the chat, a field) every key held comes up.
- `panel.frame()` waits for the display's next picture and gives the milliseconds since the last one, at most 100. It follows the display (60 or 120 a second) and rests while the tool is out of sight or the display is off.
- `panel.captureMouse()` keeps the mouse for looking round: `MovedBy(right, down)` come instead of a pointer. Esc always gives it back (`MouseFreed`), as does going elsewhere. It is Err where it cannot be had, so a tool offers another way too.
- `examples/orchard` is a small game with all of it: a ground with a texture, trees as crowds, shadows, lamps, fog, water seen through, things that glow, a score over the picture.

## The helper

- Each tool that asks for a stage gets a process of its own, `scene` (`scene/main.yolo`). It is all that touches the graphics card. The tool talks to it on a connection of theirs; YOLO! does not listen.
- It opens the card and does everything once, then goes into the tool sandbox with one thing more, and only then reads what the tool sent. The one thing is the system's service that translates programs for the card (`com.apple.MTLCompilerService`): a driver asks for it when it sees fit, also for work of its own such as copying a large texture, and ends the process that cannot reach it. What we know of is done before the sandbox all the same, so the first frame does not wait for it.
- It checks everything: lists that go together, indices, sizes, finite numbers, limits, handles. What is wrong gives Err and the helper goes on.
- An operation that takes over 2 seconds ends the helper. A crash or a lost card ends it too. Every later call on the stage gives Err and `stage.gone()` is true; the tool asks for a new stage and makes its meshes again. An Err while `gone()` is false is about that one call.
- It ends with its tool, and with it all that was on the card.
- Frames: three shared surfaces in turn, sent to the window on a port with a random name, taken only from the helper's process. The window answers each one, so there is one on its way at a time. The window does not rely on that: of a view it takes one frame at a time and drops the others, and only surfaces of the size and kind a helper makes.
- `gpu/device.cpp` knows no system. How a frame is shared with the window is behind `gpu/share.h`, with `share_mac.cpp` for macOS.

## Limits

`std/scene.limits`, the same everywhere: 256 MB of meshes, textures and crowds, and up to 370 MB more for the frames of 8.3 million pixels; 1,048,576 corners in a mesh and 2,097,152 triangles in all; 5 million triangles, 1,000 kinds of things and 100,000 things in a frame; 256 textures of up to 4096 by 4096; 8 lamps; 4 scenes at once.

## Other systems

`gpu/device.cpp` draws with Dawn, which also runs on Direct3D and Vulkan. What a port must give besides: the shared surface (a DXGI handle; a dma-buf), the closed-in process (a restricted token; seccomp and Landlock) and a window that lays its picture over another one. Where there is no card, Dawn takes the processor (`stage.software`), or `panel.stage()` is Err.

Without Dawn (`node gpu/dawn.js` makes it) the helper says there is no 3D. With `LANG_GPU=stub` it answers as if there were, and draws only the background: what is refused is tested that way on any machine.

## How much fits in a frame

`node tests/scene/test.js --speed` measures. On an Apple M4 Max, at 1800 by 1200 pixels:

- 5,000 boxes of a crowd all moved and a mesh of 200,000 triangles: 0.8 ms to work out the places, 1.1 ms to send, check and draw them (2 ms for 99 of 100 frames), of which the card 0.4 ms.
- Separate things, each at a place of its own: 1,000 take under 1 ms, 10,000 take 4 ms, and 100,000, the limit, 27 ms. Many of the same thing belong in a crowd.
- `examples/orchard` in a panel of 1060 by 820 CSS pixels at scale 2, with shadows: every frame of a 120 Hz display, 8.6 ms apart.
- Memory: a helper has 33 MB after 1,000 frames and after 11,000, and 33 to 34 MB each of 50 times it is started; YOLO! has 162 MB after 5 starts and stops of a tool with a scene and 164 MB after 55.
