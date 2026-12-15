import { Injectable, Logger } from '@nestjs/common';
import { getGraphToken } from 'src/common/graph/graph-token';

export type MailResult = { sent: boolean; recipients: number; reason?: string };

const BRAND = { navy: '#152A56', green: '#8DC63F', bg: '#eef1f6', muted: '#6b7280', body: '#374151' };

/**
 * Envío de correos del sistema por Microsoft Graph (misma app de Azure que los
 * correos de operaciones: AZURE_TENANT_ID, AZURE_CLIENT_ID, AZURE_CLIENT_SECRET, MAIL_FROM).
 * Si falta la configuración no envía y lo deja en el log: nunca rompe el flujo que lo llama.
 */
@Injectable()
export class GraphMailService {
  private readonly logger = new Logger(GraphMailService.name);

  isConfigured() {
    return !!(process.env.AZURE_TENANT_ID && process.env.AZURE_CLIENT_ID && process.env.AZURE_CLIENT_SECRET && process.env.MAIL_FROM);
  }

  static isValidEmail(value: string | null | undefined): value is string {
    return !!value && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());
  }

  static escape(value: string) {
    return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#039;');
  }

  /** Plantilla simple con la identidad de la empresa: título, filas etiqueta/valor y nota final */
  static layout(title: string, rows: [string, string][], note?: string) {
    const e = GraphMailService.escape;
    const body = rows
      .map(
        ([label, value]) =>
          `<tr><td style="padding:6px 0;color:${BRAND.muted};font-size:13px;width:170px;vertical-align:top">${e(label)}</td>` +
          `<td style="padding:6px 0;color:${BRAND.body};font-size:14px;white-space:pre-line">${e(value)}</td></tr>`,
      )
      .join('');
    return (
      `<div style="background:${BRAND.bg};padding:24px;font-family:Segoe UI,Arial,sans-serif">` +
      `<div style="max-width:560px;margin:0 auto;background:#fff;border-radius:10px;overflow:hidden;border:1px solid #e5e7eb">` +
      `<div style="background:${BRAND.navy};color:#fff;padding:16px 20px;font-size:17px;font-weight:600;border-bottom:4px solid ${BRAND.green}">${e(title)}</div>` +
      `<div style="padding:16px 20px"><table style="width:100%;border-collapse:collapse">${body}</table>` +
      (note ? `<p style="margin:16px 0 0;color:${BRAND.muted};font-size:12px">${e(note)}</p>` : '') +
      `</div></div></div>`
    );
  }

  async send(to: (string | null | undefined)[], subject: string, html: string): Promise<MailResult> {
    const recipients = [...new Set(to.filter(GraphMailService.isValidEmail).map((m) => m.trim().toLowerCase()))];
    if (!recipients.length) return { sent: false, recipients: 0, reason: 'No valid recipients' };
    if (!this.isConfigured()) {
      this.logger.warn(`[Graph] Mail not configured: "${subject}" was not sent`);
      return { sent: false, recipients: recipients.length, reason: 'Mail is not configured' };
    }
    try {
      const token = await getGraphToken();
      const response = await fetch(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(process.env.MAIL_FROM!)}/sendMail`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: {
            subject,
            body: { contentType: 'HTML', content: html },
            // Copia oculta: los destinatarios no ven los correos de los demás
            bccRecipients: recipients.map((address) => ({ emailAddress: { address } })),
          },
          saveToSentItems: false,
        }),
      });
      if (response.status !== 202) throw new Error(`Graph responded ${response.status}: ${await response.text()}`);
      this.logger.log(`[Graph] "${subject}" sent to ${recipients.length} recipient(s)`);
      return { sent: true, recipients: recipients.length };
    } catch (error: any) {
      this.logger.error(`[Graph] Error sending "${subject}": ${error?.message ?? error}`);
      return { sent: false, recipients: recipients.length, reason: error?.message ?? 'Graph error' };
    }
  }

}
