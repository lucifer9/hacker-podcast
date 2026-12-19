// 比对 Whisper 转写与期望文本：只看文字，去掉标点、空白并统一大小写。
// Whisper 会把中文数字写成阿拉伯数字、把英文专名拼成近音词，标出的差异需要人工复听确认
export interface TranscriptCheck {
  // 开头、结尾各 edgeChars 个字是否一致，用来发现吞字
  headOk: boolean
  tailOk: boolean
  // 字错误率：编辑距离 / 期望文本字数
  cer: number
}

const edgeChars = 2

export function normalizeTranscript(text: string): string {
  return text.normalize('NFKC').replace(/[\p{P}\p{S}\s]/gu, '').toLowerCase()
}

function editDistance(a: string[], b: string[]): number {
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index)
  for (let i = 1; i <= a.length; i++) {
    const current = [i]
    for (let j = 1; j <= b.length; j++)
      current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
    previous = current
  }
  return previous[b.length]
}

export function checkTranscript(expected: string, transcript: string): TranscriptCheck {
  const want = [...normalizeTranscript(expected)]
  const got = [...normalizeTranscript(transcript)]
  const same = (a: string[], b: string[]) => a.join('') === b.join('')
  return {
    headOk: same(got.slice(0, edgeChars), want.slice(0, edgeChars)),
    tailOk: same(got.slice(-edgeChars), want.slice(-edgeChars)),
    cer: want.length ? editDistance(want, got) / want.length : 0,
  }
}
