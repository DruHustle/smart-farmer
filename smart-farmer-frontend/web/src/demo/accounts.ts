import {farmDate} from '../lib/time.ts';
import {ids, sampleId, timezone, type Sample} from './sample.ts';
import {tx, type SampleText} from './text.ts';

/**
 * Four sample invoices and the books that follow from them. They are read only: posting, paying or crediting an
 * invoice is a financial record, so the demo never shows one as done.
 */
const currency = 'USD', minorUnit = 2;
const business = {legalName: tx('Riverbend Farm (sample)', 'Purazi reRiverbend (muenzaniso)', 'Ipulazi leRiverbend (isibonelo)'), tradingName: '', address: '', email: '', phone: '', registrationNumber: '', taxNumber: ''};
const party = (name: SampleText) => ({name, address: '', email: '', phone: '', taxNumber: ''});
const shop = party(tx('Corner shop (sample)', 'Chitoro (muenzaniso)', 'Isitolo (isibonelo)')), supplier = party(tx('Feed supplier (sample)', 'Mutengesi wechikafu (muenzaniso)', 'Umthengisi wokudla (isibonelo)'));

export const accountingSettings = () => ({configured: true, settings: {version: 1, business, defaultCurrency: currency, invoicePrefix: 'INV-', nextNumber: 9, taxRates: [], lockedThrough: null}, currencies: [{code: currency, minorUnit}]});

