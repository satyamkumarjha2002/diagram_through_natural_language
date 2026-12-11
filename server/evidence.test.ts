// Citations are checked against the code itself: a real folder, and a real git repository for a recorded revision.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { openSource, parseCitations, verify } from "./evidence.ts";

let root: string;
let first: string; // the commit the page was drawn from
const APP = ["from fastapi import FastAPI", "", "app = FastAPI()", "", "def mount_chat(app):", "    app.mount('/chat')", "", "mount_chat(app)"];
const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
const hasGit = (() => {
  try {
    execFileSync("git", ["--version"]);
    return true;
  } catch {
    return false;
  }
})();

before(async () => {
  root = await mkdtemp(join(tmpdir(), "dw-evidence-"));
  await mkdir(join(root, "utils"));
  await writeFile(join(root, "app.py"), APP.join("\n") + "\n");
  await writeFile(join(root, "utils", "auth.py"), "def check_token(t):\n    return t == 'ok'\n");
  if (hasGit) {
    git("init", "-q");
    git("-c", "user.name=t", "-c", "user.email=t@t", "add", ".");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "first");
    first = git("rev-parse", "HEAD");
  }
  // The working tree moves on after the page was drawn: two lines are added at the top.
  await writeFile(join(root, "app.py"), ["# a", "# b", ...APP].join("\n") + "\n");
});
after(() => rm(root, { recursive: true, force: true }));

test("a citation holds when its file has those lines and its symbol is in them", async () => {
  assert.deepEqual(await verify({ root }, [{ at: "n2", evidence: [{ file: "app.py", lines: [7, 10], symbol: "mount_chat" }, { file: "utils/auth.py", symbol: "check_token" }, { file: "utils\\auth.py" }] }]), []);
});

test("a citation that does not hold says why: a missing file, lines past the end, a symbol elsewhere or nowhere, a path outside the source", async () => {
  const said = await verify({ root }, [
    {
      at: "n2",
      evidence: [
        { file: "missing.py" },
        { file: "app.py", lines: [9, 40] },
        { file: "app.py", lines: [1, 3], symbol: "mount_chat" },
        { file: "app.py", symbol: "include_router" },
        { file: "../outside.py" },
        { file: "app.py", lines: [5, 2] },
      ],
    },
  ]);
  assert.deepEqual(said, [
    `n2: missing.py: missing.py does not exist under ${root}`,
    "n2: app.py:9-40: app.py has 10 lines, so lines 9-40 are not in it",
    `n2: app.py:1-3 (mount_chat): "mount_chat" is not in lines 1-3; it appears at line 7`,
    `n2: app.py (include_router): "include_router" does not appear in app.py`,
    `n2: ../outside.py: "../outside.py" is not a path inside the source root; give it relative to ${root}`,
    "n2: app.py:5-2: lines 5-2 run backwards",
  ]);
  assert.match((await verify({ root: "relative/path" }, [{ at: "n2", evidence: [{ file: "app.py" }] }]))[0], /is not an absolute path/);
  assert.match((await verify({ root: join(root, "nope") }, [{ at: "n2", evidence: [{ file: "app.py" }] }]))[0], /is not a folder on this machine/);
});

test("with a recorded revision, files are read as they were then, not as the working tree has them now", { skip: !hasGit }, async () => {
  const then = { root, revision: first };
  // At the first commit mount_chat is defined at line 5; today it is at line 7.
  assert.deepEqual(await verify(then, [{ at: "n2", evidence: [{ file: "app.py", lines: [5, 6], symbol: "mount_chat" }] }]), []);
  assert.match((await verify({ root }, [{ at: "n2", evidence: [{ file: "app.py", lines: [5, 6], symbol: "mount_chat" }] }]))[0], /is not in lines 5-6; it appears at line 7/);
  assert.match((await verify({ root, revision: "0000000" }, [{ at: "n2", evidence: [{ file: "app.py" }] }]))[0], /revision 0000000 is not a commit/);
  assert.match((await verify(then, [{ at: "n2", evidence: [{ file: "later.py" }] }]))[0], new RegExp(`later.py is not in revision ${first}`));
});

test("a review shows the cited lines, numbered, or the lines around a symbol", async () => {
  const s = openSource({ root });
  const shown = await s.show({ file: "app.py", lines: [7, 8], symbol: "mount_chat" });
  assert.deepEqual(shown, { cite: "app.py:7-8 (mount_chat)", holds: true, code: "7  def mount_chat(app):\n8      app.mount('/chat')" });
  const around = await s.show({ file: "utils/auth.py", symbol: "check_token" });
  assert.equal(around.code, "1  def check_token(t):\n2      return t == 'ok'");
  assert.deepEqual(await s.show({ file: "gone.py" }), { cite: "gone.py", holds: false, problem: `gone.py does not exist under ${root}` });
});

test("citations written as text in meta.source are read for a review, a bare :line belonging to the file before it", () => {
  assert.deepEqual(parseCitations("services/aisha_snag_service.py:746, :910; services/aisha_progress_service.py:29"), [
    { file: "services/aisha_snag_service.py", lines: [746, 746] },
    { file: "services/aisha_snag_service.py", lines: [910, 910] },
    { file: "services/aisha_progress_service.py", lines: [29, 29] },
  ]);
  assert.deepEqual(parseCitations("app.py:225-227, utils/auth.py:201"), [{ file: "app.py", lines: [225, 227] }, { file: "utils/auth.py", lines: [201, 201] }]);
  assert.deepEqual(parseCitations("services/genai_client.py, some words"), [{ file: "services/genai_client.py" }]);
});
