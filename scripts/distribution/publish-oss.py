#!/usr/bin/env python3
"""Mirror verified release files to a private OSS bucket using the ECS instance role."""
import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path
from tempfile import TemporaryDirectory

PLATFORMS = (
    "darwin-x64", "darwin-arm64", "linux-x64", "linux-arm64", "win32-x64", "win32-arm64",
)
INSTALLERS = {"install.sh": b"ORIGIN=", "install.ps1": b"$Origin = "}
INDEXES = tuple(f"{platform}.txt" for platform in PLATFORMS)
MANIFEST = "manifest.json"
CHECKSUMS = "CHECKSUMS.sha256"
SUPPORTED_ORIGINS = (b"https://roll.duliday.com", b"https://roll-dist.duliday.com")
OSSUTIL = "/usr/local/bin/ossutil"


def version_key(value):
    if not isinstance(value, str) or not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", value):
        raise ValueError("Invalid release version")
    return tuple(map(int, value.split(".")))


def sha256(path):
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def verify_release(directory, version):
    version_key(version)
    if directory.is_symlink():
        raise ValueError(f"Refusing linked release directory: {directory}")
    archives = {
        platform: f"roll-{version}-{platform}." + ("zip" if platform.startswith("win32-") else "tar.gz")
        for platform in PLATFORMS
    }
    files = {*archives.values(), *INDEXES, *INSTALLERS, MANIFEST, CHECKSUMS}
    if {path.name for path in directory.iterdir()} != files or any(
        path.is_symlink() or not path.is_file() for path in directory.iterdir()
    ):
        raise ValueError(f"Unexpected release files in {directory}")
    digests = {}
    for row in (directory / CHECKSUMS).read_text(encoding="ascii").splitlines():
        match = re.fullmatch(r"([0-9a-f]{64})  ([a-zA-Z0-9.-]+)", row)
        if not match:
            raise ValueError(f"Malformed checksum row in {version}")
        digest, name = match.groups()
        if name not in files - {CHECKSUMS} or name in digests:
            raise ValueError(f"Unexpected checksum name in {version}: {name}")
        if sha256(directory / name) != digest:
            raise ValueError(f"Checksum mismatch: {version}/{name}")
        digests[name] = digest
    if digests.keys() != files - {CHECKSUMS}:
        raise ValueError(f"Incomplete checksums for {version}")
    manifest = json.loads((directory / MANIFEST).read_text(encoding="utf8"))
    assets = []
    if manifest["schemaVersion"] != 1 or manifest["version"] != version:
        raise ValueError(f"Invalid manifest for {version}")
    for platform, name in archives.items():
        size = (directory / name).stat().st_size
        digest = digests[name]
        row = f"{version}\t{digest}\t{size}\t{name}\n"
        if size == 0 or (directory / f"{platform}.txt").read_text(encoding="ascii") != row:
            raise ValueError(f"Invalid {platform} index for {version}")
        assets.append({"platform": platform, "filename": name, "sha256": digest, "size": size})
    if manifest["assets"] != assets:
        raise ValueError(f"Manifest assets do not match verified files for {version}")
    digests[CHECKSUMS] = sha256(directory / CHECKSUMS)
    return digests


def content_type(key):
    if key.endswith(".json"):
        return "application/json"
    if key.endswith(".zip"):
        return "application/zip"
    if key.endswith(".tar.gz"):
        return "application/gzip"
    return "text/plain; charset=utf-8"


def rewrite_installer_origin(name, source, target_origin):
    prefix = INSTALLERS[name]
    target = target_origin.encode("ascii")
    allowed = {prefix + b"'" + origin + b"'" for origin in (*SUPPORTED_ORIGINS, target)}
    replacement = prefix + b"'" + target + b"'"
    lines = source.splitlines(keepends=True)
    matched = [index for index, line in enumerate(lines) if line.rstrip(b"\r\n") in allowed]
    if len(matched) != 1:
        raise ValueError(f"Expected one supported origin declaration in {name}")
    index = matched[0]
    ending = lines[index][len(lines[index].rstrip(b"\r\n")) :]
    lines[index] = replacement + ending
    return b"".join(lines)


