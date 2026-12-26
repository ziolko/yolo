# YOLO

YOLO is two things that belong together:

- **A programming language**: compiled, statically typed and general-purpose, designed so that
  code written by an AI is easy for a person to check.
- **An app for macOS** made in it: you describe a small tool you need, an AI agent writes it in
  YOLO, and it runs right there, in a sandbox, asking you before it touches anything of yours.

**[Download the latest release](https://github.com/ziolko/yolo/releases/latest)** (macOS 14 or
newer, Apple silicon).

## What this can build

Tools made in the app. Each one is a YOLO program that runs in its own sandbox and draws in a
panel of the window.

| | |
| --- | --- |
| ![A flight simulator](media/flight.gif) | ![A settlement game](media/settlement.gif) |
| **A flight simulator.** An airliner in 3D from Gdańsk to Warsaw, with flight instruments, an autopilot panel and flying lessons. | **A settlement game.** Buildings, roads and carriers in a 3D world, with an economy to keep going (its text is in Polish). |
| ![A music player](media/music.gif) | ![A Wikipedia explorer](media/wiki.gif) |
| **A music player.** Searches YouTube, keeps a queue and a playlist, and plays in the background while you use other tools. | **A Wikipedia explorer.** Start with one article and follow the links; it remembers your path and your notes. |

## Why a new programming language

1. **I almost don't write code any more**, so I can just as well not write it in a programming
   language of my own that I like.
2. **Apps without dependencies.** The goal is working apps that need nothing installed, so the
   language needs a rich standard library: HTTP, TLS, JSON, HTML, images, fonts, sound,
   windows, a UI toolkit and 3D, with no package manager.
3. **Secure-ish by design.** Permissions are built into the standard library: a tool reaches
   files, sites and other programs only through grants the person gives it.
4. **The JIT compiler comes with the language.** The YOLO app compiles a tool's code itself,
   with no third-party compiler or toolchain.

To read more: the [guide](spec/GUIDE.md) and the [standard library](std/REFERENCE.md).

## Status

The app is usable on a Mac today. It is an experiment and changes often: neither its security
nor its correctness is guaranteed. The sandbox has had no review from outside this project,
so don't run tools from people you don't trust.

## License

MIT, see [LICENSE](LICENSE). Parts from other projects are listed in
[THIRD_PARTY.md](THIRD_PARTY.md).
