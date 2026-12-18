# 在 Colab GPU 上用 nano-vllm-voxcpm 批量合成一期的全部段落。
# 输入 jobs.json：{"ref_audio": 路径, "ref_text": 参考音文本, "jobs": [{"id", "text", "seed"}]}；
# 输出 out_dir/{id}.flac（48kHz）和 manifest.json。
# 不做 wetext 文本归一化：它会把“C-22”读成“C负二十二”、“2.6.0”写成“二.六点零”，模型直接读原文反而对。
# 每段按“每字至少 0.12s”检查时长（与 workflow/tts/qwen.ts 的截断检查一致），过短就换种子重试，
# 重试后仍过短的段记为失败，进程以非零状态退出，manifest 照常写出供排查。
# 参考音既作音色参考，也连同文本作续写前缀，扩散步数 25（默认 10）：对比试听里这组抖动最小，也只有它把“老子”按人名读对。
# 用法：python job.py jobs.json out_dir model_dir
import asyncio
import json
import re
import sys
import time
from pathlib import Path

import numpy as np
import soundfile as sf
from nanovllm_voxcpm import VoxCPM

SAMPLE_RATE = 48000
MIN_SECONDS_PER_CHAR = 0.12
MIN_CHECKED_CHARS = 12
RETRY_SEEDS = 2
MAX_CONCURRENT_SEGMENTS = 16
INFERENCE_TIMESTEPS = 25


# 汉字各算一个，英文单词按两个字的时长估算
def spoken_chars(text):
    return len(re.findall(r'[\u4e00-\u9fff]', text)) + 2 * len(re.findall(r'[A-Za-z]+', text))


def looks_truncated(text, seconds):
    chars = spoken_chars(text)
    return chars >= MIN_CHECKED_CHARS and seconds < chars * MIN_SECONDS_PER_CHAR


async def synthesize(server, text, ref, seed):
    stream = server.generate(target_text=text, ref_audio_latents=ref['latents'], prompt_latents=ref['latents'],
                             prompt_text=ref['text'], seed=seed)
    return np.concatenate([np.asarray(chunk, dtype=np.float32).reshape(-1) async for chunk in stream])


async def run_job(server, job, ref, out_dir):
    text = job['text']
    attempts = []
    for retry in range(RETRY_SEEDS + 1):
        seed = job['seed'] + 1000 * retry
        audio = await synthesize(server, text, ref, seed)
        seconds = len(audio) / SAMPLE_RATE
        attempts.append({'seed': seed, 'seconds': round(seconds, 2)})
        if not looks_truncated(text, seconds):
            sf.write(out_dir / f"{job['id']}.flac", audio, SAMPLE_RATE)
            return {'id': job['id'], 'text': text, 'ok': True, 'attempts': attempts}
    return {'id': job['id'], 'text': text, 'ok': False, 'attempts': attempts}


async def main(jobs_path, out_dir, model_dir):
    spec = json.loads(Path(jobs_path).read_text())
    out_dir.mkdir(parents=True, exist_ok=True)

    started = time.time()
    # 默认 max_num_seqs=512 会让一整期上百段同时 decode，L4（22GB）上 KV cache 之外的激活显存会溢出
    server = VoxCPM.from_pretrained(model_dir, devices=[0], max_num_seqs=MAX_CONCURRENT_SEGMENTS,
                                    gpu_memory_utilization=0.8, inference_timesteps=INFERENCE_TIMESTEPS)
    await server.wait_for_ready()
    print(f'job: load {time.time() - started:.1f}s', flush=True)

    ref = {'latents': await server.encode_latents(Path(spec['ref_audio']).read_bytes(), 'wav'), 'text': spec['ref_text']}
    started = time.time()
    results = await asyncio.gather(*(run_job(server, job, ref, out_dir) for job in spec['jobs']))
    synth_seconds = time.time() - started
    await server.stop()

    audio_seconds = sum(r['attempts'][-1]['seconds'] for r in results if r['ok'])
    failed = [r['id'] for r in results if not r['ok']]
    manifest = {'synth_seconds': round(synth_seconds, 1), 'audio_seconds': round(audio_seconds, 1),
                'failed': failed, 'results': results}
    (out_dir / 'manifest.json').write_text(json.dumps(manifest, ensure_ascii=False, indent=1))
    print(f'job: synth {synth_seconds:.1f}s for {len(results)} segments, {audio_seconds:.0f}s audio, '
          f'{len(failed)} failed', flush=True)
    return 1 if failed else 0


# nano-vllm 用 multiprocessing spawn 启动推理进程，入口必须放在 __main__ 保护里
if __name__ == '__main__':
    sys.exit(asyncio.run(main(sys.argv[1], Path(sys.argv[2]), sys.argv[3])))
