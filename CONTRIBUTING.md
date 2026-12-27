# Contributing

Most of YOLO! was written by an AI agent (Claude) working with its author, and the project is
young. Bug reports with a small program that shows the problem help the most. Before a larger
change, open an issue first: the language keeps to one way of writing each thing, so many
reasonable ideas will not fit.

## Checking a change

```
node tools/bootstrap.js                               # what a change may have broken
build/compiler test tests/unit/library/zip.yolo --root tests/unit --std std
build/tools run std_audio.yolo                        # one program of tests/run
node workshop/test/test.js --only attention           # the app, one scenario
```

`bootstrap.js` builds the compiler three times and checks that the last two are the same, then
runs only the checks that what you changed could affect. `--all` runs every one.

- **The compiler and `std` together.** The compiler is built by its seed, so new syntax or a new
  built-in takes two steps: the compiler learns it, `node tools/bootstrap.js --update-seed`,
  and only then the source uses it.
- **Public functions of `std`** are listed in `std/REFERENCE.md`: after changing one, run
  `node tools/reference.js`.
- **Every change comes with a test.** `tests/run` has programs with their output, `tests/unit`
  has `test` blocks, `tests/errors` programs that must be rejected.
- **Decisions**: say in the pull request why, and what you rejected.
- **Style**: as the code around it, and the last part of `spec/GUIDE.md`.

By contributing you agree that your work is under the MIT License.
