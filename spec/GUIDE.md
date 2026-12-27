# A guide to YOLO!

For developers who know a few other languages and want to write programs in this one
today. It takes about an hour to read. std/REFERENCE.md lists every function of the
standard library.

Every complete program in this guide compiles and runs as shown
(tools/test-guide.js checks them).

## 1. Introduction

YOLO! is a compiled, statically typed, general-purpose language. A program
compiles through LLVM to a native executable; memory is freed by reference counting
the compiler inserts, so there is no garbage collector and no manual freeing.

Three ideas carry the whole language:

- **Everything is a value.** A struct, an enum, an array, a map: none of them ever
  changes. "Changing" something gives a name a new value, and the change is written
  with `!` where it happens. No one else holding the old value sees anything happen.
- **Shared state is an actor.** Something many parts of a program change (a cache,
  a connection, a counter) is started with `spawn` and reached only by messages.
- **One way to write each thing.** No `null` (there is `Option`), no exceptions (there
  is `Result`), no `break` or `else if`, no implicit conversions. What you read is
  what runs.

If you know Rust, think "Rust's enums, traits and `?`, with value semantics instead of
borrowing, and actors instead of threads and locks". If you know Swift: "Swift structs
everywhere, actors built in, no classes". If you know Go or TypeScript: "stricter
types, no nil, errors as values that the compiler makes you handle".

### Hello, world

```
pub func main() -> Unit {
  print("Hello, world")
}
```

Save it as `hello.yolo`, then:

```
build/compiler build hello.yolo -o hello
./hello
```

`build/compiler check hello.yolo` only type-checks. A program that imports its own
modules is built from its main file with `--root <directory>`: import paths are counted
from there.

### Modules

A file is a module. Its path from the root (without `.yolo`) is its name:

```
import std/fs                         // the module: fs.read(path)
import std/fs.{FsError, NotFound}     // names from it, used bare
import app/parser.{parse, Ast}        // app/parser.yolo under --root
```

What is declared without `pub` is seen from the files of the same directory and of the
directories below it; with `pub` (`pub func`, `pub struct`, `pub enum`, `pub let`, a
method `pub func` in an `impl`, a field `pub name: String`) it is seen from everywhere.
So a program kept in one directory needs `pub` only on `main` and on the fields of what
it writes as JSON; a program in several directories marks what one part shows the
others (section 3.6). The standard library shows only what it marks `pub`. The
prelude (`Option`, `Result`, `Array`, `Map`, `print`, ...) needs no import.

## 2. Values

This section is the heart of the language. Everything later builds on it.

### A value never changes

```
pub func main() -> Unit {
  let xs = [1, 2, 3]
  let ys = xs.append(4)          // a new array; xs is still [1, 2, 3]
  print("${xs.size()} ${ys.size()}")   // 3 4
}
```

`let` binds a name for good. To let a name take new values, declare it with `let!`:

```
pub func main() -> Unit {
  let! total = 0
  for let x in [5, 10, 20] { total += x }
  print(total)                   // 35
}
```

A `let!` that never changes is an error (E0347): `let!` tells the reader "this changes
later", and that must be true.

### `!` marks every change

A method that changes its receiver has `!` at the end of its name, in the declaration
and at every call. The call gives the name a new value:

```
pub func main() -> Unit {
  let! names: Array<String> = []
  names.append!("Ala")           // the same as: names = names.append("Ala")
  names.append!("Ola")
  print(names.join(", "))        // Ala, Ola
}
```

A function that should change its caller's variable takes the parameter with `!`, and
the caller writes `!` too, so a change is never hidden:

```
func addTwice(xs!: Array<Int>, x: Int) -> Unit {
  xs.append!(x)
  xs.append!(x)
}

pub func main() -> Unit {
  let! xs = [1]
  addTwice(xs!, 7)               // without ! this is an error (E0345)
  print(xs.size())               // 3
}
```

### Sharing is free, and safe

Because nothing changes in place from anyone's point of view, a value can be held by
any number of names, fields, collections, closures and actors at once:

```
pub func main() -> Unit {
  let! a = [1, 2]
  let kept = a                   // no copy: both names hold the same array
  a.append!(3)                   // a gets a new value
  print("${kept.size()} ${a.size()}")  // 2 3: kept still has the old one
}
```

