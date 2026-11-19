import { NextResponse } from 'next/server'
import type { NextFetchEvent, NextRequest } from 'next/server'
import { jwtVerify } from 'jose'
import {
  CRAWLER_RE,
  TRAP_URL_PREFIX,
  classify,
  findCanary,
  mintCanary,
  readCanary,
  renderBait,
  resolveClientIp,
  sendReport,
  shouldReport,
  type GuardReport,
  type SiteInfo,
} from '@/lib/guard'

// ═══ 스캐너 대응(2026-11-19, 설명은 lib/guard.ts 맨 위 · F:\polarad_frontend\workers\guard\README.md) ═══
// - 미끼 경로(/.env · /.git/config · wp-* · .php 등): 가짜 설정 파일(200) 또는 404 를 주고, 접속 IP 를 polarad-guard Worker 에 신고 → Vercel 방화벽 차단
// - 함정 주소(/internal/<서명 토큰>/…): 미끼 파일 안에만 있다. 접속하면 401 + 신고
// - /api: 미끼 값이 인증 헤더 · 쿼리에 실려 오면 401 + 신고. 그 밖에는 아래 기존 흐름을 그대로 탄다
// - 검색엔진 · AI 검색 · 링크 미리보기 UA 는 미끼 경로에서 404 만 받고 신고되지 않는다
// - GUARD_SECRET 이 없으면 장치가 꺼진다(미끼 경로는 404, /api 는 기존 흐름)
// - 점이 든 경로는 원래 미들웨어를 거치지 않았다. 아래 matcher 에 미끼 경로만 더했으므로 다른 정적 파일은 지금도 거치지 않는다
// - 예전 Vercel 방화벽 규칙 [env-scanner-guard] 는 이 장치가 운영에서 응답하는 것을 확인한 뒤 껐다(지우지 않음)
const GUARD_SITE: SiteInfo = { key: 'client', domain: 'client.polarad.co.kr', db: 'client' }

const NO_INDEX = {
  'Cache-Control': 'no-store',
  'X-Robots-Tag': 'noindex, nofollow, noarchive',
  'X-Content-Type-Options': 'nosniff',
}
const guardNotFound = () =>
  new NextResponse('Not Found\n', {
    status: 404,
    headers: { ...NO_INDEX, 'Content-Type': 'text/plain; charset=utf-8' },
  })
const guardUnauthorized = () => NextResponse.json({ ok: false }, { status: 401, headers: NO_INDEX })

// Vercel 은 x-real-ip · x-forwarded-for 를 방문자 주소로 덮어쓴다(위조 불가).
function guardClientIp(req: NextRequest) {
  const peer =
    req.headers.get('x-real-ip') || (req.headers.get('x-forwarded-for') || '').split(',')[0].trim() || ''
  return resolveClientIp(peer, req.headers.get('cf-connecting-ip'))
}

// 신고 받는 곳. 운영은 polarad-guard Worker 고정이고, GUARD_REPORT_URL 은 로컬 검증 전용이다.
const reportUrl = () => process.env.GUARD_REPORT_URL || 'https://polarad-guard.mkt9834.workers.dev/guard-report'
// 미끼 속 주소(API · 함정 주소)의 바탕. 운영은 https://client.polarad.co.kr, GUARD_SITE_ORIGIN 은 로컬 검증 전용이다.
const siteOrigin = () => (process.env.GUARD_SITE_ORIGIN || `https://${GUARD_SITE.domain}`).replace(/\/+$/, '')

function report(event: NextFetchEvent, secret: string, r: GuardReport) {
  if (shouldReport(r.ip, r.reason)) event.waitUntil(sendReport(reportUrl(), secret, r))
}

/** 스캐너 대응이 응답을 정하면 그 응답을, 아니면 null(기존 흐름 계속)을 돌려준다. */
async function guard(req: NextRequest, event: NextFetchEvent): Promise<NextResponse | null> {
  const path = req.nextUrl.pathname
  const ua = req.headers.get('user-agent') ?? ''
  const secret = process.env.GUARD_SECRET || ''

  // 1) 미끼 경로
  const kind = classify(path)
  if (kind) {
    if (!secret || CRAWLER_RE.test(ua)) return guardNotFound()
    const ip = guardClientIp(req)
    report(event, secret, { reason: 'trap', site: GUARD_SITE.key, ip, path, ua, kind })
    if (kind === 'none') return guardNotFound()
    const [a, b, t] = await Promise.all([
      mintCanary(secret, ip),
      mintCanary(secret, ip),
      mintCanary(secret, ip, Date.now(), 'trap'),
    ])
    const origin = siteOrigin()
    const body = renderBait(kind, GUARD_SITE, a, b, {
      apiBase: `${origin}/api`,
      trapBase: `${origin}${TRAP_URL_PREFIX}${t}`,
    })
    return new NextResponse(req.method === 'HEAD' ? null : body, {
      status: 200,
      headers: { ...NO_INDEX, 'Content-Type': 'text/plain; charset=utf-8' },
    })
  }

  // 2) 함정 주소(/internal/<토큰>/…). 서명이 맞는 토큰이면 접속한 쪽을 신고한다. 토큰이 틀리면 404 만 준다.
  if (path === '/internal' || path.startsWith(TRAP_URL_PREFIX)) {
    const seg = path.split('/')
    const token = (seg[2] || '').toLowerCase()
    const hit = secret ? await readCanary(secret, token, 'trap') : null
    if (!hit) return guardNotFound()
    report(event, secret, {
      reason: 'trapurl',
      site: GUARD_SITE.key,
      ip: guardClientIp(req),
      // 토큰 원문은 경로에 남기지 않는다(canary 칸으로만 보낸다)
      path: `${TRAP_URL_PREFIX}…/${seg.slice(3).join('/')}`.slice(0, 80),
      ua,
      canary: token,
    })
    return guardUnauthorized()
  }

  // 3) /api: 미끼 값이 인증 헤더 · 쿼리에 실려 오면 쓰인 것으로 보고 신고한다. 아니면 null 이라 기존 흐름이 그대로 이어진다.
  if (secret && (path === '/api' || path.startsWith('/api/'))) {
    const hit = await findCanary(secret, [
      req.headers.get('authorization'),
      req.headers.get('x-api-key'),
      req.headers.get('x-admin-token'),
      req.nextUrl.search,
    ])
    if (!hit) return null
    report(event, secret, {
      reason: 'canary',
      site: GUARD_SITE.key,
      ip: guardClientIp(req),
      path,
      ua,
      canary: hit.token,
    })
    return guardUnauthorized()
  }
  return null
}

