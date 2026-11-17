import type { Env } from '../context'
import type { Gender } from './types'
import { Buffer } from 'node:buffer'
import { MsEdgeTTS, OUTPUT_FORMAT } from 'msedge-tts'
import { createAudioBlob } from './config'

const xmlEntities: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  '\'': '&apos;',
}

// msedge-tts 会把文本直接拼进 SSML，需要先转义
function escapeXml(text: string): string {
  return text.replace(/[&<>"']/g, char => xmlEntities[char])
}

export async function edgeTTS(text: string, gender: Gender, env: Env): Promise<Blob> {
  const voice = gender === '男' ? (env.MAN_VOICE_ID || 'zh-CN-YunyangNeural') : (env.WOMAN_VOICE_ID || 'zh-CN-XiaoxiaoNeural')
  const tts = new MsEdgeTTS()
  try {
    await tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_96KBITRATE_MONO_MP3)
    const { audioStream } = tts.toStream(escapeXml(text), { rate: env.AUDIO_SPEED || '+10%' })

    const chunks: Uint8Array[] = []
    for await (const chunk of audioStream)
      chunks.push(chunk)

    return createAudioBlob(Buffer.concat(chunks))
  }
  finally {
    tts.close()
  }
}
