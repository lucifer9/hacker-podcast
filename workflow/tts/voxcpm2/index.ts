import type { ColabEngine } from '../colab-episode'
import { remoteDir } from '../colab-episode'

// VoxCPM2（openbmb/VoxCPM2，原版 BF16）：装环境、下载模型、用 nano-vllm-voxcpm 并发合成全部段落，输出 48kHz FLAC。
// L4 上一期约 4～5 分钟：装环境约 1 分钟、下载模型 16s、加载 50s、合成十几分钟的音频约 1 分钟（25 步）
export const voxcpm2Engine: ColabEngine = {
  name: 'voxcpm2',
  assetsDir: import.meta.dirname,
  assets: ['setup.sh', 'job.py'],
  remoteScript: [
    `cd ${remoteDir}`,
    `bash setup.sh ${remoteDir}/venv ${remoteDir}/VoxCPM2`,
    `${remoteDir}/venv/bin/python job.py jobs.json out ${remoteDir}/VoxCPM2; status=$?; tar cf out.tar out; exit $status`,
  ].join(' && '),
  extension: 'flac',
}
