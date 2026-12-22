import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  useWindowDimensions,
  View,
} from 'react-native';
import { Button, Checkbox, Portal, Text } from 'react-native-paper';
import AppDialog from '../../components/ui/AppDialog';
import AppTextInput from '../../components/ui/AppTextInput';
import Icon from 'react-native-vector-icons/MaterialCommunityIcons';
import ProductSearchField from '../../components/ProductSearchField';
import { encodeBarcode } from '../../print/barcodeEncode';
import {
  calibrateGapLabelPrinter,
  isDesktopLabelPrintAvailable,
  isGapLabelPrintAvailable,
  LABEL_HEIGHT_OPTIONS,
  LABEL_WIDTH_MM,
  normalizeLabelHeightMm,
  printGapLabel,
  type GapLabelContent,
  type LabelHeightMm,
} from '../../print/gapLabel';
import {
  connectNativeLabelPrinter,
  getNativeLabelPrinterStatus,
  isNativeLabelPrinterAvailable,
  listNativeLabelPrinters,
} from '../../print/labelPrinterNative';
import { listSystemPrinters } from '../../print/PrintService';
import {
  ensureQuantityBarcodes,
  fetchProductBarcodeStatus,
  generateBarcodes,
  type ProductBarcodeStatus,
  type SearchProductResult,
  type VariantBarcodeStatus,
  type VariantBarcodeStatusKind,
} from '../../services/catalogService';
import { getShopSettings, shopTextForBill, type ShopSettings } from '../../services/shopSettingsService';
import { subscribeCatalogChanges } from '../../services/catalogCache';
import { shouldUseLocalCatalog } from '../../offline/localCatalog';
import {
  getLabelPrinterSettings,
  resolveLabelBatchSize,
  saveLabelPrinterSettings,
  suggestLabelBatchSize,
  type LabelBatchSize,
  type LabelPrinterSettings,
} from '../../store/printerStore';
import { useBillLanguage, useT } from '../../i18n';
import { colors } from '../../theme/colors';
import { dialogCard, radius, spacing } from '../../theme/layout';
import { billProductName } from '../../utils/productName';
import {
  formatQuantity,
  formatQuantityLabel,
  getQuantityPresets,
  parseQuantityForUom,
  quantityHint,
  type UomInfo,
} from '../../utils/quantity';
import { variantLabel } from '../../utils/variantLabel';

type ListedPrinter = {
  name: string;
  address: string;
  driverName?: string;
  rawFriendly?: boolean;
};

type VariantRow = VariantBarcodeStatus & {
  selected: boolean;
  labelQty: string;
  rowKey: string;
  packQuantity: number | null;
  /** 2+ when this row is an alternate plain barcode for the same variant. */
  altIndex?: number;
};

type LastPrintJob = {
  labels: GapLabelContent[];
  copiesPerLabel: number[];
};

function formatMoney(value?: number | null): string {
  if (value == null || Number.isNaN(Number(value))) return '';
  const n = Number(value);
  return `₹${n.toLocaleString('en-IN', {
    minimumFractionDigits: n % 1 === 0 ? 0 : 2,
    maximumFractionDigits: 2,
  })}`;
}

function statusMeta(status: VariantBarcodeStatusKind): {
  label: string;
  color: string;
  bg: string;
  printable: boolean;
} {
  if (status === 'available') {
    return { label: 'Available', color: colors.secondary, bg: colors.secondaryLight, printable: true };
  }
  if (status === 'duplicate') {
    return { label: 'Duplicate', color: colors.warning, bg: colors.warningLight, printable: false };
  }
  return { label: 'Missing', color: colors.error, bg: colors.errorLight, printable: false };
}

function expandLabelRows(
  data: ProductBarcodeStatus,
  extras: { variantId: string; barcode?: string | null; quantity: number }[] = [],
): Array<VariantBarcodeStatus & { rowKey: string; packQuantity: number | null; altIndex?: number }> {
  const rows: Array<VariantBarcodeStatus & { rowKey: string; packQuantity: number | null; altIndex?: number }> = [];
  for (const variant of data.variants) {
    rows.push({ ...variant, rowKey: variant.variantId, packQuantity: null });
    (variant.alternateBarcodes || []).forEach((alt, index) => {
      const code = String(alt.barcode || '').trim();
      if (!code) return;
      rows.push({
        ...variant,
        rowKey: `${variant.variantId}:alt:${index}:${code}`,
        barcode: alt.barcode,
        barcodeType: alt.barcodeType,
        status: alt.status,
        packQuantity: null,
        altIndex: index + 2,
      });
    });
    if (data.hasVariants) continue;
    const packs = [...(variant.quantityBarcodes || [])];
    for (const extra of extras) {
      if (extra.variantId !== variant.variantId) continue;
      if (packs.some((pack) => sameQty(pack.quantity, extra.quantity))) continue;
      const code = String(extra.barcode || '').trim();
      packs.push({
        quantity: extra.quantity,
        barcode: code || null,
        barcodeType: /^KDSPOZ/i.test(code) ? 'code128' : /^\d{8,18}$/.test(code) ? 'ean13' : code ? 'other' : null,
        status: code ? 'available' : 'missing',
      });
    }
    for (const pack of packs) {
      rows.push({
        ...variant,
        rowKey: `${variant.variantId}:${pack.quantity}`,
        barcode: pack.barcode,
        barcodeType: pack.barcodeType,
        status: pack.status,
        packQuantity: pack.quantity,
      });
    }
  }
  return rows;
}

function packPresets(uom?: UomInfo | null): { label: string; quantity: number }[] {
  const code = (uom?.code || '').toLowerCase();
  const count = uom?.type === 'count' || ['pcs', 'pc', 'piece', 'pieces', 'nos', 'unit'].includes(code);
  if (!count) return getQuantityPresets(uom);
  return [
    { label: '2', quantity: 2 },
    { label: '5', quantity: 5 },
    { label: '10', quantity: 10 },
    { label: '12', quantity: 12 },
  ];
}

function sameQty(a: number | null | undefined, b: number | null | undefined): boolean {
  if (a == null || b == null) return false;
  return Math.abs(a - b) < 0.0001;
}

function packQtyValue(row: VariantRow): number | null {
  const qty = row.packQuantity == null ? null : Number(row.packQuantity);
  return qty != null && !Number.isNaN(qty) && qty > 0 ? qty : null;
}

function isMeasurableLabelUom(uom?: UomInfo | null): boolean {
  if (!uom?.code) return false;
  if (uom.type === 'weight' || uom.type === 'volume') return true;
  const code = uom.code.toLowerCase();
  return code === 'kg' || code === 'g' || code === 'ltr' || code === 'ml';
}

function rowTitle(
  row: VariantRow,
  hasVariants: boolean,
  uom: UomInfo | null | undefined,
  tr: (text: string, vars?: Record<string, string | number>) => string,
): string {
  const packQty = packQtyValue(row);
  if (packQty != null) return formatQuantity(packQty, uom);
  if (row.altIndex) {
    const base = hasVariants
      ? variantLabel(row.size, row.color) || tr('Default')
      : formatQuantity(1, uom);
    return tr('{{base}} · barcode {{index}}', { base, index: row.altIndex });
  }
  if (!hasVariants) return formatQuantity(1, uom);
  return variantLabel(row.size, row.color) || tr('Default');
}

function sameSizeText(size: string | null | undefined, qtyText: string): boolean {
  const left = (size || '').replace(/\s+/g, '').toLowerCase();
  const right = qtyText.replace(/\s+/g, '').toLowerCase();
  if (!left || !right) return false;
  return left === right;
}

/**
 * Weight/qty on the sticker (`500g`, `1kg`). Pack rows always print their qty.
 * Unit/base rows for kg/g/ltr/ml also print `1kg` — that row used to stay blank.
 */
