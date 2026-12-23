"""Pure helpers for describing the output device the player opens. No audio imports, safe to unit test."""


def describe_output_device(info):
    """Normalise a sounddevice `query_devices(kind="output")` dict into log fields."""
    return {
        "device": str(info.get("name", "")),
        "device_index": info.get("index"),
        "device_rate": info.get("default_samplerate"),
    }


def device_changed(prev, cur):
    """`prev` and `cur` are describe_output_device() dicts (prev is None for the first stream of the process).
    The first stream has no previous device, so it is reported as unchanged."""
    if prev is None:
        return False
    return (prev.get("device"), prev.get("device_index")) != (cur.get("device"), cur.get("device_index"))