### What it costs

Value semantics would be slow if every change copied. It doesn't:

- The compiler changes a value **in place** when nobody else holds it. Appending to
  an array in a loop is linear, as in any language.
- When a value is passed at its last use (`xs = added(xs, 1)`), it is **handed over**,
  so the function can change it in place too.
- Only a change to a value someone else still holds copies, and arrays copy only a
  path of a tree (they become a persistent trie when shared and changed).

So write the natural code first. When a hot path copies, `LANG_COPIES=1 ./program`
lists the places that copied the most. Section 4.9 shows the tools for hot code
(`Vector`, `fast struct`).

## 3. Basics

### 3.1 Types and literals

| Type | Literals and notes |
| --- | --- |
| `Int` | 64-bit signed: `42`, `0xFF`, `-7`. Overflow wraps. |
| `Int32` | 32-bit, for compact storage: `let n: Int32 = 5`. |
| `Float` | 64-bit: `3.14`, `2.0e10` (a dot needs digits on both sides). |
| `Bool` | `true`, `false` |
| `Char` | a Unicode character: `'a'`, `'\n'`, `'\u{1F600}'` |
| `Byte` | `200.toByte()`; a `Bytes` value is an immutable byte string |
| `String` | UTF-8: `"x = ${x + 1}"`, or in backticks (below) |
| `Unit` | no information: `()`; the result of a function that returns nothing |

There are **no implicit conversions**: `1 + 2.0` is an error; write
`1.toFloat() + 2.0`. Conversions are methods: `toFloat()`, `toInt()`, `toByte()`,
`toInt32()`, `"42".toInt()` (an `Option<Int>`), `n.toString()`.

Strings interpolate any value with `ToString` (numbers, strings, `Bool`, your types
with an `impl ToString`). A string has no `size()`, because the unit would be unclear:
`s.chars().size()` counts characters, `s.byteSize()` bytes. Strings are joined by
interpolation, not `+`:

```
pub func main() -> Unit {
  let name = "Ola"
  let greeting = "Hello, ${name}! You have ${3 * 2} messages."
  let json = `{"name": "${name}"}`          // backticks: quotes need no escaping
  let page = `
    <h1>${name}</h1>
    <p>Welcome</p>
    `                                       // multi-line: the indentation is removed
  print(greeting)
  print(json)
  print(page)
}
```

### 3.2 Names and type inference

Types are written once. Parameters, results and fields always have their type;
a `let` may leave it out when the right side fixes it:

```
let count = 0                         // Int
let ratio = 0.5                       // Float
let names = ["a", "b"]                // Array<String>
let empty: Array<String> = []         // needed: [] says nothing about its elements
let missing: Option<Int> = None       // needed: None says nothing either
```

The type of a name never comes from how it is used later. A name may be shadowed:
`let x = x + 1` makes a new `x`.

### 3.3 Functions

```
func area(width: Float, height: Float) -> Float {
  width * height                      // the last expression is the result
}

func greet(name: String, greeting: String = "Hello") -> String { "${greeting}, ${name}" }

pub func main() -> Unit {
  print(area(2.0, 3.5))
  print(area(height: 1.0, width: 4.0))     // by name, in any order
  print(greet("Ola"))
  print(greet("Ola", greeting: "Hi"))
}
```

- Every function writes its result type, `-> Unit` included.
- The result is the last expression. `return value` leaves early, from anywhere in
  the function, a loop included; at the very end it is a warning (W0404), because the
  last expression is the result already. `?` is the other early exit (section 3.9).
- Any argument may be given by name; named ones come after positional ones.
  Parameter names are part of the interface.
- Parameters with default values come last.
- A function only visible in its module is `func`; one used from other modules is
  `pub func`.

### 3.4 Choosing: `if`, `match`

`if` and `match` are expressions. `if ... else` is a choice between two ways;
`if` without `else` does something or nothing:

```
pub func main() -> Unit {
  let n = 7
  let parity = if n % 2 == 0 { "even" } else { "odd" }
  if n > 5 { print("big") }
  print(parity)
}
```

There is **no `else if`**. Three or more ways are a `match` without a value, whose arms
start with `when` and end with `_`:

