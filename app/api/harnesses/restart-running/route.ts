import { NextResponse } from 'next/server'
import { services } from '@/lib/services'

export async function POST(request: Request) {
  const body = await request.json().catch(() => ({}))
  const result = services.harness.restartRunning({ force: body?.force === true })
  return NextResponse.json(result)
}
