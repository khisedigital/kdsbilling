import React from 'react';
import { act, create } from 'react-test-renderer';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);

jest.mock('react-native-vector-icons/MaterialCommunityIcons', () => 'Icon');
jest.mock('react-native-paper', () => ({
  Button: 'Button',
  Checkbox: 'Checkbox',
  Portal: ({ children }: { children: React.ReactNode }) => children,
  Text: 'Text',
}));
jest.mock('../src/components/ui/AppDialog', () => {
  const Dialog = ({ children }: { children: React.ReactNode }) => children;
  (Dialog as any).Title = 'DialogTitle';
  (Dialog as any).Content = 'DialogContent';
  (Dialog as any).Actions = 'DialogActions';
  return Dialog;
});
jest.mock('../src/components/ui/AppTextInput', () => 'AppTextInput');
jest.mock('../src/components/ProductSearchField', () => 'ProductSearchField');

const mockPrintGapLabel = jest.fn(async (_label: unknown, _copies: number) => {});
jest.mock('../src/print/gapLabel', () => {
  const actual = jest.requireActual('../src/print/gapLabel');
  return {
    ...actual,
    isDesktopLabelPrintAvailable: jest.fn(() => true),
    isGapLabelPrintAvailable: jest.fn(() => true),
    printGapLabel: (label: unknown, copies: number) => mockPrintGapLabel(label, copies),
  };
});

jest.mock('../src/print/labelPrinterNative', () => ({
  connectNativeLabelPrinter: jest.fn(),
  getNativeLabelPrinterStatus: jest.fn(async () => ({ connected: false })),
  isNativeLabelPrinterAvailable: jest.fn(() => false),
  listNativeLabelPrinters: jest.fn(async () => []),
}));

jest.mock('../src/print/PrintService', () => ({
  listSystemPrinters: jest.fn(async () => []),
}));

jest.mock('../src/services/shopSettingsService', () => {
  const actual = jest.requireActual('../src/services/shopSettingsService');
  return {
    ...actual,
    getShopSettings: jest.fn(async () => ({
      shopName: 'KDS Store',
      shopNameMr: 'केडीएस स्टोअर',
    })),
  };
});

jest.mock('../src/services/catalogService', () => ({
  ensureQuantityBarcodes: jest.fn(),
  fetchProductBarcodeStatus: jest.fn(),
  generateBarcodes: jest.fn(),
}));

jest.mock('../src/store/printerStore', () => ({
  getLabelPrinterSettings: jest.fn(async () => ({
    type: 'system',
    systemPrinterName: 'TSC TE244',
    labelHeightMm: 28,
    labelBatchSize: 0,
  })),
  resolveLabelBatchSize: jest.fn(() => 0),
  saveLabelPrinterSettings: jest.fn(async () => {}),
  suggestLabelBatchSize: jest.fn(() => 0),
}));

jest.mock('../src/offline/localCatalog', () => ({
  shouldUseLocalCatalog: jest.fn(() => false),
}));

import BarcodeLabelScreen from '../src/screens/labels/BarcodeLabelScreen';
import { useLanguageStore } from '../src/i18n/languageStore';
import { buildGapLabelEscPos, buildGapLabelTspl } from '../src/print/labelEscPos';
import { fetchProductBarcodeStatus } from '../src/services/catalogService';
import { billProductName } from '../src/utils/productName';

const { getProductBarcodeStatusLocal } = require('../desktop/db/extra');