```
func describe(n: Int) -> String {
  match {
    when n < 0 => "negative"
    when n == 0 => "zero"
    when n < 10 => "small"
    _ => "large"
  }
}

pub func main() -> Unit {
  for let n in [-3, 0, 4, 99] { print(describe(n)) }
}
```

A `match` on a value is pattern matching (section 3.7). `match` must be exhaustive; the
compiler names what is missing. Conditions have no parentheses and the braces are
always there. A choice between exactly two ways is always `if ... else` (a `match` on
one `Bool` is an error, E0362).

### 3.5 Loops

```
pub func main() -> Unit {
  for let i in 0..3 { print(i) }              // 0 1 2   (0..=3 includes 3)
  for let word in ["a", "b"] { print(word) }
  for Indexed(let i, let w) in ["x", "y"].enumerate() { print("${i}: ${w}") }
  for let x in [1, 5, 50, 7] while x < 10 { print(x) }   // stops at 50

  let! n = 1
  while n < 100 { n *= 3 }
  print(n)                                     // 243
}
```

- The loop variable is written with `let`: `for let x in xs`.
- `while condition` after a `for` header ends the loop at the first element for which it
  is false. There is **no `break` or `continue`**: stopping is `while`, skipping is an
  `if` in the body.
- `0..` is an endless range; `for let i in 0.. while ...` is a loop with a counter.
- Accumulating is a `let!` changed in the loop body. There is no `reduce`.

A search that stops at the first match leaves the function with `return`:

```
func firstNegative(xs: Array<Int>) -> Option<Int> {
  for let x in xs {
    if x < 0 { return Some(x) }
  }
  None
}

pub func main() -> Unit {
  print(firstNegative([4, -2, 7, -9]) ?? 0)     // -2
  print(firstNegative([1, 2]) ?? 0)             // 0
}
```

### 3.6 Structs

A struct declares fields only; methods live in `impl` blocks (section 4.1):

```
struct Point {
  x: Float
  y: Float
}

struct Options {
  name: String
  retries: Int = 3                    // a field with a default
  verbose: Bool = false
}

pub func main() -> Unit {
  let p = Point(1.0, 2.0)             // positionally, in declaration order
  let q = Point(y: 5.0, x: 0.0)       // or by name
  let r = Point(...p, x: 9.0)         // a copy of p with x changed
  print("${p.x} ${q.y} ${r.x}")       // fields are readable everywhere

  let a = Options("job")
  let b = Options("job", verbose: true)     // a defaulted field only by name
  print("${a.retries} ${b.verbose}")
  print(p == Point(1.0, 2.0))         // structural equality, generated for you
}
```

Fields are public for reading and changed only by the type's own methods with `!`.
Equality (`==`) is structural and automatic for structs, enums, arrays, maps and sets.
Several values together are always a struct with named fields: there are no tuples.

**Fields and directories.** A field without `pub` is reached from the directory of
the struct's file and the directories below it. With `pub` it is reached from everywhere:

```
// game/account.yolo
pub struct Account {
  pub owner: String                   // everywhere
  balance: Int = 0                    // game/ and below
}

impl Account {
  pub static func open(owner: String) -> Account { Account(owner) }
  pub func worth() -> Int { self.balance }
}
```

- Where a field is not seen it is not read, set or copied-with (`E0325`).
- A struct with such a field is not made or matched by pattern there (`E0326`): give a
  `pub static func` to make one.
- `json.encode` and `json.decode` work only on structs whose fields are all `pub`,
  wherever the code is: what you save needs `pub` on every field.

### 3.7 Enums and pattern matching

Enums are sum types: each variant may carry values.

```
enum Shape {
  Circle(Float)
  Rect(Float, Float)
  Dot
}

func area(s: Shape) -> Float {
  match s {
    Circle(let r) => 3.14159 * r * r
    Rect(let w, let h) when w == h => w * w      // a guard
    Rect(let w, let h) => w * h
    Dot => 0.0
  }
}

pub func main() -> Unit {
  let shapes = [Circle(1.0), Rect(2.0, 3.0), Dot]
  for let s in shapes { print(area(s)) }
}
```

Patterns:

