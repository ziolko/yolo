# Writing a tool

A tool is a small program in YOLO! that one person runs inside the YOLO! app. It is graphical:
it draws in its panel, an area of YOLO!'s window. Its entry is `main.yolo` with
`pub async func main() -> Result<Unit, String>`; more modules beside it are imported by their
file names (`import model.{Board}`). This chapter, with the guide to the language before it and
the reference after it, is all that most tools need.

## A whole tool

A list of tasks: a field, clicks, and state that outlives a restart.

```
import std/grant.{Folder, Clicked, Submitted, Changed, Restarting, Closed}
import std/json
import std/ui/item.{Item, el, span, field}

struct Task {
  pub words: String = ""
  pub done: Bool = false
}

// All the person would not want to lose: every field pub, every field with a default.
struct State {
  pub tasks: Array<Task> = []
  pub draft: String = ""
}

pub async func main() -> Result<Unit, String> {
  let! panel = (await grant.panel())?
  let store = (await grant.storage())?
  let! state = await saved(store)
  while true {
    await panel.show(view(state))
    match await panel.next!() {
      Changed("draft", let words) => { state = State(...state, draft: words) }
      Submitted("draft", let words) when words.trim() != "" => {
        state = State(tasks: state.tasks.append(Task(words: words.trim())))
      }
      Clicked(let action) => match action.splitOnce(" ") {
        Some(let s) when s.before == "toggle" => {
          let at = s.after.toInt() ?? -1
          state = State(...state, tasks: state.tasks.enumerate().map(t => if t.index == at { Task(...t.item, done: !t.item.done) } else { t.item }))
        }
        _ => if action == "clear" { state = State(...state, tasks: state.tasks.filter(t => !t.done)) }
      }
      Restarting => (await store.writeText("state.json", json.encode(state)))?
      Closed => {
        (await store.writeText("state.json", json.encode(state)))?
        return Ok(())
      }
      _ => {}
    }
  }
  Ok(())
}

async func saved(store: Folder) -> State {
  let text = (await store.readText("state.json")).ok() ?? ""
  let read: Option<State> = json.decode(text)
  read ?? State()
}

func view(state: State) -> Item {
  let left = state.tasks.filter(t => !t.done).size()
  el("div.flex.flex-col.gap-3.p-4.max-w-md", [
    span("div.text-lg.font-bold", "Tasks"),
    field("input#draft", "What needs doing? Then Enter", value: state.draft),
    el("div.flex.flex-col.gap-1", state.tasks.enumerate().map(t =>
      el("div.flex.items-center.gap-2.px-2.py-1.rounded-md.cursor-pointer.hover:bg-stone-100", [
        span("span", if t.item.done { "☑" } else { "☐" }),
        span("span", t.item.words).cls("line-through text-stone-400", t.item.done),
      ]).on("toggle ${t.index}"))),
    el("div.flex.items-center.justify-between.text-sm.text-stone-500", [
      span("span", "${left} left"),
      span("button", "Clear done").on("clear"),
    ]),
  ])
}
```

What it shows:

- `let! panel = (await grant.panel())?`, then a loop: `await panel.show(view)` and a `match` on
  `await panel.next!()`. Keep the view's state in the loop, in one value, and build the whole
  view from it each time.
- The events (`PanelEvent` in `std/grant`): `Clicked(action)`, `Submitted(id, text)`,
  `Changed(id, text)`, `Key(field, key, shift, command)`, `Scrolled(id, top, left)`,
  `Resized(width, height)`, `Dragged(action, d)`, `Hovered(action, h)`, `Restarting`, `Closed`.
  End with `Closed => return Ok(())` and `_ => {}`.
- To wait for other things too (a timer, a download), `panel.event()` is a future for
  `task.first`.
- `print` is for a log the person rarely reads.

## The view

Build it with `std/ui/item`:

- `el("div.flex.gap-2", [...])` is an element with children, `text("words")` plain text,
  `span("div.text-sm", "words")` an element with one text.
- `field("input#name", "placeholder")` is a text field (`textarea#name` for many lines); the id
  is required.
- `.on("action")` makes an element clickable: `Clicked("action")` comes. Put what was clicked
  in the action (`"toggle ${index}"`).
- `.css("...")` adds inline CSS, `.cls("a b", enabled)` adds classes, also only when a condition
  holds.
- `canvas("div", width, height, [line(points, color), box(x, y, w, h, fill), circle(x, y, r, fill)], [Label(x, y, "text")])`
  draws charts and pictures. `svg(spec, width, height, text)` shows an SVG picture.
- In an element's spec classes follow dots or blanks: `"div.flex.gap-2 ${tone}"`.
- Colours in code are `0xRRGGBBAA`.

