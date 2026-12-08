import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cp,
  mkdir,
  mkdtemp,
  readlink,
  readdir,
  realpath,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { assetFilename, PLATFORMS, sha256, writeManifest } from "./metadata.mjs";

test("archive output is deterministic and contains no links", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "roll-archive-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "source");
  await mkdir(source);
  await mkdir(join(source, "nested"));
  await writeFile(join(source, "nested/hello.txt"), "hello");
  for (const fast of [false, true]) {
    for (const extension of ["zip", "tar.gz"]) {
      const files = [
        join(root, `one-${fast}.${extension}`),
        join(root, `two-${fast}.${extension}`),
      ];
      for (const path of files) {
        const result = spawnSync(
          process.platform === "win32" ? "python" : "python3",
          [join(import.meta.dirname, "archive.py"), source, path, ...(fast ? ["--fast"] : [])],
          { encoding: "utf8" },
        );
        assert.equal(result.status, 0, result.stderr);
      }
      assert.equal(await sha256(files[0]), await sha256(files[1]));
      const names = spawnSync(
        process.platform === "win32" ? "python" : "python3",
        [
          "-c",
          extension === "zip"
            ? 'import sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); assert z.namelist()==["nested/hello.txt"]; assert z.read("nested/hello.txt")==b"hello"'
            : 'import sys,tarfile; t=tarfile.open(sys.argv[1]); assert t.getnames()==["nested/hello.txt"]; assert all(m.isfile() for m in t.getmembers()); assert t.extractfile("nested/hello.txt").read()==b"hello"',
          files[0],
        ],
        { encoding: "utf8" },
      );
      assert.equal(names.status, 0, names.stderr);
    }
  }
});

test(
  "server finalization verifies all assets, preserves immutable versions and rejects downgrade",
  { skip: process.platform !== "linux" },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "roll-finalize-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    await mkdir(join(root, "staging"));
    await mkdir(join(root, "releases"));
    await writeFile(join(root, ".roll-distribution-root"), "roll-distribution-v1\n");
    const scriptPath = join(import.meta.dirname, "finalize.sh");
    async function stage(version, id) {
      const directory = join(root, "staging", id);
      await mkdir(directory);
      for (const platform of PLATFORMS) {
        await writeFile(join(directory, assetFilename(version, platform)), platform);
      }
      await writeManifest(directory, version);
      await writeFile(join(directory, "install.sh"), "#!/bin/sh\n");
      await writeFile(join(directory, "install.ps1"), "# installer\n");
      const rows = [];
      for (const name of (await readdir(directory)).sort()) {
        rows.push(`${await sha256(join(directory, name))}  ${name}\n`);
      }
      await writeFile(join(directory, "CHECKSUMS.sha256"), rows.join(""));
      return directory;
    }
    function finalize(version, id, publisher = "pass") {
      return spawnSync("sh", [scriptPath, version, id, root, publisher], { encoding: "utf8" });
    }
    const missingMirror = await stage("1.2.3", "missing-mirror");
    const noMirror = finalize("1.2.3", "missing-mirror");
    assert.notEqual(noMirror.status, 0);
    assert.match(noMirror.stderr, /Missing required \.oss-mirror\.json/);
    assert.ok((await readdir(missingMirror)).length > 0);
    await assert.rejects(readdir(join(root, "releases/1.2.3")), { code: "ENOENT" });
    await assert.rejects(readlink(join(root, "releases/stable")), { code: "ENOENT" });

    await writeFile(join(root, "mirror-target.json"), "{}");
    await symlink(join(root, "mirror-target.json"), join(root, ".oss-mirror.json"));
    const linkedMirror = finalize("1.2.3", "missing-mirror");
    assert.notEqual(linkedMirror.status, 0);
    assert.match(linkedMirror.stderr, /Missing required \.oss-mirror\.json/);
    await unlink(join(root, ".oss-mirror.json"));
    await writeFile(join(root, ".oss-mirror.json"), "{}");

    const first = finalize("1.2.3", "missing-mirror");
    assert.equal(first.status, 0, first.stderr);
    assert.equal(await readlink(join(root, "releases/stable")), "1.2.3");
    await cp(join(root, "releases/1.2.3"), join(root, "staging/retry"), { recursive: true });
    assert.equal(finalize("1.2.3", "retry").status, 0);
    await assert.rejects(readdir(join(root, "staging/retry")), { code: "ENOENT" });
    const corrupt = await stage("1.2.4", "corrupt");
    await writeFile(join(corrupt, assetFilename("1.2.4", "linux-x64")), "broken");
    assert.notEqual(finalize("1.2.4", "corrupt").status, 0);
    assert.ok((await readdir(corrupt)).length > 0);
    assert.equal(await readlink(join(root, "releases/stable")), "1.2.3");
    await stage("1.2.2", "old");
    assert.notEqual(finalize("1.2.2", "old").status, 0);
    assert.equal(await readlink(join(root, "releases/stable")), "1.2.3");
    await assert.rejects(readdir(join(root, "releases/1.2.2")), { code: "ENOENT" });

    const pending = await stage("1.2.4", "pending");
    const failed = finalize("1.2.4", "pending", 'raise SystemExit("simulated OSS failure")');
    assert.notEqual(failed.status, 0);
    assert.match(failed.stderr, /simulated OSS failure/);
    assert.ok((await readdir(pending)).length > 0);
    await assert.rejects(readdir(join(root, "releases/1.2.4")), { code: "ENOENT" });
    assert.equal(await readlink(join(root, "releases/stable")), "1.2.3");

    const retry = finalize(
      "1.2.4",
      "pending",
      "import pathlib, sys; root = pathlib.Path(sys.argv[2]); " +
        'assert sys.argv[1] == "publish" and sys.argv[3] == "1.2.4"; ' +
        'assert pathlib.Path(sys.argv[4]).is_dir() and (root / ".publish-lock").is_dir(); ' +
        'assert not (root / "releases/1.2.4").exists()',
    );
    assert.equal(retry.status, 0, retry.stderr);
    assert.equal(await readlink(join(root, "releases/stable")), "1.2.4");
  },
);

