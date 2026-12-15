import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type {
  AppConfig,
  HermesAnalysis,
  HermesIntent,
  HermesLanguage,
  HermesMinimumContext,
  HermesMode,
  HermesSettingsState,
  OrderRecord,
} from '../types.ts';
import { AppError, formatInr } from '../utils.ts';

const HERMES_SETTING_KEY = 'hermes_settings';

export interface HermesRunners {
  httpRunner?: (
    endpoint: string,
    prompt: string,
    context: HermesMinimumContext,
    timeoutMs: number,
  ) => Promise<string>;
  cliRunner?: (
    cliCommand: string,
    prompt: string,
    timeoutMs: number,
  ) => Promise<string>;
}

interface StoredHermesSettings {
  enabled: boolean;
}

function readStoredHermesEnabled(db: DatabaseSync, defaultEnabled: boolean): boolean {
  const row = db
    .prepare('SELECT value_json FROM app_settings WHERE key = ?')
    .get(HERMES_SETTING_KEY) as { value_json?: string } | undefined;
  if (!row?.value_json) {
    return defaultEnabled;
  }
  try {
    const parsed = JSON.parse(row.value_json) as Partial<StoredHermesSettings>;
    if (typeof parsed.enabled === 'boolean') {
      return parsed.enabled;
    }
  } catch {
    // fallback
  }
  return defaultEnabled;
}

function findHermesExecutable(cliCommand: string): string | null {
  if (path.isAbsolute(cliCommand) && fs.existsSync(cliCommand)) {
    return cliCommand;
  }
  const pathEnv = process.env.PATH ?? '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, `${cliCommand}${ext}`);
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
  }
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    const localCandidate = path.join(process.env.LOCALAPPDATA, 'hermes', 'bin', 'hermes.exe');
    if (fs.existsSync(localCandidate)) {
      return localCandidate;
    }
  }
  return null;
}

function detectCliModelConfigured(): { configured: boolean; modelName: string | null } {
  const candidates = [
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'hermes', 'config.yaml') : '',
    process.env.USERPROFILE ? path.join(process.env.USERPROFILE, '.hermes', 'config.yaml') : '',
    process.env.HOME ? path.join(process.env.HOME, '.hermes', 'config.yaml') : '',
  ].filter(Boolean);

  for (const cfgPath of candidates) {
    if (!fs.existsSync(cfgPath)) continue;
    try {
      const text = fs.readFileSync(cfgPath, 'utf8');
      // Inspect ONLY non-secret model/provider keys; never read or return API keys/tokens
      const defaultMatch = /^\s*default:\s*["']?([^\s"'#]+)["']?/m.exec(text);
      const providerMatch = /^\s*provider:\s*["']?([^\s"'#]+)["']?/m.exec(text);
      if (defaultMatch?.[1]) {
        return { configured: true, modelName: defaultMatch[1] };
      }
      if (providerMatch?.[1]) {
        return { configured: true, modelName: providerMatch[1] };
      }
    } catch {
      // ignore unreadable config
    }
  }
  return { configured: false, modelName: null };
}

export function detectHermesAvailability(config: AppConfig): {
  mode: HermesMode;
  httpConfigured: boolean;
  cliAvailable: boolean;
  cliModelConfigured: boolean;
  modelConfigured: boolean;
  cliExecutable: string | null;
  cliModelName: string | null;
} {
  const mode = config.hermes.mode;
  const httpConfigured = Boolean(config.hermes.endpoint);
  const cliExecutable = findHermesExecutable(config.hermes.cliCommand);
  const cliAvailable = Boolean(cliExecutable);
  const cliInfo = cliAvailable ? detectCliModelConfigured() : { configured: false, modelName: null };
  const modelConfigured =
    (mode !== 'cli' && httpConfigured) || (mode !== 'http' && cliAvailable && cliInfo.configured);

  return {
    mode,
    httpConfigured,
    cliAvailable,
    cliModelConfigured: cliInfo.configured,
    modelConfigured,
    cliExecutable,
    cliModelName: cliInfo.modelName,
  };
}