function itemQtyLabel(row: VariantRow, uom?: UomInfo | null): string {
  const packQty = packQtyValue(row);
  if (packQty != null) return formatQuantityLabel(packQty, uom);
  if (!isMeasurableLabelUom(uom)) return '';
  return formatQuantityLabel(1, uom);
}
/** Name (+ color). Size goes on the qty slot when it matches pack weight. */
function labelProductName(
  name: string,
  size?: string | null,
  color?: string | null,
  packQtyText?: string,
): string {
  const sizePart = (size || '').trim();
  const colorPart = (color || '').trim();
  const keepSize = sizePart && !(packQtyText && sameSizeText(sizePart, packQtyText));
  const label = [keepSize ? sizePart : '', colorPart].filter(Boolean).join(' ');
  return label ? `${name.trim()} ${label}` : name.trim();
}
/** 1 kg at ₹70 prints ₹35 on a 500 g label. Unit price is for one full unit. */
function priceForQty(unitPrice: number | null | undefined, row: VariantRow): number | null {
  if (unitPrice == null || Number.isNaN(Number(unitPrice))) return null;
  const factor = packQtyValue(row) ?? 1;
  return Math.round(Number(unitPrice) * factor * 100) / 100;
}

function LabelPreview({
  shopName,
  productName,
  qtyLabel,
  price,
  barcode,
  width,
  height,
}: {
  shopName: string;
  productName: string;
  qtyLabel: string;
  price: string;
  barcode: string;
  width: number;
  height: number;
}) {
  const t = useT();
  let modules = '';
  try {
    modules = barcode ? encodeBarcode(barcode) : '';
  } catch {
    modules = '';
  }

  const runs: { bar: boolean; n: number }[] = [];
  if (modules) {
    const quiet = 8;
    runs.push({ bar: false, n: quiet });
    for (const ch of modules) {
      const bar = ch === '1';
      const last = runs[runs.length - 1];
      if (last && last.bar === bar) last.n += 1;
      else runs.push({ bar, n: 1 });
    }
    runs.push({ bar: false, n: quiet });
  }

  const hasQtyInName = qtyLabel && (productName || '').toLowerCase().includes(qtyLabel.toLowerCase());
  const productWithQty = [productName || t('Product'), !hasQtyInName ? qtyLabel : ''].filter(Boolean).join(' ');
  const right = price;

  return (
    <View style={[styles.previewCard, { width, height }]}>
      <Text style={styles.previewShop} numberOfLines={1}>
        {shopName || t('Shop')}
      </Text>
      <View style={styles.previewRow}>
        <Text style={styles.previewProduct} numberOfLines={1}>
          {productWithQty}
        </Text>
        <Text style={styles.previewRight} numberOfLines={1}>
          {right || '—'}
        </Text>
      </View>
      <View style={styles.previewDivider} />
      {runs.length ? (
        <View style={styles.previewBarcode}>
          {runs.map((run, index) => {
            const total = runs.reduce((sum, item) => sum + item.n, 0) || 1;
            const barW = Math.max(120, width - 20);
            return (
              <View
                key={index}
                style={{
                  width: (barW * run.n) / total,
                  backgroundColor: run.bar ? '#000' : '#FFF',
                }}
              />
            );
          })}
        </View>
      ) : (
        <View style={styles.previewBarcodeEmpty}>
          <Text style={styles.muted}>{t('Barcode')}</Text>
        </View>
      )}
      <Text style={styles.previewDigits} numberOfLines={1}>
        {barcode || '------------'}
      </Text>
    </View>
  );
}

