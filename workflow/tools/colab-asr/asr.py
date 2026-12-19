# 批量转写：python asr.py jobs.json results.json [model]
# jobs.json: [{"id", "file"}]；results.json: [{"id", "text"}]。音频用 soundfile 读，转单声道 16kHz，
# 直接把波形交给 whisper，不依赖 ffmpeg
import json
import sys
import time

import numpy as np
import soundfile as sf
import soxr
import whisper

jobs_file, results_file = sys.argv[1], sys.argv[2]
model_name = sys.argv[3] if len(sys.argv) > 3 else 'large-v3'
jobs = json.load(open(jobs_file))

started = time.time()
model = whisper.load_model(model_name, device='cuda')
print(f'asr: load {time.time() - started:.0f}s', flush=True)


def load(path):
  audio, rate = sf.read(path, dtype='float32', always_2d=True)
  return soxr.resample(audio.mean(axis=1), rate, 16000).astype(np.float32)


started = time.time()
results = []
for job in jobs:
  # condition_on_previous_text=False：长音频分窗时不让上一窗的转写带偏下一窗（减少重复幻觉）
  output = model.transcribe(load(job['file']), language='zh', task='transcribe', fp16=True,
                            beam_size=5, condition_on_previous_text=False)
  results.append({'id': job['id'], 'text': output['text'].strip()})
json.dump(results, open(results_file, 'w'), ensure_ascii=False)
print(f'asr: {len(results)} files {time.time() - started:.0f}s', flush=True)
