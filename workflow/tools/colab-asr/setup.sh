#!/usr/bin/env bash
# 在 Colab GPU 虚机上准备 Whisper 环境：官方 openai-whisper + torch 2.16（与 qwen-colab 相同的 CUDA 组合）。
# 不用 faster-whisper：它的 CTranslate2 wheel 需要的 CUDA 比 Colab 驱动新；
# 不用 transformers 4.57.3 的 Whisper：cross-attention 缓存每步都在拼接，L4 上 OOM
# 用法：bash setup.sh /content/asr-venv
set -euo pipefail

VENV=$1

started=$(date +%s)
pip install -q uv
uv venv -q -p 3.12 "$VENV"
uv pip install -q --python "$VENV/bin/python" torch==2.16.0 openai-whisper==20250625 soundfile soxr
echo "asr: setup $(($(date +%s) - started))s"
