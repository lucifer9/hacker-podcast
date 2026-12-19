import type { ColabEngine } from '../colab-episode'
import { remoteDir } from '../colab-episode'

// Qwen3-TTS 1.7B Base（官方 qwen-tts 包）：参考音 + 文本作 ICL 前缀克隆主播声音，分批合成全部段落，输出 24kHz WAV。
// 模型权重由 from_pretrained 在远端从 Hugging Face 下载。L4 上 8 段一批，合成速度约为实时的两倍
export const qwenColabEngine: ColabEngine = {
  name: 'qwen-colab',
  assetsDir: import.meta.dirname,
  assets: ['setup.sh', 'job.py'],
  remoteScript: [
    `cd ${remoteDir}`,
    `bash setup.sh ${remoteDir}/venv`,
    `${remoteDir}/venv/bin/python job.py jobs.json out; status=$?; tar cf out.tar out; exit $status`,
  ].join(' && '),
  extension: 'wav',
}