const JWT_SECRET = new TextEncoder().encode(
  process.env.NEXTAUTH_SECRET || 'polarad-secret-key-change-in-production'
)

// 공개 경로 (인증 불필요)
const publicPaths = [
  '/login',
  '/signup',
]

// 정적 파일 패턴
const staticPatterns = [
  '/api/auth',
  '/_next',
  '/favicon.ico',
  '/images',
  '/fonts',
  '/robots.txt',
]

function isPublicPath(pathname: string): boolean {
  return publicPaths.some(path => pathname === path || pathname.startsWith(path + '/'))
}

function isStaticPath(pathname: string): boolean {
  return staticPatterns.some(pattern => pathname.startsWith(pattern))
}

async function getTokenPayload(request: NextRequest) {
  try {
    const token = request.cookies.get('auth-token')?.value
    if (!token) return null

    const { payload } = await jwtVerify(token, JWT_SECRET)
    console.log('[Middleware] Token valid, type:', (payload as { type?: string }).type)
    return payload as { type: string; userId: string }
  } catch (error) {
    console.log('[Middleware] Token verify failed:', error)
    return null
  }
}

export async function middleware(request: NextRequest, event: NextFetchEvent) {
  // 0) 스캐너 대응. 미끼 경로 · 함정 주소 · 미끼 값이 실린 /api 만 여기서 끝난다.
  const guarded = await guard(request, event)
  if (guarded) return guarded

  const { pathname } = request.nextUrl

  // 미끼 matcher 로만 들어온 점이 든 경로(분류에 안 걸린 것)는 예전처럼 미들웨어를 거치지 않은 것과 같게 통과시킨다
  if (pathname.includes('.')) {
    return NextResponse.next()
  }

  // 디버그 로그
  console.log('[Middleware]', pathname, 'Cookie:', request.cookies.get('auth-token')?.value?.substring(0, 20))

  // 1. 정적 파일 스킵
  if (isStaticPath(pathname)) {
    return NextResponse.next()
  }

  // 2. 공개 경로 체크
  if (isPublicPath(pathname)) {
    // 이미 로그인된 사용자가 로그인 페이지 접근 시 리다이렉트
    const token = await getTokenPayload(request)

    if (token && token.type === 'user' && (pathname === '/login' || pathname === '/signup')) {
      return NextResponse.redirect(new URL('/dashboard', request.url))
    }

    return NextResponse.next()
  }

  // 3. 토큰 검증
  const token = await getTokenPayload(request)

  // 4. 사용자 인증 체크
  if (pathname.startsWith('/dashboard')) {
    if (!token || token.type !== 'user') {
      return NextResponse.redirect(new URL('/login', request.url))
    }

    return NextResponse.next()
  }

  // 5. API 경로는 세션 체크 없이 통과 (API 내부에서 처리)
  if (pathname.startsWith('/api')) {
    return NextResponse.next()
  }

  // 6. 루트 경로 처리
  if (pathname === '/') {
    const token = await getTokenPayload(request)
    if (token && token.type === 'user') {
      return NextResponse.redirect(new URL('/dashboard', request.url))
    }
    return NextResponse.redirect(new URL('/login', request.url))
  }

  // 7. 기타 경로는 인증 필요
  if (!token) {
    return NextResponse.redirect(new URL('/login', request.url))
  }

  return NextResponse.next()
}

export const config = {
  matcher: [
    '/((?!_next/static|_next/image|favicon.ico|.*\\..*).*)',
    // 미끼 경로(점이 든 것 포함). 분류 규칙은 lib/guard.ts classify 와 같다
    '/((?:.*/)?\\.(?!well-known(?:/|$)).*)',
    '/(.*\\.(?:php\\d?|sql|bak|old|swp|pem|key|ini|ya?ml|env)(?:[./].*)?)',
    '/((?:.*/)?(?:config|credentials|secrets?|settings|appsettings|env|serviceaccount)\\.json)',
    '/((?:wp-admin|wp-includes|wp-content|wp-json|wp-login|cgi-bin|phpmyadmin|pma|myadmin|actuator|vendor|_profiler|telescope|solr|owa|HNAP1|boaform)(?:/.*)?)',
    '/((?:.*/)?(?:@fs|@vite|etc/passwd|proc/self|var/run)(?:/.*)?)',
    '/(.*__vite.*)',
  ],
}
