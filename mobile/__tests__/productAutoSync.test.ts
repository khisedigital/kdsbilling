const mockSetOnline = jest.fn();
const mockSetSyncing = jest.fn();
const mockSetPendingCount = jest.fn();
const mockSetLastSyncError = jest.fn();
const mockSetLastSyncAt = jest.fn();

let mockConnState = {
  online: true,
  manualOffline: false,
  pendingCount: 0,
  syncing: false,
  lastSyncError: '',
  lastSyncAt: null as string | null,
  setOnline: (online: boolean) => {
    const prev = { ...mockConnState };
    mockConnState = { ...mockConnState, online };
    mockSetOnline(online);
    mockConnListeners.forEach((fn) => fn(mockConnState, prev));
  },
  setManualOffline: (manualOffline: boolean) => {
    const prev = { ...mockConnState };
    mockConnState = { ...mockConnState, manualOffline };
    mockConnListeners.forEach((fn) => fn(mockConnState, prev));
  },
  setSyncing: (syncing: boolean) => {
    mockConnState = { ...mockConnState, syncing };
    mockSetSyncing(syncing);
  },
  setPendingCount: (pendingCount: number) => {
    mockConnState = { ...mockConnState, pendingCount };
    mockSetPendingCount(pendingCount);
  },
  setLastSyncError: (msg: string) => {
    mockConnState = { ...mockConnState, lastSyncError: msg };
    mockSetLastSyncError(msg);
  },
  setLastSyncAt: (at: string | null) => {
    mockConnState = { ...mockConnState, lastSyncAt: at };
    mockSetLastSyncAt(at);
  },
};
const mockConnListeners = new Set<(state: typeof mockConnState, prev: typeof mockConnState) => void>();

let mockAuthState = {
  accessToken: 'live-jwt-token' as string | null,
  savedLogin: { shopCode: 'test' },
};
const mockAuthListeners = new Set<(state: typeof mockAuthState, prev: typeof mockAuthState) => void>();

jest.mock('../src/offline/connectivityStore', () => ({
  useConnectivityStore: {
    getState: () => mockConnState,
    subscribe: (fn: (state: typeof mockConnState, prev: typeof mockConnState) => void) => {
      mockConnListeners.add(fn);
      return () => mockConnListeners.delete(fn);
    },
  },
}));

jest.mock('../src/store/authStore', () => ({
  useAuthStore: {
    getState: () => mockAuthState,
    subscribe: (fn: (state: typeof mockAuthState, prev: typeof mockAuthState) => void) => {
      mockAuthListeners.add(fn);
      return () => mockAuthListeners.delete(fn);
    },
  },
}));

jest.mock('../src/services/api', () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), put: jest.fn(), delete: jest.fn() },
}));
jest.mock('../src/services/businessService', () => ({ createBill: jest.fn(), fetchCustomers: jest.fn() }));
jest.mock('../src/services/catalogService', () => ({
  fetchAllProducts: jest.fn(),
  fetchBrands: jest.fn(),
  fetchCategories: jest.fn(),
}));
jest.mock('../src/services/shopSettingsService', () => ({ getShopSettings: jest.fn() }));
jest.mock('../src/services/inventoryService', () => ({ fetchSuppliers: jest.fn() }));
jest.mock('../src/desktop/bridge', () => ({ getDesktopBridge: jest.fn(() => null) }));
jest.mock('../src/services/catalogCache', () => ({
  writeCachedProducts: jest.fn(),
  writeCachedCategories: jest.fn(),
  bumpCatalogRevision: jest.fn(),
}));
jest.mock('../src/utils/apiError', () => ({ apiError: (_err: unknown, fallback: string) => fallback }));
jest.mock('../src/offline/capability', () => ({ isDesktopOfflineCapable: () => true }));
jest.mock('../src/offline/outbox', () => ({
  listOutboxSales: jest.fn(async () => []),
  markOutboxSaleError: jest.fn(),
  refreshPendingCount: jest.fn(async () => 0),
  removeOutboxSale: jest.fn(async () => {}),
}));
jest.mock('../src/offline/localApi', () => ({
  localListSyncQueue: jest.fn(async () => []),
  localMarkSyncQueueDone: jest.fn(async () => {}),
  localMarkSyncQueueError: jest.fn(async () => {}),
  localSaveDailyClosing: jest.fn(async () => {}),
  localSaveExpense: jest.fn(async () => {}),
  localSaveReturn: jest.fn(async () => {}),
}));
jest.mock('../src/offline/sqliteApi', () => ({
  hasSqliteBridge: () => true,
  sqliteGetMeta: jest.fn(async (key: string) => (key === 'sync_device_id' ? 'device-1' : null)),
  sqliteSetMeta: jest.fn(async () => {}),
  sqliteGetProduct: jest.fn(async () => null),
  sqliteListProducts: jest.fn(async () => ({ items: [], total: 0 })),
  sqliteStatus: jest.fn(async () => ({
    ok: true,
    localOnlyCount: 0,
    pendingSales: 0,
    pendingQueue: 0,
    syncGuardVersion: 2,
  })),
  sqliteReplaceCatalogBatched: jest.fn(async () => ({ products: 1, categories: 0, brands: 0 })),
  sqliteReplaceCustomers: jest.fn(async () => ({ customers: 0 })),
  sqliteReadShopSettings: jest.fn(async () => null),
  sqliteRetryMissingVariantSales: jest.fn(async () => 0),
  sqliteSaveShopSettings: jest.fn(async () => {}),
  sqliteSaveSale: jest.fn(async () => ({})),
}));

