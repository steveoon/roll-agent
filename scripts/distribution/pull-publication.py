"""Download one immutable Actions artifact on the distribution host. Input is a private ticket."""
import fcntl
import hashlib
import http.client
import json
import os
import re
import shutil
import ssl
import stat
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from concurrent.futures import FIRST_EXCEPTION, ThreadPoolExecutor, wait
from pathlib import Path


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


PART_SIZE = 4 * 1024 * 1024
WORKERS = 4
RATE_WINDOW = 20
MIN_RATE = 80 * 1024
CACHE_TTL = 3 * 24 * 3600


class RetryDownload(Exception):
    """A fresh request may succeed."""


class RefreshTicket(Exception):
    """Let the Actions runner obtain another short-lived URL."""


class RangeIgnored(Exception):
    """The server can only return the complete object."""


def log_progress(received, size, initial, start):
    rate = (received - initial) / max(time.monotonic() - start, 0.001) / (1024 * 1024)
    print(f"[deploy] Received {received}/{size} bytes ({rate:.2f} MiB/s)", flush=True)


def receive(ticket, trust, output, first, last, stop, ranged=True):
    headers = {"Accept-Encoding": "identity"}
    if ranged:
        headers["Range"] = f"bytes={first}-{last}"
    opener = urllib.request.build_opener(NoRedirect, urllib.request.HTTPSHandler(context=trust))
    request = urllib.request.Request(ticket["url"], headers=headers)
    try:
        with opener.open(request, timeout=15) as response:
            total = ticket["size"]
            if response.status == 200:
                if first != 0 or last != total - 1:
                    raise RangeIgnored()
            elif not (ranged and response.status == 206 and
                      response.headers.get("Content-Range") == f"bytes {first}-{last}/{total}"):
                raise ValueError("Invalid artifact range response")
            if response.headers.get("Content-Encoding", "identity").lower() != "identity":
                raise ValueError("Unexpected artifact content encoding")
            remaining = last - first + 1
            start = window_start = last_report = time.monotonic()
            window_bytes = 0
            while not stop.is_set():
                data = response.read1(256 * 1024)
                if not data:
                    if remaining:
                        raise RetryDownload("Short artifact download")
                    return
                if len(data) > remaining:
                    raise ValueError("Artifact exceeds its requested range")
                output.write(data)
                remaining -= len(data)
                window_bytes += len(data)
                now = time.monotonic()
                if not ranged and (now - last_report >= 10 or not remaining):
                    log_progress(total - remaining, total, 0, start)
                    last_report = now
                elapsed = now - window_start
                if ranged and remaining and elapsed >= RATE_WINDOW:
                    if window_bytes / elapsed < MIN_RATE:
                        raise RetryDownload("Low download rate")
                    window_start, window_bytes = now, 0
    except urllib.error.HTTPError as err:
        if err.code in (401, 403, 408, 429) or err.code >= 500:
            raise RefreshTicket(f"Storage HTTP {err.code}") from None
        raise ValueError(f"Storage HTTP {err.code}") from None
    except (urllib.error.URLError, TimeoutError, ConnectionError, http.client.HTTPException) as err:
        reason = getattr(err, "reason", err)
        if isinstance(reason, ssl.SSLCertVerificationError):
            raise ValueError("Storage TLS verification failed") from None
        raise RetryDownload(type(reason).__name__) from None


