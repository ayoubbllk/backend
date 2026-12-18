import type { Reporting } from '@erp/contracts';

/**
 * Exports CSV pour un tableur réglé en français : séparateur « ; », virgule décimale,
 * BOM UTF-8 (accents et arabe lisibles à l'ouverture), fin de ligne CRLF.
 */
type Cell = string | number | null;

const BOM = String.fromCharCode(0xfeff);
const NUMBER = /^-?\d+(\.\d+)?$/;

function cell(value: Cell): string {
  if (value === null) return '';
  const text = typeof value === 'number' ? String(value) : value;
  if (NUMBER.test(text)) return text.replace('.', ',');
  // Neutralise les formules (injection CSV), puis protège séparateurs, guillemets et retours.
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return /[;"\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

export function toCsv(header: readonly string[], rows: readonly (readonly Cell[])[]): string {
  return `${BOM}${[header, ...rows].map((r) => r.map(cell).join(';')).join('\r\n')}\r\n`;
}

const SALES_DIMENSION: Record<Reporting.SalesReport['groupBy'], string> = {
  day: 'Jour',
  channel: 'Canal',
  branch: 'Agence',
  store: 'Magasin',
  category: 'Catégorie',
  product: 'Produit',
  seller: 'Vendeur',
};

export function salesCsv(r: Reporting.SalesReport): string {
  return toCsv(
    [SALES_DIMENSION[r.groupBy], 'Détail', 'Quantité', 'CA HT (DA)', 'Coût (DA)', 'Marge (DA)', 'Taux de marge (%)', 'Part du CA (%)'],
    r.rows.map((x) => [x.label, x.detail, x.qty, x.revenue, x.cost, x.margin, x.marginRate, x.share]),
  );
}

const STOCK_DIMENSION: Record<Reporting.StockValuation['groupBy'], string> = { location: 'Emplacement', category: 'Catégorie', product: 'Article' };

export function stockCsv(r: Reporting.StockValuation): string {
  return toCsv(
    [STOCK_DIMENSION[r.groupBy], 'Détail', 'Quantité', 'Valeur CMUP (DA)', 'Part (%)'],
    r.rows.map((x) => [x.label, x.detail, x.qty, x.value, x.share]),
  );
}

export function rotationCsv(r: Reporting.RotationReport): string {
  return toCsv(
    ['SKU', 'Article', 'Quantité vendue', 'Coût des ventes (DA)', 'Stock actuel', 'Valeur du stock (DA)', 'Valeur moyenne (DA)', 'Rotation', 'Jours de couverture'],
    r.rows.map((x) => [x.sku, x.name, x.soldQty, x.costOfSales, x.onHand, x.stockValue, x.averageStockValue, x.rotation, x.daysOfCover]),
  );
}

export function routesCsv(r: Reporting.RouteReport): string {
  return toCsv(
    ['Tournée', 'Date', 'Distributeur', 'Arrêts prévus', 'Arrêts faits', 'Ventes et livraisons (DA)', 'Espèces déclarées (DA)', 'Écart (DA)'],
    r.routes.map((x) => [x.number, x.day, x.distributor, x.stopsPlanned, x.stopsDone, x.sales, x.collected, x.cashDifference]),
  );
}