import api from '../src/services/api';
import { createBill, fetchCustomers } from '../src/services/businessService';
import { fetchAllProducts, fetchBrands, fetchCategories } from '../src/services/catalogService';
import { fetchSuppliers } from '../src/services/inventoryService';
import { getShopSettings } from '../src/services/shopSettingsService';
import { localListSyncQueue, localMarkSyncQueueDone } from '../src/offline/localApi';
import { listOutboxSales, removeOutboxSale } from '../src/offline/outbox';
import {
  sqliteGetMeta,
  sqliteReplaceCatalogBatched,
  sqliteSetMeta,
  sqliteStatus,
} from '../src/offline/sqliteApi';
import {
  scheduleAutoSync,
  scheduleProductAutoSync,
  startOutboxSync,
  syncProductsNow,
} from '../src/offline/syncEngine';

describe('automatic product sync when internet is available', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    mockConnListeners.clear();
    mockAuthListeners.clear();
    mockConnState = {
      ...mockConnState,
      online: true,
      manualOffline: false,
      pendingCount: 0,
      syncing: false,
      lastSyncError: '',
      lastSyncAt: null,
    };
    mockAuthState = { accessToken: 'live-jwt-token', savedLogin: { shopCode: 'test' } };
    Object.defineProperty(global, 'navigator', { value: { onLine: true }, configurable: true });
    jest.mocked(sqliteGetMeta).mockImplementation(async (key: string) =>
      key === 'sync_device_id' ? 'device-1' : null,
    );
    jest.mocked(sqliteStatus).mockResolvedValue({
      ok: true,
      localOnlyCount: 0,
      pendingSales: 0,
      pendingQueue: 0,
      syncGuardVersion: 2,
    });
    jest.mocked(fetchAllProducts).mockResolvedValue([
      {
        id: 'server-p',
        name: 'Sugar',
        uom_id: 'u1',
        status: 'active',
        is_weight_based: false,
        allow_decimal_qty: false,
        has_variants: false,
        variants: [{ id: 'server-v', sku: 'SUG', selling_price: 45, cost_price: 38 }],
      } as any,
    ]);
    jest.mocked(fetchCategories).mockResolvedValue([]);
    jest.mocked(fetchBrands).mockResolvedValue([]);
    jest.mocked(fetchCustomers).mockResolvedValue({ items: [] } as any);
    jest.mocked(fetchSuppliers).mockResolvedValue([] as any);
    jest.mocked(getShopSettings).mockResolvedValue(null as any);
    jest.mocked(listOutboxSales).mockResolvedValue([]);
    jest.mocked(localListSyncQueue).mockResolvedValue([]);
    jest.mocked(api.get).mockResolvedValue({ data: { data: [] } });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('pushes pending product queue items without uploading pending sales and pulls latest catalog', async () => {
    const localProduct = {
      id: 'local-p',
      name: 'Sugar',
      uom_id: 'u1',
      variants: [{ id: 'local-v', sku: 'SUG', selling_price: 45, barcode: '2000000000008' }],
    };
    jest.mocked(localListSyncQueue).mockResolvedValue([
      {
        id: 'q-prod',
        entityType: 'product',
        entityId: 'local-p',
        op: 'create',
        createdAt: '2026-01-01T00:00:00Z',
        payload: { localInitialProduct: localProduct, localInitialVariantStock: { 'local-v': 10 } },
      },
      {
        id: 'q-exp',
        entityType: 'expense',
        entityId: 'exp-1',
        op: 'create',
        createdAt: '2026-01-01T00:00:01Z',
        payload: { amount: 50 },
      },
    ]);
    jest.mocked(listOutboxSales).mockResolvedValue([
      {
        clientBillId: 'bill-1',
        createdAt: '2026-01-01T00:00:02Z',
        payload: { items: [{ variantId: 'local-v' }] },
        bill: { id: 'bill-1', bill_number: 'OFF-1' } as any,
        syncAttempts: 0,
      },
    ]);
    jest.mocked(api.post).mockResolvedValue({
      data: {
        data: {
          identityProtocol: 1,
          productId: 'server-p',
          variants: [{ localId: 'local-v', variantId: 'server-v' }],
        },
      },
    });

    const result = await syncProductsNow();

    expect(result).toEqual({
      synced: 1,
      failed: 0,
      pulled: { products: 1, categories: 0, brands: 0, customers: 0 },
    });
    expect(api.post).toHaveBeenCalledWith(
      '/products/sync-catalog',
      expect.objectContaining({ product: expect.objectContaining({ id: 'local-p', name: 'Sugar' }) }),
    );
    expect(localMarkSyncQueueDone).toHaveBeenCalledWith('q-prod');
    expect(localMarkSyncQueueDone).not.toHaveBeenCalledWith('q-exp');
    expect(createBill).not.toHaveBeenCalled();
    expect(fetchCustomers).not.toHaveBeenCalled();
    expect(sqliteReplaceCatalogBatched).toHaveBeenCalled();
    expect(sqliteSetMeta).toHaveBeenCalledWith('last_product_sync_at', expect.any(String));
  });

  it('skips auto-sync when offline, manualOffline, or signed in with local-offline-token', async () => {
    mockConnState.manualOffline = true;
    await expect(syncProductsNow()).resolves.toEqual({ synced: 0, failed: 0 });
    expect(fetchAllProducts).not.toHaveBeenCalled();

    mockConnState.manualOffline = false;
    Object.defineProperty(global, 'navigator', { value: { onLine: false }, configurable: true });
    await expect(syncProductsNow()).resolves.toEqual({ synced: 0, failed: 0 });
    expect(fetchAllProducts).not.toHaveBeenCalled();

    Object.defineProperty(global, 'navigator', { value: { onLine: true }, configurable: true });
    mockAuthState.accessToken = 'local-offline-token';
    await expect(syncProductsNow()).resolves.toEqual({ synced: 0, failed: 0 });
    expect(fetchAllProducts).not.toHaveBeenCalled();
  });

  it('automatically runs product sync when connectivity becomes online and on debounced schedule', async () => {
    const windowListeners: Record<string, Array<() => void>> = {};
    const prevWindow = (global as { window?: unknown }).window;
    (global as { window?: unknown }).window = {
      addEventListener: (ev: string, fn: () => void) => {
        windowListeners[ev] = windowListeners[ev] || [];
        windowListeners[ev].push(fn);
      },
      removeEventListener: (ev: string, fn: () => void) => {
        windowListeners[ev] = (windowListeners[ev] || []).filter((f) => f !== fn);
      },
    };

    try {
      mockConnState.online = false;
      const stop = startOutboxSync();

      // Still offline -> no product pull on startup
      await jest.advanceTimersByTimeAsync(2000);
      expect(fetchAllProducts).not.toHaveBeenCalled();

      // Internet comes back -> window 'online' event triggers syncProductsNow
      Object.defineProperty(global, 'navigator', { value: { onLine: true }, configurable: true });
      windowListeners.online.forEach((fn) => fn());
      await jest.advanceTimersByTimeAsync(600);
      expect(fetchAllProducts).toHaveBeenCalledTimes(1);

      // Debounced product mutation trigger coalesces multiple rapid calls into 1 sync
      scheduleProductAutoSync(800);
      scheduleProductAutoSync(800);
      await jest.advanceTimersByTimeAsync(850);
      expect(fetchAllProducts).toHaveBeenCalledTimes(2);

      stop();
    } finally {
      if (prevWindow === undefined) delete (global as { window?: unknown }).window;
      else (global as { window?: unknown }).window = prevWindow;
    }
  });

  it('auto-syncs pending bills, customers, and other records when online and pulls latest data', async () => {
    jest.mocked(listOutboxSales).mockResolvedValue([
      {
        clientBillId: 'sale-1',
        createdAt: '2026-04-01T10:00:00Z',
        bill: {
          id: 'sale-1',
          bill_number: 'OFF-1',
          device_id: 'device-1',
          subtotal: 45,
          tax_amount: 0,
          discount_amount: 0,
          round_off_amount: 0,
          total_amount: 45,
          items: [{ quantity: 1, unit_price: 45, discount_amount: 0, tax_amount: 0, line_total: 45 }],
        },
        payload: {
          items: [{ variantId: 'custom-1', isCustom: true, name: 'Loose Item', quantity: 1, unitPrice: 45 }],
          payments: [{ mode: 'cash', amount: 45 }],
        },
      } as any,
    ]);
    jest.mocked(localListSyncQueue).mockResolvedValue([
      {
        id: 'q-cust',
        entityType: 'customer',
        entityId: 'local-c1',
        op: 'create',
        createdAt: '2026-04-01T09:58:00Z',
        payload: { name: 'Ramesh', phone: '9999999999' },
      } as any,
      {
        id: 'q-exp',
        entityType: 'expense',
        entityId: 'local-e1',
        op: 'create',
        createdAt: '2026-04-01T09:59:00Z',
        payload: { categoryId: 'exp-cat-1', amount: 25, notes: 'Chai', paymentMode: 'cash' },
      } as any,
    ]);
    jest.mocked(createBill).mockResolvedValue({
      id: 'sale-1',
      bill_number: 'OFF-1',
      device_id: 'device-1',
    } as any);
    jest.mocked(api.post).mockResolvedValue({ data: { ok: true, id: 'srv-rec-1' } });

    scheduleAutoSync(500);
    scheduleAutoSync(500);
    await jest.advanceTimersByTimeAsync(550);

    expect(createBill).toHaveBeenCalledTimes(1);
    expect(removeOutboxSale).toHaveBeenCalledWith('sale-1', 'sale-1', expect.any(Object), expect.any(Object));
    expect(api.post).toHaveBeenCalledWith(
      '/customers',
      expect.objectContaining({ name: 'Ramesh', phone: '9999999999' }),
    );
    expect(api.post).toHaveBeenCalledWith(
      '/expenses',
      expect.objectContaining({ categoryId: 'exp-cat-1', amount: 25, notes: 'Chai', paymentMode: 'cash' }),
    );
    expect(localMarkSyncQueueDone).toHaveBeenCalledWith('q-cust');
    expect(localMarkSyncQueueDone).toHaveBeenCalledWith('q-exp');
    expect(fetchCustomers).toHaveBeenCalled();
    expect(api.get).toHaveBeenCalledWith('/bills', expect.any(Object));
  });

  it('skips scheduled full auto-sync when manualOffline or signed in offline', async () => {
    mockConnState.manualOffline = true;
    scheduleAutoSync(200);
    await jest.advanceTimersByTimeAsync(250);
    expect(createBill).not.toHaveBeenCalled();
    expect(fetchCustomers).not.toHaveBeenCalled();

    mockConnState.manualOffline = false;
    mockAuthState.accessToken = 'local-offline-token';
    scheduleAutoSync(200);
    await jest.advanceTimersByTimeAsync(250);
    expect(createBill).not.toHaveBeenCalled();
    expect(fetchCustomers).not.toHaveBeenCalled();
  });
});
