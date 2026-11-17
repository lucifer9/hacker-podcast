import { readFile } from 'node:fs/promises'
import { audioPath } from '@/lib/storage'

// 生产环境由 nginx 直接提供 /hn-daily/static/，此路由仅供本地开发使用
export async function GET(_request: Request, { params }: { params: Promise<{ path: string[] }> }) {
  const { path } = await params

  try {
    const file = await readFile(audioPath(path.join('/')))
    return new Response(file, { headers: { 'Content-Type': 'audio/mpeg' } })
  }
  catch (error) {
    console.warn('read static file failed', path, error)
    return new Response(null, { status: 404 })
  }
}