export function getHermesSettings(db: DatabaseSync, config: AppConfig): HermesSettingsState {
  const enabled = readStoredHermesEnabled(db, config.hermes.enabled);
  const avail = detectHermesAvailability(config);

  let providerLabel = 'Rule Fallback';
  if (!enabled) {
    providerLabel = 'Disabled (OFF)';
  } else if (avail.mode !== 'cli' && avail.httpConfigured) {
    providerLabel = 'Hermes HTTP (Model-Backed)';
  } else if (avail.mode !== 'http' && avail.cliModelConfigured) {
    providerLabel = `Hermes CLI (${avail.cliModelName ?? 'Model-Backed'})`;
  } else {
    providerLabel = 'Rule Fallback (No Hermes Model)';
  }

  return {
    enabled,
    mode: avail.mode,
    modelConfigured: avail.modelConfigured,
    providerLabel,
  };
}

export function setHermesEnabled(
  db: DatabaseSync,
  config: AppConfig,
  enabled: boolean,
): HermesSettingsState {
  if (typeof enabled !== 'boolean') {
    throw new AppError(400, 'enabled must be a boolean');
  }
  const updatedAt = new Date().toISOString();
  db.prepare(
    `INSERT INTO app_settings (key, value_json, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
  ).run(HERMES_SETTING_KEY, JSON.stringify({ enabled }), updatedAt);

  return getHermesSettings(db, config);
}

/**
 * Extracts strictly minimal order context for Hermes analysis.
 * NEVER includes customer phone, shipping address, tokens, or unrelated orders.
 */
export function buildMinimumHermesContext(
  order: OrderRecord,
  customerText: string,
): HermesMinimumContext {
  const itemsSummary = order.items.map((it) => `${it.title} x${it.qty}`).join(', ');
  return {
    orderNumber: order.orderNumber,
    paymentMethod: order.paymentMethod,
    amountInr: order.amountInr,
    itemsSummary,
    confirmationStatus: order.confirmationStatus,
    customerText,
  };
}

export function buildHermesPrompt(context: HermesMinimumContext): string {
  return [
    'You are an assistant helping an Indian D2C ecommerce owner (Nasalux) triage a customer WhatsApp reply.',
    'Analyze ONLY the provided minimum context and return strictly valid JSON with keys:',
    '{"summary": string, "intent": "CONFIRM_INTENT"|"ADDRESS_CHANGE"|"CANCEL_REQUEST"|"DELIVERY_ETA_QUESTION"|"OPT_OUT"|"UNCLEAR", "language": "hi"|"en"|"hinglish"|"unknown", "suggestedDraft": string}',
    'Rules: Draft a polite reply in the customer language for OWNER REVIEW ONLY. Never promise auto-confirmation.',
    `Context: ${JSON.stringify(context)}`,
  ].join('\n');
}

const DEVANAGARI_RE = /[\u0900-\u097F]/;
const HINGLISH_RE =
  /\b(haan|han|hanji|ji|chahiye|chahte|par|lekin|karo|karna|karni|bhej|bhejo|kal|aaj|hoga|hogi|sakti|sakta|hai|hain|baat|achha|accha|band|mat|nahi|nhi|theek|thik|kab|aayega|ayega|aayegi|mera|meri|apna|kardo|kar\s+do|bhej\s+do)\b/i;
const ENGLISH_RE =
  /\b(yes|yeah|yep|ok|okay|please|cancel|when|will|arrive|deliver|delivery|address|change|confirm|send|stop|unsubscribe|help|thank|thanks|order|want)\b/i;

export function detectReplyLanguage(text: string): HermesLanguage {
  if (DEVANAGARI_RE.test(text)) {
    return 'hi';
  }
  if (HINGLISH_RE.test(text)) {
    return 'hinglish';
  }
  if (ENGLISH_RE.test(text)) {
    return 'en';
  }
  return 'unknown';
}

const OPT_OUT_RE = /\b(stop|unsubscribe|opt[\s-]?out|band karo|mat bhejo)\b|बंद करो|मत भेजो/i;
const ADDRESS_CHANGE_RE =
  /\b(address|pata|pincode|pin\s*code|flat|house|gali|sector|street|location|shift)\b|पता|एड्रेस/i;
const CANCEL_RE =
  /\b(cancel|cancle|nahi chahiye|nhi chahiye|don'?t want|do not want|reject|refund|order cancel)\b|कैंसल|नहीं चाहिए/i;
const ETA_RE =
  /\b(kab|when|delivery|deliver|arrive|aayega|ayega|aayegi|kal|today|tomorrow|kitne din|eta|tracking|time)\b|कब|डिलीवरी/i;
const CONFIRM_RE =
  /\b(haan|han|hanji|yes|yeah|yep|ok|okay|confirm|bhej do|bhejo|send it|ship it|theek hai|thik hai|kar do|kardo)\b|हाँ|हां|भेज दो/i;

export function analyzeWithRules(
  context: HermesMinimumContext,
  createdAt: string = new Date().toISOString(),
): HermesAnalysis {
  const text = context.customerText.trim();
  const language = detectReplyLanguage(text);
  const amountText = formatInr(context.amountInr);
  const ord = context.orderNumber;

  let intent: HermesIntent = 'UNCLEAR';
  let summary = `Customer sent a message on order ${ord} that needs manual owner review.`;
  let suggestedDraft = `Namaste! Order ${ord} (${amountText}) ke liye aapka message mila — kripya batayein kya aap order confirm karna chahte hain ya koi madad chahiye?`;

  if (OPT_OUT_RE.test(text)) {
    intent = 'OPT_OUT';
    summary = `Customer asked to stop WhatsApp messages / opted out on order ${ord}.`;
    suggestedDraft =
      language === 'en'
        ? `Understood — we have stopped WhatsApp reminders for order ${ord}. Let us know anytime if you need help.`
        : `Samajh gaye — humne order ${ord} ke WhatsApp reminders band kar diye hain. Agar kabhi help chahiye ho toh message karein.`;
  } else if (ADDRESS_CHANGE_RE.test(text)) {
    intent = 'ADDRESS_CHANGE';
    summary = `Customer wants order ${ord}, but requested a delivery address change before confirmation.`;
    suggestedDraft =
      language === 'en'
        ? `Sure! Please share your updated delivery address and PIN code for order ${ord} (${amountText}), and we will update it before confirming your order.`
        : `Ji zaroor! Kripya order ${ord} (${amountText}) ke liye apna naya delivery address aur PIN code share kar dijiye — hum address update karke aapka order confirm kar denge.`;
  } else if (CANCEL_RE.test(text)) {
    intent = 'CANCEL_REQUEST';
    summary = `Customer requested to cancel order ${ord} (${amountText}). Owner verification recommended before cancelling.`;
    suggestedDraft =
      language === 'en'
        ? `We received your cancellation request for order ${ord}. Please reply to confirm if you would like us to cancel this order.`
        : `Humein order ${ord} cancel karne ki request mili hai. Kripya confirm karein kya hum yeh order cancel kar dein?`;
  } else if (ETA_RE.test(text)) {
    intent = 'DELIVERY_ETA_QUESTION';
    summary = `Customer is asking about delivery timing / ETA for order ${ord}.`;
    suggestedDraft =
      language === 'en'
        ? `Order ${ord} (${amountText}, ${context.paymentMethod}) will be processed right after confirmation, and typically delivers in 2–5 business days. Would you like us to confirm it now?`
        : `Order ${ord} (${amountText}, ${context.paymentMethod}) confirm hone ke turant baad process hota hai aur delivery aam taur par 2–5 din mein ho jaati hai. Kya hum aapka order confirm kar dein?`;
  } else if (CONFIRM_RE.test(text)) {
    intent = 'CONFIRM_INTENT';
    summary = `Customer appears to confirm order ${ord} via free text; owner should verify or tap Confirm.`;
    suggestedDraft =
      language === 'en'
        ? `Thank you for confirming! Please tap the "Confirm order" button in our previous WhatsApp message for order ${ord}, or let us know if we should confirm it from our side.`
        : `Dhanyavaad! Order ${ord} (${amountText}) confirm karne ke liye kripya pichhle WhatsApp message mein "Confirm order" button tap karein, ya humein batayein hum phone par confirm kar dein.`;
  } else {
    intent = 'UNCLEAR';
    summary = `Unclear customer reply ("${text.slice(0, 80)}") on order ${ord}; needs owner clarification.`;
    suggestedDraft =
      language === 'en'
        ? `Hi! We received your message regarding order ${ord} (${amountText}). Could you please clarify if you want to confirm this order or need any changes?`
        : `Namaste! Order ${ord} (${amountText}) ke liye aapka message mila — kripya batayein kya aap order confirm karna chahte hain ya koi change chahiye?`;
  }

  return {
    originalText: context.customerText,
    summary,
    intent,
    language,
    suggestedDraft,
    modelBacked: false,
    providerUsed: 'rule_fallback',
    createdAt,
  };
}

const VALID_INTENTS = new Set<HermesIntent>([
  'CONFIRM_INTENT',
  'ADDRESS_CHANGE',
  'CANCEL_REQUEST',
  'DELIVERY_ETA_QUESTION',
  'OPT_OUT',
  'UNCLEAR',
]);

const VALID_LANGUAGES = new Set<HermesLanguage>(['hi', 'en', 'hinglish', 'unknown']);

function parseModelJsonResponse(
  rawText: string,
  originalText: string,
  providerUsed: 'hermes_cli' | 'hermes_http',
  createdAt: string,
): HermesAnalysis | null {
  const jsonMatch = /\{[\s\S]*\}/.exec(rawText);
  if (!jsonMatch) return null;
  try {
    const parsed = JSON.parse(jsonMatch[0]) as Partial<{
      summary: string;
      intent: HermesIntent;
      language: HermesLanguage;
      suggestedDraft: string;
    }>;
    if (
      typeof parsed.summary !== 'string' ||
      !parsed.summary.trim() ||
      typeof parsed.suggestedDraft !== 'string' ||
      !parsed.suggestedDraft.trim() ||
      !parsed.intent ||
      !VALID_INTENTS.has(parsed.intent)
    ) {
      return null;
    }
    const language: HermesLanguage =
      parsed.language && VALID_LANGUAGES.has(parsed.language) ? parsed.language : 'unknown';

    return {
      originalText,
      summary: parsed.summary.trim(),
      intent: parsed.intent,
      language,
      suggestedDraft: parsed.suggestedDraft.trim(),
      modelBacked: true,
      providerUsed,
      createdAt,
    };
  } catch {
    return null;
  }
}

async function defaultHttpRunner(
  endpoint: string,
  prompt: string,
  context: HermesMinimumContext,
  timeoutMs: number,
): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt, context }),
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`Hermes HTTP ${res.status}`);
    }
    const bodyText = await res.text();
    return bodyText;
  } finally {
    clearTimeout(timer);
  }
}

async function defaultCliRunner(
  cliCommand: string,
  prompt: string,
  timeoutMs: number,
): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    execFile(
      cliCommand,
      ['chat', '-q', prompt, '--oneshot', '-Q', '--max-turns', '1'],
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 512 * 1024 },
      (err, stdout) => {
        if (err) {
          reject(err);
          return;
        }
        resolve(stdout);
      },
    );
  });
}

export async function analyzeCustomerReply(
  db: DatabaseSync,
  config: AppConfig,
  order: OrderRecord,
  customerText: string,
  createdAt: string = new Date().toISOString(),
  runners: HermesRunners = {},
): Promise<HermesAnalysis | null> {
  const settings = getHermesSettings(db, config);
  if (!settings.enabled) {
    return null;
  }

  const context = buildMinimumHermesContext(order, customerText);
  const prompt = buildHermesPrompt(context);
  const avail = detectHermesAvailability(config);
  const timeoutMs = config.hermes.timeoutMs;

  if (avail.mode !== 'cli' && (config.hermes.endpoint || runners.httpRunner)) {
    try {
      const httpRunner = runners.httpRunner ?? defaultHttpRunner;
      const raw = await httpRunner(config.hermes.endpoint, prompt, context, timeoutMs);
      const parsed = parseModelJsonResponse(raw, customerText, 'hermes_http', createdAt);
      if (parsed) {
        return parsed;
      }
    } catch {
      // Fall back cleanly to rule analyzer
    }
  }

  if (avail.mode !== 'http' && (avail.cliModelConfigured || runners.cliRunner)) {
    try {
      const cliRunner = runners.cliRunner ?? defaultCliRunner;
      const cliCmd = avail.cliExecutable ?? config.hermes.cliCommand;
      const raw = await cliRunner(cliCmd, prompt, timeoutMs);
      const parsed = parseModelJsonResponse(raw, customerText, 'hermes_cli', createdAt);
      if (parsed) {
        return parsed;
      }
    } catch {
      // Fall back cleanly to rule analyzer
    }
  }

  return analyzeWithRules(context, createdAt);
}