| Pattern | Matches |
| --- | --- |
| `_` | anything |
| `let x` | anything, named `x` |
| `x` (a bare existing name) | a value equal to `x` |
| `42`, `'a'`, `"go"`, `true` | that literal |
| `Some(let x)`, `Rect(let w, _)` | a variant, with patterns for its fields |
| `Point(0.0, let y)` | a struct, every field in declaration order |
| `[]`, `[let a, let b]`, `[let first, ..let rest]`, `[.., let last]` | arrays by shape |
| `A(let x) \| B(let x)` | either, at the level of the whole arm |

`match` takes several values at once, `match a, b { Some(let x), 0 => ... }`, with
`_, _ => ...` as the last arm.

A single pattern test is written with `==` and gives names where it holds:

```
func firstWord(line: String) -> String {
  let words = line.words()
  if words == [let first, ..] { first } else { "" }
}

pub func main() -> Unit {
  let found: Option<Int> = Some(4)
  if found == Some(let n) && n > 3 { print("got ${n}") }
  print(firstWord("hello there"))
}
```

### 3.8 Option

There is no `null`. A value that may be missing is an `Option<T>`: `Some(value)` or
`None`.

```
pub func main() -> Unit {
  let ages = ["Ala": 30, "Ola": 25]
  let age: Option<Int> = ages.find("Ela")
  print(age ?? 0)                                  // ?? gives a fallback
  print(ages.find("Ala").map(a => a + 1) ?? 0)     // map transforms what is there
  match ages.find("Ola") {
    Some(let a) => print("Ola is ${a}")
    None => print("no Ola")
  }
}
```

`a ?? b ?? c` reads as "the first of these that has a value". `Option` has no `getOr`
or `flatMap`: it is `??` and `.map(f).flat()`. Convert to an error with
`.okOr(error)`.

### 3.9 Errors: Result and `?`

There are no exceptions. An error that can be expected is a value of type
`Result<T, E>`: `Ok(value)` or `Err(error)`. The compiler does not let you drop a
`Result` unread.

`?` after a `Result` gives the value, or ends the function at once with the error.
It and `return` are the early exits:

```
enum ConfigError {
  Missing(String)
  NotANumber(String)
}

func port(env: Map<String, String>) -> Result<Int, ConfigError> {
  let text = env.find("PORT").okOr(Missing("PORT"))?
  let n = text.toInt().okOr(NotANumber(text))?
  ensure(n > 0 && n < 65536, NotANumber(text))?   // a precondition
  Ok(n)
}

pub func main() -> Unit {
  for let env in [["PORT": "8080"], ["PORT": "eighty"], ["HOST": "x"]] {
    match port(env) {
      Ok(let n) => print("port ${n}")
      Err(Missing(let name)) => print("missing ${name}")
      Err(NotANumber(let text)) => print("not a port: ${text}")
    }
  }
}
```

- `ensure(condition, error)?` is a one-line guard, and `return Err(error)` leaves
  from anywhere, inside a loop too.
- `?` on an `Option` returns `None` from a function that returns an `Option`.
- When the function's error is an enum with exactly one variant that wraps the error
  in hand, `?` wraps it for you: with `enum LoadError { Parse(ParseError), Io(FsError) }`,
  a `ParseError` under `?` leaves as `Err(Parse(e))`. Anything else is explicit:
  `.mapErr(e => ...)?`.
- `main` may return `Result<Unit, String>`: an `Err` prints `error: ...` and exits
  with code 1.
- A programmer error is `panic("message")`. It is not caught: it ends the current
  actor's message (section 4.6), or the program when it reaches `main`. Index out of
  range and division by zero panic too.

The style that falls out of this: the happy path runs straight down a function, and
each failed precondition leaves with `?`. A `match` on `Ok` and `Err` belongs at the
boundary that decides what an error means (`main`, a request handler).

### 3.10 Collections

| Type | Literal | Notes |
| --- | --- | --- |
| `Array<T>` | `[1, 2, 3]` | ordered; `get(i)` panics out of range, `at(i)` gives an `Option` |
| `Map<K, V>` | `["a": 1, "b": 2]`, empty `[:]` | sorted by key; `K` must be ordered (`Ord`) |
| `Set<T>` | `setOf([1, 2])` | sorted; `T` must be ordered |
| `Bytes` | `data.utf8()`, `Bytes.empty()` | immutable bytes |

