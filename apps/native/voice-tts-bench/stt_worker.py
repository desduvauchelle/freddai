"""Run with the scratch stt-venv python: transcribes the wav paths given as argv, prints one JSON {path: text}."""
import json
import sys
import warnings

warnings.filterwarnings("ignore")
import mlx_whisper

res = {}
for p in sys.argv[1:]:
    r = mlx_whisper.transcribe(p, path_or_hf_repo="mlx-community/whisper-large-v3-turbo", language="en", temperature=0.0,
                               condition_on_previous_text=False, verbose=None)
    res[p] = r["text"].strip()
print(json.dumps(res))
