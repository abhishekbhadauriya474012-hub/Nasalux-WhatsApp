import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import nodemailer from 'nodemailer';
import { getRealtimeHub } from './realtime.ts';
import type {
  AppConfig,
  LocalMailboxRecord,
  OrderRecord,
  OwnerAlertRecord,
  OwnerAlertStatus,
} from './types.ts';
import { AppError, formatInr, generateId } from './utils.ts';

interface OwnerAlertRow {
  id: string;
  order_id: string;
  alert_type: string;
  status: OwnerAlertStatus;
  title: string;
  message: string;
  order_link: string;
  attempts_label: string;
  last_delivery_status: string;
  email_sent: 0 | 1;
  mailbox_id: string | null;
  created_at: string;
  resolved_at: string | null;
  resolution_note: string | null;
}

interface LocalMailboxRow {
  id: string;
  to_email: string;
  subject: string;
  body_text: string;
  body_html: string | null;
  order_id: string | null;
  alert_id: string | null;
  transport: 'local' | 'smtp';
  file_path: string | null;
  created_at: string;
}

function mapAlertRow(row: OwnerAlertRow): OwnerAlertRecord {
  return {
    id: row.id,
    orderId: row.order_id,
    alertType: row.alert_type,
    status: row.status,
    title: row.title,
    message: row.message,
    orderLink: row.order_link,
    attemptsLabel: row.attempts_label,
    lastDeliveryStatus: row.last_delivery_status,
    emailSent: row.email_sent === 1,
    mailboxId: row.mailbox_id,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at,
    resolutionNote: row.resolution_note,
  };
}

function mapMailboxRow(row: LocalMailboxRow): LocalMailboxRecord {
  return {
    id: row.id,
    toEmail: row.to_email,
    subject: row.subject,
    bodyText: row.body_text,
    bodyHtml: row.body_html,
    orderId: row.order_id,
    alertId: row.alert_id,
    transport: row.transport,
    filePath: row.file_path,
    createdAt: row.created_at,
  };
}

export function getMailboxDir(config: AppConfig): string {
  return path.join(path.dirname(config.dbPath), 'mailbox');
}

