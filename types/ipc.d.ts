// IPC-Vertrag zwischen Oberfläche (window.electronAPI, preload.js) und
// Main-Prozess (ipcMain.handle in main.js und main/*.js).
//
// preload.js wird mit `// @ts-check` gegen ElectronAPI geprüft; ein neuer
// Kanal ohne Eintrag hier fällt bei `npm run typecheck` auf. Dass jeder
// aufgerufene Kanal im Main-Prozess auch einen Handler hat, prüft
// tests/ipcContract.test.js.
//
// Rückgaben sind bewusst «tolerant» getippt: die Handler sind JavaScript und
// liefern teils Zusatzfelder. Fest zugesichert ist, was hier steht.

export type IpcFailure = {
  success: false;
  error?: string;
  [extra: string]: unknown;
};

export type IpcResult<T extends object = {}> = ({ success: true } & T) | IpcFailure;

// ── Konten ──────────────────────────────────────────────────────────────────

export type ImapServerSettings = {
  host: string;
  port: number | string;
  tls?: boolean;
  allowInsecureTLS?: boolean;
  user?: string;
  username?: string;
  password?: string;
};

export type SmtpServerSettings = {
  host: string;
  port: number | string;
  secure?: boolean;
  allowInsecureTLS?: boolean;
  user?: string;
  username?: string;
  password?: string;
};

export type Account = {
  id: string;
  type?: 'imap' | 'microsoft' | string;
  name?: string;
  email?: string;
  imap?: ImapServerSettings;
  smtp?: SmtpServerSettings;
  [extra: string]: unknown;
};

// ── Mails und Ordner ────────────────────────────────────────────────────────

export type MailSummary = {
  uid: number | string;
  subject: string;
  from: string;
  fromName?: string;
  to?: string;
  cc?: string;
  messageId?: string | null;
  date: string | Date;
  seen: boolean;
  flagged?: boolean;
  hasAttachments?: boolean;
  [extra: string]: unknown;
};

export type MailAttachment = {
  filename: string;
  contentType: string;
  size: number;
  /** Base64 */
  content: string;
  [extra: string]: unknown;
};

export type MailDetail = MailSummary & {
  html: string | null;
  text: string;
  bcc?: string;
  listUnsubscribe?: unknown;
  attachments: MailAttachment[];
  invitation?: unknown;
};

export type MailFolder = {
  name: string;
  path: string;
  type?: string;
  specialUse?: string | null;
  delimiter?: string;
  children: MailFolder[];
};

export type FetchOptions = {
  folder?: string;
  limit?: number;
  offset?: number;
  [extra: string]: unknown;
};

export type MailPage = {
  emails: MailSummary[];
  total?: number;
  hasMore?: boolean;
  folder?: string;
};

export type OutgoingMail = {
  to: string;
  cc?: string;
  bcc?: string;
  subject?: string;
  html?: string;
  text?: string;
  attachments?: Array<{ filename: string; content?: string; path?: string; contentType?: string }>;
  inReplyTo?: string;
  references?: string | string[];
  [extra: string]: unknown;
};

export type Listener<T = unknown> = (data: T) => void;

// ── window.electronAPI ──────────────────────────────────────────────────────

export interface ElectronAPI {
  // App
  getVersion(): Promise<string>;
  openExternal(url: string): Promise<unknown>;
  openDevTools(): Promise<unknown>;
  getAppSettings(): Promise<Record<string, unknown>>;
  saveAppSettings(settings: Record<string, unknown>): Promise<unknown>;

  // Theme-Icons
  setThemeIcon(themeName: string): Promise<unknown>;
  getAvailableThemeIcons(): Promise<unknown>;

  // Updates (Ziel bestimmt der Main-Prozess, signiertes Release)
  checkForUpdates(): Promise<IpcResult<{
    currentVersion: string;
    latestVersion: string;
    hasUpdate: boolean;
    releaseNotes?: string;
    downloadUrl?: string | null;
    releaseUrl?: string | null;
    assetKind?: string | null;
    signed?: boolean;
    publishedAt?: string;
  }>>;
  downloadUpdate(): Promise<IpcResult>;
  installUpdate(): Promise<IpcResult>;
  openDownloads(): Promise<unknown>;
  getBackups(): Promise<IpcResult<{ backups: Array<{ path: string; version: string; size: number; date: string }> }>>;
  restoreBackup(backupPath: string): Promise<IpcResult>;
  onUpdateAvailable(callback: Listener): void;
  onUpdateProgress(callback: Listener): void;
  onUpdateRestartRequired(callback: () => void): void;
  removeUpdateListeners(): void;

