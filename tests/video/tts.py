"""Narration helper for make-video.js (runs fully offline).

  tts.py synth  <model.onnx> <voices.bin> <voice>   stdin: JSON [{"text","out"}]  -> stdout: JSON [seconds]
  tts.py mix    <manifest.json> <out.wav>            manifest: {"length": s, "clips": [{"file","at"}]}

Needs: pip install kokoro-onnx soundfile   (Kokoro-82M ONNX model + voices file)
"""
import json
import sys

import numpy as np
import soundfile as sf


def synth(model, voices, voice):
    from kokoro_onnx import Kokoro
    k = Kokoro(model, voices)
    jobs = json.load(sys.stdin)
    out = []
    for j in jobs:
        samples, sr = k.create(j['text'], voice=voice, speed=j.get('speed', 1.0), lang='en-us')
        # trim leading/trailing near-silence so timing is tight
        idx = np.where(np.abs(samples) > 0.01)[0]
        if len(idx):
            samples = samples[max(0, idx[0] - int(sr * 0.03)): idx[-1] + int(sr * 0.12)]
        sf.write(j['out'], samples, sr)
        out.append(len(samples) / sr)
    json.dump(out, sys.stdout)


def mix(manifest, dest):
    m = json.load(open(manifest))
    sr = 24000
    track = np.zeros(int((m['length'] + 1) * sr), dtype=np.float32)
    for c in m['clips']:
        a, r = sf.read(c['file'], dtype='float32')
        assert r == sr
        s = int(c['at'] * sr)
        if s >= len(track):
            continue
        a = a[: len(track) - s]
        track[s: s + len(a)] += a
    peak = float(np.abs(track).max()) or 1.0
    track *= min(1.0, 0.89 / peak)
    sf.write(dest, track, sr)


if __name__ == '__main__':
    if sys.argv[1] == 'synth':
        synth(*sys.argv[2:5])
    elif sys.argv[1] == 'mix':
        mix(*sys.argv[2:4])