export function accountingInvoices(data: Sample, now: Date) {
  const day = (offset: number) => {const date = new Date(`${farmDate(now, timezone)}T12:00:00Z`); date.setUTCDate(date.getUTCDate() + offset); return date.toISOString().slice(0, 10);};
  const invoice = (row: {id: string; kind: 'sale' | 'purchase'; number: string | null; reference: string; status: string; days: number; due: number; total: number; paid: number; paidDays?: number; party: ReturnType<typeof party>; line: SampleText; quantity: string; price: string; account: string; project: string}) => {
    const total = String(row.total), when = `${day(-row.days)}T08:00:00.000Z`, final = row.status !== 'draft';
    const totals = {subtotalMinor: total, discountMinor: '0', netMinor: total, taxMinor: '0', totalMinor: total};
    const paper = {schemaVersion: 1, id: row.id, kind: row.kind, number: row.number, reference: row.reference, issuer: row.kind === 'sale' ? business : row.party, party: row.kind === 'sale' ? row.party : business, currency, minorUnit, issueDate: day(-row.days), postingDate: day(-row.days), dueDate: day(row.due), notes: tx('Sample invoice for this demo.', 'Invoice yemuenzaniso.', 'I-invoyisi yesibonelo.'), terms: '',
      lines: [{id: `${row.id}-1`, description: row.line, quantity: row.quantity, unitPrice: row.price, discountMinor: '0', taxRateBps: 0, accountCode: row.account, projectId: row.project, netMinor: total, taxMinor: '0', totalMinor: total}],
      totals, taxBreakdown: [], rounding: 'line_half_up', documentId: null, sourceEntryId: null, correctsInvoiceId: null, finalizedAt: final ? when : null};
    return {...paper, party: row.party, status: row.status, version: 1, paymentStatus: row.paid === 0 ? 'unpaid' : row.paid === row.total ? 'paid' : 'partial', paidMinor: String(row.paid), creditedMinor: '0', balanceMinor: final ? String(row.total - row.paid) : total,
      snapshot: final ? paper : null, preview: paper, credits: [], duplicateCandidates: [], createdAt: when, updatedAt: when,
      payments: row.paid ? [{id: `${row.id}-payment`, invoiceId: row.id, amountMinor: String(row.paid), currency, paidOn: day(-(row.paidDays ?? 0)), method: 'cash', reference: '', note: '', origin: 'accounting', reversalOf: null, reversedBy: null, createdAt: `${day(-(row.paidDays ?? 0))}T09:00:00.000Z`}] : [], history: []};
  };
  const eggs = tx('Eggs, trays of 30', 'Mazai, matireyi e30', 'Amaqanda, amathreyi angu-30');
  return [
    invoice({id: data.invoices.eggsOpen, kind: 'sale', number: 'INV-0008', reference: '', status: 'issued', days: 1, due: 13, total: 44800, paid: 0, party: shop, line: eggs, quantity: '112', price: '4.00', account: '4000', project: ids.layers}),
    invoice({id: data.invoices.draft, kind: 'purchase', number: null, reference: 'S-117', status: 'draft', days: 1, due: 29, total: 54000, paid: 0, party: supplier, line: tx('Top-dressing fertiliser', 'Fetireza yekuwedzera', 'Umanyolo wokwengeza'), quantity: '800', price: '0.675', account: '5000', project: ids.hill}),
    invoice({id: data.invoices.eggsPaid, kind: 'sale', number: 'INV-0007', reference: '', status: 'issued', days: 6, due: 8, total: 45200, paid: 45200, paidDays: 4, party: shop, line: eggs, quantity: '113', price: '4.00', account: '4000', project: ids.layers}),
    invoice({id: data.invoices.feed, kind: 'purchase', number: null, reference: 'S-104', status: 'posted', days: 16, due: 14, total: 41000, paid: 20000, paidDays: 9, party: supplier, line: tx('Layer feed', 'Chikafu chehuku dzemazai', 'Ukudla kwenkukhu zamaqanda'), quantity: '1000', price: '0.41', account: '5000', project: ids.layers}),
  ];
}
/** Totals from the invoices above, so every accounting screen agrees with the list. */
function books(data: Sample, now: Date) {
  const final = accountingInvoices(data, now).filter(row => row.status !== 'draft');
  const add = (kind: string, field: 'balanceMinor' | 'paidMinor' | 'total') => final.filter(row => row.kind === kind).reduce((sum, row) => sum + Number(field === 'total' ? row.totals.totalMinor : row[field]), 0);
  return {final, sales: add('sale', 'total'), expenses: add('purchase', 'total'), received: add('sale', 'paidMinor'), paid: add('purchase', 'paidMinor'), receivable: add('sale', 'balanceMinor'), payable: add('purchase', 'balanceMinor')};
}
export function accountingSummary(data: Sample, now: Date) {
  const book = books(data, now), text = String;
  return {from: null, to: null, asOf: farmDate(now, timezone), draftCount: accountingInvoices(data, now).length - book.final.length, unlinkedLegacyEntries: data.ledger.filter(row => row.kind !== 'payment' && !row.invoiceId).length, scope: 'accounting_postings', exchangeRatesApplied: false,
    byCurrency: [{currency, minorUnit, salesMinor: text(book.sales), expensesMinor: text(book.expenses), taxCollectedMinor: '0', taxOnPurchasesMinor: '0', cashReceivedMinor: text(book.received), cashPaidMinor: text(book.paid), receivableMinor: text(book.receivable), payableMinor: text(book.payable), overdueReceivableMinor: '0', overduePayableMinor: '0'}]};
}
export function accountingReports(data: Sample, now: Date) {
  const book = books(data, now), text = String;
  const account = (code: string, name: string, type: string, debit: number, credit: number) => ({code, name, type, debitMinor: text(debit), creditMinor: text(credit), balanceMinor: text(['asset', 'expense'].includes(type) ? debit - credit : credit - debit)});
  const accounts = [account('1000', 'Cash', 'asset', book.received, book.paid), account('1100', 'Receivables', 'asset', book.sales, book.received), account('2000', 'Payables', 'liability', book.paid, book.expenses), account('4000', 'Income', 'income', 0, book.sales), account('5000', 'Expenses', 'expense', book.expenses, 0)].map(row => ({...row, system: true}));
  const total = (field: 'debitMinor' | 'creditMinor') => text(accounts.reduce((sum, row) => sum + Number(row[field]), 0));
  const line = (accountCode: string, debit: number, credit: number, projectId: string | null = null) => ({accountCode, debitMinor: text(debit), creditMinor: text(credit), description: '', projectId});
  let entry = 9000;
  const journals = book.final.flatMap(row => {
    const sale = row.kind === 'sale', amount = Number(row.totals.totalMinor), base = {currency, minorUnit, reason: '', reversalOf: null, reversedBy: null, sourceId: row.id};
    return [{...base, id: sampleId(entry++), postedOn: row.issueDate, description: row.lines[0].description, sourceType: 'invoice', lines: sale ? [line('1100', amount, 0), line('4000', 0, amount, ids.layers)] : [line('5000', amount, 0, ids.layers), line('2000', 0, amount)]},
      ...row.payments.map(payment => ({...base, id: sampleId(entry++), postedOn: payment.paidOn, description: row.party.name, sourceType: 'payment', lines: sale ? [line('1000', Number(payment.amountMinor), 0), line('1100', 0, Number(payment.amountMinor))] : [line('2000', Number(payment.amountMinor), 0), line('1000', 0, Number(payment.amountMinor))]}))];
  }).sort((a, b) => b.postedOn.localeCompare(a.postedOn));
  const aging = (kind: string, current: number) => ({kind, currency, minorUnit, currentMinor: text(current), days1To30Minor: '0', days31To60Minor: '0', days61To90Minor: '0', over90Minor: '0'});
  const cash = book.received - book.paid;
  return {summary: accountingSummary(data, now), journals, trialBalance: [{currency, minorUnit, accounts, totalDebitMinor: total('debitMinor'), totalCreditMinor: total('creditMinor')}],
    profitLoss: [{currency, minorUnit, incomeMinor: text(book.sales), expenseMinor: text(book.expenses), resultMinor: text(book.sales - book.expenses)}],
    balanceSheet: [{currency, minorUnit, assetsMinor: text(cash + book.receivable), liabilitiesMinor: text(book.payable), equityMinor: text(book.sales - book.expenses)}], aging: [aging('sale', book.receivable), aging('purchase', book.payable)]};
}