  // Benachrichtigungen, mailto
  showNotification(data: { title: string; body?: string; [extra: string]: unknown }): Promise<unknown>;
  setBadgeCount(count: number): Promise<unknown>;
  onEmailOpen(callback: Listener): void;
  removeEmailOpenListener(): void;
  onMailto(callback: () => void): void;
  removeMailtoListener(): void;
  getPendingMailto(): Promise<unknown>;
  isDefaultMailClient(): Promise<unknown>;
  setDefaultMailClient(): Promise<unknown>;

  // Signaturen
  saveSignatures(signatures: unknown): Promise<unknown>;
  loadSignatures(): Promise<unknown>;

  // Anhänge
  saveAllAttachments(attachments: MailAttachment[]): Promise<IpcResult>;
  openFile(filePath: string): Promise<IpcResult>;
  selectDownloadFolder(): Promise<unknown>;

  // Konten
  saveAccounts(data: { accounts: Account[]; [extra: string]: unknown }): Promise<unknown>;
  loadAccounts(): Promise<unknown>;

  // Profil-Export/-Import
  exportProfile(): Promise<IpcResult>;
  selectProfileImportFile(): Promise<IpcResult>;
  importProfile(opts: Record<string, unknown>): Promise<IpcResult>;
  cancelProfileImport(): Promise<unknown>;

  // IMAP
  testImap(settings: ImapServerSettings): Promise<IpcResult>;
  fetchEmailsForAccount(accountId: string, options?: FetchOptions): Promise<IpcResult<MailPage>>;
  fetchEmailForAccount(accountId: string, uid: number | string, folder?: string): Promise<IpcResult<{ email: MailDetail }>>;
  deleteEmail(accountId: string, uid: number | string, folder?: string): Promise<IpcResult>;
  trashEmail(accountId: string, uid: number | string, folder?: string): Promise<IpcResult>;
  archiveEmail(accountId: string, uid: number | string, folder?: string): Promise<IpcResult>;
  findAndMoveEmail(accountId: string, fromFolder: string, toFolder: string, messageId: string): Promise<IpcResult>;
  markAsRead(accountId: string, uid: number | string, isRead: boolean, folder?: string): Promise<IpcResult>;
  moveEmail(accountId: string, uid: number | string, sourceFolder: string, destFolder: string): Promise<IpcResult>;
  listFolders(accountId: string): Promise<IpcResult<{ folders: MailFolder[] }>>;
  fetchEmailsFromFolder(accountId: string, folder: string, options?: FetchOptions): Promise<IpcResult<MailPage>>;
  createFolder(accountId: string, folderName: string): Promise<IpcResult>;
  renameFolder(accountId: string, oldName: string, newName: string): Promise<IpcResult>;
  deleteFolder(accountId: string, folderName: string): Promise<IpcResult>;

  // List-Unsubscribe
  unsubscribeFromList(params: Record<string, unknown>): Promise<IpcResult>;

  // Volltext-Suche (FTS5)
  searchFTS(params: Record<string, unknown>): Promise<unknown>;
  searchIndexEmail(payload: Record<string, unknown>): Promise<unknown>;
  searchIndexBatch(payloads: Array<Record<string, unknown>>): Promise<unknown>;
  searchStats(): Promise<unknown>;
  searchClearIndex(): Promise<unknown>;

  // SMTP
  testSmtp(settings: SmtpServerSettings): Promise<IpcResult>;
  sendEmail(emailData: OutgoingMail & { smtp?: SmtpServerSettings }): Promise<IpcResult>;
  sendEmailForAccount(accountId: string, emailData: OutgoingMail): Promise<IpcResult>;

  // Globale Suche
  globalSearch(params: Record<string, unknown>): Promise<unknown>;
  quickSearch(params: Record<string, unknown>): Promise<unknown>;
  updateSearchCache(data: unknown): Promise<unknown>;

  // Spamfilter
  saveSpamFilterSettings(settings: Record<string, unknown>): Promise<unknown>;
  loadSpamFilterSettings(): Promise<unknown>;
  saveSpamAnalysis(accountId: string, data: unknown): Promise<unknown>;
  loadSpamAnalysis(accountId: string): Promise<unknown>;

