"""Verify updater separation in the actual signed Android packages."""

import sys
from pathlib import Path
from zipfile import ZipFile


def contains(archive: ZipFile, prefix: str, suffix: str, marker: bytes) -> bool:
    members = [name for name in archive.namelist() if name.startswith(prefix) and name.endswith(suffix)]
    if not members:
        raise SystemExit(f"Missing {prefix}*{suffix} in {archive.filename}")
    return any(marker in archive.read(name) for name in members)


def main() -> None:
    outputs = Path("apps/mobile/android/app/build/outputs")
    bridge = b"NorfoldAppUpdate"
    plugin = b"Lcom/norfold/app/update/AppUpdatePlugin;"
    direct_apks = sorted((outputs / "apk/direct/release").glob("*.apk"))
    if not direct_apks:
        raise SystemExit("No direct Android APKs to inspect")

    for apk in direct_apks:
        with ZipFile(apk) as archive:
            if not contains(archive, "assets/public/assets/", ".js", bridge):
                raise SystemExit(f"Direct updater bridge missing from {apk.name}")
            if not contains(archive, "classes", ".dex", plugin):
                raise SystemExit(f"Direct updater plugin missing from {apk.name}")
        print(f"{apk.name}: direct updater present")

    if "--play" in sys.argv[1:]:
        with ZipFile(outputs / "bundle/playRelease/app-play-release.aab") as archive:
            if contains(archive, "base/assets/public/assets/", ".js", bridge):
                raise SystemExit("Play bundle contains the direct updater bridge")
            if contains(archive, "base/dex/", ".dex", b"Lcom/norfold/app/update/"):
                raise SystemExit("Play bundle contains native direct updater classes")
            if b"android.permission.REQUEST_INSTALL_PACKAGES" in archive.read("base/manifest/AndroidManifest.xml"):
                raise SystemExit("Play bundle contains the direct updater's install permission")
        print("Play bundle: direct updater and install permission absent")


if __name__ == "__main__":
    main()
