export type NasaluxMode = 'demo' | 'live';

export type PaymentMethod = 'PREPAID' | 'COD';

export type ConfirmationStatus =
  | 'AWAITING_CONFIRMATION'
  | 'ON_HOLD'
  | 'CUSTOMER_CONFIRMED'
  | 'CANCELLED'
  | 'OPTED_OUT';

export type ConfirmationSource = 'WHATSAPP' | 'PHONE_MANUAL' | null;

export type VisibilityState =
  | 'AWAITING_CONFIRMATION'
  | 'NEEDS_ACTION'
  | 'ON_HOLD'
  | 'CONFIRMED'
  | 'CUSTOMER_SUPPORT'
  | 'AUTOMATION_OFF'
  | 'CANCELLED'
  | 'PREPAID'
  | 'OPTED_OUT';

export type QueueName =
  | 'needs_action'
  | 'awaiting'
  | 'confirmed'
  | 'on_hold'
  | 'customer_support'
  | 'all';

export type DeliveryStatus = 'QUEUED' | 'SENT' | 'DELIVERED' | 'READ' | 'FAILED';

export interface OrderItem {
  title: string;
  qty: number;
  priceInr: number;
}

export interface OrderRecord {
  id: string;
  orderNumber: string;
  customerName: string;
  phone: string;
  paymentMethod: PaymentMethod;
  amountInr: number;
  items: OrderItem[];
  confirmationStatus: ConfirmationStatus;
  conversationStatus: 'OPEN' | 'CLOSED' | null;
  needsAction: 0 | 1;
  actionReason: string | null;
  confirmationSource: ConfirmationSource;
  confirmationNote: string | null;
  attemptsCount: number;
  actionToken: string;
  remindersStopped: 0 | 1;
  whatsappOptIn: boolean;
  nextReminderAt: string | null;
  shopifyOrderId: string | null;
  shopifyUpdatedAt: string | null;
  createdAt: string;
  updatedAt: string;
  // Phase 3 enriched daily-ops summary fields
  lastDeliveryStatus: DeliveryStatus | 'NONE';
  lastReadStatusText: 'Read' | 'Read status unknown' | 'N/A';
  nextActionLabel: string;
  nextActionAt: string | null;
  nextActionTimeIst: string | null;
  isOverdue: boolean;
  shopifyOrderUrl: string;
  confirmationBadge: 'WhatsApp Confirmed' | 'Chat Confirmed (Manual)' | 'Phone Confirmed (Manual)' | null;
  // Separated dashboard visibility vs WhatsApp messaging eligibility
  visibilityState: VisibilityState;
  statusLabel: string;
  shopifyFulfillmentStatus: string | null;
  skipReason: string | null;
  // Phase 5 optional Hermes assistant analysis
  latestHermesAnalysis: HermesAnalysis | null;
}

export type WhatsAppButtonId = 'confirm' | 'help';

export interface WhatsAppButton {
  id: WhatsAppButtonId;
  label: string;
  payload: string;
}

export interface MessageRecord {
  id: string;
  orderId: string;
  direction: 'OUTBOUND' | 'INBOUND';
  channel: 'WHATSAPP';
  templateName: string | null;
  body: string;
  buttons: WhatsAppButton[];
  actionToken: string | null;
  deliveryStatus: DeliveryStatus;
  readStatusText: 'Read' | 'Read status unknown';
  sentAt: string | null;
  deliveredAt: string | null;
  readAt: string | null;
  failedAt: string | null;
  failureReason: string | null;
  externalMessageId: string | null;
  hermesAnalysis: HermesAnalysis | null;
  createdAt: string;
}

export interface TimelineEventRecord {
  id: string;
  orderId: string;
  eventType: string;
  actor: string;
  summary: string;
  details: Record<string, unknown> | null;
  createdAt: string;
}

export interface QueueCounts {
  needs_action: number;
  awaiting: number;
  confirmed: number;
  on_hold: number;
  customer_support: number;
  all: number;
}

export interface CreateOrderInput {
  orderNumber?: string;
  customerName: string;
  phone?: string | null;
  paymentMethod: PaymentMethod;
  amountInr: number;
  items: OrderItem[];
  whatsappOptIn?: boolean;
  simulateFailureOnSend?: boolean;
  shopifyOrderId?: string;
  shopifyUpdatedAt?: string;
}

export interface WhatsAppButtonTapInput {
  orderId: string;
  buttonId: WhatsAppButtonId;
  actionToken: string;
  fromPhone: string;
}

export interface WhatsAppStatusInput {
  messageId: string;
  status: 'SENT' | 'DELIVERED' | 'READ' | 'FAILED';
  failureReason?: string;
  occurredAt?: string;
}

export interface WhatsAppReplyInput {
  fromPhone: string;
  text: string;
  orderId?: string;
  replyToMessageId?: string;
}

export interface TimingSettings {
  reminder1DelayMinutes: number;
  reminder2DelayMinutes: number;
  updatedAt: string;
}