test("OSS publisher validates and rewrites installer origins before uploading versioned OSS objects", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "roll-oss-publisher-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, ".roll-distribution-root"), "roll-distribution-v1\n");
  await writeFile(
    join(root, ".oss-mirror.json"),
    JSON.stringify({
      bucket: "test-roll-dist",
      region: "cn-hangzhou",
      role: "RollDistributionPublisher",
      origin: "https://roll-dist.duliday.com",
    }),
  );
  const badRelease = join(root, "stage");
  await mkdir(badRelease);
  for (const platform of PLATFORMS) {
    await writeFile(join(badRelease, assetFilename("1.2.3", platform)), platform);
  }
  await writeManifest(badRelease, "1.2.3");
  await writeFile(join(badRelease, "install.sh"), "#!/bin/sh\nORIGIN='https://evil.example'\n");
  await writeFile(join(badRelease, "install.ps1"), "$Origin = 'https://roll-dist.duliday.com'\r\n");
  const rows = [];
  for (const name of (await readdir(badRelease)).sort()) {
    rows.push(`${await sha256(join(badRelease, name))}  ${name}\n`);
  }
  await writeFile(join(badRelease, "CHECKSUMS.sha256"), rows.join(""));

  const script = `
import importlib.util
from pathlib import Path
import sys

dist_dir = Path(sys.argv[1])
root = Path(sys.argv[2])
bad_release = Path(sys.argv[3])
spec = importlib.util.spec_from_file_location("publish_oss", dist_dir / "publish-oss.py")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

for name in ("install.sh", "install.ps1"):
    source = (dist_dir / name).read_bytes()
    assert mod.rewrite_installer_origin(name, source, "https://roll-dist.duliday.com") == source
    custom = mod.rewrite_installer_origin(name, source, "https://cdn-next.duliday.com")
    assert b"https://cdn-next.duliday.com" in custom
    assert b"https://roll-dist.duliday.com" not in custom

legacy_sh = b"#!/bin/sh\\nORIGIN='https://roll.duliday.com'\\nVERSION=stable\\n"
assert mod.rewrite_installer_origin("install.sh", legacy_sh, "https://roll-dist.duliday.com") == (
    b"#!/bin/sh\\nORIGIN='https://roll-dist.duliday.com'\\nVERSION=stable\\n"
)

legacy_ps1 = b"$ErrorActionPreference = 'Stop'\\r\\n$Origin = 'https://roll.duliday.com'\\r\\n"
assert mod.rewrite_installer_origin("install.ps1", legacy_ps1, "https://roll-dist.duliday.com") == (
    b"$ErrorActionPreference = 'Stop'\\r\\n$Origin = 'https://roll-dist.duliday.com'\\r\\n"
)

for name, bad in (
    ("install.sh", b"#!/bin/sh\\nORIGIN='https://evil.example'\\n"),
    ("install.sh", b"#!/bin/sh\\nORIGIN='https://roll-dist.duliday.com'\\nORIGIN='https://roll.duliday.com'\\n"),
    ("install.sh", b"#!/bin/sh\\nVERSION=stable\\n"),
    ("install.ps1", b"$Origin = 'https://evil.example'\\r\\n"),
    ("install.ps1", b"$Origin = 'https://roll-dist.duliday.com'\\r\\n$Origin = 'https://roll.duliday.com'\\r\\n"),
):
    try:
        mod.rewrite_installer_origin(name, bad, "https://roll-dist.duliday.com")
    except ValueError:
        pass
    else:
        raise AssertionError(f"Expected ValueError for {name}: {bad!r}")

calls = []
def fail_if_called(self, *args):
    calls.append(args)
    raise AssertionError("OSS upload must not run before installer origin validation")

mod.Mirror.run = fail_if_called
sys.argv = ["publish-oss.py", "publish", str(root), "1.2.3", str(bad_release)]
try:
    mod.main()
except ValueError as err:
    assert "Expected one supported origin declaration in install.sh" in str(err)
else:
    raise AssertionError("Expected publish main() to fail before touching OSS")
assert calls == [], f"Unexpected ossutil calls before origin validation: {calls!r}"
`;
  const result = spawnSync(
    process.platform === "win32" ? "python" : "python3",
    ["-c", script, import.meta.dirname, root, badRelease],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
});
