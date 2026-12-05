import { del, get, getPaged, patch, post } from './api';
import type {
  Alert,
  AlertMode,
  AlertRuleOverrides,
  AlertRules,
  ChannelSummary,
  ComparisonRow,
  DeliveryChannel,
  DashboardStats,
  HistoryRange,
  HistoryResponse,
  MarketplaceSession,
  NotificationPrefs,
  Product,
  PriceStats,
  SystemHealth,
  TelegramChat,
  TelegramLinkStart,
  TelegramStatus,
  UrlPreview,
  User,
  WhatsAppRecipient,
  WhatsAppStatus,
} from '../types';

/* --------------------------------- auth --------------------------------- */

export const authApi = {
  unlock: (body: { password: string }) =>
    post<{ user: User; csrfToken: string }>('/auth/unlock', body),

  lock: () => post<{ locked: boolean }>('/auth/lock'),

  me: () => get<{ user: User }>('/auth/me'),
};

/* ------------------------------- products -------------------------------- */

export interface ProductListParams {
  page?: number;
  limit?: number;
  status?: string;
  marketplace?: string;
  search?: string;
  sort?: string;
}

/**
 * Fills in fields an older API does not send yet, so a client deployed ahead of
 * its server shows less rather than crashing.
 */
function withDefaults(product: Product): Product {
  return {
    ...product,
    bestOfferPrice: product.bestOfferPrice ?? null,
    bestOfferLabel: product.bestOfferLabel ?? null,
    variants: product.variants ?? [],
    variantLabel: product.variantLabel ?? null,
  };
}

export const productApi = {
  list: async (params: ProductListParams = {}) => {
    const page = await getPaged<Product>('/products', { params });
    return { ...page, items: page.items.map(withDefaults) };
  },

  get: async (id: string) => {
    const result = await get<{ product: Product; stats: PriceStats }>(`/products/${id}`);
    return { ...result, product: withDefaults(result.product) };
  },

  create: (body: {
    productUrl: string;
    targetPrice: number;
    checkInterval: number;
    nickname?: string;
    notificationChannels?: DeliveryChannel[];
    alertMode?: AlertMode;
    alertRules?: Partial<AlertRuleOverrides>;
    comparisonGroup?: string;
  }) =>
    post<{ product: Product; message: string }>('/products', body).then((result) => ({
      ...result,
      product: withDefaults(result.product),
    })),

  preview: (productUrl: string) => post<UrlPreview>('/products/preview', { productUrl }),

  update: (id: string, body: Record<string, unknown>) =>
    patch<{ product: Product }>(`/products/${id}`, body).then(({ product }) => ({
      product: withDefaults(product),
    })),

  updateSettings: (id: string, body: Record<string, unknown>) =>
    patch<{ product: Product }>(`/products/${id}/settings`, body).then(({ product }) => ({
      product: withDefaults(product),
    })),

  remove: (id: string) => del(`/products/${id}`),

  checkNow: (id: string) =>
    post<{ queued: boolean; jobId: string; remainingThisHour: number }>(`/products/${id}/check`),

  refreshVariants: (id: string) =>
    post<{ queued: number; remainingThisHour?: number }>(`/products/${id}/variants/refresh`),

  history: (id: string, range: HistoryRange) =>
    get<HistoryResponse>(`/products/${id}/history`, { params: { range } }),

  compare: (params: { ids?: string[]; group?: string }) =>
    get<ComparisonRow[]>('/products/compare', {
      params: { ids: params.ids?.join(','), group: params.group },
    }).then((rows) => rows.map((row) => ({ ...row, bestOfferPrice: row.bestOfferPrice ?? null }))),

  comparisonGroups: () => get<Array<{ group: string; count: number }>>('/products/comparison-groups'),
};

/* ----------------------------- notifications ----------------------------- */

export const notificationApi = {
  list: (params: { page?: number; limit?: number; unreadOnly?: boolean } = {}) =>
    getPaged<Alert>('/notifications', {
      params: { ...params, unreadOnly: params.unreadOnly ? 'true' : undefined },
    }),

  update: (id: string, body: { state?: 'acknowledged' | 'reset'; read?: boolean }) =>
    patch<{ alert: Alert }>(`/notifications/${id}`, body),

  readAll: () => patch<{ markedRead: number }>('/notifications/read-all'),
};

/* --------------------------------- user ---------------------------------- */

export const userApi = {
  profile: () => get<{ user: User }>('/user'),

  /** `phone` is only used for SMS and call alerts. */
  updateProfile: (body: { phone?: string | null; timezone?: string }) =>
    patch<{ user: User }>('/user', body),

  channels: () => get<{ channels: ChannelSummary[] }>('/user/channels').then((r) => r.channels),

  updateNotificationSettings: (
    body: Partial<Omit<NotificationPrefs, 'alertRules'>> & { alertRules?: Partial<AlertRules> },
  ) => post<{ notificationPrefs: NotificationPrefs }>('/user/notification-settings', body),

  telegramStatus: () => get<TelegramStatus>('/user/telegram'),
  telegramLink: () => post<TelegramLinkStart>('/user/telegram/link'),
  telegramCancelLink: () => del('/user/telegram/link'),
  /** Polled while someone taps Start in Telegram. */
  telegramVerify: () =>
    post<{ connected: boolean; chat: TelegramChat | null }>('/user/telegram/verify'),
  /** Tests one chat, or every linked chat when `chatId` is omitted. */
  telegramTest: (chatId?: string) =>
    post<{ sent: number; failed: Array<{ chatId: string; reason: string }> }>(
      '/user/telegram/test',
      chatId ? { chatId } : {},
    ),
  telegramRemoveChat: (chatId: string) => del(`/user/telegram/chats/${encodeURIComponent(chatId)}`),

  /** Polled while linking, for the QR code or pairing code. */
  whatsappStatus: () => get<WhatsAppStatus>('/user/whatsapp'),
  whatsappLink: (body: { method: 'qr' } | { method: 'code'; phone: string }) =>
    post<{ started: true }>('/user/whatsapp/link', body),
  whatsappCancelLink: () => del('/user/whatsapp/link'),
  whatsappUnlink: () => del<{ removedFromPhone: boolean }>('/user/whatsapp'),
  whatsappAddRecipient: (body: { phone: string; name?: string }) =>
    post<{ recipients: WhatsAppRecipient[] }>('/user/whatsapp/recipients', body),
  whatsappRemoveRecipient: (id: string) =>
    del<{ recipients: WhatsAppRecipient[] }>(`/user/whatsapp/recipients/${encodeURIComponent(id)}`),
  /** Tests one number, or every number when `recipientId` is omitted. */
  whatsappTest: (recipientId?: string) =>
    post<{ sent: number; failed: Array<{ recipientId: string; reason: string }> }>(
      '/user/whatsapp/test',
      recipientId ? { recipientId } : {},
    ),

  sessions: () => get<MarketplaceSession[]>('/user/marketplace-sessions'),

  connectSession: (body: {
    marketplace: string;
    payload: string;
    label?: string;
    expiresInDays?: number;
  }) => post<{ session: MarketplaceSession }>('/user/marketplace-sessions', body),

  disconnectSession: (marketplace: string) =>
    del(`/user/marketplace-sessions/${marketplace}`),
};

/* ------------------------------- dashboard ------------------------------- */

export const dashboardApi = {
  stats: () => get<DashboardStats>('/dashboard/stats'),
  highlights: () => get<Product[]>('/dashboard/highlights').then((items) => items.map(withDefaults)),
  health: () => get<SystemHealth>('/system/health'),
};
