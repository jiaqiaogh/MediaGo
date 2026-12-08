import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { copyFile, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { restartScript } from "../src/vendor/PortableWindowsUpdater.ts";

const [portable, packageVersion] = process.argv.slice(2);
const root = await mkdtemp(path.join(os.tmpdir(), "MediaGo Update Test "));
const staging = path.join(root, ".mediago-update-test");
const original = path.join(root, "MediaGo.exe");
const staged = path.join(staging, "MediaGo.exe");
const launched = path.join(root, "new-version-launched");
const oldPid = path.join(root, "old-electron.pid");
const source = path.join(root, "fixture.go");

let testedLauncher;
await mkdir(staging);
try {
  await writeFile(source, `package main
import ("os"; "os/exec"; "strconv"; "time")
var version string
func main() {
  if version == "old" {
    if len(os.Args) > 1 {
      time.Sleep(4 * time.Second)
      return
    }
    child := exec.Command(os.Args[0], "electron")
    if err := child.Start(); err != nil { os.Exit(5) }
    if err := os.WriteFile(os.Getenv("MEDIA_GO_TEST_OLD_PID"), []byte(strconv.Itoa(child.Process.Pid)), 0600); err != nil { os.Exit(6) }
    if err := child.Wait(); err != nil { os.Exit(7) }
    time.Sleep(time.Second)
    return
  }
  if os.Getenv("MEDIAGO_UPDATE_EXPECT_VERSION") != version { os.Exit(2) }
  if err := os.WriteFile(os.Getenv("MEDIA_GO_TEST_LAUNCHED"), []byte(version), 0600); err != nil { os.Exit(3) }
  if err := os.WriteFile(os.Getenv("MEDIAGO_UPDATE_READY"), []byte(version), 0600); err != nil { os.Exit(4) }
  time.Sleep(time.Second)
}
`);
  const binaries = portable ? [[original, "old"]] : [[original, "old"], [staged, "new"]];
  for (const [exe, version] of binaries) {
    const build = spawnSync("go", ["build", "-ldflags", `-X main.version=${version}`, "-o", exe, source], {
      stdio: "inherit",
    });
    assert.equal(build.status, 0);
  }
  if (portable) await copyFile(portable, staged);
  const hash = (data) => createHash("sha256").update(data).digest("hex");
  const expectedHash = hash(await readFile(staged));
  assert.notEqual(hash(await readFile(original)), expectedHash);

  const old = spawn(original, {
    windowsHide: true,
    stdio: "ignore",
    env: { ...process.env, MEDIA_GO_TEST_OLD_PID: oldPid },
  });
  await once(old, "spawn");
  let childPid;
  for (let attempt = 0; attempt < 40 && !childPid; attempt++) {
    childPid = await readFile(oldPid, "utf8").catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!childPid) await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.match(childPid ?? "", /^\d+$/);
  const helper = spawn("powershell.exe", [
    "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(restartScript, "utf16le").toString("base64"),
  ], {
    cwd: root,
    windowsHide: true,
    stdio: "inherit",
    env: {
      ...process.env,
      MEDIAGO_UPDATE_PID: childPid,
      MEDIAGO_UPDATE_LAUNCHER_PID: String(old.pid),
      MEDIAGO_UPDATE_EXE: original,
      MEDIAGO_UPDATE_STAGED: staged,
      MEDIAGO_UPDATE_EXPECT_VERSION: packageVersion ?? "new",
      MEDIA_GO_TEST_LAUNCHED: launched,
    },
  });
  const [status] = await once(helper, "exit");
  const log = await readFile(path.join(root, "MediaGo-update.log"), "utf8");
  testedLauncher = /Started the new portable launcher \(PID (\d+)\)/.exec(log)?.[1];
  assert.equal(status, 0, log);
  assert.equal(hash(await readFile(original)), expectedHash);
  if (!portable) assert.equal(await readFile(launched, "utf8"), "new");
  await assert.rejects(readFile(staged), { code: "ENOENT" });
  await assert.rejects(readFile(path.join(staging, "previous.exe")), { code: "ENOENT" });
  assert.match(log, /Waiting for the old portable launcher/);
  assert.match(log, /Removed the update package and backup/);
  console.log("Windows portable update replaced the EXE, launched the replacement, and removed staging files.");
} finally {
  if (portable && testedLauncher) {
    spawnSync("taskkill.exe", ["/PID", testedLauncher, "/T", "/F"], { windowsHide: true });
  }
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
}