export interface ClockState {
  mode: 'real' | 'virtual';
  nowUtc: string;
  nowIst: string;
  offsetMs: number;
}

export type OwnerAlertStatus = 'OPEN' | 'RESOLVED';

export interface OwnerAlertRecord {
  id: string;
  orderId: string;
  alertType: string;
  status: OwnerAlertStatus;
  title: string;
  message: string;
  orderLink: string;
  attemptsLabel: string;
  lastDeliveryStatus: string;
  emailSent: boolean;
  mailboxId: string | null;
  createdAt: string;
  resolvedAt: string | null;
  resolutionNote: string | null;
}

export interface LocalMailboxRecord {
  id: string;
  toEmail: string;
  subject: string;
  bodyText: string;
  bodyHtml: string | null;
  orderId: string | null;
  alertId: string | null;
  transport: 'local' | 'smtp';
  filePath: string | null;
  createdAt: string;
}

export interface SchedulerTickAction {
  orderId: string;
  orderNumber: string;
  action: 'REMINDER_2_SENT' | 'REMINDER_3_SENT';
  attemptsCount: number;
}

export interface SchedulerTickResult {
  clock: ClockState;
  processedOrders: number;
  remindersSent: number;
  holdsTriggered: number;
  alertsCreated: number;
  actions: SchedulerTickAction[];
}

export type WebhookProvider = 'shopify' | 'meta_whatsapp';

export type WebhookStatus = 'RECEIVED' | 'PROCESSED' | 'DUPLICATE' | 'IGNORED_STALE' | 'FAILED';

export interface WebhookEventRecord {
  id: string;
  provider: WebhookProvider;
  eventId: string;
  topic: string;
  payloadJson: string;
  signatureValid: boolean;
  status: WebhookStatus;
  occurredAt: string | null;
  receivedAt: string;
  processedAt: string | null;
  errorText: string | null;
}

export interface IntegrationStatus {
  mode: NasaluxMode;
  shopifyConfigured: boolean;
  shopifyShopDomain: string | null;
  shopifyWebhookSecretConfigured: boolean;
  shopifyReadOnly: boolean;
  whatsappConfigured: boolean;
  whatsappProvider: 'SimulatedWhatsAppProvider' | 'MetaCloudWhatsAppProvider';
  metaWebhookVerifyConfigured: boolean;
  metaAppSecretConfigured: boolean;
  statusSummary: string;
  mailboxMode: 'local' | 'smtp';
  smtpConfigured: boolean;
}

export interface SmtpConfig {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  pass: string;
  from: string;
}

export interface ShopifyConfig {
  shopDomain: string;
  accessToken: string;
  webhookSecret: string;
  apiVersion: string;
}

export interface MetaWhatsAppConfig {
  accessToken: string;
  phoneNumberId: string;
  appSecret: string;
  webhookVerifyToken: string;
  templateName: string;
  confirmedTemplateName?: string;
  templateLanguage: string;
  apiVersion: string;
}

export type HermesIntent =
  | 'CONFIRM_INTENT'
  | 'ADDRESS_CHANGE'
  | 'CANCEL_REQUEST'
  | 'DELIVERY_ETA_QUESTION'
  | 'OPT_OUT'
  | 'UNCLEAR';

export type HermesLanguage = 'hi' | 'en' | 'hinglish' | 'unknown';

export type HermesProviderUsed = 'hermes_cli' | 'hermes_http' | 'rule_fallback';

export type HermesMode = 'cli' | 'http' | 'auto';

export interface HermesAnalysis {
  originalText: string;
  summary: string;
  intent: HermesIntent;
  language: HermesLanguage;
  suggestedDraft: string;
  modelBacked: boolean;
  providerUsed: HermesProviderUsed;
  createdAt: string;
}

export interface HermesSettingsState {
  enabled: boolean;
  mode: HermesMode;
  modelConfigured: boolean;
  providerLabel: string;
}

export interface HermesMinimumContext {
  orderNumber: string;
  paymentMethod: PaymentMethod;
  amountInr: number;
  itemsSummary: string;
  confirmationStatus: ConfirmationStatus;
  customerText: string;
}

export interface HermesConfig {
  enabled: boolean;
  mode: HermesMode;
  endpoint: string;
  timeoutMs: number;
  cliCommand: string;
}

export interface DashboardAuthConfig {
  enabled: boolean;
  adminPassword: string;
  sessionSecret: string;
}

export interface AppConfig {
  stagingRecipient?: string;
  verifiedSender?: string;
  mode: NasaluxMode;
  host: string;
  port: number;
  publicBaseUrl: string;
  trustProxy: boolean;
  dbPath: string;
  backupDir: string;
  publicDir: string;
  dashboardAuth: DashboardAuthConfig;
  defaultTimings: {
    reminder1DelayMinutes: number;
    reminder2DelayMinutes: number;
  };
  mailboxMode: 'local' | 'smtp';
  ownerAlertEmail: string;
  smtp: SmtpConfig;
  shopify: ShopifyConfig;
  meta: MetaWhatsAppConfig;
  hermes: HermesConfig;
}
