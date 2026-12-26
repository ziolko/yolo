# search: lines of files that contain a text

A small `grep -F` in our language, written to check the CLI modules on one real tool:
`std/args` (options and help), `io.readLine` (standard input line by line), `std/fs`
and `std/path` (files and directories), `std/process` (`git ls-files`) and
`printError` with exit codes.

```
build/compiler build examples/search/main.yolo --root examples -o build/search
build/search -rn readLine std
git ls-files | build/search -c lang
build/search --git -l hostReady
node examples/search/test.js
```

| Option | What it does |
| --- | --- |
| `-i` | ignore the case of ASCII letters |
| `-v` | show lines that do not contain the pattern |
| `-n` | line numbers |
| `-c` | only the number of matching lines |
| `-l` | only the names of files with a match |
| `-m N` | stop a file after N matching lines |
| `-r` | directories and everything below them (hidden names skipped) |
| `-g` | the files tracked by git, under the given paths |

Without paths it reads standard input (`-` too); `-r` without paths searches `.`.
Exit code as in grep: 0 found, 1 not found, 2 a path could not be searched (the other
paths are still searched). A file that is not valid UTF-8 or contains a zero byte is
treated as binary and skipped.

## What writing it showed

Gaps in the language and std, left for decisions (none is worked around in std):

- **No public lossy decoding of bytes.** `std/process` has a private `lossyText`, but a
  program reading a file has only `utf8Decode`, so a file with one bad byte cannot be
  searched as text.
- **`String.lower` changes only ASCII letters**, so `-i` does not match `Ż` with `ż`.
- **`String.contains` is slow:** it compares character slices at each position. One
  million lines from standard input take about 1.3 s, of which `readLine` is about 0.5 s.
- **The input loop is one condition:** `while await io.readLine() == Some(let line) && !self.full(found)`
  reads the next line and names it (M149); before that it tested `line != None` and took
  the line with `line ?? ""`.
- **No directory walk in `std/fs`** (planned in stage 2): the program recurses by itself.