Every method without `!` gives a new collection; the one with `!` changes a `let!`
name:

```
pub func main() -> Unit {
  let xs = [5, 3, 8, 1]
  let big = xs.filter(x => x > 2).map(x => x * 10)
  print(big.map(x => "${x}").join(" "))         // 50 30 80
  print(xs.sorted().map(x => "${x}").join(" "))  // 1 3 5 8
  print(xs.find(x => x > 6) ?? 0)                 // 8
  print("${xs.any(x => x > 7)} ${xs.all(x => x > 0)} ${xs.contains(3)}")
  print(xs.sortedBy(x => 0 - x).slice(0, 2).size())   // the two largest

  let! stock: Map<String, Int> = [:]
  stock.set!("apples", 3)
  stock.set!("pears", stock.get("pears", default: 0) + 2)
  for Entry(let fruit, let count) in stock.entries() { print("${fruit}: ${count}") }

  let! seen = setOf(["a"])
  seen.add!("b")
  print("${seen.contains("b")} ${seen.size()}")
}
```

An array, map or set has no `ToString`, so it is not interpolated directly: write
what you want shown, `xs.map(x => "${x}").join(", ")`.

Arrays also have `enumerate`, `zip`, `flatMap`, `filterMap`, `tryMap`, `concat`,
`reversed`, `min`/`max`, `minBy`/`maxBy`, `indexWhere`, `pop!`, `dropLast!`. Strings
have `split`, `splitOnce`, `lines`, `words`, `trim`, `replace`, `startsWith`, `contains`,
`lower`, `padStart`. std/REFERENCE.md has them all; search it before writing a helper.

### 3.11 Closures

```
pub func main() -> Unit {
  let double: (Int) -> Int = x => x * 2
  let add: (Int, Int) -> Int = (a, b) => a + b
  let factor = 3
  let scaled = [1, 2].map(x => x * factor)        // captures factor's value
  print("${double(4)} ${add(1, 2)} ${scaled.get(1)}")   // 8 3 6
}
```

A closure takes its parameter types from where it is used (the function it is passed
to, or the `let` annotation). It captures **values**, not variables. Two rules follow:

- A closure cannot change anything outside itself (E0340). Accumulate with a `for`
  loop, whose body is not a closure:

  ```
  let! sum = 0
  for let x in xs { sum += x }          // not xs.forEach(x => { sum += x })
  ```

- A name a closure captures must not change after the closure is made.

An enum variant with fields is itself a function: `xs.map(Some)`,
`result.mapErr(Parse)`.

## 4. More advanced

### 4.1 Methods

```
struct Counter {
  count: Int = 0
  step: Int
}

impl Counter {
  // A reading method: self cannot change.
  pub func value() -> Int { self.count }

  // A changing method: ! in its name.
  pub func tick!() -> Unit { self.count += self.step }

  // A function of the type, not of a value.
  pub static func byOne() -> Counter { Counter(step: 1) }
}

pub func main() -> Unit {
  let! c = Counter(step: 5)
  c.tick!()
  c.tick!()
  let! d = Counter.byOne()
  d.tick!()
  print("${c.value()} ${d.value()}")    // 10 1
}
```

- Fields and the type's own methods are always reached through `self.`. A bare name
  is never a field.
- Only a method with `!` (or `init`) may write `self.field = ...`, and a method with
  `!` that changes nothing is an error. `self = ...` replaces the whole value, so
  enums can have `!` methods too.
- A field, a method and a static function of one type never share a name (E0321):
  a field `balance` and a method `balance()` cannot both exist. Read fields directly.
- A custom constructor is `init(...)` in the `impl`; without one, the constructor
  takes the fields.
- `impl` blocks may extend any type, also from another module (`impl Point { ... }`
  next to your code, `impl ToString for Point`).

### 4.2 Traits and generics

A trait is an interface. Generic code states what it needs with bounds:

