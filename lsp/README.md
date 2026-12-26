# Language server

`lsp/main.yolo` is a Language Server Protocol server written in this language. It talks
to the editor over standard input and output and shows compiler errors
in open files, also in text that is not saved yet.

## Building and testing

```
build/compiler build lsp/main.yolo --root . -o build/lsp
node lsp/test.js
```

The server looks for the standard library in `std/` one level above its own executable
(`build/lsp` → `std/`); `--std directory` points to another place.

## What it can do

| Feature | State |
| --- | --- |
| Compiler errors (all `E....` codes) on open, change and save | yes |
| Text open in the editor instead of the file on disk, also for imported modules | yes |
| Errors in an imported file under that file's address | yes |
| Type under the cursor: names and expressions (`name: Type`), functions, methods and types (declaration line) | yes |
| Go to declaration: functions, constants, types, variants, fields, methods, `let` names, loop variables, parameters; also in other modules and in `std` | yes |
| Uses of a name: local names, functions, constants, types, variants, fields, methods; in all `.yolo` files of the directory open in the editor | yes |
| Completion while typing: members after a dot and `->` (fields, methods, module names), names in scope, keywords; also in an unfinished line | yes |
| Rename, formatting | no |

Limitations:

- Type, declaration and uses also work in a file with errors (M106). A broken
  declaration (syntax error) drops out of the program, the rest of the file answers normally.
  A name whose type could not be determined shows its declaration line.
- A name at its own declaration (`let`, function, type, field, parameter) points
  to itself.
- No answer for: a closure parameter, a name bound in a `match` pattern
  and built-in methods without source (`size`, `get`, `chars`; these show only the result type).
- The server collects uses in the open file, in the modules it imports, and in every
  other `.yolo` file of the directory open in the editor in which the name occurs
  (up to 16 levels deep, without directories whose name starts with a dot), also in files with errors.
- The list of uses has no names in `import` lines.
- Completion: the server inserts a marker in place of the word being typed and checks the
  text fixed this way, so an unfinished `point.` does not drop the function from the program.
  Another broken line in the same function still does (the function drops out, completions
  come only from module names). There are no completions for type parameters (`T.`), static
  functions and variants after `Type.`, or closure parameters. Completions do appear inside strings.
  Time: 20–210 ms on this repository, measured on the main thread.
- A local name leads to the last `let` with that name before the cursor in the same
  function, without checking blocks.
- Name, type and form errors come together. While the file has a syntax error, only
  syntax errors are shown (one per broken declaration), without type errors.
- After a file changes, that file is checked. Other open files that
  import it refresh on their next change.
- The server picks the directory that `import` paths are relative to by itself: the
  nearest directory, going from the file's directory up to the directory open in the
  editor, from which everything the file imports is visible.

## How it is built

- `lsp/main.yolo`: the server loop. Waits for whatever comes first: the current
  message from `Input` or the result of the check in progress from `Server`, and passes
  it to the server.
- `lsp/input.yolo`: the `Input` actor reads messages from standard input. It holds
  the future of the current message (`current()`) and moves to the next one after it is
  handled (`ack!()`).
- `lsp/server.yolo`: the `Server` actor: conversation state (open files, check in progress,
  sent diagnostics) and responses to requests. It handles messages in order.
- `lsp/protocol.yolo`: messages to the editor in JSON and sending them to output.
- `lsp/project.yolo`: the project as a value (library directory, editor directory,
  texts of open files) and choosing the source directory for a file.
- `lsp/worker.yolo`: the worker, an actor that checks files on another thread.
  The server starts four.
- `lsp/analysis.yolo`: type, declaration and uses of the word under the cursor.

Checking a file after a change is done by a worker, so meanwhile the server reads
and handles further messages. One check runs at a time; changes that arrive
during it wait, and the result for text that has changed in the meantime is not
sent (each file has a change number). When searching for uses, the workers split the
directory's files among themselves.

With one thread (`LANG_THREADS=1` or one core) everything works the same, only
in sequence. Below six cores some worker shares a thread with the server or
with reading input.

## Editors

### VS Code

The extension is in `editors/vscode` (syntax highlighting and the server client).
The client uses the `vscode-languageclient` package, so it has to be fetched once:

```
cd editors/vscode
npm install
ln -s "$PWD" ~/.vscode/extensions/yolo
```

After restarting VS Code, `.yolo` files have colors and errors. The server is
`build/lsp` in the open directory by default; the setting `yolo.serverPath` gives
another path.

### IntelliJ (and other JetBrains IDEs)

1. Install the LSP4IJ plugin.
2. Settings → Languages & Frameworks → Language Servers → add a server: the command
   is the full path to `build/lsp`, file mapping `*.yolo`.
3. Colors: Settings → Editor → TextMate Bundles → add the directory `editors/vscode`.

### Neovim

```lua
vim.filetype.add({ extension = { lang = 'yolo' } })
vim.api.nvim_create_autocmd('FileType', {
  pattern = 'yolo',
  callback = function()
    vim.lsp.start({ name = 'yolo', cmd = { '/full/path/build/lsp' }, root_dir = vim.fn.getcwd() })
  end,
})
```

### Helix (`languages.toml`)

```toml
[language-server.yolo]
command = "/full/path/build/lsp"

[[language]]
name = "yolo"
scope = "source.yolo"
file-types = ["lang"]
comment-token = "//"
language-servers = ["yolo"]
```