export default function BarcodeLabelScreen() {
  const t = useT();
  const billLanguage = useBillLanguage();
  const useSdk = isNativeLabelPrinterAvailable();
  const useDesktop = isDesktopLabelPrintAvailable();
  const canPrint = isGapLabelPrintAvailable();
  const { width: winW } = useWindowDimensions();
  const isWide = winW >= 960;
  const previewW = isWide
    ? Math.min(320, Math.max(220, Math.floor(winW * 0.28) - 48))
    : Math.min(winW - spacing.lg * 2, 340);

  const [shopSettings, setShopSettings] = useState<ShopSettings | null>(null);
  const shopName = useMemo(
    () => (shopSettings ? shopTextForBill(shopSettings, billLanguage).shopName : '') || 'My Shop',
    [shopSettings, billLanguage],
  );
  const [labelHeightMm, setLabelHeightMm] = useState<LabelHeightMm>(28);
  const [labelBatchSize, setLabelBatchSize] = useState<LabelBatchSize>(0);
  const previewH = previewW * (labelHeightMm / LABEL_WIDTH_MM);
  const [productMeta, setProductMeta] = useState<ProductBarcodeStatus | null>(null);
  const [rows, setRows] = useState<VariantRow[]>([]);
  const rowsRef = useRef<VariantRow[]>([]);
  const barcodeStatusRequest = useRef(0);
  rowsRef.current = rows;
  const extraPacksRef = useRef<{ variantId: string; barcode?: string | null; quantity: number }[]>([]);
  const searchUomRef = useRef<ProductBarcodeStatus['uom']>(null);
  const lastSelectedProductRef = useRef<SearchProductResult | null>(null);
  const [loadingProduct, setLoadingProduct] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [previewRowKey, setPreviewRowKey] = useState<string | null>(null);
  const [packDraft, setPackDraft] = useState('');
  const [addingPack, setAddingPack] = useState(false);
  const [lastJob, setLastJob] = useState<LastPrintJob | null>(null);

  const [printerName, setPrinterName] = useState('Tap to select');
  const [printerAddress, setPrinterAddress] = useState('');
  const [connected, setConnected] = useState(false);
  const [printerOpen, setPrinterOpen] = useState(false);
  const [printers, setPrinters] = useState<ListedPrinter[]>([]);
  const [loadingPrinters, setLoadingPrinters] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [printing, setPrinting] = useState(false);
  const [calibrating, setCalibrating] = useState(false);
  const [status, setStatus] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const applyDesktopLabelPrinter = useCallback((settings: LabelPrinterSettings) => {
    setLabelHeightMm(normalizeLabelHeightMm(settings.labelHeightMm));
    const printerKey =
      settings.type === 'system'
        ? settings.systemPrinterName
        : settings.type === 'bluetooth'
          ? settings.bluetoothAddress
          : settings.networkHost;
    setLabelBatchSize(resolveLabelBatchSize(settings, printerKey));
    if (settings.type === 'network' && settings.networkHost?.trim()) {
      const host = settings.networkHost.trim();
      const port = settings.networkPort || 9100;
      setConnected(true);
      setPrinterName(`${host}:${port}`);
      setPrinterAddress(host);
      return;
    }
    if (settings.type === 'bluetooth' && settings.bluetoothAddress?.trim()) {
      setConnected(true);
      setPrinterName(settings.bluetoothName || settings.bluetoothAddress);
      setPrinterAddress(settings.bluetoothAddress);
      return;
    }
    const name = settings.systemPrinterName?.trim();
    if (name) {
      setConnected(true);
      setPrinterName(name);
      setPrinterAddress(name);
      return;
    }
    setConnected(false);
    setPrinterName('Select label printer');
    setPrinterAddress('');
  }, []);

  const showStatus = useCallback((type: 'ok' | 'err', text: string) => {
    setStatus({ type, text });
  }, []);

  const persistLabelHeight = useCallback(
    async (heightMm: LabelHeightMm) => {
      setLabelHeightMm(heightMm);
      try {
        const current = await getLabelPrinterSettings();
        await saveLabelPrinterSettings({
          ...current,
          labelHeightMm: heightMm,
        });
        showStatus(
          'ok',
          t('Label size set to {{width}}×{{height}} mm. Print one test label to check alignment.', {
            width: LABEL_WIDTH_MM,
            height: heightMm,
          }),
        );
      } catch (err) {
        showStatus('err', err instanceof Error ? t(err.message) : t('Could not save label size.'));
      }
    },
    [showStatus, t],
  );

  const persistLabelBatchSize = useCallback(
    async (batchSize: LabelBatchSize) => {
      setLabelBatchSize(batchSize);
      try {
        const current = await getLabelPrinterSettings();
        const key = (
          current.type === 'system'
            ? current.systemPrinterName
            : current.type === 'bluetooth'
              ? current.bluetoothAddress
              : current.networkHost
        )?.trim();
        const byPrinter = { ...(current.labelBatchByPrinter || {}) };
        if (key) byPrinter[key] = batchSize;
        await saveLabelPrinterSettings({
          ...current,
          labelBatchSize: batchSize,
          labelBatchByPrinter: byPrinter,
        });
        showStatus(
          'ok',
          batchSize === 0
            ? t('Print mode: Continuous (Poshiflow-style — all copies in one job).')
            : t('Print mode: Batched ×2 (waits between every 2 stickers so barcode numbers print).'),
        );
      } catch (err) {
        showStatus('err', err instanceof Error ? t(err.message) : t('Could not save print mode.'));
      }
    },
    [showStatus, t],
  );

  const runCalibrate = useCallback(async () => {
    if (!connected || calibrating || printing) return;
    setCalibrating(true);
    try {
      await calibrateGapLabelPrinter();
      showStatus('ok', t('Gap sensor calibrated. Print a test label to confirm alignment.'));
    } catch (err) {
      showStatus('err', err instanceof Error ? t(err.message) : t('Calibrate failed.'));
    } finally {
      setCalibrating(false);
    }
  }, [calibrating, connected, printing, showStatus, t]);

  const applyBarcodeStatus = useCallback((
    data: ProductBarcodeStatus,
    opts?: { preferSelectAvailable?: boolean; preserveRows?: VariantRow[]; selectPackQty?: number },
  ) => {
    // Default off — user picks which variants to print (Select all is still available).
    const preferSelectAvailable = opts?.preferSelectAvailable === true;
    const expanded = expandLabelRows(data, shouldUseLocalCatalog() ? [] : extraPacksRef.current);
    const previous = new Map((opts?.preserveRows || []).map((row) => [row.rowKey, row]));
    const uom = data.uom || searchUomRef.current || null;
    setProductMeta({ ...data, uom });
    setRows(
      expanded.map((v) => {
        const printable = v.status === 'available' && Boolean(v.barcode);
        const prev = previous.get(v.rowKey);
        const picked = sameQty(v.packQuantity, opts?.selectPackQty);
        return {
          ...v,
          selected: picked
            ? printable
            : prev
              ? printable && prev.selected
              : preferSelectAvailable
                ? printable
                : false,
          labelQty: prev?.labelQty && Number(prev.labelQty) > 0 ? prev.labelQty : '1',
        };
      }),
    );
    setPreviewRowKey((current) => {
      if (opts?.selectPackQty != null) {
        const match = expanded.find((v) => sameQty(v.packQuantity, opts.selectPackQty));
        if (match) return match.rowKey;
      }
      if (current && expanded.some((v) => v.rowKey === current)) return current;
      const firstPrintable = expanded.find((v) => v.status === 'available' && v.barcode);
      return firstPrintable?.rowKey || expanded[0]?.rowKey || null;
    });
  }, []);

  const loadBarcodeStatus = useCallback(
    async (productId: string, preserveSelection = false, selectPackQty?: number) => {
      const request = ++barcodeStatusRequest.current;
      setLoadingProduct(true);
      setStatus(null);
      try {
        const fetched = await fetchProductBarcodeStatus(productId);
        if (request !== barcodeStatusRequest.current) return;
        const lastSelected = lastSelectedProductRef.current;
        const data: ProductBarcodeStatus =
          fetched.productNameMr === undefined && lastSelected?.productId === fetched.productId
            ? { ...fetched, productNameMr: lastSelected.productNameMr ?? null }
            : fetched;
        const preserveRows = preserveSelection ? rowsRef.current : undefined;
        applyBarcodeStatus(data, {
          preferSelectAvailable: false,
          preserveRows,
          selectPackQty,
        });
      } catch (err) {
        if (request !== barcodeStatusRequest.current) return;
        // Robust fallback: if fetch failed, build from the selected search result item
        const lastSelected = lastSelectedProductRef.current;
        if (!shouldUseLocalCatalog() && lastSelected && lastSelected.productId === productId) {
          const plain = (lastSelected.barcodes || []).map((b) => (typeof b === 'string' ? b : String(b))).filter(Boolean);
          const primaryBarcode = plain[0] || null;
          const fallbackData: ProductBarcodeStatus = {
            productId: lastSelected.productId,
            productName: lastSelected.productName,
            productNameMr: lastSelected.productNameMr ?? null,
            hasVariants: false,
            uom: lastSelected.uom || searchUomRef.current || null,
            variants: [
              {
                variantId: lastSelected.variantId,
                sku: lastSelected.sku || '',
                size: lastSelected.size || null,
                color: lastSelected.color || null,
                mrp: lastSelected.mrp != null ? Number(lastSelected.mrp) : null,
                sellingPrice: Number(lastSelected.sellingPrice) || 0,
                costPrice: Number(lastSelected.costPrice) || 0,
                barcode: primaryBarcode,
                barcodeType: primaryBarcode && /^\d{13}$/.test(primaryBarcode) ? 'ean13' : null,
                status: primaryBarcode ? 'available' : 'missing',
                alternateBarcodes: plain.slice(1).map((code) => ({
                  barcode: code,
                  barcodeType: /^\d{13}$/.test(code) ? ('ean13' as const) : null,
                  status: 'available' as VariantBarcodeStatusKind,
                })),
                quantityBarcodes: (lastSelected.quantityBarcodes || []).map((qb) => ({
                  quantity: Number(qb.quantity),
                  barcode: qb.barcode || null,
                  barcodeType: qb.barcode && /^\d{13}$/.test(qb.barcode) ? ('ean13' as const) : null,
                  status: (qb.barcode ? 'available' : 'missing') as VariantBarcodeStatusKind,
                })),
              },
            ],
          };
          applyBarcodeStatus(fallbackData, {
            preferSelectAvailable: false,
            preserveRows: preserveSelection ? rowsRef.current : undefined,
            selectPackQty,
          });
          return;
        }

        setProductMeta(null);
        setRows([]);
        showStatus('err', err instanceof Error ? t(err.message) : t('Could not load barcodes.'));
      } finally {
        if (request === barcodeStatusRequest.current) setLoadingProduct(false);
      }
    },
    [applyBarcodeStatus, showStatus, t],
  );

  useEffect(() => subscribeCatalogChanges(() => {
    if (shouldUseLocalCatalog() && lastSelectedProductRef.current?.productId) {
      void loadBarcodeStatus(lastSelectedProductRef.current.productId, true);
    }
  }), [loadBarcodeStatus]);

  const onSelectProduct = async (item: SearchProductResult) => {
    if (!item.productId) {
      showStatus('err', t('Selected product has no id.'));
      return;
    }
    lastSelectedProductRef.current = item;
    extraPacksRef.current = (item.quantityBarcodes || []).map((pack) => ({
      variantId: item.variantId,
      barcode: pack.barcode,
      quantity: Number(pack.quantity),
    }));
    searchUomRef.current = item.uom || null;
    await loadBarcodeStatus(item.productId);
  };

  const clearProduct = () => {
    barcodeStatusRequest.current += 1;
    setLoadingProduct(false);
    lastSelectedProductRef.current = null;
    setProductMeta(null);
    setRows([]);
    extraPacksRef.current = [];
    searchUomRef.current = null;
    setPreviewRowKey(null);
    setPackDraft('');
  };

  useEffect(() => {
    getShopSettings()
      .then((shop) => {
        setShopSettings(shop);
      })
      .catch(() => {});

    getLabelPrinterSettings()
      .then((settings) => {
        setLabelHeightMm(normalizeLabelHeightMm(settings.labelHeightMm));
        if (useDesktop) applyDesktopLabelPrinter(settings);
        else setLabelBatchSize(resolveLabelBatchSize(settings, settings.bluetoothAddress));
      })
      .catch(() => {});

    if (useSdk) {
      getNativeLabelPrinterStatus()
        .then((s) => {
          setConnected(Boolean(s.connected));
          if (s.connected) {
            setPrinterName(s.name || 'Printer');
            setPrinterAddress(s.address || '');
          }
        })
        .catch(() => {});
    }
  }, [useSdk, useDesktop, applyDesktopLabelPrinter]);

  const printableRows = useMemo(
    () => rows.filter((r) => r.selected && r.status === 'available' && r.barcode),
    [rows],
  );

  const totalLabels = useMemo(
    () =>
      printableRows.reduce((sum, row) => {
        const n = Number(row.labelQty);
        return sum + (Number.isNaN(n) || n <= 0 ? 0 : Math.floor(n));
      }, 0),
    [printableRows],
  );

  const missingCount = useMemo(
    () => rows.filter((r) => r.status === 'missing').length,
    [rows],
  );

  const letterCount = useMemo(
    () => rows.filter((r) => r.barcodeType === 'code128').length,
    [rows],
  );

  const previewRow = useMemo(() => {
    if (!rows.length) return null;
    return rows.find((r) => r.rowKey === previewRowKey) || printableRows[0] || rows[0];
  }, [rows, previewRowKey, printableRows]);

  const previewQty = useMemo(() => {
    if (!previewRow) return '';
    return itemQtyLabel(previewRow, productMeta?.uom);
  }, [productMeta, previewRow]);

  const labelBaseProductName = useMemo(() => {
    if (!productMeta) return '';
    return billProductName(
      productMeta.productName,
      productMeta.productNameMr ?? lastSelectedProductRef.current?.productNameMr,
      billLanguage,
    );
  }, [productMeta, billLanguage]);

  const previewName = useMemo(() => {
    if (!productMeta || !previewRow) return t('Product');
    return labelProductName(
      labelBaseProductName,
      previewRow.size,
      previewRow.color,
      previewQty,
    );
  }, [productMeta, previewRow, previewQty, labelBaseProductName, t]);

  /** Every pack weight chip: presets plus any custom / saved quantity barcodes. */
  const weightChips = useMemo(() => {
    if (!productMeta || productMeta.hasVariants) return [];
    const byQty = new Map<number, { quantity: number; label: string }>();
    for (const preset of packPresets(productMeta.uom)) {
      byQty.set(preset.quantity, { quantity: preset.quantity, label: preset.label });
    }
    for (const row of rows) {
      if (!row.packQuantity || !(row.packQuantity > 0)) continue;
      if ([...byQty.keys()].some((q) => sameQty(q, row.packQuantity))) continue;
      byQty.set(row.packQuantity, {
        quantity: row.packQuantity,
        label: formatQuantityLabel(row.packQuantity, productMeta.uom),
      });
    }
    return [...byQty.values()].sort((a, b) => a.quantity - b.quantity);
  }, [productMeta, rows]);

  /** Selected pack weights that will print (each gets its own sticker weight). */
  const selectedWeightsLabel = useMemo(() => {
    if (!productMeta) return '';
    const labels = printableRows
      .map((row) => itemQtyLabel(row, productMeta.uom))
      .filter(Boolean);
    // Unique, keep first-seen order
    return [...new Set(labels)].join(' · ');
  }, [productMeta, printableRows]);

  const previewSellPrice = useMemo(() => {
    if (!previewRow) return '';
    return formatMoney(priceForQty(previewRow.sellingPrice, previewRow));
  }, [previewRow]);

  const updateRow = (rowKey: string, patch: Partial<VariantRow>) => {
    setRows((prev) => prev.map((row) => (row.rowKey === rowKey ? { ...row, ...patch } : row)));
  };

  const selectAllPrintable = () => {
    setRows((prev) =>
      prev.map((row) => ({
        ...row,
        selected: row.status === 'available' && Boolean(row.barcode),
      })),
    );
  };

  const selectNone = () => {
    setRows((prev) => prev.map((row) => ({ ...row, selected: false })));
  };

  const needsNumberBarcode = (row: VariantRow) => row.status === 'missing' || row.barcodeType === 'code128';

  const onGenerateMissing = async () => {
    if (!productMeta || generating) return;
    const unitIds = [...new Set(
      rows.filter((r) => !r.packQuantity && needsNumberBarcode(r)).map((r) => r.variantId),
    )];
    const packs = rows.filter((r) => r.packQuantity && needsNumberBarcode(r));
    if (!unitIds.length && !packs.length) {
      showStatus('ok', t('Already has number barcodes.'));
      return;
    }
    setGenerating(true);
    setStatus(null);
    try {
      const generated = unitIds.length ? await generateBarcodes(unitIds) : [];
      const packResult = packs.length
        ? await ensureQuantityBarcodes(packs.map((r) => ({ variantId: r.variantId, quantity: r.packQuantity as number })))
        : [];
      const created = generated.filter((r) => r.generated).length + packResult.filter((r) => r.generated).length;
      await loadBarcodeStatus(productMeta.productId, true);
      showStatus(
        'ok',
        created
          ? (created === 1
            ? t('Generated {{count}} number barcode. Print new labels — old letter stickers will not scan.', { count: created })
            : t('Generated {{count}} number barcodes. Print new labels — old letter stickers will not scan.', { count: created }))
          : t('No new barcodes needed'),
      );
    } catch (err) {
      showStatus('err', err instanceof Error ? t(err.message) : t('Could not generate barcodes.'));
    } finally {
      setGenerating(false);
    }
  };

  const addPackQuantity = async (qty: number) => {
    if (!productMeta || productMeta.hasVariants || addingPack || generating) return;
    const variantId = productMeta.variants[0]?.variantId;
    if (!variantId || !(qty > 0)) {
      showStatus('err', t('Enter a quantity greater than 0.'));
      return;
    }
    const existing = rows.find((row) => sameQty(row.packQuantity, qty));
    if (existing) {
      const printable = existing.status === 'available' && Boolean(existing.barcode);
      // Tap again to unselect — keep every other selected weight as-is.
      if (existing.selected) {
        updateRow(existing.rowKey, { selected: false });
        return;
      }
      updateRow(existing.rowKey, { selected: printable });
      setPreviewRowKey(existing.rowKey);
      return;
    }
    setAddingPack(true);
    setStatus(null);
    try {
      const created = await ensureQuantityBarcodes([{ variantId, quantity: qty }]);
      const saved = created[0];
      if (saved?.barcode) {
        extraPacksRef.current = [
          ...extraPacksRef.current.filter((pack) => !(pack.variantId === variantId && sameQty(pack.quantity, Number(saved.quantity)))),
          { variantId, barcode: saved.barcode, quantity: Number(saved.quantity) },
        ];
      }
      setPackDraft('');
      await loadBarcodeStatus(productMeta.productId, true, Number(saved?.quantity ?? qty));
    } catch (err) {
      showStatus('err', err instanceof Error ? t(err.message) : t('Could not add that quantity.'));
    } finally {
      setAddingPack(false);
    }
  };

  const addCustomPack = () => {
    if (!productMeta) return;
    const parsed = parseQuantityForUom(packDraft, productMeta.uom);
    if (parsed == null || !(parsed > 0)) {
      showStatus('err', productMeta.uom ? t(quantityHint(productMeta.uom)) : t('Enter a quantity greater than 0.'));
      return;
    }
    addPackQuantity(parsed);
  };

  const loadPrinters = useCallback(async () => {
    if (!canPrint) {
      showStatus('err', t('Label printing needs the desktop app or Android Microlan printer.'));
      return;
    }
    setLoadingPrinters(true);
    try {
      if (useSdk) {
        setPrinters(await listNativeLabelPrinters());
      } else {
        const listed = await listSystemPrinters();
        setPrinters(
          listed.map((p) => ({
            name: p.displayName || p.name,
            address: p.name,
            driverName: p.driverName,
            rawFriendly: p.rawFriendly,
          })),
        );
      }
    } catch (err) {
      setPrinters([]);
      showStatus('err', err instanceof Error ? t(err.message) : t('Could not list printers.'));
    } finally {
      setLoadingPrinters(false);
    }
  }, [canPrint, useSdk, showStatus, t]);

  const openPrinter = () => {
    if (!canPrint) {
      showStatus('err', t('Label printing needs the desktop app or Android Microlan printer.'));
      return;
    }
    setPrinterOpen(true);
    loadPrinters();
  };

  const selectPrinter = async (printer: ListedPrinter) => {
    if (connecting) return;
    setConnecting(true);
    try {
      if (useSdk) {
        const result = await connectNativeLabelPrinter(printer.address);
        setConnected(Boolean(result.connected));
        setPrinterName(result.name || printer.name);
        setPrinterAddress(result.address || printer.address);
        setPrinterOpen(false);
        showStatus('ok', t('Connected · {{name}}', { name: result.name || printer.name }));
        return;
      }

      const current = await getLabelPrinterSettings();
      const knownRaw = current.labelBatchByPrinter?.[printer.address];
      const batchForPrinter =
        knownRaw === 0 || knownRaw === 2 || Number(knownRaw) === 3
          ? (Number(knownRaw) === 3 ? 2 : (knownRaw as LabelBatchSize))
          : suggestLabelBatchSize(printer.address || printer.name);
      const byPrinter = {
        ...(current.labelBatchByPrinter || {}),
        [printer.address]: batchForPrinter,
      };
      const next: LabelPrinterSettings = {
        ...current,
        type: 'system',
        systemPrinterName: printer.address,
        labelHeightMm,
        labelBatchSize: batchForPrinter,
        labelBatchByPrinter: byPrinter,
      };
      await saveLabelPrinterSettings(next);
      applyDesktopLabelPrinter(next);
      setPrinterOpen(false);
      const modeNote =
        batchForPrinter === 2
          ? t('Print mode set to Batched ×2.')
          : t('Print mode set to Continuous (Poshiflow-style).');
      if (printer.rawFriendly === false) {
        showStatus(
          'err',
          t('Selected “{{name}}”. {{mode}} Driver may break labels — prefer Generic / Text Only.', {
            name: printer.name,
            mode: modeNote,
          }),
        );
      } else {
        showStatus('ok', t('Label printer · {{name}}. {{mode}}', { name: printer.name, mode: modeNote }));
      }
    } catch (err) {
      setConnected(false);
      showStatus('err', err instanceof Error ? t(err.message) : t('Connect failed.'));
    } finally {
      setConnecting(false);
    }
  };

  const buildLabelContent = (row: VariantRow): GapLabelContent => {
    if (!productMeta) throw new Error(t('Select a product first.'));
    const barcode = (row.barcode || '').trim();
    if (!barcode) throw new Error(t('Barcode missing for {{name}}', { name: variantLabel(row.size, row.color) || row.sku }));
    const sell = priceForQty(row.sellingPrice, row);
    const detail = itemQtyLabel(row, productMeta.uom);
    return {
      shopName,
      productName: labelProductName(labelBaseProductName, row.size, row.color, detail),
      detail,
      barcode,
      mrp: '',
      // Selling price for this pack qty — prints after quantity on the label.
      price: sell != null && sell > 0 ? formatMoney(sell) : '',
    };
  };

  const runPrintJob = async (job: LastPrintJob) => {
    for (let i = 0; i < job.labels.length; i += 1) {
      const copies = job.copiesPerLabel[i] || 1;
      await printGapLabel(job.labels[i], copies);
    }
  };

  const onPrint = async () => {
    if (printing || connecting || generating) return;
    if (!productMeta) {
      showStatus('err', t('Select a product first.'));
      return;
    }
    if (!printableRows.length) {
      showStatus('err', t('Select at least one variant with an available barcode.'));
      return;
    }
    if (totalLabels <= 0) {
      showStatus('err', t('Set label quantity (1–99) for selected variants.'));
      return;
    }
    if (!canPrint) {
      showStatus(
        'err',
        useDesktop
          ? t('Open the KDSPOZ desktop app to print labels.')
          : t('Needs Android app with Microlan SDK.'),
      );
      return;
    }
    if (!connected) {
      showStatus(
        'err',
        useDesktop ? t('Select your USB label printer first.') : t('Connect a printer first.'),
      );
      return;
    }

    const blocked = rows.filter((r) => r.selected && r.status !== 'available');
    if (blocked.length) {
      showStatus('err', t('Resolve missing/duplicate barcodes before printing selected variants.'));
      return;
    }
    const letterSelected = printableRows.filter((r) => r.barcodeType === 'code128');
    if (letterSelected.length) {
      showStatus('err', t('Selected labels use letter barcodes. Generate number barcodes first so the scanner can read them.'));
      return;
    }

    setPrinting(true);
    setStatus(null);
    try {
      const labels: GapLabelContent[] = [];
      const copiesPerLabel: number[] = [];
      for (const row of printableRows) {
        const copies = Math.floor(Number(row.labelQty));
        if (!(copies > 0) || copies > 99) {
          throw new Error(t('Invalid label qty for {{name}}', { name: variantLabel(row.size, row.color) || row.sku }));
        }
        labels.push(buildLabelContent(row));
        copiesPerLabel.push(copies);
      }
      const job = { labels, copiesPerLabel };
      await runPrintJob(job);
      setLastJob(job);
      showStatus(
        'ok',
        totalLabels === 1
          ? t('Printed {{count}} label · inventory unchanged', { count: totalLabels })
          : t('Printed {{count}} labels · inventory unchanged', { count: totalLabels }),
      );
    } catch (err) {
      showStatus('err', err instanceof Error ? t(err.message) : t('Print failed.'));
    } finally {
      setPrinting(false);
    }
  };

  const onReprint = async () => {
    if (!lastJob || printing) return;
    if (!connected) {
      showStatus('err', t('Connect / select a label printer first.'));
      return;
    }
    setPrinting(true);
    setStatus(null);
    try {
      await runPrintJob(lastJob);
      const total = lastJob.copiesPerLabel.reduce((a, b) => a + b, 0);
      showStatus(
        'ok',
        total === 1
          ? t('Reprinted {{count}} label', { count: total })
          : t('Reprinted {{count}} labels', { count: total }),
      );
    } catch (err) {
      showStatus('err', err instanceof Error ? t(err.message) : t('Reprint failed.'));
    } finally {
      setPrinting(false);
    }
  };

  const printLabel =
    printing
      ? t('Printing…')
      : !productMeta
        ? t('Select product')
        : !connected
          ? useDesktop
            ? t('Select USB printer')
            : t('Connect printer')
          : totalLabels > 0
            ? (totalLabels === 1
              ? t('Print · {{count}} label', { count: totalLabels })
              : t('Print · {{count}} labels', { count: totalLabels }))
            : productMeta.hasVariants
              ? t('Select variants')
              : t('Select a quantity');

  const selectedLabel = productMeta
    ? (productMeta.hasVariants
      ? t('{{name}} · {{count}} variants', { name: productMeta.productName, count: rows.length })
      : productMeta.productName)
    : undefined;

  const settingsColumn = (
    <>
      <View style={[styles.previewBlock, isWide && styles.previewBlockWide]}>
        <LabelPreview
          shopName={shopName}
          productName={previewName}
          qtyLabel={previewQty}
          price={previewSellPrice}
          barcode={previewRow?.barcode || ''}
          width={previewW}
          height={previewH}
        />
        <Text style={styles.previewCaption}>
          {t('{{width}}×{{height}} mm · preview only (no barcode is auto-generated)', {
            width: LABEL_WIDTH_MM,
            height: labelHeightMm,
          })}
        </Text>
      </View>

      <View style={styles.block}>
        <Text style={styles.columnHeading}>{t('Label settings')}</Text>
        <Text style={styles.blockTitle}>{t('Label size')}</Text>
        <Text style={styles.muted}>
          {t('Must match the roll (measure one sticker). Wrong size cuts labels after a few prints and can hide the barcode number.')}
        </Text>
        <View style={styles.sizeRow}>
          {LABEL_HEIGHT_OPTIONS.map((heightMm) => {
            const active = labelHeightMm === heightMm;
            return (
              <Pressable
                key={heightMm}
                onPress={() => persistLabelHeight(heightMm)}
                style={[styles.sizeChip, active && styles.sizeChipOn]}>
                <Text style={[styles.sizeChipText, active && styles.sizeChipTextOn]}>
                  {t('{{width}}×{{height}} mm', { width: LABEL_WIDTH_MM, height: heightMm })}
                </Text>
              </Pressable>
            );
          })}
        </View>
        <Text style={[styles.blockTitle, { marginTop: spacing.md }]}>{t('Print mode')}</Text>
        <Text style={styles.muted}>
          {t('Poshiflow → Continuous. Seznik → Batched ×2 (saved per printer). Two stickers per burst keeps the barcode number on every label.')}
          </Text>
          <View style={styles.sizeRow}>
            {(
              [
                { value: 0 as LabelBatchSize, label: 'Continuous' },
                { value: 2 as LabelBatchSize, label: 'Batched ×2' },
              ] as const
            ).map((opt) => {
            const active = labelBatchSize === opt.value;
            return (
              <Pressable
                key={opt.label}
                onPress={() => persistLabelBatchSize(opt.value)}
                style={[styles.sizeChip, active && styles.sizeChipOn]}>
                <Text style={[styles.sizeChipText, active && styles.sizeChipTextOn]}>
                  {t(opt.label)}
                </Text>
              </Pressable>
            );
          })}
        </View>
        <Button
          mode="outlined"
          icon="target"
          onPress={runCalibrate}
          loading={calibrating}
          disabled={!connected || calibrating || printing}
          style={styles.calibrateBtn}>
          {calibrating ? t('Calibrating…') : t('Calibrate gap (fix cut/drift)')}
        </Button>
      </View>

      <Pressable
        onPress={openPrinter}
        disabled={printing || connecting}
        style={[
          styles.printerCard,
          connected && styles.printerCardOn,
          (printing || connecting) && styles.dim,
        ]}>
        <View style={styles.printerIconWrap}>
          <Icon
            name={connected ? 'printer-check' : useDesktop ? 'usb' : 'bluetooth'}
            size={22}
            color={connected ? colors.success : colors.primary}
          />
        </View>
        <View style={styles.flex}>
          <Text style={styles.printerTitle}>
            {connected ? t('Label printer ready') : t('Label printer')}
          </Text>
          <Text style={styles.printerName} numberOfLines={1}>
            {printerName === 'Tap to select' || printerName === 'Select label printer' || printerName === 'Printer'
              ? t(printerName)
              : printerName}
          </Text>
        </View>
        {connecting ? (
          <ActivityIndicator color={colors.primary} />
        ) : (
          <Icon name="chevron-right" size={20} color={colors.textMuted} />
        )}
      </Pressable>

      {lastJob ? (
        <Button
          mode="text"
          icon="printer-outline"
          onPress={onReprint}
          disabled={printing || connecting}
          style={styles.reprintBtn}>
          {t('Reprint last labels')}
        </Button>
      ) : null}
    </>
  );

  const productColumn = (
    <>
      <View style={styles.block}>
        <Text style={styles.columnHeading}>{t('Product selection')}</Text>
        {!selectedLabel ? (
          <Text style={styles.productIntro}>
            {t('Search name, SKU or barcode — then tap a result.')}
          </Text>
        ) : null}
        <ProductSearchField
          groupByProduct
          showPriceAndBarcode
          minChars={1}
          label="Type name, SKU or barcode…"
          onSelect={onSelectProduct}
          selectedLabel={selectedLabel}
          onClear={clearProduct}
        />
        {productMeta ? (
          <Text style={styles.metaLine}>
            {productMeta.hasVariants
              ? (rows.length === 1
                ? t('{{count}} active variant · each needs its own barcode', { count: rows.length })
                : t('{{count}} active variants · each needs its own barcode', { count: rows.length }))
              : t('Next: pick pack weights below, then print stickers.')}
          </Text>
        ) : null}
        {loadingProduct ? (
          <View style={styles.loadingRow}>
            <ActivityIndicator color={colors.primary} />
            <Text style={styles.muted}>{t('Loading barcodes…')}</Text>
          </View>
        ) : null}
      </View>

      {rows.length ? (
        <View style={styles.block}>
          <View style={styles.tableHeader}>
            <Text style={styles.blockTitle}>{productMeta?.hasVariants ? t('Variants') : t('Quantity')}</Text>
            <View style={styles.headerActions}>
              <Pressable onPress={selectAllPrintable} disabled={printing || generating}>
                <Text style={styles.link}>{t('Select all')}</Text>
              </Pressable>
              <Text style={styles.dot}>·</Text>
              <Pressable onPress={selectNone} disabled={printing || generating}>
                <Text style={styles.link}>{t('Select none')}</Text>
              </Pressable>
            </View>
          </View>

          {missingCount > 0 || letterCount > 0 ? (
            <Button
              mode="outlined"
              icon="barcode"
              onPress={onGenerateMissing}
              loading={generating}
              disabled={generating || printing}
              style={styles.generateBtn}>
              {letterCount > 0 && missingCount === 0
                ? t('Convert to number barcodes ({{count}})', { count: letterCount })
                : t('Generate number barcodes ({{count}})', { count: missingCount + letterCount })}
            </Button>
          ) : null}

          {productMeta && !productMeta.hasVariants ? (
            <View style={styles.packBlock}>
              <Text style={styles.tableHint}>
                {t('Tap each weight to include it. Selected weights each print on their own label. Labels is how many stickers.')}
              </Text>
              <View style={styles.sizeRow}>
                {weightChips.map((chip) => {
                  const existing = rows.find((row) => sameQty(row.packQuantity, chip.quantity));
                  const on = Boolean(existing?.selected);
                  return (
                    <Pressable
                      key={chip.label}
                      onPress={() => addPackQuantity(chip.quantity)}
                      disabled={addingPack || printing || generating}
                      style={[styles.sizeChip, on && styles.sizeChipOn]}>
                      <Text style={[styles.sizeChipText, on && styles.sizeChipTextOn]}>{t(chip.label)}</Text>
                    </Pressable>
                  );
                })}
              </View>
              {selectedWeightsLabel ? (
                <Text style={styles.selectedWeights}>
                  {t('Print weights: {{weights}}', { weights: selectedWeightsLabel })}
                </Text>
              ) : (
                <Text style={styles.selectedWeightsMuted}>{t('No pack weight selected yet')}</Text>
              )}
              <View style={styles.packAddRow}>
                <AppTextInput
                  value={packDraft}
                  onChangeText={setPackDraft}
                  placeholder={productMeta.uom ? t(quantityHint(productMeta.uom)) : t('Quantity')}
                  mode="outlined"
                  dense
                  disabled={addingPack || printing || generating}
                  style={styles.packInput}
                  onSubmitEditing={addCustomPack}
                />
                <Button
                  mode="contained"
                  onPress={addCustomPack}
                  loading={addingPack}
                  disabled={addingPack || printing || generating}>
                  {t('Add qty')}
                </Button>
              </View>
            </View>
          ) : (
            <Text style={styles.tableHint}>
              {t('Labels print only for selected variants with Available barcodes. Printing never changes stock or prices.')}
            </Text>
          )}

          <View style={[styles.variantGrid, isWide && styles.variantGridWide]}>
            {rows.map((row) => {
              const meta = statusMeta(row.status);
              const name = productMeta
                ? rowTitle(row, productMeta.hasVariants, productMeta.uom, t)
                : t('Default');
              const disabledSelect = !meta.printable;
              return (
                <View
                  key={row.rowKey}
                  style={[
                    styles.variantCard,
                    isWide && styles.variantCardHalf,
                    previewRowKey === row.rowKey && styles.variantCardActive,
                  ]}>
                  <Pressable onPress={() => setPreviewRowKey(row.rowKey)} style={styles.variantTop}>
                    <Checkbox
                      status={row.selected ? 'checked' : 'unchecked'}
                      disabled={disabledSelect || printing || generating}
                      onPress={() => {
                        if (disabledSelect) return;
                        updateRow(row.rowKey, { selected: !row.selected });
                        setPreviewRowKey(row.rowKey);
                      }}
                    />
                    <View style={styles.flex}>
                      <Text style={styles.variantName} numberOfLines={2}>{name}</Text>
                      <Text style={styles.variantSku} numberOfLines={1}>SKU {row.sku}</Text>
                      <Text style={styles.variantPrice} numberOfLines={1}>
                        {t('Sell')} {formatMoney(priceForQty(row.sellingPrice, row))}
                        {row.mrp != null && row.mrp > 0 ? ` · ${t('MRP')} ${formatMoney(priceForQty(row.mrp, row))}` : ''}
                      </Text>
                      <Text style={styles.variantBarcode} numberOfLines={1}>
                        {row.barcode || t('No barcode')}
                        {row.barcodeType ? ` · ${row.barcodeType.toUpperCase()}` : ''}
                      </Text>
                    </View>
                    <View style={[styles.statusPill, { backgroundColor: meta.bg }]}>
                      <Text style={[styles.statusText, { color: meta.color }]}>{t(meta.label)}</Text>
                    </View>
                  </Pressable>
                  <View style={[styles.qtyRow, isWide && styles.qtyRowCompact]}>
                    <Text style={styles.qtyLabel}>{t('Labels')}</Text>
                    <AppTextInput
                      value={row.labelQty}
                      onChangeText={(v) => updateRow(row.rowKey, { labelQty: v })}
                      onFocus={() => setPreviewRowKey(row.rowKey)}
                      keyboardType="number-pad"
                      mode="outlined"
                      dense
                      disabled={disabledSelect || printing || generating}
                      style={styles.qtyInput}
                    />
                  </View>
                  {row.status === 'missing' ? (
                    <Text style={[styles.warnLine, isWide && styles.warnLineCompact]}>
                      {t('Generate a number barcode before printing this row.')}
                    </Text>
                  ) : null}
                  {row.barcodeType === 'code128' ? (
                    <Text style={[styles.warnLine, isWide && styles.warnLineCompact]}>
                      {t('Letter barcode — convert to number barcode.')}
                    </Text>
                  ) : null}
                  {row.status === 'duplicate' ? (
                    <Text style={[styles.warnLine, isWide && styles.warnLineCompact]}>
                      {t('Duplicate barcode — fix before printing.')}
                    </Text>
                  ) : null}
                </View>
              );
            })}
          </View>

          <View style={styles.totalRow}>
            <View style={styles.flex}>
              <Text style={styles.totalLabel}>{t('Total labels')}</Text>
              {selectedWeightsLabel ? (
                <Text style={styles.totalWeights} numberOfLines={2}>
                  {selectedWeightsLabel}
                </Text>
              ) : null}
            </View>
            <Text style={styles.totalValue}>{totalLabels}</Text>
          </View>
        </View>
      ) : null}
    </>
  );

  return (
    <KeyboardAvoidingView
      style={styles.screen}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <ScrollView
        contentContainerStyle={[styles.content, isWide && styles.contentWide]}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}>
        {status ? (
          <Pressable
            onPress={() => setStatus(null)}
            style={[styles.banner, status.type === 'ok' ? styles.bannerOk : styles.bannerErr]}>
            <Text style={styles.bannerText}>{status.text}</Text>
            <Icon name="close" size={16} color={colors.textMuted} />
          </Pressable>
        ) : null}

        {isWide ? (
          <View style={styles.splitRow}>
            <View style={styles.settingsCol}>{settingsColumn}</View>
            <View style={styles.productCol}>{productColumn}</View>
          </View>
        ) : (
          <>
            {settingsColumn}
            {productColumn}
          </>
        )}

        <View style={{ height: 110 }} />
      </ScrollView>

      <View style={styles.footer}>
        <Button
          mode="contained"
          onPress={onPrint}
          loading={printing}
          disabled={printing || connecting || generating || !connected || !totalLabels}
          style={styles.printBtn}
          contentStyle={styles.printBtnContent}
          labelStyle={styles.printBtnLabel}
          icon="printer">
          {printLabel}
        </Button>
      </View>

      <Portal>
        <AppDialog
          visible={printerOpen}
          onDismiss={() => !connecting && setPrinterOpen(false)}
          style={styles.dialog}>
          <AppDialog.Title>{t('Label printer')}</AppDialog.Title>
          <AppDialog.Content>
            <Text style={styles.muted}>
              {useDesktop
                ? t('Choose the sticker / gap-label printer only. Billing uses a separate printer under Billing Printer. On Windows, the queue must use driver “Generic / Text Only” (not the DeTong/Xprinter graphics driver) or labels cut wrong / print blank.')
                : t('Paired Bluetooth label printers (separate from the billing printer).')}
            </Text>
            {loadingPrinters || connecting ? (
              <View style={styles.loadingRow}>
                <ActivityIndicator color={colors.primary} />
                <Text style={styles.muted}>
                  {connecting ? t('Connecting…') : t('Loading…')}
                </Text>
              </View>
            ) : null}
            <ScrollView style={styles.printerList} keyboardShouldPersistTaps="handled">
              {printers.map((printer) => {
                const active = printerAddress === printer.address;
                return (
                  <Pressable
                    key={printer.address}
                    onPress={() => selectPrinter(printer)}
                    disabled={connecting}
                    style={[styles.printerRow, active && styles.printerRowOn]}>
                    <Icon
                      name={active ? 'check-circle' : 'circle-outline'}
                      size={20}
                      color={active ? colors.success : colors.textMuted}
                    />
                    <View style={styles.flex}>
                      <Text style={styles.rowName}>{printer.name}</Text>
                      <Text style={styles.rowAddr}>{printer.address}</Text>
                      {useDesktop && printer.rawFriendly === false ? (
                        <Text style={styles.warnLine}>
                          {t('Not Generic/Text — reinstall with “Generic / Text Only” for reliable labels.')}
                        </Text>
                      ) : null}
                    </View>
                  </Pressable>
                );
              })}
              {!loadingPrinters && !printers.length ? (
                <Text style={styles.muted}>
                  {useDesktop
                    ? t('No printers found. On Windows: add the USB label printer with driver Generic / Text Only, then Refresh.')
                    : t('No printers found. Pair the label printer in Bluetooth settings.')}
                </Text>
              ) : null}
            </ScrollView>
            <Button
              mode="outlined"
              icon="refresh"
              onPress={loadPrinters}
              loading={loadingPrinters}
              disabled={connecting}
              style={styles.refresh}>
              {t('Refresh')}
            </Button>
          </AppDialog.Content>
          <AppDialog.Actions>
            <Button disabled={connecting} onPress={() => setPrinterOpen(false)}>
              {t('Close')}
            </Button>
          </AppDialog.Actions>
        </AppDialog>
      </Portal>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.background },
  content: { padding: spacing.lg },
  contentWide: { paddingHorizontal: spacing.xl, maxWidth: 1400, width: '100%', alignSelf: 'center' },
  splitRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: spacing.lg,
  },
  settingsCol: {
    width: '36%',
    maxWidth: 420,
    flexShrink: 0,
  },
  productCol: {
    flex: 1,
    minWidth: 0,
  },
  columnHeading: {
    fontSize: 15,
    fontWeight: '800',
    color: colors.text,
    marginBottom: spacing.sm,
    letterSpacing: 0.2,
  },
  flex: { flex: 1, minWidth: 0 },
  muted: { fontSize: 13, fontWeight: '400', color: colors.textMuted },
  dim: { opacity: 0.55 },
  link: { fontSize: 13, fontWeight: '700', color: colors.primary },
  dot: { color: colors.textMuted, marginHorizontal: 4 },

  banner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderRadius: radius.md,
    paddingHorizontal: spacing.md,
    paddingVertical: 10,
    marginBottom: spacing.md,
  },
  bannerOk: { backgroundColor: colors.successLight },
  bannerErr: { backgroundColor: colors.errorLight },
  bannerText: { flex: 1, fontSize: 13, fontWeight: '400', color: colors.text },

  previewBlock: { alignItems: 'center', marginBottom: spacing.lg },
  previewBlockWide: {
    alignItems: 'center',
    backgroundColor: colors.surface,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.border,
    padding: spacing.md,
    marginBottom: spacing.md,
  },
  sizeRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
    marginTop: spacing.sm,
  },
  sizeChip: {
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.md,
    paddingHorizontal: spacing.md,
    paddingVertical: 10,
    backgroundColor: colors.surface,
  },
  sizeChipOn: {
    borderColor: colors.primary,
    backgroundColor: colors.primaryLight,
  },
  sizeChipText: { fontSize: 14, fontWeight: '600', color: colors.text },
  sizeChipTextOn: { color: colors.primary },
  calibrateBtn: { marginTop: spacing.md, borderRadius: radius.md },
  previewCard: {
    backgroundColor: '#fff',
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 6,
    paddingHorizontal: 14,
    paddingTop: 10,
    paddingBottom: 4,
  },
  previewShop: {
    fontSize: 14,
    fontWeight: '600',
    color: '#111',
    textAlign: 'center',
    marginBottom: 4,
  },
  previewRow: {
    flexDirection: 'row',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: 6,
    marginBottom: 2,
  },
  previewProduct: { flex: 1, fontSize: 16, fontWeight: '500', color: '#111' },
  previewRight: { fontSize: 16, fontWeight: '500', color: '#111', textAlign: 'right' },
  previewDivider: { height: 1, backgroundColor: '#000', marginBottom: 4 },
  previewBarcode: {
    flexDirection: 'row',
    flex: 1,
    minHeight: 40,
    width: '100%',
    backgroundColor: '#fff',
    justifyContent: 'center',
    alignItems: 'center',
  },
  previewBarcodeEmpty: {
    flex: 1,
    minHeight: 40,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.surfaceVariant,
    borderRadius: 3,
  },
  previewDigits: {
    fontSize: 15,
    fontWeight: '500',
    fontFamily: 'monospace',
    color: '#111',
    textAlign: 'center',
    marginTop: 4,
    letterSpacing: 1,
  },
  previewCaption: {
    marginTop: 8,
    fontSize: 12,
    fontWeight: '400',
    color: colors.textMuted,
    textAlign: 'center',
  },

  block: {
    backgroundColor: colors.surface,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.border,
    padding: spacing.md,
    marginBottom: spacing.md,
  },
  blockTitle: {
    fontSize: 13,
    fontWeight: '400',
    color: colors.textSecondary,
    marginBottom: spacing.sm,
    letterSpacing: 0.2,
  },
  metaLine: { fontSize: 12, fontWeight: '500', color: colors.textMuted, lineHeight: 18, marginTop: spacing.sm },
  productIntro: {
    fontSize: 12,
    color: colors.textSecondary,
    lineHeight: 17,
    marginBottom: spacing.sm,
  },
  loadingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    marginTop: spacing.sm,
  },

  tableHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: spacing.sm,
  },
  headerActions: { flexDirection: 'row', alignItems: 'center' },
  generateBtn: { marginBottom: spacing.sm, borderRadius: radius.md },
  tableHint: { fontSize: 12, color: colors.textMuted, marginBottom: spacing.md, lineHeight: 17 },

  variantGrid: {
    flexDirection: 'column',
  },
  variantGridWide: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  variantCard: {
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.md,
    padding: spacing.sm,
    marginBottom: spacing.sm,
    backgroundColor: colors.surface,
  },
  variantCardHalf: {
    width: '48.5%',
    flexGrow: 1,
    flexBasis: '47%',
    maxWidth: '49%',
    marginBottom: 0,
  },
  variantCardActive: { borderColor: colors.primary, backgroundColor: colors.primaryLight },
  variantTop: { flexDirection: 'row', alignItems: 'flex-start', gap: 2 },
  variantName: { fontSize: 14, fontWeight: '700', color: colors.text },
  variantSku: { fontSize: 11, color: colors.textMuted, marginTop: 2 },
  variantPrice: { fontSize: 11, color: colors.textSecondary, marginTop: 3, fontWeight: '600' },
  variantBarcode: { fontSize: 10, color: colors.secondary, marginTop: 2, fontWeight: '600' },
  statusPill: {
    borderRadius: radius.sm,
    paddingHorizontal: 6,
    paddingVertical: 3,
    alignSelf: 'flex-start',
  },
  statusText: { fontSize: 10, fontWeight: '700' },
  qtyRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: spacing.sm,
    marginTop: spacing.sm,
    paddingLeft: 40,
  },
  qtyRowCompact: {
    paddingLeft: 8,
    marginTop: 6,
  },
  warnLineCompact: {
    marginLeft: 8,
    marginTop: 4,
  },
  packBlock: { marginBottom: spacing.sm },
  packAddRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    marginTop: spacing.sm,
  },
  packInput: { flex: 1, backgroundColor: colors.surface },
  selectedWeights: {
    marginTop: spacing.sm,
    fontSize: 13,
    fontWeight: '700',
    color: colors.primary,
  },
  selectedWeightsMuted: {
    marginTop: spacing.sm,
    fontSize: 12,
    fontWeight: '600',
    color: colors.textMuted,
  },
  qtyLabel: { fontSize: 12, color: colors.textMuted, fontWeight: '600' },
  qtyInput: { width: 88, backgroundColor: colors.surface },
  warnLine: { marginTop: 6, marginLeft: 40, fontSize: 11, color: colors.error, fontWeight: '600' },

  totalRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginTop: spacing.sm,
    paddingTop: spacing.sm,
    borderTopWidth: 1,
    borderTopColor: colors.border,
  },
  totalLabel: { fontSize: 13, fontWeight: '600', color: colors.textSecondary },
  totalWeights: { marginTop: 2, fontSize: 12, fontWeight: '700', color: colors.primary },
  totalValue: { fontSize: 20, fontWeight: '800', color: colors.primary },

  printerCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    backgroundColor: colors.surface,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.border,
    padding: spacing.md,
  },
  printerCardOn: {
    borderColor: colors.success,
    backgroundColor: colors.successLight,
  },
  printerIconWrap: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: colors.surface,
    alignItems: 'center',
    justifyContent: 'center',
  },
  printerTitle: { fontSize: 12, fontWeight: '400', color: colors.textMuted },
  printerName: { fontSize: 15, fontWeight: '400', color: colors.text, marginTop: 1 },
  reprintBtn: { marginTop: spacing.sm },

  footer: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.sm,
    paddingBottom: Platform.OS === 'ios' ? spacing.lg : spacing.md,
    backgroundColor: colors.surface,
    borderTopWidth: 1,
    borderTopColor: colors.border,
  },
  printBtn: { borderRadius: radius.md },
  printBtnContent: { paddingVertical: 8 },
  printBtnLabel: { fontSize: 15, fontWeight: '400' },

  dialog: { ...dialogCard },
  printerList: { maxHeight: 260, marginTop: spacing.sm },
  printerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingVertical: 10,
    paddingHorizontal: spacing.sm,
    borderRadius: radius.sm,
  },
  printerRowOn: { backgroundColor: colors.successLight },
  rowName: { fontSize: 14, fontWeight: '400', color: colors.text },
  rowAddr: { fontSize: 12, fontWeight: '400', color: colors.textMuted, marginTop: 1 },
  refresh: { marginTop: spacing.sm, borderRadius: radius.md },
});