def download_part(ticket, trust, path, first, last, stop):
    fd = os.open(path, os.O_CREAT | os.O_APPEND | os.O_WRONLY | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    with os.fdopen(fd, "ab", buffering=0) as part:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != os.geteuid():
            raise ValueError("Invalid cached part")
        for attempt in range(3):
            offset = first + os.fstat(fd).st_size
            if offset > last + 1:
                raise ValueError("Oversized cached part")
            if offset == last + 1 or stop.is_set():
                return
            try:
                receive(ticket, trust, part, offset, last, stop)
                return
            except RetryDownload as err:
                if attempt == 2:
                    raise
                print(f"[deploy] {err}; reconnecting part at byte {first + part.tell()}", flush=True)
                stop.wait(attempt + 1)


def download(ticket, cache, archive):
    size = ticket["size"]
    parts = [(cache / str(first), first, min(first + PART_SIZE, size) - 1)
             for first in range(0, size, PART_SIZE)]
    trust = ssl.create_default_context(cafile=os.environ.get("SSL_CERT_FILE"))
    stop = threading.Event()

    def received():
        return sum(path.stat().st_size for path, _, _ in parts if path.is_file())

    initial = received()
    print(f"[deploy] Downloading {size} bytes ({initial} cached)", flush=True)
    start = time.monotonic()
    try:
        with ThreadPoolExecutor(max_workers=WORKERS) as pool:
            jobs = [pool.submit(download_part, ticket, trust, *part, stop) for part in parts]
            try:
                pending = set(jobs)
                while pending:
                    done, pending = wait(pending, timeout=10, return_when=FIRST_EXCEPTION)
                    for job in done:
                        job.result()
                    log_progress(received(), size, initial, start)
            finally:
                stop.set()
                for job in jobs:
                    job.cancel()
    except RangeIgnored:
        # Keep support for storage returning 200. Never append a full response to a part.
        print("[deploy] Storage ignored Range; downloading a fresh complete archive", flush=True)
        receive(ticket, trust, archive, 0, size - 1, threading.Event(), ranged=False)
    else:
        for path, _, _ in parts:
            with path.open("rb") as part:
                shutil.copyfileobj(part, archive)
    if archive.tell() != size:
        raise ValueError("GitHub artifact size mismatch")
    archive.seek(0)
    digest = hashlib.sha256()
    for data in iter(lambda: archive.read(1024 * 1024), b""):
        digest.update(data)
    if digest.hexdigest() != ticket["sha256"]:
        raise ValueError("GitHub artifact SHA-256 mismatch")
    archive.seek(0)


def private_directory(path):
    path.mkdir(mode=0o700, exist_ok=True)
    info = path.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077:
        raise ValueError("Expected a private download cache directory")


def pull(ticket, stage, version):
    root = stage.parent / ".pull-cache"
    private_directory(root)
    # Lock a persistent directory inode. Process exit releases it even on CI cancellation.
    lock = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(lock, fcntl.LOCK_EX)
        for path in root.iterdir():
            if re.fullmatch(r"[0-9a-f]{64}", path.name) and time.time() - path.lstat().st_mtime > CACHE_TTL:
                private_directory(path)
                shutil.rmtree(path)
        cache = root / ticket["sha256"]
        private_directory(cache)
        os.utime(cache, None)
        with tempfile.TemporaryFile(dir=cache) as archive:
            try:
                download(ticket, cache, archive)
                unpack(archive, stage, version, ticket["size"])
            except (RetryDownload, RefreshTicket) as err:
                print(f"[deploy] {err}; retaining partial download", file=sys.stderr)
                return 75
            except ValueError:
                shutil.rmtree(cache)
                raise
        shutil.rmtree(cache)
    finally:
        os.close(lock)
    return 0


def unpack(archive, stage, version, size):
    names = {"CHECKSUMS.sha256", "install.sh", "install.ps1", "manifest.json"}
    for platform in ("darwin", "linux", "win32"):
        for arch in ("arm64", "x64"):
            target = f"{platform}-{arch}"
            ext = "zip" if platform == "win32" else "tar.gz"
            names.update((f"{target}.txt", f"roll-{version}-{target}.{ext}"))
    with zipfile.ZipFile(archive) as bundle:
        entries = bundle.infolist()
        if len(entries) != len(names) or set(bundle.namelist()) != names:
            raise ValueError("Unexpected publication ZIP members")
        # Assembly stores already compressed native archives at compression level zero.
        if sum(entry.file_size for entry in entries) > size:
            raise ValueError("Unexpected expanded publication size")
        for entry in entries:
            kind = stat.S_IFMT(entry.external_attr >> 16)
            if kind not in (0, stat.S_IFREG):
                raise ValueError("Expected regular publication files")
        for entry in entries:
            with bundle.open(entry) as source, (stage / entry.filename).open("xb") as output:
                shutil.copyfileobj(source, output)
    if json.loads((stage / "manifest.json").read_bytes())["version"] != version:
        raise ValueError("Publication manifest version mismatch")


def main():
    stage, version = Path(sys.argv[1]), sys.argv[2]
    ticket = json.load(sys.stdin)
    if (not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", version)
            or not re.fullmatch(r"[0-9a-f]{64}", ticket["sha256"])
            or type(ticket["size"]) is not int or ticket["size"] < 1
            or urllib.parse.urlsplit(ticket["url"]).scheme != "https"):
        raise ValueError("Invalid publication ticket or version")
    os.umask(0o022)
    status = pull(ticket, stage, version)
    if status:
        return status
    print("[deploy] GitHub artifact SHA-256 verified and publication extracted", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