```
trait Shape {
  func area() -> Float
  func name() -> String
}

struct Square { side: Float }
struct Circle { r: Float }

impl Shape for Square {
  func area() -> Float { self.side * self.side }
  func name() -> String { "square" }
}

impl Shape for Circle {
  func area() -> Float { 3.14159 * self.r * self.r }
  func name() -> String { "circle" }
}

// Generic: specialized per type at compile time.
func report<S: Shape>(s: S) -> String { "${s.name()}: ${s.area()}" }

// A trait as a type: a value of any implementing type, dispatched at run time.
func total(shapes: Array<Shape>) -> Float {
  let! sum = 0.0
  for let s in shapes { sum += s.area() }
  sum
}

impl ToString for Square {
  func toString() -> String { "Square(${self.side})" }
}

pub func main() -> Unit {
  print(report(Square(2.0)))
  print(total([Square(1.0), Circle(1.0)]))
  print("${Square(3.0)}")                  // ToString makes it interpolable
}
```

- Bounds combine with `+`: `<T: Ord + Eq>`. `Eq` (has `==`) needs no `impl`: every type
  with `==` has it. `Ord` (ordering, for `sorted` and `Map` keys) is `func compare(other:
  Self) -> Ordering`.
- A trait may declare `static func` (a constructor, say): `T.default()` in generic code.
- Generic types: `struct Pair<A, B> { left: A, right: B }`, `impl<T: Eq> Box<T> { ... }`.
- The standard traits worth knowing: `ToString`, `Ord`, `Eq`, `Hash` (std/hash).

### 4.3 Errors in depth: `defer` and cleanup

`defer { ... }` runs a block on every exit from the enclosing block, through `?` and
`return` too, and in reverse order when there are several. It is how a reservation is
released whatever happens. A panic does not run it: the failed actor is never seen
again, so its cleanup would be lost work.

```
struct Log {
  lines: Array<String> = []
}

impl Log {
  func add!(line: String) -> Unit { self.lines.append!(line) }

  func step!(ok: Bool) -> Result<Unit, String> {
    self.add!("open")
    defer { self.add!("close") }        // also when ensure leaves below
    ensure(ok, "failed in the middle")?
    self.add!("work")
    Ok(())
  }
}

pub func main() -> Unit {
  let! log = Log()
  let first = log.step!(true)
  let second = log.step!(false)
  print("${first == Ok(())} ${second == Ok(())}")
  print(log.lines.join(" "))             // open work close open close
}
```

### 4.4 Actors: state that many parts share

`spawn value` starts an actor: its own state, its own message queue, its own thread
(chosen by the runtime). `actor->method(...)` sends a message and gives a
`Future<R>`; `await` waits for the result. A plain `func` on an actor runs whole,
never interleaved with another message, so there are no locks and no data races.

```
struct Account {
  balance: Int
}

impl Account {
  pub func deposit!(amount: Int) -> Unit { self.balance += amount }

  pub func withdraw!(amount: Int) -> Result<Int, String> {
    ensure(amount <= self.balance, "only ${self.balance} left")?
    self.balance -= amount
    Ok(self.balance)
  }

  pub func current() -> Int { self.balance }
}

pub async func main() -> Unit {
  let account = spawn Account(100)              // Actor<Account>
  await account->deposit!(50)
  match await account->withdraw!(500) {
    Ok(let left) => print("left ${left}")
    Err(let why) => print("refused: ${why}")
  }
  // Many at once: start them all, then wait for all.
  let futures = [account->withdraw!(10), account->withdraw!(20)]
  let results = await Future.all(futures)
  print("${results.size()} withdrawals, balance ${await account->current()}")
}
```

- A function that uses `await` is an `async func`; so is `main` when it waits.
- `Actor<T>` is a value: store it in fields, pass it, send it to other actors.
- An actor lives while anyone holds it or it has work. Global state is an actor in a
  module constant: `let log: Actor<Log> = spawn Log()`.
- Messages from one sender arrive in order.
- An `async` method of an actor releases the actor at each `await`: other messages run
  meanwhile. Reserve in a plain `!` method, `await`, then commit in another, and use
  `defer` to undo the reservation when the method leaves with an error.
- A panic in a message fails that actor for good (later messages fail too), like a
  poisoned mutex. `future.recover()` turns a failed future into an `Err(text)`.
- Calling an actor without `await` is a fire-and-forget send. A `Future<Result<...>>`
  cannot be dropped, though.