Style with Tailwind-like utility classes and inline CSS; the classes are listed further down.
A class or a CSS property std/ui has no meaning for is skipped when the view is shown, and the
check of the code warns of each where it is written (W0501, W0502): leave none. The tool's own
classes and css go before the panel's default look.

Flex and grid lay out as in CSS: `flex-wrap`, `order-N`, `items-baseline`, `mt-auto`,
`space-y-2`; `grid.grid-cols-3.gap-2` for a board or a gallery, `col-span-2`, `row-span-2`,
`grid-cols-[200px_1fr]`, `aspect-square`, and in css
`grid-template-columns: repeat(auto-fill, minmax(120px, 1fr))`, `grid-template-areas` with
`grid-area`, and subgrid.

## Fields, keys and the mouse

- `field("input#name", "", value: state.name)` sets the field's text from the state: follow
  `Changed` to keep the state up to date. Enter says `Submitted(id, text)`.
- `.keys(["Left", "Delete"])` leaves those keys to the tool: they come as `Key`. Esc, Tab,
  PageUp, PageDown, and in an input Up and Down, come as `Key` anyway.
- The class `bare` takes the default frame off a field or a button.
- `.onDouble("action")` is a double click.
- `.onDrag("action")` makes an element to drag on (a slider's track, a canvas):
  `Dragged(action, d)` comes at the press, at every move while the button is down and at the
  release (`d.done`), with `d.x`, `d.y` from the element's corner and `d.width`, `d.height`
  (`Drag` from `std/ui/item`).
- `.onHover("action")` makes an element tell where the mouse is with no button held (a tooltip
  on a chart): `Hovered(action, h)` comes when the mouse enters it and at every move, with
  `h.x`, `h.y`, `h.width`, `h.height` as for a drag, and once with `h.done` when it left. Keep
  the place in the state and clear it at `h.done`; draw the tooltip where it does not cover the
  mouse, or inside the hovered element. Plain hover colours need no event: `hover:bg-stone-100`.
- `.tip("words")` is a plain tooltip.
- `panel.focus(id, all: true)` or `(id, at: 0)` puts the caret; `panel.focus("")` leaves no
  field focused, so that every key comes as `Key("", ...)`.
- `panel.setTexts(map)` fills many fields, `panel.update(id, item)` replaces one element,
  `panel.scrollTo(id, top)` scrolls.
- `panel.show(view, number: n)` numbers a view, and `await panel.lastSeen()` is the number of
  the view the last event happened on.

- A field that is not an `input` (`"textarea#notes"`) keeps lines: Shift-Enter or Alt-Enter
  starts one, and a paste, a `value` and `setText` keep theirs. An `input` is one line.
- `await panel.caret()` is where the caret stood when the last event happened: `id`, `at`
  and the selection from `start` to `end`, in characters. Ask after `Submitted`, `Changed` or
  `Key`.
- `.joined()` makes a field a part of one text with the other joined fields of its scroller, as
  the lines of an editor. A selection then reaches across them: by dragging, by Shift with a
  click or an arrow, by Command-A pressed a second time; Command-drag adds a range; Command-C
  copies it, a line for a field. What is typed or pasted over it comes as
  `Replaced(ranges, text)`, and so does a paste of several lines into a joined `input`: the
  panel changes nothing, the tool does, and `replaceIn` from `std/ui/item` does it for lines.
  Backspace at the start of a joined field comes as `Key`. Give `select-none` to what stands
  between the fields and is not part of the text (a line's result).

An editor of a field for each line, where Enter breaks a line at the caret, Backspace joins
two, a paste of several lines becomes lines, Command-A twice selects all of them, and typing
over a selection across lines replaces it:

```
import std/grant.{Changed, Submitted, Replaced, Key, Closed}
import std/ui/item.{Item, Reach, el, field, replaceIn}

func view(lines: Array<String>) -> Item {
  el("div.flex.flex-col", lines.enumerate().map(l => field("input#l${l.index}", "", value: l.item).joined().cls("bare font-mono")))
}

pub async func main() -> Result<Unit, String> {
  let! panel = (await grant.panel())?
  let! lines = ["first", "second"]
  let lineOf: (String) -> Option<Int> = id => id.stripPrefix("l").map(n => n.toInt()).flat()
  while true {
    await panel.show(view(lines))
    let edit = match await panel.next!() {
      Changed(let id, let text) => {
        if lineOf(id) == Some(let i) { lines.set!(i, text) }
        None
      }
      // Enter breaks the line at the caret, in place of what was selected.
      Submitted(let id, _) => {
        let c = await panel.caret()
        Some(replaceIn(lines, [Reach(id, c.start, id, c.end)], "\n", lineOf))
      }
      // Typed or pasted over a selection across lines, or several lines pasted into one.
      Replaced(let ranges, let text) => Some(replaceIn(lines, ranges, text, lineOf))
      // Backspace at the start of a line joins it to the one before.
      Key(let id, "Backspace", _, _) => match lineOf(id) {
        Some(let i) when i > 0 => Some(replaceIn(lines, [Reach("l${i - 1}", lines.get(i - 1).chars().size(), id, 0)], "", lineOf))
        _ => None
      }
      Closed => return Ok(())
      _ => None
    }
    if edit == Some(let done) {
      lines = done.lines
      await panel.show(view(lines))
      await panel.focus("l${done.line}", at: done.at)
    }
  }
  Ok(())
}
```

For more than a few hundred rows use `virtual("div#rows", width, height, left, top, rows)` from
`std/ui/item`: the whole size, and only the rows in sight (from `Scrolled` and `Resized`), a few
more on both sides.

## State that outlives a restart

A tool has a folder of its own, given without asking: `let store = (await grant.storage())?`,
then `store.readText("state.json")`, `writeText`, `list`, `createFolder`, `remove`. It stays
between runs, so save there what the person would not want to lose (settings, what they
entered, caches).

Each change to the code starts the tool again. So that the person goes on where they were (a
game's place and score, what is open, what was typed):

- Keep that in one struct whose fields are all `pub`, each with a default:
  `struct State { pub score: Int = 0, pub names: Array<String> = [] }`. So are the fields of
  every struct inside it: a struct with a field without `pub` is not written at all.
- Write it as JSON when the event `Restarting` comes from `panel.next!()`, which YOLO! sends
  just before it starts the new code: `store.writeText("state.json", json.encode(state))`
  (`std/json`: any struct or enum, nothing to declare). After `Restarting` the tool is stopped
  when it asks for its next event, in two seconds at the latest.
- Read it at the start: `let saved: Option<State> = json.decode(text)`, then
  `saved ?? State()`.
- Reading is all or nothing: a field you add takes its default and one you remove is passed
  over, but when a field's type changed, or a field without a default is missing, nothing is
  read and the tool starts as new. `json.decodeWithDefaults(text, State())` reads what it can
  instead and leaves the other fields as in the value given: use it when part of the state is
  better than none.
- What is open in the run (a stage and its meshes, a speaker, a folder) is not written: hold it
  in an `Option` field with `None` for a default and make it again at the start.

`json.decode` also reads a web API's answer into a struct that has the fields you care about.

## What a tool may reach

A tool may not import the std modules that reach files, the network, programs or the
environment (`std/fs`, `std/env`, `std/process`, `std/net`, `std/http`, `std/io`, `std/term`,
`std/ui` itself, `std/window`, ...); the check says E0215. It asks for what it needs while it
runs, with `std/grant`. The person, or auto mode, allows each:

- `grant.openFile(why)`: one file the person picks, to read: `file.name`, `file.read()`,
  `file.readText()`. `grant.saveFile(why, name: "report.pdf")`: one file to write, where the
  person says and under the name they give: `file.write(bytes)`, `file.writeText(text)`. Ask
  for a file, not a folder, when the tool works on one document, picture or table: the
  person gives away less. They pick each time it is asked for, so ask when they press Open or
  Save, and keep the value while the document is open, to save again without asking. With
  `prompt: false` it is the file picked last for the same `why`, or Err: for going on with
  the open document after a restart.
- `grant.readFolder(why)` and `grant.folder(why)`: a folder the person picks, to read, or to
  read and change: for a tool that works on many files, or runs a program on them. Asked once:
  the same `why` gives the same folder later without asking.
- `grant.site(address, why)`: HTTP to one origin; `site.get("/path?x=1")`, `site.send(request)`
  with `Request` and `Response` from `std/http/message`.
- `grant.connection(host, port, why)` and `grant.listen(port, why, make)`: TCP out, and a
  server on this computer.
- `grant.program(name, why)`: a program to run. It runs in a sandbox: it has the internet, the
  folders the person gave the tool and the tool's own storage folder, temporary files, and
  nothing else: no settings or logins of the person's, no server on this computer.
  `program.run(args, at: folder.key)` waits for the end. `program.start(args, at:)` gives a
  `Running`: `read()` what it writes as it comes, split with `grant.Lines`, `stop()` it,
  `wait()` for its code. Use `start` for anything long, showing progress and a way to stop; a
  program may need an option to report progress into a pipe, such as
  `yt-dlp --progress --newline`.
- `grant.speaker(why, rate, channels)`: sound. `speaker.write(pcm16(samples))` with `pcm16`
  from `std/audio/base`; it waits while the output is full. `std/audio/flac` and
  `std/audio/mp3` decode files read from a granted folder.

The person reads `why`: write it for them. A refusal is an `Err`: say what the tool could not
do.

To be noticed while the person looks at another tool (a timer that ran out, a reminder):
`await grant.attention(true)` makes the tool's icon in the list pulse, without asking the
person. It goes on until `await grant.attention(false)` or the end of the tool, also when the
person opens the tool: call that yourself once they saw it (a click, say). Use it only for what
cannot wait. A tool out of sight goes on running, and its timers too.

## Pure modules

These are open to a tool, and are in the reference below: `std/ui/item` (the panel's view),
`std/json`, `std/time`, `std/task`, `std/random`, `std/math`, `std/keys`, `std/regex`,
`std/markdown`, `std/image` (pictures as pixels; to change a whole one use its `recolored`,
`brightened`, `contrasted`, `saturated` and `with`, not a loop over the pixels),
`std/audio/base` (also `scaled` and `mixed` for volume and mixing), `std/fft` (the frequencies
in a sound: `fft.amplitudes(samples)` for a visualiser or a tuner), `std/http/message`,
`std/net/stream` (`Connection`), `std/scene` and `std/space`. The other open modules are named
at the end, with where to look them up.

## 3D

A game, a model, a landscape is drawn by the graphics card, without asking the person. Before
writing 3D read the two files the briefing names: the scenes guide, with a whole small game
loop, and the orchard example, a whole game.

- `let stage = (await panel.stage())?` (Err: this computer has none; show the reason). The type
  is `Stage` from `std/grant`.
- `let cube = (await stage.mesh(scene.box(1.0, 1.0, 1.0)))?` once.
- `scene.view("div#world.absolute.inset-0")` as an element of the view inside
  `el("div.relative.flex-1", [...])`. It needs a height from its layout or CSS: with none
  nothing is seen. Other elements of that div lie over it.
- For each frame
  `(await stage.draw("world", World(Camera(Vec3(0.0, 2.0, 5.0), target: Vec3(0.0, 0.0, 0.0)), sun: Some(Sun(toward: Vec3(-0.4, -1.0, -0.3), shadows: true)), things: [Thing(cube, Place(Vec3(0.0, 0.5, 0.0), turn: turnY(angle)), Look(color: 0xFF7A45FF))])))?`,
  which does not lay out or paint the view: do not show the view again for each frame, and
  change words over the picture with `panel.update`.
- Imports:
  `std/scene.{World, Camera, Sun, Lamp, Fog, Thing, Many, Place, Look, Mesh, box, plane, sphere, cylinder}`,
  `std/space.{Vec3, turnY}`.
- Put meshes, textures (`stage.texture(image, repeat: true)`) and crowds
  (`stage.crowd(places)`, drawn with `Many`: thousands of the same thing) on the stage once and
  keep the handles; `stage.setMesh`, `setTexture` and `setCrowd` change them.
- A `Look` also has `texture`, `unlit`, `seeThrough`, `bothSides`, `shine` (0.0 to 1.0), `glow`
  (a colour of light of its own), `part` (`scene.cell(n, columns, rows)`: one picture of a
  sheet) and `faceCamera`.
- `Camera.rayAt` gives the ray under a click (`Ray.plane`, `ball`, `box`, `triangle` and
  `Mesh.hit(ray, place)` say what it meets), `Camera.spot` where a thing is in the element.
- y is up, a unit is a metre, angles are radians, colours `0xRRGGBBAA`. `std/scene` says the
  limits.

## Games

- `await panel.holdKeys(true)` once, then `await panel.input()` gives `KeyDown(k)` and
  `KeyUp(k)` once for each key however long it is held. `k.place` is the key whatever the
  keyboard's language (`"KeyW"`, `"ArrowLeft"`, `"Space"`, `"ShiftLeft"`), `k.name` what it
  says.
- `let! held = Held()`, `held.took!(input)`, `held.has("KeyW")` keeps which are down
  (`std/keys`).
- `await panel.frame()` waits for the display's next picture and gives the milliseconds since
  the last one (at most 100): move things by speed times that.
- `await panel.captureMouse()` after a click of the person's keeps the mouse for looking round:
  `input()` then gives `MovedBy(right, down)`, and `MouseFreed` when the person pressed Esc. It
  is Err where the mouse cannot be had, so offer dragging (`.onDrag`) too.
- Wait for all three at once: `let! event = panel.event().then(Did)`,
  `let! input = panel.input().then(Got)`, `let! frame = panel.frame().then(Shown)` with an enum
  of your own for `Did`, `Got` and `Shown`, `match await task.first([event, input, frame])`,
  and ask again only for the one that came.