  // Microsoft 365 (Graph)
  microsoftLogin(clientId?: string): Promise<IpcResult<{ email: string; displayName: string; tempId: string; clientId: string; tenantId: string | null }>>;
  microsoftRelogin(accountId: string): Promise<IpcResult>;
  microsoftLogout(accountId: string): Promise<IpcResult>;
  fetchGraphEmails(accountId: string, options?: FetchOptions): Promise<IpcResult<MailPage>>;
  fetchGraphEmail(accountId: string, messageId: string): Promise<IpcResult<{ email: MailDetail }>>;
  sendGraphEmail(accountId: string, emailData: OutgoingMail): Promise<IpcResult>;
  deleteGraphEmail(accountId: string, messageId: string): Promise<IpcResult>;
  trashGraphEmail(accountId: string, messageId: string): Promise<IpcResult>;
  archiveGraphEmail(accountId: string, messageId: string): Promise<IpcResult>;
  markGraphAsRead(accountId: string, messageId: string, isRead: boolean): Promise<IpcResult>;
  moveGraphEmail(accountId: string, messageId: string, destFolderId: string): Promise<IpcResult>;
  listGraphFolders(accountId: string): Promise<IpcResult<{ folders: unknown[] }>>;
  createGraphFolder(accountId: string, folderName: string, parentId?: string): Promise<IpcResult>;
  renameGraphFolder(accountId: string, folderId: string, newName: string): Promise<IpcResult>;
  deleteGraphFolder(accountId: string, folderId: string): Promise<IpcResult>;

  // Logbuch
  logAdd(type: string, title: string, detail?: string): Promise<unknown>;
  logGetAll(): Promise<unknown>;
  logClear(): Promise<unknown>;

  // Übersetzung
  translationGetSettings(): Promise<unknown>;
  translationSaveSettings(settings: Record<string, unknown>): Promise<unknown>;
  translationTranslate(request: { text: string; targetLang: string }): Promise<IpcResult<{ translatedText: string }>>;

  // Zeitversetztes Senden
  scheduledAdd(emailData: Record<string, unknown>): Promise<IpcResult>;
  scheduledList(): Promise<unknown>;
  scheduledCancel(id: string): Promise<IpcResult>;

  // Snooze / Erinnerungen
  snoozeAdd(data: Record<string, unknown>): Promise<IpcResult>;
  snoozeList(): Promise<unknown>;
  snoozeActive(): Promise<unknown>;
  snoozeCancel(id: string): Promise<IpcResult>;
  onSnoozeWoke(callback: Listener): void;
  onSnoozeOpen(callback: Listener): void;
  removeSnoozeListeners(): void;

  // Regeln
  rulesList(): Promise<unknown>;
  rulesSave(rule: Record<string, unknown>): Promise<IpcResult>;
  rulesDelete(id: string): Promise<IpcResult>;
  rulesApplyNow(accountId: string, folder?: string): Promise<IpcResult>;

  // Kontakte
  contactsSuggest(query: string, limit?: number): Promise<unknown>;
  contactsList(): Promise<unknown>;
  contactsRemove(email: string): Promise<unknown>;

  // KI-Assistent
  aiGetSettings(): Promise<unknown>;
  aiSaveSettings(partial: Record<string, unknown>): Promise<unknown>;
  aiTestConnection(): Promise<IpcResult>;
  aiListOllamaModels(endpoint?: string): Promise<IpcResult<{ models: string[] }>>;
  aiTriageMail(payload: Record<string, unknown>): Promise<unknown>;
  aiTriageBatch(payload: Record<string, unknown>): Promise<unknown>;
  aiGetTriageMap(accountId: string, folder?: string): Promise<unknown>;
  aiSmartCompose(payload: Record<string, unknown>): Promise<unknown>;
  onAiTriageProgress(cb: Listener): void;
  removeAiListeners(): void;

  // Kalender
  calendarGetEvents(accountId: string, options?: Record<string, unknown>): Promise<unknown>;
  calendarCreateEvent(accountId: string, eventData: Record<string, unknown>): Promise<IpcResult>;
  calendarUpdateEvent(accountId: string, eventId: string, eventData: Record<string, unknown>): Promise<IpcResult>;
  calendarDeleteEvent(accountId: string, eventId: string): Promise<IpcResult>;
  calendarRespondToEvent(accountId: string, eventId: string, response: string, options?: Record<string, unknown>): Promise<IpcResult>;
  calendarImportInvitation(accountId: string, invitation: unknown): Promise<IpcResult>;
  calendarReplyInvitation(accountId: string, payload: Record<string, unknown>): Promise<IpcResult>;
}

declare global {
  interface Window {
    electronAPI: ElectronAPI;
  }
}
