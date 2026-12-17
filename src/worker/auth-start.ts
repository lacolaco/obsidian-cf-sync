export const MAX_VAULT_NAME_LENGTH = 256;

const STYLE = `body{font-family:system-ui,sans-serif;display:flex;min-height:100vh;margin:0;align-items:center;justify-content:center}a{display:inline-block;padding:1.25em 2.5em;font-size:1.5rem;border-radius:.5em;background:#7c3aed;color:#fff;text-decoration:none}`;

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

async function styleHash(): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(STYLE));
  return btoa(String.fromCharCode(...new Uint8Array(digest)));
}

/**
 * Render the page that hands the verified Access JWT back to the Obsidian plugin through a
 * one-tap `obsidian://cf-sync-auth` link. Mobile browsers block automatic redirects to custom schemes.
 */
export async function handleAuthStart(url: URL, jwt: string): Promise<Response> {
  const vault = url.searchParams.get('vault');
  if (vault !== null && vault.length > MAX_VAULT_NAME_LENGTH) {
    return Response.json({ error: 'vault is too long' }, { status: 400 });
  }

  const params = vault ? [`vault=${encodeURIComponent(vault)}`] : [];
  params.push(`jwt=${encodeURIComponent(jwt)}`);
  const href = `obsidian://cf-sync-auth?${params.join('&')}`;

  const html = `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>obsidian-cf-sync</title>
<style>${STYLE}</style>
</head>
<body>
<a href="${escapeHtml(href)}">Obsidianに戻る</a>
</body>
</html>
`;

  return new Response(html, {
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'content-security-policy': `default-src 'none'; style-src 'sha256-${await styleHash()}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
    },
  });
}
