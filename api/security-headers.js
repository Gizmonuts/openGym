const DEFAULT_CONTENT_SECURITY_POLICY = "default-src 'self'; script-src 'self' 'sha256-AIZA94+ePJUA1DLGgoFzS0TprL/yucvyXR8PgM9r3Ak='; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; media-src 'self' blob: https:; font-src 'self' data:; connect-src 'self' https: http:; worker-src 'self'; manifest-src 'self'; frame-src https://www.youtube-nocookie.com; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'"

export function setSecurityHeaders(res) {
  res.setHeader('X-Frame-Options', 'DENY')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Referrer-Policy', 'same-origin')
  res.setHeader('Content-Security-Policy', process.env.CONTENT_SECURITY_POLICY || DEFAULT_CONTENT_SECURITY_POLICY)
}