describe('Marathi product names on barcode labels', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    useLanguageStore.setState({ ui: 'en', bill: 'en', ready: true });
  });

  it('uses Marathi name for billProductName when billing language is mr', () => {
    useLanguageStore.setState({ bill: 'mr' });
    expect(billProductName('Sugar', 'साखर')).toBe('साखर');
    expect(billProductName('Sugar', '')).toBe('Sugar');
    expect(billProductName('Sugar', null)).toBe('Sugar');

    useLanguageStore.setState({ bill: 'en' });
    expect(billProductName('Sugar', 'साखर')).toBe('Sugar');
  });

  it('returns productNameMr from SQLite getProductBarcodeStatusLocal', () => {
    const mockDb = {
      prepare: (sql: string) => ({
        get: () => {
          if (sql.includes('FROM products')) {
            return {
              name_mr: 'साखर',
              json: JSON.stringify({
                id: 'prod-1',
                name: 'Sugar',
                name_mr: 'साखर',
                uom: { code: 'kg', name: 'Kilogram', type: 'weight' },
                variants: [
                  {
                    id: 'var-1',
                    sku: 'SUGAR-1',
                    selling_price: 45,
                    barcode: '2000000000008',
                  },
                ],
              }),
            };
          }
          return null;
        },
        all: () => [],
      }),
    };

    const status = getProductBarcodeStatusLocal(mockDb, 'prod-1');
    expect(status.productName).toBe('Sugar');
    expect(status.productNameMr).toBe('साखर');
  });

  it('renders Marathi product labels via TSPL BITMAP in regular KdsDevanagari font without bold/dilation smear', () => {
    const fontsUsed: string[] = [];
    const createMockCanvas = () => {
      const ctx: Record<string, any> = {
        fillStyle: '',
        textAlign: 'left',
        textBaseline: 'top',
        imageSmoothingEnabled: false,
        setTransform: () => {},
        fillRect: () => {},
        fillText: () => {},
        measureText: (text: string) => ({
          width: text.length * 10,
          actualBoundingBoxAscent: 18,
          actualBoundingBoxDescent: 6,
        }),
        getImageData: (_x: number, _y: number, width: number, height: number) => ({
          data: new Uint8ClampedArray(width * height * 4),
        }),
        putImageData: () => {},
      };
      let currentFont = '';
      Object.defineProperty(ctx, 'font', {
        get: () => currentFont,
        set: (v: string) => {
          currentFont = v;
          fontsUsed.push(v);
        },
      });
      return { width: 400, height: 80, getContext: () => ctx };
    };
    const prevDoc = (global as { document?: unknown }).document;
    const prevFlag = (globalThis as { __kdsIndicFont?: boolean }).__kdsIndicFont;
    (globalThis as { __kdsIndicFont?: boolean }).__kdsIndicFont = true;
    (global as { document?: unknown }).document = { createElement: createMockCanvas };

    try {
      const bytes = buildGapLabelTspl(
        {
          shopName: 'केडीएस स्टोअर',
          productName: 'साखर',
          detail: '1kg',
          barcode: '2000000000008',
          mrp: '',
          price: '₹45',
        },
        1,
        28,
      );
      const text = String.fromCharCode(...bytes);
      expect(text).toContain('BITMAP ');
      // 400 dots = 50 bytes wide (must not be 800 dots from 2x offscreen canvas) and >= 12 dots top clearance
      const bitmapMatch = text.match(/BITMAP \d+,(\d+),50,\d+,0,/);
      expect(bitmapMatch).not.toBeNull();
      expect(Number(bitmapMatch![1])).toBeGreaterThanOrEqual(12);
      expect(text).toContain('BARCODE ');
      expect(text).not.toContain('????');
      expect(fontsUsed.some((f) => f.startsWith('400 24px KdsDevanagari'))).toBe(true);
      expect(fontsUsed.some((f) => f.startsWith('700 24px KdsDevanagari'))).toBe(false);
    } finally {
      if (prevDoc === undefined) delete (global as { document?: unknown }).document;
      else (global as { document?: unknown }).document = prevDoc;
      if (prevFlag === undefined) delete (globalThis as { __kdsIndicFont?: boolean }).__kdsIndicFont;
      else (globalThis as { __kdsIndicFont?: boolean }).__kdsIndicFont = prevFlag;
    }
  });

  it('renders Marathi product names in ESC/POS at 22px with KdsDevanagari and alphabetic baseline', () => {
    const fontsUsed: string[] = [];
    const baselines: string[] = [];
    const createMockCanvas = () => {
      const ctx: Record<string, any> = {
        fillStyle: '',
        textAlign: 'left',
        imageSmoothingEnabled: false,
        setTransform: () => {},
        fillRect: () => {},
        fillText: () => {},
        drawImage: () => {},
        measureText: (text: string) => ({
          width: text.length * 10,
          actualBoundingBoxAscent: 19,
          actualBoundingBoxDescent: 6,
        }),
        getImageData: (_x: number, _y: number, width: number, height: number) => ({
          data: new Uint8ClampedArray(width * height * 4),
        }),
        putImageData: () => {},
      };
      let currentFont = '';
      Object.defineProperty(ctx, 'font', {
        get: () => currentFont,
        set: (v: string) => {
          currentFont = v;
          fontsUsed.push(v);
        },
      });
      let currentBaseline = 'top';
      Object.defineProperty(ctx, 'textBaseline', {
        get: () => currentBaseline,
        set: (v: string) => {
          currentBaseline = v;
          baselines.push(v);
        },
      });
      return { width: 384, height: 215, getContext: () => ctx };
    };
    const prevDoc = (global as { document?: unknown }).document;
    const prevFlag = (globalThis as { __kdsIndicFont?: boolean }).__kdsIndicFont;
    (globalThis as { __kdsIndicFont?: boolean }).__kdsIndicFont = true;
    (global as { document?: unknown }).document = { createElement: createMockCanvas };

    try {
      const bytes = buildGapLabelEscPos(
        {
          shopName: 'KDS STORE',
          productName: 'साखर',
          detail: '500g',
          barcode: '2000000000008',
          mrp: '',
          price: '₹45',
        },
        1,
        28,
      );
      expect(bytes.slice(0, 7)).toEqual([0x1b, 0x40, 0x1b, 0x61, 0x01, 0x1d, 0x4c]);
      expect(fontsUsed.some((f) => f.startsWith('400 22px KdsDevanagari'))).toBe(true);
      expect(baselines).toContain('alphabetic');
    } finally {
      if (prevDoc === undefined) delete (global as { document?: unknown }).document;
      else (global as { document?: unknown }).document = prevDoc;
      if (prevFlag === undefined) delete (globalThis as { __kdsIndicFont?: boolean }).__kdsIndicFont;
      else (globalThis as { __kdsIndicFont?: boolean }).__kdsIndicFont = prevFlag;
    }
  });

  it('prints Marathi product and shop name on BarcodeLabelScreen when billing language is mr', async () => {
    useLanguageStore.setState({ ui: 'en', bill: 'mr', ready: true });
    jest.mocked(fetchProductBarcodeStatus).mockResolvedValue({
      productId: 'prod-1',
      productName: 'Sugar',
      productNameMr: 'साखर',
      hasVariants: false,
      uom: { code: 'kg', name: 'Kilogram', type: 'weight' },
      variants: [
        {
          variantId: 'var-1',
          sku: 'SUGAR-1',
          size: null,
          color: null,
          mrp: 50,
          sellingPrice: 45,
          costPrice: 38,
          barcode: '2000000000008',
          barcodeType: 'ean13',
          status: 'available',
          quantityBarcodes: [
            { quantity: 0.5, barcode: '2000000000015', barcodeType: 'ean13', status: 'available' },
          ],
        },
      ],
    });

    let renderer: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(<BarcodeLabelScreen />);
    });

    const searchField = renderer!.root.findByType('ProductSearchField' as any);
    await act(async () => {
      await searchField.props.onSelect({
        variantId: 'var-1',
        productId: 'prod-1',
        productName: 'Sugar',
        productNameMr: 'साखर',
        sku: 'SUGAR-1',
        sellingPrice: 45,
        barcodes: ['2000000000008'],
      });
    });

    // Preview should show Marathi product name and Marathi shop name
    const previewJson = JSON.stringify(renderer!.toJSON());
    expect(previewJson).toContain('साखर');
    expect(previewJson).toContain('केडीएस स्टोअर');

    // Select all printable variants and print
    const selectAllText = renderer!.root.findAllByType('Text' as any).find((n) => n.props.children === 'Select all');
    let selectAllTarget = selectAllText?.parent;
    while (selectAllTarget && typeof selectAllTarget.props?.onPress !== 'function') {
      selectAllTarget = selectAllTarget.parent;
    }
    await act(async () => {
      selectAllTarget!.props.onPress();
    });

    const printButton = renderer!.root.findAllByType('Button' as any).find((b) => b.props.icon === 'printer');
    await act(async () => {
      await printButton!.props.onPress();
    });

    expect(mockPrintGapLabel).toHaveBeenCalledTimes(2);
    expect(mockPrintGapLabel).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        shopName: 'केडीएस स्टोअर',
        productName: 'साखर',
        detail: '1kg',
      }),
      1,
    );
    expect(mockPrintGapLabel).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        shopName: 'केडीएस स्टोअर',
        productName: 'साखर',
        detail: '500g',
      }),
      1,
    );

    // Switching billing language back to English updates preview and printed labels to English
    mockPrintGapLabel.mockClear();
    await act(async () => {
      useLanguageStore.getState().setBill('en');
    });
    expect(JSON.stringify(renderer!.toJSON())).toContain('Sugar');
    expect(JSON.stringify(renderer!.toJSON())).toContain('KDS Store');

    const printButtonEn = renderer!.root.findAllByType('Button' as any).find((b) => b.props.icon === 'printer');
    await act(async () => {
      await printButtonEn!.props.onPress();
    });
    expect(mockPrintGapLabel).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        shopName: 'KDS Store',
        productName: 'Sugar',
        detail: '1kg',
      }),
      1,
    );

    await act(async () => renderer!.unmount());
  });
});
