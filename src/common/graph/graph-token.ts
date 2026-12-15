/**
 * Token de aplicación de Microsoft Graph (la misma app de Azure de los correos:
 * AZURE_TENANT_ID, AZURE_CLIENT_ID, AZURE_CLIENT_SECRET). Se reutiliza hasta un
 * minuto antes de vencer.
 */
let cached: { value: string; expiresAt: number } | null = null;

export function graphConfigured() {
  return !!(process.env.AZURE_TENANT_ID && process.env.AZURE_CLIENT_ID && process.env.AZURE_CLIENT_SECRET);
}

export async function getGraphToken(): Promise<string> {
  if (cached && cached.expiresAt > Date.now() + 60_000) return cached.value;
  const response = await fetch(`https://login.microsoftonline.com/${process.env.AZURE_TENANT_ID}/oauth2/v2.0/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: process.env.AZURE_CLIENT_ID!,
      client_secret: process.env.AZURE_CLIENT_SECRET!,
      scope: 'https://graph.microsoft.com/.default',
    }),
  });
  const json: any = await response.json();
  if (!json.access_token) throw new Error(`Token error: ${json.error_description ?? response.status}`);
  cached = { value: json.access_token, expiresAt: Date.now() + (Number(json.expires_in) || 3600) * 1000 };
  return cached.value;
}

/** Permisos de la app según su token (p. ej. Mail.Send, Sites.Selected) */
export async function graphRoles(): Promise<string[]> {
  const token = await getGraphToken();
  const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());
  return Array.isArray(payload.roles) ? payload.roles : [];
}