class Mirror:
    def __init__(self, root, work):
        settings = json.loads((root / ".oss-mirror.json").read_text(encoding="utf8"))
        self.bucket = settings["bucket"]
        region = settings["region"]
        role = settings["role"]
        self.origin = settings["origin"]
        for value, pattern in (
            (self.bucket, r"[a-z0-9][a-z0-9-]{1,61}[a-z0-9]"),
            (region, r"[a-z][a-z0-9-]+"),
            (role, r"[A-Za-z0-9_-]+"),
            (self.origin, r"https://(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]+"),
        ):
            if not isinstance(value, str) or not re.fullmatch(pattern, value):
                raise ValueError("Invalid OSS mirror settings")
        self.work = work
        self.config = work / "ossutil.ini"
        self.config.write_text(
            f"[default]\nmode = Ali-EcsRamRole\necsRoleName = {role}\nregion = {region}\n"
            f"endpoint = https://oss-{region}-internal.aliyuncs.com\n",
            encoding="ascii",
        )

    def run(self, *args):
        for attempt in range(1, 4):
            result = subprocess.run(
                [OSSUTIL, "-c", str(self.config), *args],
                cwd=self.work,
                capture_output=True,
                text=True,
                timeout=180,
            )
            transient = re.search(
                r"i/o timeout|connection reset by peer|Http Status Code: (429|5[0-9]{2})\.",
                result.stderr,
            )
            if result.returncode == 0 or not transient or attempt == 3:
                return result
            print(f"[oss] Temporary OSS or ECS role error; retrying ({attempt}/3)",
                  file=sys.stderr, flush=True)
            time.sleep(attempt)

    def head(self, key):
        result = self.run("api", "head-object", "--bucket", self.bucket, "--key", key,
                          "--output-format", "json")
        if result.returncode == 0:
            # ossutil appends a timing line after the JSON document.
            response, _ = json.JSONDecoder().raw_decode(result.stdout.lstrip())
            return {name.lower(): values[0] for name, values in response["Header"].items()}
        if "Http Status Code: 404." in result.stderr and "Error Code: NoSuchKey." in result.stderr:
            return None
        raise RuntimeError(f"Could not inspect {key}: {result.stderr.strip()}")

    def put(self, path, key, digest, existing, stable_version=None):
        expected = {"content-length": str(path.stat().st_size), "x-oss-meta-sha256": digest}
        metadata = f"sha256={digest}"
        if stable_version is not None:
            expected["x-oss-meta-roll-version"] = stable_version
            metadata += f",roll-version={stable_version}"
        if existing is not None and all(existing.get(k) == v for k, v in expected.items()):
            return
        immutable = stable_version is None
        if immutable and existing is not None:
            raise ValueError(f"Immutable OSS object differs: {key}")
        result = self.run(
            "cp", str(path), f"oss://{self.bucket}/{key}",
            "--ignore-existing" if immutable else "--force",
            "--no-progress", "--bigfile-threshold", "16Mi", "--part-size", "8Mi", "--parallel", "4",
            "--metadata", metadata,
            "--cache-control", "public,max-age=31536000,immutable" if immutable else "no-store",
            "--content-type", content_type(key),
        )
        if result.returncode != 0:
            raise RuntimeError(f"Could not upload {key}: {result.stderr.strip()}")
        actual = self.head(key)
        if actual is None or any(actual.get(k) != v for k, v in expected.items()):
            raise ValueError(f"OSS object metadata differs after upload: {key}")

    def release(self, directory, version, digests):
        print(f"[oss] Publishing verified release {version}", flush=True)
        # The versioned manifest signals that its assets and indexes are available.
        for name in [*sorted(digests.keys() - {MANIFEST}), MANIFEST]:
            key = f"releases/{version}/{name}"
            self.put(directory / name, key, digests[name], self.head(key))

    def prepare_installers(self, directory):
        installers = {}
        for name in INSTALLERS:
            path = self.work / name
            source = (directory / name).read_bytes()
            path.write_bytes(rewrite_installer_origin(name, source, self.origin))
            installers[name] = path
        return installers

    def stable(self, directory, version, digests, installers=None):
        if installers is None:
            installers = self.prepare_installers(directory)
        stable_keys = [*installers, *(f"releases/stable/{name}" for name in (*INDEXES, MANIFEST))]
        existing = {key: self.head(key) for key in stable_keys}
        # A failed attempt may have updated only some aliases before the next run.
        for key, headers in existing.items():
            if headers is not None and version_key(headers.get("x-oss-meta-roll-version")) > version_key(version):
                raise ValueError(f"Refusing to downgrade OSS stable object: {key}")
        print(f"[oss] Promoting stable to {version}", flush=True)
        for name, path in installers.items():
            self.put(path, name, sha256(path), existing[name], version)
        for name in (*INDEXES, MANIFEST):
            key = f"releases/stable/{name}"
            self.put(directory / name, key, digests[name], existing[key], version)


def backfill(root, mirror):
    lock = root / ".publish-lock"
    lock.mkdir()
    try:
        releases = root / "releases"
        if releases.is_symlink():
            raise ValueError("Refusing linked releases directory")
        stable = os.readlink(releases / "stable")
        version_key(stable)
        # Only known final release directories, never staging or generated links.
        versions = sorted(
            (path.name for path in releases.iterdir() if re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", path.name)),
            key=version_key,
        )
        if stable not in versions:
            raise ValueError("Local stable must point to a versioned release")
        verified = {version: verify_release(releases / version, version) for version in versions}
        stable_installers = mirror.prepare_installers(releases / stable)
        for version in versions:
            mirror.release(releases / version, version, verified[version])
        mirror.stable(releases / stable, stable, verified[stable], stable_installers)
    finally:
        lock.rmdir()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("backfill").add_argument("root", type=Path)
    publish = commands.add_parser("publish", help="called under the finalizer's publication lock")
    publish.add_argument("root", type=Path)
    publish.add_argument("version")
    publish.add_argument("directory", type=Path)
    args = parser.parse_args()
    root = args.root
    if root.resolve(strict=True) != root or (root / ".roll-distribution-root").read_text().strip() != "roll-distribution-v1":
        raise ValueError("Expected a canonical distribution root")
    with TemporaryDirectory(prefix="roll-oss-") as temp:
        mirror = Mirror(root, Path(temp))
        if args.command == "backfill":
            backfill(root, mirror)
        else:
            digests = verify_release(args.directory, args.version)
            installers = mirror.prepare_installers(args.directory)
            mirror.release(args.directory, args.version, digests)
            mirror.stable(args.directory, args.version, digests, installers)


if __name__ == "__main__":
    try:
        main()
    except (OSError, KeyError, ValueError, RuntimeError, subprocess.TimeoutExpired) as error:
        sys.exit(f"[oss] {error}")