export function getLastKnownDeliveryStatus(db: DatabaseSync, orderId: string): string {
  const row = db
    .prepare(
      `SELECT delivery_status, read_at, failure_reason
       FROM messages
       WHERE order_id = ? AND direction = 'OUTBOUND'
       ORDER BY created_at DESC, rowid DESC
       LIMIT 1`,
    )
    .get(orderId) as
    | {
        delivery_status?: string;
        read_at?: string | null;
        failure_reason?: string | null;
      }
    | undefined;

  if (!row || !row.delivery_status) {
    return 'NOT_SENT (0 messages sent)';
  }

  if (row.delivery_status === 'READ' || row.read_at) {
    return 'READ — Read';
  }

  if (row.delivery_status === 'FAILED') {
    return row.failure_reason ? `FAILED (${row.failure_reason})` : 'FAILED';
  }

  return `${row.delivery_status} — Read status unknown`;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function createOwnerAlertAndNotify(
  db: DatabaseSync,
  config: AppConfig,
  nowIso: string,
  params: {
    order: OrderRecord;
    alertType: string;
    title: string;
    message: string;
    lastDeliveryStatus?: string;
  },
): { alert: OwnerAlertRecord; email: LocalMailboxRecord } {
  const { order, alertType, title, message } = params;
  const alertId = generateId('alt');
  const mailId = generateId('mail');
  const orderLink = `${config.publicBaseUrl}/?orderId=${encodeURIComponent(order.id)}`;
  const attemptsLabel = `${order.attemptsCount}/3`;
  const lastDeliveryStatus = params.lastDeliveryStatus ?? getLastKnownDeliveryStatus(db, order.id);

  const subject = `[Nasalux Alert] ${title} — ${order.orderNumber} (${attemptsLabel})`;
  const bodyText = [
    `Nasalux Order Confirmation Alert`,
    `--------------------------------`,
    `Title: ${title}`,
    `Order: ${order.orderNumber} (${order.paymentMethod}, ${formatInr(order.amountInr)})`,
    `Customer: ${order.customerName}${order.phone ? ` (${order.phone})` : ' (missing phone)'}`,
    `Confirmation Status: ${order.confirmationStatus}`,
    `Attempts: ${attemptsLabel}`,
    `Last Delivery Status: ${lastDeliveryStatus}`,
    `Details: ${message}`,
    `Open Order: ${orderLink}`,
  ].join('\n');

  const bodyHtml = [
    `<h2>Nasalux Order Alert: ${escapeHtml(title)}</h2>`,
    `<p><strong>Order:</strong> ${escapeHtml(order.orderNumber)} (${escapeHtml(order.paymentMethod)}, ${escapeHtml(formatInr(order.amountInr))})</p>`,
    `<p><strong>Customer:</strong> ${escapeHtml(order.customerName)} (${escapeHtml(order.phone || 'missing phone')})</p>`,
    `<p><strong>Attempts:</strong> ${escapeHtml(attemptsLabel)}<br/>`,
    `<strong>Last Delivery Status:</strong> ${escapeHtml(lastDeliveryStatus)}</p>`,
    `<p>${escapeHtml(message)}</p>`,
    `<p><a href="${escapeHtml(orderLink)}">Open Order in Nasalux Dashboard</a></p>`,
  ].join('\n');

  const useSmtp = config.mailboxMode === 'smtp' && config.smtp.host.length > 0;
  const transport: 'local' | 'smtp' = useSmtp ? 'smtp' : 'local';

  let filePath: string | null = null;
  if (!useSmtp) {
    const mailboxDir = getMailboxDir(config);
    fs.mkdirSync(mailboxDir, { recursive: true });
    filePath = path.join(mailboxDir, `${mailId}.json`);
    fs.writeFileSync(
      filePath,
      JSON.stringify(
        {
          id: mailId,
          to: config.ownerAlertEmail,
          subject,
          bodyText,
          bodyHtml,
          orderId: order.id,
          alertId,
          orderLink,
          attemptsLabel,
          lastDeliveryStatus,
          createdAt: nowIso,
        },
        null,
        2,
      ),
      'utf8',
    );
  }

  db.prepare(
    `INSERT INTO owner_alerts (
      id, order_id, alert_type, status, title, message, order_link,
      attempts_label, last_delivery_status, email_sent, mailbox_id, created_at
    ) VALUES (?, ?, ?, 'OPEN', ?, ?, ?, ?, ?, 1, ?, ?)`,
  ).run(
    alertId,
    order.id,
    alertType,
    title,
    message,
    orderLink,
    attemptsLabel,
    lastDeliveryStatus,
    mailId,
    nowIso,
  );

  db.prepare(
    `INSERT INTO local_mailbox (
      id, to_email, subject, body_text, body_html, order_id, alert_id, transport, file_path, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    mailId,
    config.ownerAlertEmail,
    subject,
    bodyText,
    bodyHtml,
    order.id,
    alertId,
    transport,
    filePath,
    nowIso,
  );

  db.prepare(
    `INSERT INTO timeline_events (id, order_id, event_type, actor, summary, details_json, created_at)
     VALUES (?, ?, 'OWNER_ALERT_CREATED', 'SYSTEM', ?, ?, ?)`,
  ).run(
    generateId('evt'),
    order.id,
    `Owner alert "${title}" created and emailed (${transport} -> ${config.ownerAlertEmail}).`,
    JSON.stringify({ alertId, mailboxId: mailId, attemptsLabel, lastDeliveryStatus, orderLink }),
    nowIso,
  );

  if (useSmtp) {
    const transporter = nodemailer.createTransport({
      host: config.smtp.host,
      port: config.smtp.port,
      secure: config.smtp.secure,
      auth: config.smtp.user ? { user: config.smtp.user, pass: config.smtp.pass } : undefined,
    });
    void transporter
      .sendMail({
        from: config.smtp.from,
        to: config.ownerAlertEmail,
        subject,
        text: bodyText,
        html: bodyHtml,
      })
      .catch((err) => {
        console.error(`[nasalux-whatsapp] Failed to send SMTP alert email ${mailId}:`, err);
      });
  }

  const alertRow = db
    .prepare('SELECT * FROM owner_alerts WHERE id = ?')
    .get(alertId) as unknown as OwnerAlertRow;
  const mailRow = db
    .prepare('SELECT * FROM local_mailbox WHERE id = ?')
    .get(mailId) as unknown as LocalMailboxRow;

  const alert = mapAlertRow(alertRow);
  const openCountRow = db
    .prepare(`SELECT COUNT(*) AS cnt FROM owner_alerts WHERE status = 'OPEN'`)
    .get() as { cnt?: number } | undefined;
  getRealtimeHub(db).emit('alert.created', {
    alert,
    openCount: Number(openCountRow?.cnt ?? 0),
  });

  return {
    alert,
    email: mapMailboxRow(mailRow),
  };
}

export function listAlerts(
  db: DatabaseSync,
  statusFilter = 'ALL',
): { alerts: OwnerAlertRecord[]; openCount: number } {
  const normalized = statusFilter.trim().toUpperCase();
  if (normalized !== 'ALL' && normalized !== 'OPEN' && normalized !== 'RESOLVED') {
    throw new AppError(400, `Invalid alert status "${statusFilter}". Expected OPEN, RESOLVED, or ALL`);
  }

  const rows = (
    normalized === 'ALL'
      ? db.prepare('SELECT * FROM owner_alerts ORDER BY created_at DESC, rowid DESC').all()
      : db
          .prepare('SELECT * FROM owner_alerts WHERE status = ? ORDER BY created_at DESC, rowid DESC')
          .all(normalized)
  ) as unknown as OwnerAlertRow[];

  const countRow = db
    .prepare(`SELECT COUNT(*) AS cnt FROM owner_alerts WHERE status = 'OPEN'`)
    .get() as { cnt: number };

  return {
    alerts: rows.map(mapAlertRow),
    openCount: Number(countRow?.cnt ?? 0),
  };
}

export function resolveAlert(
  db: DatabaseSync,
  alertId: string,
  nowIso: string,
  note?: string,
): OwnerAlertRecord {
  const existing = db
    .prepare('SELECT * FROM owner_alerts WHERE id = ?')
    .get(alertId) as unknown as OwnerAlertRow | undefined;
  if (!existing) {
    throw new AppError(404, `Alert "${alertId}" not found`);
  }

  const resolutionNote = typeof note === 'string' && note.trim() ? note.trim() : null;
  db.prepare(
    `UPDATE owner_alerts
     SET status = 'RESOLVED',
         resolved_at = ?,
         resolution_note = COALESCE(?, resolution_note)
     WHERE id = ?`,
  ).run(nowIso, resolutionNote, alertId);

  const updated = db
    .prepare('SELECT * FROM owner_alerts WHERE id = ?')
    .get(alertId) as unknown as OwnerAlertRow;
  const alert = mapAlertRow(updated);
  const openCountRow = db
    .prepare(`SELECT COUNT(*) AS cnt FROM owner_alerts WHERE status = 'OPEN'`)
    .get() as { cnt?: number } | undefined;
  getRealtimeHub(db).emit('alert.resolved', {
    alert,
    openCount: Number(openCountRow?.cnt ?? 0),
  });
  return alert;
}

export function listMailbox(
  db: DatabaseSync,
  config: AppConfig,
): { emails: LocalMailboxRecord[]; mode: 'local' | 'smtp'; mailboxDir: string } {
  const rows = db
    .prepare('SELECT * FROM local_mailbox ORDER BY created_at DESC, rowid DESC')
    .all() as unknown as LocalMailboxRow[];

  return {
    emails: rows.map(mapMailboxRow),
    mode: config.mailboxMode,
    mailboxDir: getMailboxDir(config),
  };
}

export function clearMailbox(db: DatabaseSync, config: AppConfig): { deletedCount: number } {
  const countRow = db.prepare('SELECT COUNT(*) AS cnt FROM local_mailbox').get() as { cnt: number };
  const deletedCount = Number(countRow?.cnt ?? 0);
  db.prepare('DELETE FROM local_mailbox').run();

  const mailboxDir = getMailboxDir(config);
  if (fs.existsSync(mailboxDir)) {
    for (const file of fs.readdirSync(mailboxDir)) {
      if (file.endsWith('.json')) {
        fs.rmSync(path.join(mailboxDir, file), { force: true });
      }
    }
  }

  return { deletedCount };
}
