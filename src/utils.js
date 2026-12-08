// Small helpers shared by the Worker's modules.

export function json(data, status = 200, headers = {}) {
  return Response.json(data, {
    status,
    headers: { "Cache-Control": "no-store", ...headers },
  });
}

export function sha256(text) {
  return crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
}

// Compares SHA-256 digests so that response time reveals nothing about a secret.
export async function timingSafeEqual(a, b) {
  const [ha, hb] = await Promise.all([sha256(a), sha256(b)]);
  return crypto.subtle.timingSafeEqual(ha, hb);
}

const HTML_SPECIALS = /[&<>"']/g;
export function escapeHtml(value) {
  return String(value).replace(HTML_SPECIALS, (c) => `&#${c.charCodeAt(0)};`);
}
