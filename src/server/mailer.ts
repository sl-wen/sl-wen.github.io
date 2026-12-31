import nodemailer, { type Transporter } from 'nodemailer';

/**
 * SMTP 邮件发送（注册确认 / 密码重置）。
 *
 * 服务器出站 25 端口被云厂商封禁，走 465 (SMTPS) 直连第三方邮箱的 SMTP 服务。
 * 环境变量（服务器 /var/www/blog/.env）：
 *   BLOG_SMTP_HOST        如 smtp.qq.com
 *   BLOG_SMTP_PORT        默认 465
 *   BLOG_SMTP_USER        发件邮箱
 *   BLOG_SMTP_PASS        SMTP 授权码（非邮箱登录密码）
 *   BLOG_MAIL_FROM        发件人显示，如 "鱼鱼的博客 <no-reply@slwen.cn>"
 * 未配置时不抛错，返回 { sent: false, reason: 'not_configured' }，认证流程照常落库。
 */

export interface MailResult {
  sent: boolean;
  messageId?: string;
  reason?: 'not_configured' | 'error';
  error?: string;
}

let cachedTransporter: Transporter | null = null;

function getTransporter(): Transporter | null {
  const host = process.env.BLOG_SMTP_HOST;
  const user = process.env.BLOG_SMTP_USER;
  const pass = process.env.BLOG_SMTP_PASS;
  if (!host || !user || !pass) return null;

  if (cachedTransporter) return cachedTransporter;
  const port = Number(process.env.BLOG_SMTP_PORT || 465);
  cachedTransporter = nodemailer.createTransport({
    host,
    port,
    secure: port === 465,
    auth: { user, pass },
    tls: { rejectUnauthorized: true }
  });
  return cachedTransporter;
}

async function sendMail(to: string, subject: string, html: string): Promise<MailResult> {
  const transporter = getTransporter();
  if (!transporter) {
    return { sent: false, reason: 'not_configured' };
  }
  try {
    const info = await transporter.sendMail({
      from: process.env.BLOG_MAIL_FROM || process.env.BLOG_SMTP_USER,
      to,
      subject,
      html
    });
    console.info(`[mailer] sent to ${to}: ${info.messageId}`);
    return { sent: true, messageId: info.messageId };
  } catch (err) {
    console.error('[mailer] send failed:', err instanceof Error ? err.message : err);
    return { sent: false, reason: 'error', error: err instanceof Error ? err.message : String(err) };
  }
}

function pageShell(title: string, body: string): string {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<body style="margin:0;padding:24px;background:#f4f5f7;font-family:-apple-system,'PingFang SC','Microsoft YaHei',sans-serif;">
  <div style="max-width:520px;margin:0 auto;background:#ffffff;border-radius:12px;padding:32px;">
    <h2 style="margin:0 0 20px;font-size:20px;color:#111827;">${title}</h2>
    ${body}
    <p style="margin-top:28px;font-size:12px;color:#9ca3af;">鱼鱼的博客 · slwen.cn —— 本邮件由系统自动发送，请勿回复。</p>
  </div>
</body>
</html>`;
}

export function isMailConfigured(): boolean {
  return Boolean(process.env.BLOG_SMTP_HOST && process.env.BLOG_SMTP_USER && process.env.BLOG_SMTP_PASS);
}

export async function sendConfirmEmail(to: string, token: string): Promise<MailResult> {
  const url = `https://slwen.cn/api/auth/confirm?token=${encodeURIComponent(token)}`;
  return sendMail(
    to,
    '确认你的鱼鱼的博客账号',
    pageShell(
      '确认你的账号',
      `<p style="color:#374151;font-size:14px;line-height:1.7;">你好！请点击下面的按钮完成邮箱确认：</p>
       <a href="${url}" style="display:inline-block;margin:12px 0;padding:10px 24px;background:#2563eb;color:#ffffff;border-radius:8px;text-decoration:none;font-size:14px;">确认邮箱</a>
       <p style="color:#6b7280;font-size:12px;line-height:1.6;">如按钮无法点击，请复制此链接到浏览器打开：<br><span style="color:#2563eb;word-break:break-all;">${url}</span></p>
       <p style="color:#6b7280;font-size:12px;">链接长期有效；若这不是你的操作，请忽略本邮件。</p>`
    )
  );
}

export async function sendResetEmail(to: string, token: string): Promise<MailResult> {
  const url = `https://slwen.cn/settings?reset_token=${encodeURIComponent(token)}`;
  return sendMail(
    to,
    '重置你的鱼鱼的博客密码',
    pageShell(
      '重置密码',
      `<p style="color:#374151;font-size:14px;line-height:1.7;">你好！请点击下面的按钮设置新密码：</p>
       <a href="${url}" style="display:inline-block;margin:12px 0;padding:10px 24px;background:#2563eb;color:#ffffff;border-radius:8px;text-decoration:none;font-size:14px;">重置密码</a>
       <p style="color:#6b7280;font-size:12px;line-height:1.6;">如按钮无法点击，请复制此链接到浏览器打开：<br><span style="color:#2563eb;word-break:break-all;">${url}</span></p>
       <p style="color:#6b7280;font-size:12px;">若这不是你的操作，请忽略本邮件，密码不会改变。</p>`
    )
  );
}
