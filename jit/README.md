# jit: programs compiled and run inside the process (M476)

The compiler's front end, lowering and emit make LLVM IR text as for `compiler build`;
instead of clang, `jit/` turns that text into arm64 code in memory and hands the process
over to it. Nothing is written to disk (but with `--cache`) and no LLVM is needed.

- `ll/` reads the text (only the forms emit writes), `arm64/` makes the code of each
  function, `link.yolo` lays out code and data and finds names, `main.yolo` is the command.
- `cache.yolo` (M546): `--cache DIR`, the machine code kept in a file: a program that did not
  change starts at once, a changed one takes the functions that are the same. Off when a
  `JIT_` variable is set.
- Conventions of the code and how failures cross into the runtime: `arm64/gen.yolo`,
  `link.yolo`, and the jit section of `runtime/runtime.cpp`.

Build (the runtime must be built with `-DLANG_MANY`: the program's tables are looked up by
name, so `become` can give it the new program's):

    clang++ -O2 -std=c++17 -DLANG_MANY -c runtime/runtime.cpp -o build/runtime-many.o
    build/compiler build jit/main.yolo --root . --runtime build/runtime-many.o -o build/jit/jit

Use and tests:

    build/jit/jit FILE.yolo [--root DIR] [--time] [--cache DIR] [-- ARGS]
    node jit/test.js [filter] [--verbose]       # tests/run through the jit, three ways each
    build/compiler test jit/test --root .       # the encoder against clang's assembler
    JIT_DUMP=out.s build/jit/jit ...            # the code; clang -c out.s && otool -tv out.o

## Optimizing (M479)

Before code is made, `opt/` works on each function: `ssa` turns variables (and small
structs) into values, `inline` puts small callees in, `simplify` cleans up what emit wrote
for LLVM (constants, conditions widened and compared with 0, jumps to jumps), with
`common` (an operation repeated in a dominated block), `select` (a branch that only
chooses values becomes selects), `idiom` (a fill loop becomes memset) and `hoist`
(doubles a loop needs made once). `arm64/regs` gives values registers by linear scan;
`arm64/gen` reads operands from their registers, takes constants in the instruction,
fuses a comparison into the branch after it, and moves phis in parallel.

Since M484:
- a callee is judged small (40 instructions) as values, not as emit wrote it, and may have
  landing pads: its resume is the caller's failure, or at an invoke a jump to its unwind
  block;
- an aggregate made by inserts into zeros is the fields themselves (`VAgg` of values),
  returned in registers with no copy in memory;
- a value that crosses no call may live in x0-x8 (arguments are placed as parallel
  moves); one that crosses calls when x19-x28 are taken goes in x12-x14 (d18-d31),
  saved and restored around each call it crosses instead of living in memory;
- a signed division by a constant is a multiply (`arm64/divide`, Hacker's Delight), a
  double divided by a power of two a multiply, a comparison with 0 a cbz or cbnz.

Since M489:
- an aggregate loaded only to read fields of it is those fields loaded (`opt/fields`), and
  a small one also read whole is its leaves, an aggregate of values; a variable of any
  size becomes values;
- a chain of comparisons of one value with close constants (a match on an enum's tag) is
  a jump through a table (`opt/switch`, `ISwitch`): `adr`, add, `br` into a table of `b`;
- parameters may carry attributes (`ptr noalias`, M415), so the JS engine runs.

Since M490:
- a load of a `constant` global of a number type (a module constant) is its value;
- a value crosses a call only when the call is inside one of its live segments (a block
  at a time), not anywhere between its first and last position;
- only values still defined get slots.

Since M491:
- when no register is free, the lightest of the value to place and those holding one goes
  to memory, a value's weight being its reads and definition by how often their blocks
  run (estimated from loops, branches and ways out of loops);
- callee-saved registers are saved and restored in pairs (`stp`/`ldp` from x29); a
  multiplication by a power of two is a shift; a comparison with a constant of 12 bits
  shifted by 12 needs no register; common runs again after simplify's rounds.

Since M492:
- a load of what was loaded before, with no store, call or atomic add in between, is the
  value loaded before (`opt/loads`; a block with one predecessor starts with what it
  knew);
- the inliner stops at 20000 instructions and 6 rounds (was 6000 and 4): the interpreter
  loop of the JS engine stopped before the small callees of what it had inlined.

Since M493: a function of up to 60 instructions (as values) is inlined, was 40.

Since M494: an aggregate argument made of values (a key `{i32, i64}`, a span) is passed
part by part, each straight into its register, not written to a slot and read back.

Since M495:
- a value takes a register free over the positions it is live at (its segments), not over
  all from its first position to its last: a value made before a match and read in a
  late arm leaves its register to the arms before; parameters are live from position 0;
- a callee of up to 200 instructions is inlined where the call is in a loop (60
  elsewhere);
- a byte offset scaled right before the gep that adds it is one shifted add, or a madd.

Since M496: an alwaysinline function of another part is inlined even when it names what
its part keeps to itself (those names given as `*:name`, which link resolves from any
part), and alwaysinline callees go in after the other rounds, past the size limit.

Since M498: a value live across calls may also take x0-x8 past the calls' results,
saved and restored around them, when that costs less than its reads from memory; in a
function of over 40000 values a conditional jump is the opposite one over a b.

    JIT_SHOW_FN=name build/jit/jit ...          # a function's IR after opt/
    JIT_DUMP_FN=name build/jit/jit ...          # its code as words (see the scratch dis.sh in M479)
    JIT_MAP=file build/jit/jit ...              # address and name of each function, for `sample`
    JIT_PLAIN_FROM=name build/jit/jit ...       # functions from that name on unoptimized: bisect a miscompile

## Between the front end and the backend: what to hand over next

Today emit writes LLVM text and the JIT reads it back. The text was made for LLVM, which
recovers what the language already knew: that a local is a value (mem2reg), which
blocks are loops, what may alias. Our language knows more than LLVM can recover, and an
IR made for this backend could carry it:

- **Ownership operations as operations.** emit writes rt_keep / rt_free / release_N as
  calls, inlined into counted, atomic and immortal branches. As operations of their own
  (keep p, free p) they can be cancelled in pairs before they are inlined: a keep
  followed by a free of the same pointer with nothing between that could free it is
  nothing (`Array.filled` keeps the array it returns and its caller frees it at once).
  LLVM cannot do this: to it the count is just memory.
- **No aliasing by construction.** Values do not change; only a `!` name changes, and only
  through its owner. A load from a struct a `!` method does not touch can move out of a
  loop or be shared with an earlier load; LLVM needs TBAA or noalias for that and emit
  gives neither.
- **Which calls fail.** The lowerer knows which functions can fail. A call that cannot
  needs no x15 test and no unwind edge; a function that cannot fail needs no failure
  epilogue. Today every call tests x15.
- **The whole program, at run time.** The JIT sees every function, the module constants'
  values, and what is actually called. A module constant is a constant; a call
  through a closure that only ever has one target is a direct call, inlined; internal
  functions can use their own calling convention (more registers, no shim).

The plan: keep LLVM text as the way to native builds, and give emit a second output, the
same IR the JIT's passes use (jit/ll/ir plus keep/free/fails marks), first for the
ownership operations, which are the largest cost LLVM cannot remove.