- `std/time`: `now()`, `await sleep(ms)`, `await timeout(future, ms)` (an `Option`).
  `future.then(f)` transforms a future without waiting; `std/task.first(futures)`
  waits for the first.

### 4.5 Async closures and futures as values

```
import std/time.{sleep}

async func slowDouble(n: Int) -> Int {
  await sleep(10)
  n * 2
}

pub async func main() -> Unit {
  let pending: Array<Future<Int>> = [1, 2, 3].map(n => slowDouble(n))   // all started
  let results = await Future.all(pending)
  print(results.map(n => "${n}").join(" "))                              // 2 4 6
  let later: async (Int) -> Int = async n => await slowDouble(n) + 1
  print(await later(5))                                                  // 11
}
```

Calling an `async func` starts it and returns a `Future` at once; nothing waits until
`await`. A future may be awaited many times.

### 4.6 Failures and actors

A panic ends the message that hit it and poisons its actor. Code that must survive a
failing part runs it as an actor (or an `async` task) and looks at `recover()`. The runtime still reports each panic as it happens (a `panic: ...` line
with a trace), also one that `recover()` catches:

```
async func risky(n: Int) -> Int {
  if n == 0 { panic("zero is not allowed") }
  100 / n
}

pub async func main() -> Unit {
  for let n in [5, 0] {
    match await risky(n).recover() {
      Ok(let v) => print("ok ${v}")
      Err(let text) => print("failed: ${text}")
    }
  }
}
```

### 4.7 The standard library

`std/` comes with the compiler; no package manager is needed. The modules you will
reach for first:

| Module | For |
| --- | --- |
| `std/io` | standard input and output: `readLine()`, `readAll()`, `write(bytes)` |
| `std/fs` | files and directories: `read`, `write`, `list`, `kind`, `createDir` |
| `std/args` | command-line parsing with help and subcommands |
| `std/env`, `std/process` | environment, running other programs |
| `std/json` | `parse(text)` into a `Json` enum, `toString()` back; `json.encode(value)` and `json.decode(text)` for any struct or enum, with nothing declared: fields by name, all or nothing; `json.decodeWithDefaults(text, value)` takes what can be read and leaves the rest of `value` |
| `std/time`, `std/task` | clocks, sleeping, timeouts, first-of-many |
| `std/path`, `std/uri` | paths and URLs |
| `std/regex`, `std/scan` | regular expressions, hand-written scanners |
| `std/http`, `std/net`, `std/tls`, `std/websocket` | networking |
| `std/term`, `std/window` | full-screen terminal programs, a window |
| `std/hash` | `HashMap` and the `Hash` trait |
| `std/image`, `std/compress`, `std/zip`, `std/sha` | files of those kinds |
| `std/image`, `std/audio/base` | whole pictures and sounds at once, faster than a loop: `picture.recolored(matrix)`, `brightened`, `contrasted`, `saturated`, `with(top, x, y)`; `scaled(samples, by)`, `mixed(a, b)` |
| `std/fft` | the frequencies in a sound: `fft.amplitudes(samples)` for a spectrum, `forward` and `inverse` |

A small, complete tool: count the words read from standard input.

```
import std/io

pub async func main() -> Unit {
  let! counts: Map<String, Int> = [:]
  let! line = await io.readLine()
  while line == Some(let text) {
    for let word in text.lower().words() { counts.set!(word, counts.get(word, default: 0) + 1) }
    line = await io.readLine()
  }
  let top = counts.entries().sortedBy(entry => 0 - entry.value).slice(0, 3)
  for Entry(let word, let count) in top { print("${count} ${word}") }
}
```

File and process operations wait, so they are `async` and give a `Result`:

```
import std/fs

pub async func main() -> Result<Unit, String> {
  let path = "/tmp/guide-example.txt"
  (await fs.write(path, "one\ntwo\n".utf8())).mapErr(e => "${e}")?
  let bytes = (await fs.read(path)).mapErr(e => "${e}")?
  let text = utf8Decode(bytes) ?? ""
  print("${text.lines().size()} lines")
  Ok(())
}
```

### 4.8 Changing values through structures

A change along a path changes everything above it, in one step:

