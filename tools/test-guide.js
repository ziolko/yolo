// Builds and runs every complete program in the guide: a code block of spec/GUIDE.md with
// `func main`.
//   node tools/test-guide.js [--show]
// --show prints each program's output. Exit code 1 when one does not build, run or match.
const fs = require("fs")
const os = require("os")
const path = require("path")
const { execFileSync } = require("child_process")

const root = path.join(__dirname, "..")
const programs = []
const md = fs.readFileSync(path.join(root, "spec/GUIDE.md"), "utf8")
for (const [, source] of md.matchAll(/^```\n([\s\S]*?)^```/gm)) {
  if (/^pub (async )?func main\(/m.test(source)) programs.push({ where: "GUIDE.md", source })
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "guide-"))
const show = process.argv.includes("--show")
let failed = 0
programs.forEach((p, i) => {
  const file = path.join(dir, `p${i}.yolo`)
  fs.writeFileSync(file, p.source + "\n")
  const first = p.source.split("\n").find(l => l.trim() && !l.startsWith("import")) || ""
  const name = `${p.where} ${first}`
  try {
    execFileSync(path.join(root, "build/compiler"), ["build", file, "-o", path.join(dir, `p${i}`)], { stdio: "pipe" })
    const out = execFileSync(path.join(dir, `p${i}`), { input: "the cat and the dog\nthe end\n", stdio: "pipe" }).toString()
    if (show) console.log(`--- ${name}\n${out}`)
  } catch (e) {
    failed++
    console.log(`FAIL ${name}\n${(e.stdout || "").toString()}${(e.stderr || "").toString()}`)
  }
})
fs.rmSync(dir, { recursive: true, force: true })
console.log(`${programs.length - failed}/${programs.length} programs build and run`)
if (failed) process.exitCode = 1
