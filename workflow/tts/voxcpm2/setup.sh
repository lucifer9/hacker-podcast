#!/usr/bin/env bash
# 在新开的 Colab GPU 虚机上准备 VoxCPM2 推理环境：uv 建 Python 3.12 venv（Colab 自带 3.13，没有对应的 flash-attn wheel），
# 装固定版本的 torch / flash-attn / nano-vllm-voxcpm，再下载 openbmb/VoxCPM2 原版 BF16 权重。
# 用法：bash setup.sh /content/venv /content/VoxCPM2
set -euo pipefail

VENV=$1
MODEL_DIR=$2
FLASH_ATTN_WHEEL=flash_attn-2.8.3+cu12torch2.8cxx11abiTRUE-cp312-cp312-linux_x86_64.whl
FLASH_ATTN_URL=https://github.com/Dao-AILab/flash-attention/releases/download/v2.8.3/$FLASH_ATTN_WHEEL
# GitHub release 资产的 digest
FLASH_ATTN_SHA256=f25da18657a87fc83dc1bfb8b7751b82246e9db355510226b674fd437c34b5fb

started=$(date +%s)
pip install -q uv
uv venv -q -p 3.12 "$VENV"
install() { uv pip install -q --python "$VENV/bin/python" "$@"; }
install torch==2.8.0 torchaudio==2.8.0 --index-url https://download.pytorch.org/whl/cu128
curl -fsSL -o "/tmp/$FLASH_ATTN_WHEEL" "$FLASH_ATTN_URL"
echo "$FLASH_ATTN_SHA256  /tmp/$FLASH_ATTN_WHEEL" | sha256sum -c --quiet
install "/tmp/$FLASH_ATTN_WHEEL"
install nano-vllm-voxcpm==2.0.5 soundfile huggingface_hub
echo "setup: env $(($(date +%s) - started))s"

"$VENV/bin/python" -c "from huggingface_hub import snapshot_download; snapshot_download('openbmb/VoxCPM2', local_dir='$MODEL_DIR')"
echo "setup: model $(($(date +%s) - started))s"