```
struct Team {
  name: String
  members: Array<String> = []
}

struct Club {
  teams: Array<Team>
}

impl Club {
  func join!(team: Int, person: String) -> Unit {
    self.teams.set!(team, Team(...self.teams.get(team), members: self.teams.get(team).members.append(person)))
  }
}

pub func main() -> Unit {
  let! club = Club([Team("red"), Team("blue")])
  let before = club
  club.join!(1, "Ola")
  print("${club.teams.get(1).members.size()} ${before.teams.get(1).members.size()}")   // 1 0
}
```

`before` still holds the club as it was: nothing anyone holds ever changes under them.
Inside, only the changed team and the array of teams were made anew; the rest is shared.

### 4.9 Performance: what to know

- **In place when unique.** `append!`, `set!` and field changes write in place when
  nothing else holds the value. A value read for the last time is handed over, not
  shared.
- **Arrays** are flat until shared and changed; then a persistent trie, so a change
  copies a path, not the array. `Bytes`, `String` and numbers in arrays are compact.
- **Strings** compare by length and then memory, and the same string object compares
  at once. A string's hash is computed once and kept.
- **`Vector<T>`** is an array with exactly one holder: no sharing checks at all, the
  fastest choice for a hot loop over one array (an interpreter's stack, a buffer).
  A second holder needs an explicit `.copy()`.
- **`fast struct`** declares a struct with one holder at a time. It is changed in
  place with no checks and passed by place. The compiler enforces the single holder:
  storing it somewhere needs a fresh value or a last use (E0410). Use it for the hot
  core of a program, the state of an interpreter or an engine, and nothing else.
- **Measure.** `LANG_COPIES=1 ./program` lists where values were copied for a change;
  a sampling profiler shows the rest.

### 4.10 How code is written here

The parts that matter on day one:

- One happy path down the function; preconditions leave with `?`
  (`ensure(...)?`, `return Err(...)`, `.mapErr(...)?`).
- `if ... else` for two equal ways, `match` for more than two.
- State lives with its owner: an actor answers questions (`isRunning()`) instead of
  callers keeping copies.
- Events and outcomes are closed enums with meaningful names (`Ended`, not
  `Message(None)`).
- A file is one responsibility; `pub` only for what other files need.
- When the language forces a workaround, the language or std changes, not the program.

## 5. Cheat sheet for other languages

| You would write | Here |
| --- | --- |
| `null`, `nil`, `undefined` | `Option<T>`: `None`, `Some(x)`, `x ?? fallback` |
| `throw` / `try` / `catch` | `Result<T, E>`, `?`, `match` at the boundary; `panic` for bugs |
| `return x` early | `return x`, also `?` on a `Result` or `Option`, `ensure(...)?` |
| `else if` | `match { when a => ..., when b => ..., _ => ... }` |
| `break` / `continue` | `for ... while condition`, an `if` in the body |
| `x.push(y)` on a shared list | `xs.append!(y)` on a `let!` name; others keep the old value |
| a mutable class | a struct with `!` methods; an actor when shared |
| `Mutex`, `synchronized` | an actor |
| tuples | a struct with named fields (`Entry`, `Indexed`, your own) |
| `interface` | `trait`; as a type, a trait object |
| `s.length` | `s.chars().size()` or `s.byteSize()` |
| `a + b` on strings | `"${a}${b}"` |
| `reduce` / `fold` | a `for` loop with a `let!` |
| `Promise` / `Task` | `Future<T>`, `await`, `Future.all`, `std/task.first` |

### Errors you will meet first

| Code | Means | Fix |
| --- | --- | --- |
| E0342 | changing something that may not change | `let!`, or a parameter with `!` |
| E0345 | `!` missing at an argument, or one too many | match the parameter |
| E0347 | a `let!` that never changes | `let` |
| E0340 | a closure changes or captures a changing name | a `for` loop |
| E0305 | a `let` needs a type | `let xs: Array<Int> = []` |
| E0307 | a `Result` dropped unread | `?`, or handle it |
| E0002 | syntax: `else if`, a two-way `match`, `for x in` | see sections 3.4, 3.5 |
| E0311 | a type lacks a trait, e.g. interpolating an array | `.map(...).join(...)`, an `impl` |
| E0321 | a field and a method with the same name | rename one |
| E0310 | an operator on a type that lacks it | `.toFloat()`, interpolation, an `impl` |
