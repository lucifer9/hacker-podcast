# 在 Colab GPU 上用 Qwen3-TTS 1.7B Base 批量合成一期的全部段落。
# 输入 jobs.json：{"ref_audio": 路径, "ref_text": 参考音文本, "jobs": [{"id", "text", "seed"}]}；
# 输出 out_dir/{id}.wav（24kHz）和 manifest.json。
# 参考音连同文本作 ICL 前缀（不是只取 x-vector），音色和语速跟着参考音走。
# 每段先按“每字至少 0.12s”检查时长（与 workflow/tts/qwen.ts、voxcpm2/job.py 一致），再用 Whisper 转写，
# 比对首尾各 2 个汉字的无调拼音，发现吞字（参考音以半句结尾时，句首的“好，”“嗯，”曾被吞掉）。
# 两项检查共用重试次数，不通过就换种子重跑。重试后仍过短、且没有一次不过短的段记为失败，进程以非零状态退出，
# manifest 照常写出供排查；转写首尾一直对不上的段不算失败（Whisper 会漏转语气词、把数字写成阿拉伯数字），
# 保留首尾对上最多的一次并记入 manifest 的 asr_mismatch。
# 用法：python job.py jobs.json out_dir
import json
import re
import sys
import time
from pathlib import Path

import numpy as np
import soundfile as sf
import soxr
import torch
import whisper
from pypinyin import Style, lazy_pinyin
from qwen_tts import Qwen3TTSModel

MODEL = 'Qwen/Qwen3-TTS-12Hz-1.7B-Base'
MIN_SECONDS_PER_CHAR = 0.12
MIN_CHECKED_CHARS = 12
RETRY_SEEDS = 2
# L4（22GB）上 8 段一批，对比试听时 19 段约 2 分钟
BATCH_SIZE = 8
# 12Hz codec，2048 帧约 170s，远超台本每段 150 字的上限
MAX_NEW_TOKENS = 2048
ASR_MODEL = 'large-v3'
# 比对首尾各几个汉字
ASR_EDGE_CHARS = 2


# 汉字各算一个，英文单词按两个字的时长估算
def spoken_chars(text):
    return len(re.findall(r'[\u4e00-\u9fff]', text)) + 2 * len(re.findall(r'[A-Za-z]+', text))


def looks_truncated(text, seconds):
    chars = spoken_chars(text)
    return chars >= MIN_CHECKED_CHARS and seconds < chars * MIN_SECONDS_PER_CHAR


# 儿化的“儿”不参与比对：Whisper 常把“这儿”写成“这”（2026-12-20 一句“聊到这儿”三个种子都被判不符）
def hanzi(text):
    return ''.join(re.findall(r'[\u4e00-\u9fff]', text)).replace('儿', '')


# 模糊拼音：不分前后鼻音、平翘舌（Whisper 常把“冰冰”写成“彬彬”），检查只为发现漏字
def fuzzy_pinyin(text):
    return [re.sub(r'ng$', 'n', re.sub(r'^([zcs])h', r'\1', syllable))
            for syllable in lazy_pinyin(hanzi(text), style=Style.NORMAL)]


# 只比汉字的模糊拼音：英文、数字、标点不参与；同音字替换（“崇新”）和 Whisper 的同音误写不算错。
# 返回首尾一致的数量（0～2），汉字太少时不检查，记为 2
def edge_matches(expected, transcript):
    want = fuzzy_pinyin(expected)
    got = fuzzy_pinyin(transcript)
    n = ASR_EDGE_CHARS
    if len(want) < n:
        return 2
    return int(got[:n] == want[:n]) + int(got[-n:] == want[-n:])


def transcribe(asr, wav, sample_rate):
    audio = soxr.resample(np.asarray(wav, dtype=np.float32), sample_rate, 16000)
    # condition_on_previous_text=False：长段分窗时不让上一窗的转写带偏下一窗
    return asr.transcribe(audio, language='zh', task='transcribe', fp16=True, beam_size=5,
                          condition_on_previous_text=False)['text'].strip()


