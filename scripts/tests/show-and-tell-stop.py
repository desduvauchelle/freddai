"""Real helper regression: hung teardown must return a saved three-minute recording."""
import json
from pathlib import Path
import subprocess
import tempfile
import wave

helper = Path('apps/native/show-and-tell/.build/Freddai Show and Tell.app/Contents/MacOS/showandtell-helper').resolve()
with tempfile.TemporaryDirectory(prefix='showandtell-stop-') as out:
    result = subprocess.run([str(helper), '--selftest-stop', '--out', out], capture_output=True, text=True, timeout=5)
    assert result.returncode == 0, result.stderr
    event = json.loads(result.stdout.strip())
    assert event['event'] == 'stopped' and event['reason'] == 'capture-timeout', event
    assert 180 <= event['duration_s'] < 181, event
    with wave.open(str(Path(out) / 'audio.wav')) as audio:
        assert audio.getframerate() == 16000
        assert 180 <= audio.getnframes() / audio.getframerate() < 181
    assert 'stop.wav-finished' in result.stderr
    print('PASS: hung teardown returns stopped and preserves a finalized three-minute WAV')
