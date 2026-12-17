#!/usr/bin/env python3
"""Provision Android Termux-built Node.js LTS, Python 3 + pip, and Git onto an ADB device."""

import argparse
import gzip
import json
import os
import shutil
import subprocess
import sys
import urllib.request
import zipfile
from pathlib import Path

TERMUX_REPO = "https://packages.termux.dev/apt/termux-main"
TERMUX_PREFIX = "/data/data/com.termux/files/usr"
ROOT_PACKAGES = ["nodejs-lts", "npm", "python", "python-pip", "python-numpy", "python-pandas", "git"]
PURE_PY_WHEELS = [
    "python-dateutil",
    "pytz",
    "six",
    "tzdata",
    "requests",
    "certifi",
    "charset-normalizer",
    "idna",
    "urllib3",
]
PRUNE_SUBDIRS = [
    "share/doc",
    "share/man",
    "share/info",
    "share/gtk-doc",
    "share/locale",
    "include",
]


def download_file(url: str, dest: Path) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_suffix(dest.suffix + ".part")
    req = urllib.request.Request(url, headers={"User-Agent": "EdgeDeck-Mobile/1.0"})
    with urllib.request.urlopen(req, timeout=60) as resp, open(tmp, "wb") as out:
        shutil.copyfileobj(resp, out)
    tmp.replace(dest)


def parse_packages(index_gz: Path) -> dict[str, dict[str, str]]:
    with gzip.open(index_gz, "rt", encoding="utf-8", errors="replace") as f:
        raw = f.read()
    pkgs: dict[str, dict[str, str]] = {}
    for block in raw.strip().split("\n\n"):
        entry: dict[str, str] = {}
        for line in block.splitlines():
            if ": " in line and not line.startswith(" "):
                k, v = line.split(": ", 1)
                entry[k] = v
        if "Package" in entry:
            pkgs[entry["Package"]] = entry
    return pkgs


def resolve_dependencies(pkgs: dict[str, dict[str, str]], roots: list[str]) -> list[str]:
    seen: set[str] = set()
    order: list[str] = []
    queue = list(roots)
    while queue:
        name = queue.pop(0)
        if name in seen or name not in pkgs:
            continue
        seen.add(name)
        deps_raw = pkgs[name].get("Depends", "")
        for part in deps_raw.split(","):
            part = part.strip()
            if not part:
                continue
            alt = part.split("|")[0].strip().split()[0]
            if alt not in seen:
                queue.append(alt)
        order.append(name)
    return order


def rewrite_text_prefixes(usr_dir: Path, target_prefix: str) -> None:
    old_bytes = TERMUX_PREFIX.encode("utf-8")
    new_bytes = target_prefix.encode("utf-8")
    old_env_shebang = f"#!{TERMUX_PREFIX}/bin/env ".encode("utf-8")
    new_env_shebang = b"#!/system/bin/env "

    scan_dirs = [
        usr_dir / "bin",
        usr_dir / "etc",
        usr_dir / "lib" / "node_modules" / "npm" / "bin",
        usr_dir / "lib" / "python3.14",
        usr_dir / "libexec" / "git-core",
    ]
    for base in scan_dirs:
        if not base.exists():
            continue
        for root, _dirs, files in os.walk(base):
            for fname in files:
                fpath = Path(root) / fname
                if fpath.is_symlink() or not fpath.is_file():
                    continue
                try:
                    if fpath.stat().st_size > 2 * 1024 * 1024:
                        continue
                    data = fpath.read_bytes()
                except OSError:
                    continue
                # Skip ELF binaries and binary files with NUL bytes
                if data.startswith(b"\x7fELF") or b"\x00" in data[:4096]:
                    continue
                if b"#!/usr/bin/env " not in data and old_bytes not in data:
                    continue
                updated = (
                    data.replace(old_env_shebang, new_env_shebang)
                    .replace(b"#!/usr/bin/env ", new_env_shebang)
                    .replace(old_bytes, new_bytes)
                )
                if updated != data:
                    fpath.write_bytes(updated)