# 同一种子下分批合成，返回 {id: (音频, 采样率)}
def synthesize(model, prompt, jobs, seed):
    torch.manual_seed(seed)
    audio = {}
    for start in range(0, len(jobs), BATCH_SIZE):
        batch = jobs[start:start + BATCH_SIZE]
        wavs, sample_rate = model.generate_voice_clone(
            text=[job['text'] for job in batch], language=['Chinese'] * len(batch),
            voice_clone_prompt=prompt * len(batch), max_new_tokens=MAX_NEW_TOKENS)
        for job, wav in zip(batch, wavs):
            audio[job['id']] = (wav, sample_rate)
    return audio


def main(jobs_path, out_dir):
    spec = json.loads(Path(jobs_path).read_text())
    out_dir.mkdir(parents=True, exist_ok=True)

    started = time.time()
    model = Qwen3TTSModel.from_pretrained(MODEL, device_map='cuda:0', dtype=torch.bfloat16, attn_implementation='sdpa')
    prompt = model.create_voice_clone_prompt(ref_audio=spec['ref_audio'], ref_text=spec['ref_text'])
    asr = whisper.load_model(ASR_MODEL, device='cuda')
    print(f'job: load {time.time() - started:.1f}s', flush=True)

    started = time.time()
    attempts = {job['id']: [] for job in spec['jobs']}
    # 不过短的候选：{id: [(首尾一致数, 音频, 采样率)]}
    candidates = {job['id']: [] for job in spec['jobs']}
    pending = spec['jobs']
    # 每轮只重跑上一轮没通过的段，种子与 voxcpm2 一样按 seed + 1000 × 重试次数递增
    for retry in range(RETRY_SEEDS + 1):
        if not pending:
            break
        offset = 1000 * retry
        audio = synthesize(model, prompt, pending, pending[0]['seed'] + offset)
        failed_round = []
        for job in pending:
            wav, sample_rate = audio[job['id']]
            seconds = len(wav) / sample_rate
            attempt = {'seed': job['seed'] + offset, 'seconds': round(seconds, 2)}
            attempts[job['id']].append(attempt)
            if looks_truncated(job['text'], seconds):
                failed_round.append(job)
                continue
            attempt['transcript'] = transcribe(asr, wav, sample_rate)
            attempt['edge_matches'] = edge_matches(job['text'], attempt['transcript'])
            candidates[job['id']].append((attempt['edge_matches'], wav, sample_rate, attempt))
            if attempt['edge_matches'] < 2:
                print(f"job: {job['id']} seed={attempt['seed']} 转写首尾不符：{attempt['transcript']}", flush=True)
                failed_round.append(job)
        pending = failed_round
    synth_seconds = time.time() - started

    failed, asr_mismatch = [], []
    for job in spec['jobs']:
        if not candidates[job['id']]:
            failed.append(job['id'])
            continue
        # 首尾对上最多的一次，同样多时取先合成的
        matches, wav, sample_rate, attempt = max(candidates[job['id']], key=lambda candidate: candidate[0])
        attempt['kept'] = True
        if matches < 2:
            asr_mismatch.append(job['id'])
        sf.write(out_dir / f"{job['id']}.wav", wav, sample_rate)

    results = [{'id': job['id'], 'text': job['text'], 'ok': job['id'] not in failed, 'attempts': attempts[job['id']]}
               for job in spec['jobs']]
    audio_seconds = sum(a['seconds'] for r in results for a in r['attempts'] if a.get('kept'))
    manifest = {'synth_seconds': round(synth_seconds, 1), 'audio_seconds': round(audio_seconds, 1),
                'failed': failed, 'asr_mismatch': asr_mismatch, 'results': results}
    (out_dir / 'manifest.json').write_text(json.dumps(manifest, ensure_ascii=False, indent=1))
    print(f'job: synth {synth_seconds:.1f}s for {len(results)} segments, {audio_seconds:.0f}s audio, '
          f'{len(failed)} failed, {len(asr_mismatch)} asr mismatch', flush=True)
    return 1 if failed else 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1], Path(sys.argv[2])))
