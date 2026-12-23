"""Record the identity of a finalized simulator clip, without reading its content."""
import json
from pathlib import Path
import sys


def register(root, clip):
    preference = root / "recording-retention.json"
    config = root / "recording-sources.json"
    if not preference.exists() or not json.loads(preference.read_text())["enabled"] or not config.exists():
        return
    if clip.is_symlink() or not clip.is_file() or clip.suffix.lower() != ".mp4":
        raise ValueError("Expected a completed simulator MP4")
    clip = clip.resolve()
    if not any(Path(d) in clip.parents for d in json.loads(config.read_text())):
        return
    info = clip.stat()
    if info.st_nlink != 1 or not info.st_size:
        raise ValueError("Empty or linked recording")
    seconds, nanos = divmod(info.st_mtime_ns, 10**9)
    directory = root / "recording-origins"
    directory.mkdir(exist_ok=True)
    key = f"{info.st_dev}-{info.st_ino}-{info.st_size}-{seconds}-{nanos}"
    (directory / key).write_text(str(clip))


if __name__ == "__main__":
    register(Path.home() / "Library/Application Support/com.freddai.desktop", Path(sys.argv[1]))