def build_runtime_tarball(arch: str, device_dir: str, cache_dir: Path, force: bool) -> Path:
    arch_cache = cache_dir / arch
    arch_cache.mkdir(parents=True, exist_ok=True)
    tarball_path = arch_cache / f"edgedeck-runtime-{arch}.tar.gz"
    manifest_path = arch_cache / f"edgedeck-runtime-{arch}.manifest"
    expected_manifest = "v2:" + ",".join(ROOT_PACKAGES) + "+" + ",".join(PURE_PY_WHEELS) + "@" + device_dir
    if tarball_path.exists() and not force:
        if manifest_path.exists() and manifest_path.read_text(encoding="utf-8").strip() == expected_manifest:
            print(f"Using cached runtime bundle: {tarball_path}")
            return tarball_path

    index_gz = arch_cache / "Packages.gz"
    if not index_gz.exists() or force:
        index_url = f"{TERMUX_REPO}/dists/stable/main/binary-{arch}/Packages.gz"
        print(f"Fetching Termux package index ({arch})...")
        download_file(index_url, index_gz)

    pkgs = parse_packages(index_gz)
    needed = resolve_dependencies(pkgs, ROOT_PACKAGES)
    print(f"Resolved {len(needed)} runtime packages (Node.js, Python 3, pip, numpy, pandas, Git)...")

    debs_dir = arch_cache / "debs"
    debs_dir.mkdir(parents=True, exist_ok=True)

    stage_root = arch_cache / "stage"
    if stage_root.exists():
        shutil.rmtree(stage_root)
    stage_root.mkdir(parents=True, exist_ok=True)

    for pkg_name in needed:
        meta = pkgs[pkg_name]
        filename = meta["Filename"]
        deb_file = debs_dir / Path(filename).name
        if not deb_file.exists():
            print(f"  Downloading {pkg_name} ({meta.get('Version', '')})...")
            download_file(f"{TERMUX_REPO}/{filename}", deb_file)
        subprocess.run(["dpkg-deb", "-x", str(deb_file), str(stage_root)], check=True)

    extracted_usr = stage_root / "data" / "data" / "com.termux" / "files" / "usr"
    if not extracted_usr.exists():
        raise RuntimeError(f"Expected extracted Termux usr dir at {extracted_usr}")

    for sub in PRUNE_SUBDIRS:
        target = extracted_usr / sub
        if target.exists():
            shutil.rmtree(target)

    target_usr = f"{device_dir.rstrip('/')}/runtime/usr"
    rewrite_text_prefixes(extracted_usr, target_usr)

    # Bundle pure-Python dependencies required by pandas & requests (architecture-independent wheels)
    site_pkgs = next(extracted_usr.glob("lib/python3.*/site-packages"), None)
    if site_pkgs is not None:
        wheels_dir = cache_dir / "wheels"
        wheels_dir.mkdir(parents=True, exist_ok=True)
        for pkg_name in PURE_PY_WHEELS:
            existing_whls = sorted(wheels_dir.glob(f"{pkg_name.replace('-', '_')}-*-none-any.whl"))
            whl_path = existing_whls[-1] if existing_whls else None
            if whl_path is None:
                print(f"  Fetching pure-Python wheel: {pkg_name}...")
                meta = json.loads(
                    urllib.request.urlopen(
                        urllib.request.Request(
                            f"https://pypi.org/pypi/{pkg_name}/json",
                            headers={"User-Agent": "EdgeDeck-Mobile/1.0"},
                        ),
                        timeout=30,
                    ).read()
                )
                entry = next((u for u in meta.get("urls", []) if u.get("filename", "").endswith("-none-any.whl")), None)
                if entry is None:
                    raise RuntimeError(f"No -none-any.whl found on PyPI for {pkg_name}")
                whl_path = wheels_dir / entry["filename"]
                download_file(entry["url"], whl_path)
            with zipfile.ZipFile(whl_path, "r") as zf:
                zf.extractall(site_pkgs)

    # Ensure /system/bin/env fallback symlink inside runtime/usr/bin/env
    env_link = extracted_usr / "bin" / "env"
    if not env_link.exists() and not env_link.is_symlink():
        env_link.symlink_to("/system/bin/env")

    pack_parent = stage_root / "data" / "data" / "com.termux" / "files"
    subprocess.run(
        ["tar", "-czf", str(tarball_path), "-C", str(pack_parent), "usr"],
        check=True,
    )
    shutil.rmtree(stage_root)
    manifest_path.write_text(expected_manifest + "\n", encoding="utf-8")
    size_mb = tarball_path.stat().st_size / (1024 * 1024)
    print(f"Built Android runtime bundle ({size_mb:.1f} MB): {tarball_path}")
    return tarball_path


def adb_cmd(*args: str, capture: bool = False) -> subprocess.CompletedProcess[str]:
    cmd = ["adb", *args]
    return subprocess.run(cmd, check=True, text=True, capture_output=capture)


def push_and_verify(tarball: Path, device_dir: str) -> None:
    remote_tar = f"{device_dir.rstrip('/')}/runtime.tar.gz"
    remote_runtime = f"{device_dir.rstrip('/')}/runtime"
    remote_usr = f"{remote_runtime}/usr"

    print(f"Pushing runtime bundle to {remote_runtime}...")
    adb_cmd("shell", "-n", f"rm -rf '{remote_runtime}' && mkdir -p '{remote_runtime}'")
    adb_cmd("push", str(tarball), remote_tar)
    adb_cmd("shell", "-n", f"tar -xzf '{remote_tar}' -C '{remote_runtime}' && rm -f '{remote_tar}'")

    verify_cmd = (
        f"LD_LIBRARY_PATH='{remote_usr}/lib' "
        f"PYTHONHOME='{remote_usr}' "
        f"PATH='{remote_usr}/bin:'\"$PATH\" "
        f"sh -c '"
        f"set -e; "
        f"echo \"node:$({remote_usr}/bin/node -v)\"; "
        f"echo \"npm:$({remote_usr}/bin/npm -v)\"; "
        f"echo \"python:$({remote_usr}/bin/python3 --version)\"; "
        f"echo \"pip:$({remote_usr}/bin/python3 -m pip --version | cut -d\" \" -f1-2)\"; "
        f"{remote_usr}/bin/python3 -c \"import numpy, pandas, requests; print(f\\\"pydeps:numpy={{numpy.__version__}} pandas={{pandas.__version__}} requests={{requests.__version__}}\\\")\"; "
        f"echo \"git:$({remote_usr}/bin/git --version)\""
        f"'"
    )
    res = adb_cmd("shell", "-n", verify_cmd, capture=True)
    for line in res.stdout.strip().splitlines():
        print(f"  Verified on device -> {line}")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--arch", required=True, choices=["aarch64", "x86_64", "arm"])
    parser.add_argument("--device-dir", default="/data/local/tmp/edgedeck-mobile")
    parser.add_argument("--cache-dir", required=True)
    parser.add_argument("--force", action="store_true")
    args = parser.parse_args()

    tarball = build_runtime_tarball(args.arch, args.device_dir, Path(args.cache_dir), args.force)
    push_and_verify(tarball, args.device_dir)
    return 0


if __name__ == "__main__":
    sys.exit(main())
